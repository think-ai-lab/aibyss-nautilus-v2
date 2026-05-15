/**
 * server.ts — Nautilus V2 HUD サーバ
 *
 * - GET /        → public/index.html
 * - GET /sse     → SSE (hud.caption イベントをブラウザへプッシュ、Phase 0.5-L で deprecated)
 * - GET /ws      → WebSocket (= Phase 0.5-L で新規、per-origin 接続上限 6 突破用)
 * - Redis Streams Consumer: tts.done を購読 → hud.caption を生成・publish
 */

import "dotenv/config";
import { createServer, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { createClient } from "redis";
import { WebSocketServer, WebSocket as WSClient } from "ws";
import {
  buildHudCaption,
  buildHudCaptionFromBubble,
  normalizeBubbleCategory,
  type EventEnvelope,
} from "./events.js";
import { ensureConsumerGroup, publishEvent } from "./bus.js";

const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";
const STREAM_KEY = process.env.REDIS_STREAM_KEY ?? "aibyss:events";
const PORT = parseInt(process.env.V2_HUD_PORT ?? "3200", 10);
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

// SSE クライアント管理 (= Phase 0.5-L で WebSocket と並行運用、L-5 で削除予定)
const sseClients = new Set<ServerResponse>();

// Phase 0.5-L: WebSocket クライアント管理。Chromium per-origin HTTP 接続上限 6 が
// 8 sources で抵触する事象に対し、上限 255 の WebSocket に移行する。L-2 段階では
// SSE 並行運用、L-3/L-4 で client 側を順次 WS 切替、L-5 で SSE 経路削除予定。
const wsClients = new Set<WSClient>();
const wss = new WebSocketServer({ noServer: true });
wss.on("connection", (ws) => {
  wsClients.add(ws);
  ws.on("close", () => wsClients.delete(ws));
  ws.on("error", () => wsClients.delete(ws));
});

export function broadcast(caption: EventEnvelope): void {
  const data = JSON.stringify(caption);
  // SSE 経路 (= L-5 で削除予定)
  for (const res of sseClients) {
    res.write(`data: ${data}\n\n`);
  }
  // WebSocket 経路 (= Phase 0.5-L 新規)。 readyState ガード + send try/catch で
  // broadcast 中の close race を防衛、CLOSING/CLOSED は skip + 例外時は wsClients から
  // 削除して loop 続行。
  for (const ws of wsClients) {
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

// ── HTTP サーバ ──────────────────────────────────────────────────

// Phase 0.5-H: server.ts を test 側から import 可能にするため export (= server.routes.test.ts で
// `.listen(0)` ephemeral port + fetch で 8 routes を検証する設計)。 main() 側は VITEST 環境変数で
// guard、import 時の Redis 接続副作用を防止。
export const server = createServer((req, res) => {
  if (req.url === "/sse") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write("retry: 3000\n\n");
    sseClients.add(res);
    req.on("close", () => sseClients.delete(res));
    return;
  }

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

async function main(): Promise<void> {
  const HOST = process.env.V2_HUD_HOST ?? "0.0.0.0";
  server.listen(PORT, HOST, () => {
    console.log(`[v2] HUD サーバ起動: http://${HOST}:${PORT}`);
  });

  if (!REDIS_URL) {
    console.warn("[v2] REDIS_URL が未設定のため Redis Consumer を無効化します");
    return;
  }

  const subClient = createClient({ url: REDIS_URL });
  const pubClient = createClient({ url: REDIS_URL });

  subClient.on("error", (err) => console.error("[v2] Redis sub エラー:", err));
  pubClient.on("error", (err) => console.error("[v2] Redis pub エラー:", err));

  await subClient.connect();
  await pubClient.connect();
  console.log("[v2] Redis 接続完了:", REDIS_URL);

  startConsumeLoop(subClient, pubClient).catch((err) => {
    console.error("[v2] Consumer ループ異常終了:", err);
    process.exit(1);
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
