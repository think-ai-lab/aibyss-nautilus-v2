/**
 * server.ts — Nautilus V2 HUD サーバ
 *
 * - GET /        → public/index.html
 * - GET /ws      → WebSocket (= Phase 0.5-L、per-origin 接続上限 6 突破用、
 *                  bubble.html + status.html の両方が接続)
 * - GET /health  → 読んでいるストリーム、Redis の接続、Consumer ループの生死と読み取りの鮮度、
 *                  WebSocket の接続数 (起動の点検が読む)
 * - Redis Streams Consumer: tts.done を購読 → hud.caption を生成・publish
 */

import "dotenv/config";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { createClient } from "redis";
import { WebSocketServer, WebSocket as WSClient } from "ws";
import {
  buildHudCaption,
  buildHudCaptionFromBubble,
  normalizeBubbleCategory,
  type EventEnvelope,
} from "./events.js";
import { ensureConsumerGroup, publishEvent, type RedisClient } from "./bus.js";

// WHY: Windows の localhost は ::1 を先に試すので、IPv4 だけで待ち受ける Redis だと接続ごとに
//      約 2 秒失う。loopback の IPv4 を直接指す。
const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";
const STREAM_KEY = process.env.REDIS_STREAM_KEY ?? "aibyss:events";
// テストが main() を走らせずに配線を確かめられるよう export している (server.wiring.test.ts)。
export const PORT = resolveHudPort(process.env.V2_HUD_PORT);
const CONSUMER_GROUP = "cg-v2";
const CONSUMER_NAME = `v2-${process.pid}`;

// public/*.html をサーバ起動時に読み込む
const INDEX_HTML = readFileSync(new URL("../public/index.html", import.meta.url), "utf-8");
// Phase 0.5-B-α (L2 側で発行): キャラクター状態 dashboard 用 HTML
const STATUS_HTML = readFileSync(new URL("../public/status.html", import.meta.url), "utf-8");

/**
 * Phase 0.5-H-7: bubble.html に V2 起動時刻を HTML コメントとして注入する。
 *
 * OBS CEF cache 問題 (= 2026-05-15/16 で観察) の構造的予防策。 Cache-Control:
 * no-store (= H-5) は今後の fetch に効く header だが、**既に CEF cache に
 * 入っているエントリは消えない**ため、bubble.html 更新時に古い HTML が残り
 * 続ける事象が複数回発生した (= content, sakura raisehand/status, chisame
 * status 等)。
 *
 * 本対策: V2 process が起動するたびに `SERVER_STARTUP_ISO` が変化し、その値が
 * HTML コメントとして注入されるため、レスポンスのバイト列が必ず異なる。 CEF は
 * cache mismatch を検出 → 強制的に再 fetch → no-store header を受信 → 以降
 * cache されない。 つまり「V2 restart で全 OBS source の cache を自動的に
 * 強制更新」できる構造になる。
 *
 * 帯域影響: HTML コメント数十バイト追加のみ、無視可。
 */
const SERVER_STARTUP_ISO = new Date().toISOString();
const BUBBLE_HTML_RAW = readFileSync(new URL("../public/bubble.html", import.meta.url), "utf-8");
const BUBBLE_HTML = BUBBLE_HTML_RAW.replace(
  "</body>",
  `<!-- v2-startup: ${SERVER_STARTUP_ISO} -->\n</body>`,
);

/**
 * Phase 0.5-H: bubble を「キャラ × 用途」で 8 sources に分割。
 *
 * OBS 側で各 source を独立配置することで、視聴者が「位置 = キャラ」で
 * 即座に認識できる構造に。raisehand bubble の独立保持は Phase 0.5-E で
 * 構造的に解消済だが、本 phase でさらに「キャラ立ち絵の隣に bubble を
 * ピン留め」できる物理レイアウト自由度を獲得する。
 *
 * 設計判断 (= ルカ確認済):
 * - raisehand / status はキャラ固有情報 → キャラ別 source 分割
 * - speech_content は順次処理 (= 1 ターン 1 キャラ) なので共用 OK、画面下端帯
 * - octamaid は raisehand しない (= §5.5 C1 設計通り、status のみ)
 * - ruka 用 bubble なし (= 不要、ルカ自身は配信中の挙手 / 状態表示不要)
 * - 旧 /bubble / /bubble.html route は物理削除
 *
 * bubble.html 単一テンプレートを 8 route 全てで返却し、client-side で
 * URL pathname を parse して mode + character を決定 (= server-side
 * HTML injection より XSS 配慮不要 + test 容易性で優位)。
 */
