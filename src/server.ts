/**
 * server.ts — Nautilus V2 HUD サーバ
 *
 * - GET /        → public/index.html
 * - GET /ws      → WebSocket (= Phase 0.5-L、per-origin 接続上限 6 突破用、
 *                  bubble.html + status.html の両方が接続)
 * - GET /health  → 読んでいるストリーム、Redis の接続、Consumer ループの生死と読み取りの鮮度、
 *                  WebSocket の接続数 (起動の点検が読む)
 * - Redis Streams Consumer: tts.done を購読 → hud.caption を生成・publish
 * - system.degraded (L2 の失敗の知らせ) を種類ごとの状態にまとめ、hud.degraded として /ws の全員へ配る
 *   (/status は全種類を赤い帯に描く。OBS に映る側は、声の不調の 3 種だけを当たるキャラの
 *   /bubble/status/* の吹き出しに出し、ほかの種類は出さない。/ はどの種類も描かない)
 */

import "dotenv/config";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { WebSocketServer, WebSocket as WSClient } from "ws";
import {
  DEGRADED_KINDS,
  buildHudCaption,
  buildHudCaptionFromBubble,
  buildHudDegraded,
  normalizeBubbleCategory,
  parseDegradedPayload,
  type DegradedItem,
  type DegradedKind,
  type EventEnvelope,
  type HudDegradedMessage,
} from "./events.js";
import { createBusClient, ensureConsumerGroup, publishEvent, type RedisClient } from "./bus.js";

// WHY: Windows の localhost は ::1 を先に試すので、IPv4 だけで待ち受ける Redis だと接続ごとに
//      約 2 秒失う。loopback の IPv4 を直接指す。
const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";
const STREAM_KEY = process.env.REDIS_STREAM_KEY ?? "aibyss:events";
// テストが main() を走らせずに配線を確かめられるよう export している (server.wiring.test.ts)。
export const PORT = resolveHudPort(process.env.V2_HUD_PORT);
const CONSUMER_GROUP = "cg-v2";
// WHY: プロセス ID を入れない。名前が同じなら、再起動した V2 は前のプロセスが ack しないまま残した分 (PEL) を
//      自分の分として読み直せる。名前が毎回変わると、残した分は誰にも読まれず、group に名前だけが溜まる。
const CONSUMER_NAME = `v2-${hostname()}`;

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
  // 接続した直後に、今の劣化の状態を 1 通送る (ページの再読込と、V2 の再起動後の再接続で帯を合わせるため)。
  sendDegradedSnapshot(ws);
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

/**
 * /ws につながっている全員へ、1 通を同報する。
 *
 * @param message Event Envelope (字幕・吹き出し・状態) か、V2 → ブラウザだけの hud.degraded
 */