const ALLOWED_BUBBLE_ROUTES = new Set<string>([
  "/bubble/raisehand/mimi",
  "/bubble/raisehand/chisame",
  "/bubble/raisehand/sakura",
  "/bubble/status/mimi",
  "/bubble/status/chisame",
  "/bubble/status/sakura",
  "/bubble/status/octamaid",
  "/bubble/content",
]);

// Phase 0.5-L: WebSocket クライアント管理。Chromium per-origin HTTP 接続上限 6 が
// 8 sources で抵触する事象 (= 旧 SSE 設計) に対し、上限 255 の WebSocket に移行。
// L-5 で旧 SSE 経路 + sseClients を物理削除済 (= bubble.html / status.html とも WS 化)。
//
// 接続元は /health で数えるために区分だけを持つ (OBS の PC が繋がっていないことを見つけるため)。
// /health は認証なしで LAN に出るので、アドレス自体は持たない。
type WsClientOrigin = "loopback" | "lan";

// Node が loopback の接続元を報告するときの表記。::ffff: 付きは IPv6 で待ち受けたときの IPv4 接続。
const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const wsClients = new Map<WSClient, WsClientOrigin>();

// 生存確認の間隔。前の周期の ping に答えなかった相手を、次の周期で切る。
// WHY: 相手が FIN を送らずに消えると (OBS の PC のスリープ、NIC の切り替えなど)、こちらから送るまで
//      OS は気づかず OPEN のまま残る。発話のない配信前の点検では送信が起きないので、/health の接続数が
//      繋がっていない PC を数え続ける。ブラウザは ping へ自動で pong を返すので、HTML の変更は要らない。
const WS_HEARTBEAT_MS = 15_000;

// ping を送って、まだ pong が返っていないクライアント。切断後に消し忘れないよう WeakSet で持つ。
const awaitingPong = new WeakSet<WSClient>();

// テストが任意の接続元からの接続を流し込めるよう export している (server.routes.test.ts)。
export const wss = new WebSocketServer({ noServer: true });
wss.on("connection", (ws, req) => {
  // remoteAddress は切断後に読めなくなるので、接続した時点で区分を決めて持っておく。
  const address = req.socket.remoteAddress;
  wsClients.set(ws, address !== undefined && LOOPBACK_ADDRESSES.has(address) ? "loopback" : "lan");
  ws.on("pong", () => awaitingPong.delete(ws));
  ws.on("close", () => wsClients.delete(ws));
  ws.on("error", () => wsClients.delete(ws));
});

/** /health が返す WebSocket クライアントの数。 */
export interface WsClientCounts {
  total: number;
  loopback: number;
  lan: number;
}

/**
 * 開いている WebSocket クライアントを接続元の区分ごとに数える。
 *
 * WHY: 閉じる途中のものまで数えると、OBS の PC が切れた直後も繋がっているように見える。
 *
 * @returns OPEN のクライアントの数
 */
function countWsClients(): WsClientCounts {
  const counts: WsClientCounts = { total: 0, loopback: 0, lan: 0 };
  for (const [ws, origin] of wsClients) {
    if (ws.readyState !== WSClient.OPEN) continue;
    counts.total += 1;
    counts[origin] += 1;
  }
  return counts;
}

/**
 * 前の周期の ping に答えなかったクライアントを切り、残りへ ping を送る。
 *
 * main() がタイマーで WS_HEARTBEAT_MS ごとに呼ぶ。応答しない相手は 2 周期以内に一覧から消える。
 * テストが時間に頼らず周期を進められるよう export している。
 */
export function sweepWsClients(): void {
  for (const ws of wsClients.keys()) {
    // 閉じる途中のものは close イベントで一覧から外れるので、ここでは触らない。
    if (ws.readyState !== WSClient.OPEN) continue;
    if (awaitingPong.has(ws)) {
      wsClients.delete(ws);
      ws.terminate();
      continue;
    }
    awaitingPong.add(ws);
    try {
      ws.ping();
    } catch {
      // WHY: タイマーの中の例外はプロセスごと落とすので、1 つの接続の不調を HUD 全体へ広げない。
      //      送れなかった相手は pong を返さないので、次の周期で切られる。
    }
  }
}

export function broadcast(caption: EventEnvelope): void {
  const data = JSON.stringify(caption);
  // WebSocket 経路 (= Phase 0.5-L 唯一の broadcast 経路)。 readyState ガード +
  // send try/catch で broadcast 中の close race を防衛、CLOSING/CLOSED は skip +
  // 例外時は wsClients から削除して loop 続行。
  for (const ws of wsClients.keys()) {
    if (ws.readyState !== WSClient.OPEN) continue;
    try {
      ws.send(data);
    } catch {
      wsClients.delete(ws);
    }
  }
}

async function startConsumeLoop(
  subClient: ReturnType<typeof createClient>,
  pubClient: ReturnType<typeof createClient>
): Promise<void> {
  await ensureConsumerGroup(subClient);

  for (;;) {
    const results = await subClient.xReadGroup(
      CONSUMER_GROUP,
      CONSUMER_NAME,
      [{ key: STREAM_KEY, id: ">" }],
      { COUNT: 10, BLOCK: 2000 }
    );
    // 新着なしの null も「Redis と話せている」証拠なので、中身を見る前に記録する。
    lastReadAt = performance.now();

    if (!results) continue;

    for (const stream of results) {
      for (const msg of stream.messages) {
        try {
          const raw = msg.message["event"];
          if (!raw) {
            await subClient.xAck(STREAM_KEY, CONSUMER_GROUP, msg.id);
            continue;
          }

          const event = JSON.parse(raw) as EventEnvelope;

          // hud.caption は自身が publish したものなので再処理しない (再発行ループ防止)
          if (event.type === "hud.caption") {
            await subClient.xAck(STREAM_KEY, CONSUMER_GROUP, msg.id);
            continue;
          }

          if (event.type === "tts.done") {
            // G-6: buildHudCaption 内でスキーマ検証済み
            const caption = buildHudCaption(event);
            // G-5: publish 成功後に XACK
            await publishEvent(pubClient, caption);
            broadcast(caption);
          }

          if (event.type === "bubble.update") {
            // Phase 0.5-E: bubble 3 系統分離の後方互換 mapping。
            // L2 が旧 category ("speech" / "handraise") で publish した場合に、
            // V2 で新名 ("speech_status" / "raisehand") に正規化してから下流に流す。
            // これにより L2/V2 deploy 順序が乱れた場合でも HUD 表示崩れを防ぐ
            // (= bubble.html 側でも同等の mapping を実装、二重防衛)。
            const normalizedCategory = normalizeBubbleCategory(
              event.payload.category as string | undefined,
            );
            event.payload.category = normalizedCategory;

            // IR-1: 開発者 HUD 向け hud.caption を生成・publish
            const caption = buildHudCaptionFromBubble(event);
            await publishEvent(pubClient, caption);
            broadcast(caption);
            // IR-2: OBS 吹き出し向けに生の bubble.update を SSE 転送
            broadcast(event);
          }

          // Phase 0.5-B-α (L2 側で発行): キャラクター内部状態
          // (Ready/Thinking/ToolCalling/Raisehand/Talking) を /status dashboard に
          // SSE 転送する。新規 hud.caption は生成せず、生 event を素通し。
          // 受信側 (status.html) が payload.character / payload.status / payload.metadata
          // を解釈してカードを更新する。未対応 type は ACK のみで影響なし (後方互換)。
          if (event.type === "character.status.update") {
            broadcast(event);
          }

          await subClient.xAck(STREAM_KEY, CONSUMER_GROUP, msg.id);
        } catch (err) {
          console.error("[v2] メッセージ処理エラー:", msg.id, err);
          // ACK して同メッセージで無限ループしない
          await subClient.xAck(STREAM_KEY, CONSUMER_GROUP, msg.id);
        }
      }
    }
  }
}

// ── /health ──────────────────────────────────────────────────────