export function broadcast(message: EventEnvelope | HudDegradedMessage): void {
  const data = JSON.stringify(message);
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

// ── 劣化の帯 (system.degraded → hud.degraded) ────────────────────

/**
 * 更新がこの時間なければ、その kind を帯から外す (ミリ秒)。
 * WHY: L2 は続いている kind を 60 秒ごとに送り直す。L2 が止まった (落ちた、回復の 0 を送れなかった) あとも
 *      赤い帯が残り続けないよう、送り直し 3 回分を待って消す。
 */
const DEGRADED_EXPIRE_MS = 180_000;

/** 失効を確かめる間隔 (ミリ秒)。main() が sweepDegraded をこの間隔で呼ぶ。 */
const DEGRADED_SWEEP_MS = 5_000;

/** kind ごとの最新の状態と、最後に受けた時刻 (performance.now())。 */
const degradedState = new Map<DegradedKind, { item: DegradedItem; seenAt: number }>();

// 最後に /ws へ配った active (JSON)。変わっていないものを配り直さないために持つ。
// WHY: L2 は続いている間も 60 秒ごとに同じ内容を送り直す。そのたびに全員へ配ると、画面の描き直しが無駄に走る。
let lastDegradedJson = JSON.stringify([] satisfies DegradedItem[]);

/**
 * 今続いている劣化の一覧を、kind の許可リストの順に返す (失効したものは含めない)。
 *
 * WHY: 並びを到着順にしないのは、同じ状態なら同じ並びで描くため (帯の中で項目が入れ替わらない)。
 *
 * @param now 時刻 (performance.now())。テストが時計を差し替えられるよう引数にしている
 */
export function activeDegraded(now: number = performance.now()): DegradedItem[] {
  const active: DegradedItem[] = [];
  for (const kind of DEGRADED_KINDS) {
    const entry = degradedState.get(kind);
    // ちょうど 180 秒は残す。180 秒を超えて更新がなければ消す。
    if (entry && now - entry.seenAt <= DEGRADED_EXPIRE_MS) active.push(entry.item);
  }
  return active;
}

/** 失効した kind を状態から外す。 */
function pruneExpiredDegraded(now: number): void {
  for (const [kind, entry] of degradedState) {
    if (now - entry.seenAt > DEGRADED_EXPIRE_MS) degradedState.delete(kind);
  }
}

/** 前に配った一覧と変わっていれば、/ws の全員へ hud.degraded を配る。 */
function broadcastDegradedIfChanged(now: number): void {
  const active = activeDegraded(now);
  const json = JSON.stringify(active);
  if (json === lastDegradedJson) return;
  lastDegradedJson = json;
  broadcast(buildHudDegraded(active));
}

/**
 * 検査を通した system.degraded を 1 件、状態へ反映する。
 *
 * count が 0 なら回復としてその kind を外し、1 以上なら最新の値に置き換えて、受けた時刻を更新する。
 * 一覧が変わったときだけ、/ws の全員へ hud.degraded を配る。
 *
 * テストが任意の状態を作れるよう export している。
 *
 * @param item parseDegradedPayload を通した値
 * @param now 時刻 (performance.now())。テストが時計を差し替えられるよう引数にしている
 */
export function applyDegraded(item: DegradedItem, now: number = performance.now()): void {
  pruneExpiredDegraded(now);
  if (item.count === 0) {
    degradedState.delete(item.kind);
  } else {
    degradedState.set(item.kind, { item, seenAt: now });
  }
  broadcastDegradedIfChanged(now);
}

/**
 * 更新が 180 秒ない kind を外し、変わっていれば /ws の全員へ配る。
 *
 * main() がタイマーで DEGRADED_SWEEP_MS ごとに呼ぶ。テストが時間に頼らず失効を進められるよう export している。
 *
 * @param now 時刻 (performance.now())
 */
export function sweepDegraded(now: number = performance.now()): void {
  pruneExpiredDegraded(now);
  broadcastDegradedIfChanged(now);
}

/**
 * つないできた相手へ、今の劣化の状態を 1 通だけ送る (状態がなければ空の active)。
 *
 * WHY: 帯は変わったときにしか配らないので、後から開いた相手は次の変化まで、今の状態を知らない。
 *      空の active も送るのは、V2 を再起動して状態が空に戻ったとき、再接続したページに前の帯を残さないため。
 *      送れない相手 (つないだ直後に閉じた、など) は、close / error / 生存確認が一覧から外すので、ここでは触らない。
 */
function sendDegradedSnapshot(ws: WSClient): void {
  if (ws.readyState !== WSClient.OPEN) return;
  try {
    ws.send(JSON.stringify(buildHudDegraded(activeDegraded())));
  } catch {
    // 一覧から外さない。この 1 通は、送れなかっただけでは接続が死んだ証拠にならない (つないだ直後に閉じた、など)。
    // 外す役目は close / error イベントと生存確認 (sweepWsClients) が持っている。
  }
}

// ── Consumer ─────────────────────────────────────────────────────

/** 1 回の読み取りの上限件数と、新着を待つ時間。 */
const READ_COUNT = 10;
const READ_BLOCK_MS = 2000;

/**
 * Redis の失敗の後に待つ時間 (ミリ秒)。
 * WHY: 読み取りの鮮度の判定 (READ_STALE_AFTER_MS = 10 秒) より十分短くする。
 */
const RETRY_DELAY_MS = 1000;

/**
 * 他の consumer 名の未 ack を引き取るまでの待ち (ミリ秒)。
 * WHY: 旧版は consumer 名にプロセス ID を入れていたので、落ちたプロセスの未 ack は誰にも読み直されずに残る。
 *      動いている別の V2 が処理している最中の分は横取りしないよう、しばらく放置されたものだけを引き取る。
 */
const ORPHAN_MIN_IDLE_MS = 30_000;

/** XAUTOCLAIM を何ページまで送るか。応答が想定外でも回り続けないための上限。 */
const ORPHAN_MAX_PAGES = 1000;

/**
 * V2_STALE_EVENT_SEC を秒数として読む。
 *
 * @param raw 環境変数の値
 * @returns 正の数ならその値。未設定、空、読めない値は 60
 */
export function resolveStaleEventSec(raw: string | undefined): number {
  const text = raw?.trim();
  const value = Number(text);
  return text && Number.isFinite(value) && value > 0 ? value : 60;
}

/**
 * これより古い event は ack だけにする (秒)。
 * WHY: V2 が止まっていた間の分や、prod を久しぶりに起動したときの未読 (cg-v2 に残っている) を、古い bubble や
 *      字幕として OBS へ一斉に流さない。hud.caption も作り直さない (正史へ遅れた字幕を足さない)。
 */
const STALE_EVENT_SEC = resolveStaleEventSec(process.env.V2_STALE_EVENT_SEC);

/** Consumer ループの設定。startRedis() は既定の値を渡し、統合テストは自分のストリームを渡す。 */
export interface ConsumerOptions {
  streamKey: string;
  group: string;
  consumerName: string;
  /** これより古い event は ack だけにする (秒)。 */
  staleEventSec: number;
  /** Redis の失敗の後に待つ時間 (ミリ秒)。 */
  retryDelayMs: number;
  /** 他の consumer 名の未 ack を引き取るまでの待ち (ミリ秒)。省略時は 30 秒。 */
  orphanMinIdleMs?: number;
  /** abort されたらループを抜ける (テストの後片付け用)。 */
  signal?: AbortSignal;
}

/** startRedis() が使う設定。 */
function defaultConsumerOptions(): ConsumerOptions {
  return {
    streamKey: STREAM_KEY,
    group: CONSUMER_GROUP,
    consumerName: CONSUMER_NAME,
    staleEventSec: STALE_EVENT_SEC,
    retryDelayMs: RETRY_DELAY_MS,
  };
}

/**
 * Redis への呼び出しの失敗。Consumer ループはこれだけを待ってからやり直し、それ以外の例外では抜ける。
 *
 * WHY: 何でもやり直すと、コードの不具合で毎回落ちていても読み取りの鮮度は保たれ、/health が ok のまま
 *      止まって見える。想定外の例外では抜けて、/health を consumer: stopped にする。
 */
class RedisCallError extends Error {
  constructor(readonly original: unknown) {
    super(original instanceof Error ? original.message : String(original));
    this.name = "RedisCallError";
  }
}

/** Redis への呼び出しを包み、失敗を RedisCallError にする。 */
async function redisCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    throw new RedisCallError(err);
  }
}

/**
 * XREADGROUP の 1 件。
 *
 * PEL に残ったままストリームから消された entry について: node-redis は (v4 も v6.3 も)、その返り ([id, nil]) を変換できず、
 * XREADGROUP の呼び出しごと TypeError で失敗する (Consumer ループは Redis の失敗としてやり直し続け、/health は stale)。
 * 今は L2 が MAXLEN を付けず、XDEL もしないので起きない。MAXLEN を入れるときに対処する。
 * message の null は、それを変換できる版のための備え。
 */
type StreamEntry = { id: string; message: Record<string, string> | null } | null;

/** XREADGROUP の戻りから、メッセージを順に取り出す (null は新着なし)。 */
function messagesOf(results: ReadonlyArray<{ messages: ReadonlyArray<StreamEntry> }> | null): StreamEntry[] {
  if (!results) return [];
  return results.flatMap((stream) => [...stream.messages]);
}

/**
 * event の ts が staleEventSec より古いか。ts が読めないときは古いと決めつけない (流す)。
 */
function isStaleEvent(ts: unknown, staleEventSec: number): boolean {
  if (typeof ts !== "string") return false;
  const at = Date.parse(ts);
  return Number.isFinite(at) && Date.now() - at > staleEventSec * 1000;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** buildOutbound の結果。字幕、そのまま流す event、劣化の状態への反映は、どれも無いことがある。 */
interface Outbound {
  /** publish して /ws へも流す字幕。 */
  caption?: EventEnvelope;
  /** /ws へそのまま流す event。 */
  raw?: EventEnvelope;
  /** 帯の状態へ反映する、検査を通した system.degraded。Redis へは publish しない。 */
  degraded?: DegradedItem;
}

/**
 * event から、publish する字幕と、そのまま流す event と、帯の状態へ反映する値を作る。
 *
 * @throws 字幕を作れないとき (スキーマ検証の失敗など)
 */
function buildOutbound(event: EventEnvelope): Outbound {
  if (event.type === "tts.done") {
    // G-6: buildHudCaption 内でスキーマ検証済み
    return { caption: buildHudCaption(event) };
  }

  if (event.type === "bubble.update") {
    // Phase 0.5-E: bubble 3 系統分離の後方互換 mapping。
    // L2 が旧 category ("speech" / "handraise") で publish した場合に、
    // V2 で新名 ("speech_status" / "raisehand") に正規化してから下流に流す。
    // これにより L2/V2 deploy 順序が乱れた場合でも HUD 表示崩れを防ぐ
    // (= bubble.html 側でも同等の mapping を実装、二重防衛)。
    event.payload.category = normalizeBubbleCategory(event.payload.category as string | undefined);
    // IR-1: 開発者 HUD 向け hud.caption を生成・publish / IR-2: OBS 吹き出し向けに生の bubble.update を転送
    return { caption: buildHudCaptionFromBubble(event), raw: event };
  }

  // Phase 0.5-B-α (L2 側で発行): キャラクター内部状態
  // (Ready/Thinking/ToolCalling/Raisehand/Talking) を /status dashboard に
  // 転送する。新規 hud.caption は生成せず、生 event を素通し。
  // 受信側 (status.html) が payload.character / payload.status / payload.metadata
  // を解釈してカードを更新する。未対応 type は ACK のみで影響なし (後方互換)。
  if (event.type === "character.status.update") {
    return { raw: event };
  }

  // L2 の失敗の知らせ (LLM / TTS / OBS など)。字幕も素通しも作らず、/status の帯の状態へ反映する値だけを返す。
  // 契約の外の payload (知らない kind、読めない count など) は捨てる。
  // WHY: 値はログに出さない。payload に例外の本文などが混ざっていても、V2 の窓へ写さないため。
  if (event.type === "system.degraded") {
    const degraded = parseDegradedPayload(event.payload);
    if (!degraded) {
      console.warn("[v2] system.degraded の payload が契約の外です。捨てます (値は出しません)");
      return {};
    }
    return { degraded };
  }

  return {};
}

/**
 * 1 件を処理する。
 *
 * - 直しようがないもの (event の欠落、JSON 不正、オブジェクトでない JSON、字幕を作れない) は、ログを出して ack する
 * - 自分が出した hud.caption と、古い event は ack だけにする
 * - system.degraded は帯の状態へ反映して ack する (字幕は作らず、Redis へも publish しない)
 * - publish と ack の失敗 (Redis が切れた) は ack せずに投げる。つなぎ直した後、自分の PEL から読み直して
 *   作り直す (G-5: publish に成功してから ack する)
 *
 * @throws RedisCallError publish か ack に失敗したとき
 */
async function processMessage(
  subClient: RedisClient,
  pubClient: RedisClient,
  entry: StreamEntry,
  options: ConsumerOptions,
): Promise<void> {
  // ID も分からないものは ack できないので、飛ばす (XREADGROUP がこの形を返すことはないはず)
  if (!entry) return;
  const ack = (): Promise<number> => redisCall(() => subClient.xAck(options.streamKey, options.group, entry.id));

  const raw = entry.message?.["event"];
  if (!raw) {
    await ack();
    return;
  }

  let event: EventEnvelope;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("JSON がオブジェクトではありません");
    }
    event = parsed as EventEnvelope;
  } catch (err) {
    console.error("[v2] 読めない event を捨てます:", entry.id, err instanceof Error ? err.message : err);
    await ack();
    return;
  }

  // hud.caption は自身が publish したものなので再処理しない (再発行ループ防止)
  if (event.type === "hud.caption" || isStaleEvent(event.ts, options.staleEventSec)) {
    await ack();
    return;
  }

  let outbound: Outbound;
  try {
    outbound = buildOutbound(event);
  } catch (err) {
    console.error("[v2] メッセージ処理エラー (破棄):", entry.id, err);
    await ack();
    return;
  }

  // 帯の状態へ反映する。字幕と違い Redis へは publish せず、変わったときだけ /ws へ配る。
  // 同じ event をつなぎ直した後に読み直しても、最新の値で置き換わるだけで結果は変わらない。
  if (outbound.degraded) {
    applyDegraded(outbound.degraded);
  }
  if (outbound.caption) {
    const caption = outbound.caption;
    await redisCall(() => publishEvent(pubClient, caption, options.streamKey));
    broadcast(caption);
  }
  if (outbound.raw) {
    broadcast(outbound.raw);
  }
  await ack();
}