// WHY: /health から接続の生死を読むため、startRedis() のローカルではなくモジュール変数に置く。
//      REDIS_URL が空のときと、startRedis() を呼ばないテストの中では null のまま。
let subClient: RedisClient | null = null;
let pubClient: RedisClient | null = null;

// startConsumeLoop は例外でしか抜けないので、開始時に立てて例外で下ろせば実際の生死と一致する。
let consumerRunning = false;

// 読み取りが止まったとみなすまでの時間。
// WHY: Redis が接続を保ったまま答えなくなると (docker pause など)、xReadGroup は待ち続け、isReady も
//      ループの生存も変わらない。字幕が止まっていても ok と答えないよう、最後に返った時刻を見る。
//      BLOCK は 2 秒なので、健全なら 10 秒も空かない。
const READ_STALE_AFTER_MS = 10_000;

// 最後に xReadGroup が返った時刻 (Consumer の開始時も含む)。壁時計の修正に左右されないよう
// performance.now() で持つ。Consumer を始めるまでは null。
let lastReadAt: number | null = null;

/** /health の判定に使う材料。 */
export interface HealthInputs {
  /** REDIS_URL が空でないか。空は Consumer を動かさない設定で、異常ではない。 */
  redisEnabled: boolean;
  /** 読んでいるストリームの名前。判定には使わず、そのまま本文に載せる。 */
  stream: string;
  /** 購読側の接続がコマンドを受けられる状態か (接続待ちと再接続中は false)。 */
  subReady: boolean;
  /** 発行側の接続がコマンドを受けられる状態か (接続待ちと再接続中は false)。 */
  pubReady: boolean;
  /** Consumer ループが動いているか。 */
  consumerRunning: boolean;
  /** 最後に xReadGroup が返ってからの経過ミリ秒。Consumer を始める前は null。 */
  readAgeMs: number | null;
  /** 開いている WebSocket クライアントの数。判定には使わず、そのまま本文に載せる。 */
  wsClients: WsClientCounts;
}

/** /health の JSON 本文。 */
export type HealthBody =
  | { status: "disabled" | "ok"; stream: string; ws_clients: WsClientCounts }
  | {
      status: "degraded";
      stream: string;
      redis: { sub: boolean; pub: boolean };
      consumer: "running" | "stale" | "stopped";
      ws_clients: WsClientCounts;
    };

/**
 * /health の HTTP ステータスと本文を材料から決める。
 *
 * WHY: 判定を副作用のない関数に分け、実 Redis がなくても全分岐をテストで通せるようにしている。
 *      本文にストリーム名を入れるのは、dev と prod でポートが同じこの HUD を起動の点検が見分けるため。
 *      dev の V2 を残したまま prod を起動すると、200 だけでは「起動完了」に見え、本番の字幕が出ない。
 *      ストリーム名は秘匿値ではない。
 *
 * @param inputs 判定の材料
 * @returns 字幕を届けられる状態 (または Redis を使わない設定) なら 200、それ以外は 503。
 *   起動の点検は listen しているだけのサーバを成功と誤認しないよう、この HTTP ステータスで判定する。
 */
export function evaluateHealth(inputs: HealthInputs): { httpStatus: 200 | 503; body: HealthBody } {
  if (!inputs.redisEnabled) {
    return {
      httpStatus: 200,
      body: { status: "disabled", stream: inputs.stream, ws_clients: inputs.wsClients },
    };
  }
  const consumer = !inputs.consumerRunning
    ? "stopped"
    : inputs.readAgeMs !== null && inputs.readAgeMs <= READ_STALE_AFTER_MS
      ? "running"
      : "stale";
  if (inputs.subReady && inputs.pubReady && consumer === "running") {
    return {
      httpStatus: 200,
      body: { status: "ok", stream: inputs.stream, ws_clients: inputs.wsClients },
    };
  }
  return {
    httpStatus: 503,
    body: {
      status: "degraded",
      stream: inputs.stream,
      redis: { sub: inputs.subReady, pub: inputs.pubReady },
      consumer,
      ws_clients: inputs.wsClients,
    },
  };
}

// ── HTTP サーバ ──────────────────────────────────────────────────