/**
 * 他の consumer 名が ack しないまま残した分を、自分の PEL へ引き取る。
 * 引き取った分は、次に自分の PEL を読むときに処理される (古いものは ack だけで片付く)。
 */
async function claimOrphans(subClient: RedisClient, options: ConsumerOptions): Promise<void> {
  let start = "0-0";
  let claimed = 0;
  for (let page = 0; page < ORPHAN_MAX_PAGES; page++) {
    const reply = await redisCall(() =>
      subClient.xAutoClaim(
        options.streamKey,
        options.group,
        options.consumerName,
        options.orphanMinIdleMs ?? ORPHAN_MIN_IDLE_MS,
        start,
        { COUNT: 100 },
      ),
    );
    const nextId = String(reply?.nextId ?? "0-0");
    claimed += reply?.messages?.length ?? 0;
    if (nextId === "0-0" || nextId === start) break;
    start = nextId;
  }
  if (claimed > 0) {
    console.warn(`[v2] ack されないまま残っていた ${claimed} 件を引き取りました (古いものは ack だけで片付きます)`);
  }
}

/**
 * 自分の PEL を先に読み、空なら新着を読んで処理する (1 周分)。
 *
 * WHY: publish に失敗して ack しなかった分は PEL に残る。つなぎ直した後に新着より先に読み直して、作り直す。
 *
 * 読み取りの鮮度 (lastReadAt) は、PEL が空と分かったとき、新着の読み取りが返ったとき、1 件を片付けた (ack した)
 * ときに記録する。
 * WHY: PEL に残りがあるときは、読めただけでは記録しない。publish だけが失敗し続ける (Redis のメモリ不足で XADD だけが
 *      拒まれる、など) と、毎周 PEL の先頭を読めてしまい、字幕を 1 件も出せないまま /health が 200 になるため。
 */