// Phase 0.5-H: server.ts を test 側から import 可能にするため export (= server.routes.test.ts で
// `.listen(0)` ephemeral port + fetch で 8 routes を検証する設計)。 main() 側は VITEST 環境変数で
// guard、import 時の Redis 接続副作用を防止。
export const server = createServer((req, res) => {
  // Phase 0.5-L: 旧 /sse 経路は物理削除 (= L-5)、WebSocket /ws に統合。
  // upgrade handler が /ws を受理する、通常 GET では到達不可。

  if (req.url === "/" || req.url === "/index.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(INDEX_HTML);
    return;
  }

  // Phase 0.5-H: bubble の 8 routes (= キャラ × 用途分割)。
  // 旧 /bubble / /bubble.html は物理削除済 (= ルカが OBS シーンを新 URL に切替前提)。
  // 全 route で共通 BUBBLE_HTML を返却し、client-side で URL を parse して
  // mode + character を決定する。
  //
  // Phase 0.5-H-5: Cache-Control: no-store を付与して OBS CEF の HTML cache を
  // 構造的に無効化する。 2026-05-15 の実走で /bubble/content だけ OBS で表示
  // されない事象が発生し、debug overlay commit による HTML 変更で cache invalidate
  // → 正常動作に復帰した経緯から、bubble.html 更新時の自動反映を保証する目的で
  // 追加。 status / index は cache 許容、bubble だけ no-store。
  if (req.url && ALLOWED_BUBBLE_ROUTES.has(req.url)) {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(BUBBLE_HTML);
    return;
  }

  // Phase 0.5-B-α: キャラクター状態 dashboard
  // 配信中にルカが「今どのキャラが何してる」を一覧確認するための開発者向けページ。
  // 本番配信画面 (= /bubble) には出さない。
  if (req.url === "/status" || req.url === "/status.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(STATUS_HTML);
    return;
  }

  if (req.url === "/health") {
    const { httpStatus, body } = evaluateHealth({
      redisEnabled: Boolean(REDIS_URL),
      stream: STREAM_KEY,
      subReady: subClient?.isReady ?? false,
      pubReady: pubClient?.isReady ?? false,
      consumerRunning,
      readAgeMs: lastReadAt === null ? null : performance.now() - lastReadAt,
      wsClients: countWsClients(),
    });
    res.writeHead(httpStatus, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(body));
    return;
  }

  res.writeHead(404);
  res.end("Not Found");
});

// Phase 0.5-L: WebSocket upgrade handling。/ws path のみ受理、それ以外の
// upgrade request (= 将来 HTTP/2 等) は socket destroy で fd leak 防止。
server.on("upgrade", (req, socket, head) => {
  if (req.url !== "/ws") {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit("connection", ws, req);
  });
});

// ── 起動 ─────────────────────────────────────────────────────────

/**
 * V2_HUD_HOST の値から、実際に待ち受けるアドレスを決める。
 *
 * WHY: HUD は認証なしなので、既定は同じ機械からだけ見える loopback にする。OBS を別の PC で
 *      動かすときだけ .env で V2_HUD_HOST=0.0.0.0 を指定し、Firewall で受信元を絞る。
 *      空は未指定と同じに扱う。空のまま listen へ渡すと Node は全 NIC で待ち受けるので、値を消した
 *      だけで HUD が LAN へ出てしまう。
 *      localhost は 127.0.0.1 へ読み替える。Node は ::1 へ解決することがあり、そうなると 127.0.0.1 を
 *      見る起動の点検から、動いている V2 が止まって見える。
 *
 * @param raw V2_HUD_HOST の値 (未設定は undefined)
 * @returns listen へ渡すアドレス
 */
export function resolveHudHost(raw: string | undefined): string {
  const host = raw?.trim();
  if (!host || host.toLowerCase() === "localhost") return "127.0.0.1";
  return host;
}

/**
 * V2_HUD_PORT の値から、待ち受けるポートを決める。
 *
 * WHY: 空は未指定と同じに扱う。起動の点検は空の値を既定のポートと読むので、そのまま parseInt へ渡して NaN に
 *      すると、点検は通るのに listen だけが落ち、原因が V2 の窓にしか出ない。
 *      読めない値は既定へ戻さない。戻すと設定とは別のポートで黙って動くので、NaN のまま listen で止める。
 *
 * @param raw V2_HUD_PORT の値 (未設定は undefined)
 * @returns listen へ渡すポート番号。数として読めない値は NaN
 */
export function resolveHudPort(raw: string | undefined): number {
  return parseInt(raw?.trim() || "3200", 10);
}

// 読めない REDIS_URL の代わりに画面へ出す文字列。
const UNREADABLE_REDIS_URL = "(Redis の URL として読めない値)";

/**
 * Redis の接続先を、画面へ出せる形にする。スキームとホストとポートだけを残す。
 *
 * WHY: 起動の出力は貼られることがあるので、秘匿値を出さない。パスワードの部分だけを伏せないのは、
 *      URL の書き方を間違えるとパスワードの一部がパスやクエリへ入ることがあるため。
 *
 * @param raw REDIS_URL の値
 * @returns `redis://host:port` の形。Redis の URL として読めなければ、値を含まない固定の文字列
 */
export function redactRedisUrl(raw: string): string {
  try {
    const { protocol, host } = new URL(raw);
    // createClient が受け付けるスキームだけを出す。パスワードを `<値>:...` と書き間違えたときに、
    // その値をスキームとして画面へ出さないため。ホストの省略は createClient が受け付けるので通す。
    if (protocol === "redis:" || protocol === "rediss:") return `${protocol}//${host}`;
  } catch {
    // 読めない値はそのまま出さず、下の固定の文字列へ落ちる。
  }
  return UNREADABLE_REDIS_URL;
}

/**
 * Redis へ接続し、Consumer ループを始める。
 *
 * WHY: main() から分けて export しているのは、redis だけを偽物にしたテストで接続から /health までの
 *      配線を通すため (server.wiring.test.ts)。判定の関数だけのテストでは、ここを壊しても赤くならない。
 *
 * Consumer ループが例外で止まると、プロセスごと終了する (exit 1)。
 *
 * @throws REDIS_URL を Redis の URL として読めないとき
 */
export async function startRedis(): Promise<void> {
  // WHY: 読めない URL を createClient へ渡すと、Node の TypeError の input に値がそのまま入り、
  //      main() の「起動失敗」のログにパスワードごと出る。
  if (redactRedisUrl(REDIS_URL) === UNREADABLE_REDIS_URL) {
    throw new Error("REDIS_URL を Redis の URL として読めません");
  }

  // WHY: 接続の完了を待つ前にモジュール変数へ入れる。Redis が落ちていると connect() は再試行を
  //      続けて戻らないので、その間も /health が「未接続」を答えられるようにする。
  subClient = createClient({ url: REDIS_URL });
  pubClient = createClient({ url: REDIS_URL });

  subClient.on("error", (err) => console.error("[v2] Redis sub エラー:", err));
  pubClient.on("error", (err) => console.error("[v2] Redis pub エラー:", err));

  await subClient.connect();
  await pubClient.connect();
  console.log("[v2] Redis 接続完了:", redactRedisUrl(REDIS_URL));

  consumerRunning = true;
  lastReadAt = performance.now();
  startConsumeLoop(subClient, pubClient).catch((err) => {
    consumerRunning = false;
    console.error("[v2] Consumer ループ異常終了:", err);
    process.exit(1);
  });
}

async function main(): Promise<void> {
  const HOST = resolveHudHost(process.env.V2_HUD_HOST);
  server.listen(PORT, HOST, () => {
    console.log(`[v2] HUD サーバ起動: http://${HOST}:${PORT}`);
  });
  // unref: このタイマーだけが残ってプロセスの終了を止めないようにする。
  setInterval(sweepWsClients, WS_HEARTBEAT_MS).unref();

  if (!REDIS_URL) {
    console.warn("[v2] REDIS_URL が未設定のため Redis Consumer を無効化します");
    return;
  }

  await startRedis();
}

// Phase 0.5-H: vitest 実行時は main() を呼ばない (= test から import した際に
// Redis 接続が走らないようにする副作用 guard)。 vitest は VITEST=true 環境変数を
// 自動セットするため、process.env.VITEST で判定可能。
if (!process.env.VITEST) {
  main().catch((err) => {
    console.error("[v2] 起動失敗:", err);
    process.exit(1);
  });
}