async function readAndProcess(subClient: RedisClient, pubClient: RedisClient, options: ConsumerOptions): Promise<void> {
  let entries = messagesOf(
    await redisCall(() =>
      subClient.xReadGroup(options.group, options.consumerName, [{ key: options.streamKey, id: "0" }], {
        COUNT: READ_COUNT,
      }),
    ),
  );
  if (entries.length === 0) {
    // 詰まっている 1 件がないと分かったので、進んでいる。
    lastReadAt = performance.now();
    entries = messagesOf(
      await redisCall(() =>
        subClient.xReadGroup(options.group, options.consumerName, [{ key: options.streamKey, id: ">" }], {
          COUNT: READ_COUNT,
          BLOCK: READ_BLOCK_MS,
        }),
      ),
    );
    // 新着なしの null も「Redis と話せている」証拠なので、中身を見る前に記録する。
    lastReadAt = performance.now();
  }
  for (const entry of entries) {
    await processMessage(subClient, pubClient, entry, options);
    // 片付けた (ack した) ので進んだ。失敗した 1 件では例外で抜けるので、ここへは来ない。
    lastReadAt = performance.now();
  }
}

/**
 * Consumer ループ。Redis の切断、タイムアウト、group の消失 (NOGROUP) では終わらず、待ってから group の作成と
 * 未 ack の引き取りからやり直す。想定外の例外では抜ける (呼び出し側が /health を consumer: stopped にする)。
 *
 * テストが自分のストリームと consumer 名で流せるよう export している (bus.integration.test.ts)。
 *
 * @param subClient 読み取りと ack に使うクライアント
 * @param pubClient hud.caption の publish に使うクライアント
 * @param options 読むストリームなど。省略時は環境変数の設定
 */
export async function startConsumeLoop(
  subClient: RedisClient,
  pubClient: RedisClient,
  options: ConsumerOptions = defaultConsumerOptions(),
): Promise<void> {
  while (!options.signal?.aborted) {
    try {
      await redisCall(() => ensureConsumerGroup(subClient, options.streamKey, options.group));
      await claimOrphans(subClient, options);
      while (!options.signal?.aborted) {
        await readAndProcess(subClient, pubClient, options);
      }
    } catch (err) {
      if (!(err instanceof RedisCallError)) throw err;
      if (options.signal?.aborted) return;
      console.error(
        `[v2] Redis の読み書きに失敗しました (${options.retryDelayMs} ms 待って、group の作成からやり直します):`,
        err.message,
      );
      await sleep(options.retryDelayMs);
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
 * Consumer ループは Redis の失敗では止まらず、待ってからやり直す。想定外の例外で止まったときも、プロセスは
 * 終了せず /health を 503 (consumer: stopped) にする。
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
  subClient = createBusClient(REDIS_URL);
  pubClient = createBusClient(REDIS_URL);

  subClient.on("error", (err) => console.error("[v2] Redis sub エラー:", err));
  pubClient.on("error", (err) => console.error("[v2] Redis pub エラー:", err));

  await subClient.connect();
  await pubClient.connect();
  console.log("[v2] Redis 接続完了:", redactRedisUrl(REDIS_URL));

  consumerRunning = true;
  lastReadAt = performance.now();
  // WHY: process.exit しない。プロセスごと落とすと、窓に原因が残るだけで HUD も /health も消え、Redis が戻っても
  //      誰も起こし直さない。止まったことは /health の consumer: stopped と、下のログで分かる。
  startConsumeLoop(subClient, pubClient).then(
    () => {
      consumerRunning = false;
    },
    (err: unknown) => {
      consumerRunning = false;
      console.error("[v2] Consumer ループが想定外の例外で止まりました (/health は consumer: stopped):", err);
    },
  );
}

async function main(): Promise<void> {
  const HOST = resolveHudHost(process.env.V2_HUD_HOST);
  server.listen(PORT, HOST, () => {
    console.log(`[v2] HUD サーバ起動: http://${HOST}:${PORT}`);
  });
  // unref: このタイマーだけが残ってプロセスの終了を止めないようにする。
  setInterval(sweepWsClients, WS_HEARTBEAT_MS).unref();
  // 劣化の帯の失効 (180 秒更新がない kind を外す)。L2 が止まっても、赤い帯が残り続けないようにする。
  setInterval(sweepDegraded, DEGRADED_SWEEP_MS).unref();

  if (!REDIS_URL) {
    console.warn("[v2] REDIS_URL が未設定のため Redis Consumer を無効化します");
    return;
  }

  // WHY: Redis を始められなくても待ち受けは続ける。/health が 503 で理由を返し、起動の点検が赤で知らせる。
  //      ここでプロセスを落とすと、点検には「接続できません」としか見えない。
  startRedis().catch((err: unknown) => {
    console.error("[v2] Redis を始められません (/health は 503 のまま):", err instanceof Error ? err.message : err);
  });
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
