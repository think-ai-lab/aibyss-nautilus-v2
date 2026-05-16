/**
 * server.ws.test.ts — Phase 0.5-L: WebSocket endpoint 検証
 *
 * Phase 0.5-L で導入した /ws WebSocket endpoint と broadcast 関数の動作確認。
 * server.routes.test.ts と同パターン (= ephemeral port + 共有 `server` instance、
 * vitest は file 単位で worker process 分離のため import 共有でも port 競合なし)。
 *
 * 検証範囲:
 * - /ws へ WebSocket 接続できる (= 101 Switching Protocols)
 * - 非 /ws path への upgrade request は socket destroy (= fd leak 防止)
 * - broadcast 関数で接続済み全クライアントに message が同報される
 * - close 後にクライアントが wsClients から削除される
 *
 * 実 Redis Consumer ループ + L2 publish の統合は範囲外 (= E2E 実走で確認)。
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { AddressInfo } from "node:net";
import { WebSocket as WSClient } from "ws";
import { server, broadcast } from "../server.js";
import type { EventEnvelope } from "../events.js";

let baseUrl = "";
let wsUrl = "";

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${addr.port}`;
      wsUrl = `ws://127.0.0.1:${addr.port}/ws`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

/** WebSocket client の open 完了を待つ helper。 */
function waitOpen(ws: WSClient): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
}

/** 配列が指定長に達するまで poll する helper (= broadcast 受信待ち、最大 1 秒)。 */
async function waitForLength<T>(arr: T[], n: number, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (arr.length < n) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitForLength timeout: got ${arr.length}, expected ${n}`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

const testEnvelope: EventEnvelope = {
  ver: "0.1",
  event_id: "test-event-id",
  ts: "2026-05-16T10:00:00Z",
  stream_id: "test-stream",
  session_id: "test-session",
  trace_id: "test-trace",
  type: "bubble.update",
  source: "test",
  payload: {
    character: "mimi",
    category: "raisehand",
    step: "handraise",
    text: "テスト",
  },
};

describe("server WebSocket (Phase 0.5-L)", () => {
  it("/ws へ接続できる (= 101 Switching Protocols)", async () => {
    const ws = new WSClient(wsUrl);
    await waitOpen(ws);
    expect(ws.readyState).toBe(WSClient.OPEN);
    ws.close();
  });

  it("非 /ws path への upgrade request は socket destroy される", async () => {
    // /sse path への WS upgrade attempt (= L-5 で削除済の旧 endpoint)
    const ws = new WSClient(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/sse`);
    await new Promise<void>((resolve) => {
      ws.once("error", () => resolve());
      ws.once("close", () => resolve());
      // 1 秒以内に error or close が発生するはず
      setTimeout(resolve, 1000);
    });
    expect(ws.readyState).not.toBe(WSClient.OPEN);
  });

  it("broadcast 関数で接続済みクライアント全員に送信される", async () => {
    const ws1 = new WSClient(wsUrl);
    const ws2 = new WSClient(wsUrl);
    await Promise.all([waitOpen(ws1), waitOpen(ws2)]);

    const received1: string[] = [];
    const received2: string[] = [];
    ws1.on("message", (m) => received1.push(m.toString()));
    ws2.on("message", (m) => received2.push(m.toString()));

    broadcast(testEnvelope);

    await waitForLength(received1, 1);
    await waitForLength(received2, 1);

    expect(JSON.parse(received1[0])).toMatchObject({
      type: "bubble.update",
      payload: { character: "mimi", category: "raisehand" },
    });
    expect(JSON.parse(received2[0])).toMatchObject({
      type: "bubble.update",
      payload: { character: "mimi", category: "raisehand" },
    });

    ws1.close();
    ws2.close();
  });

  it("message body は data: framing なしの素 JSON 文字列 (= SSE との差異)", async () => {
    const ws = new WSClient(wsUrl);
    await waitOpen(ws);
    const received: string[] = [];
    ws.on("message", (m) => received.push(m.toString()));

    broadcast(testEnvelope);
    await waitForLength(received, 1);

    // SSE のような `data: ` prefix や `\n\n` suffix はなく、純粋な JSON のみ
    expect(received[0]).not.toMatch(/^data: /);
    expect(received[0]).not.toMatch(/\n\n$/);
    expect(() => JSON.parse(received[0])).not.toThrow();

    ws.close();
  });

  it("close 後にクライアントは wsClients から削除されて broadcast を受信しない", async () => {
    const ws1 = new WSClient(wsUrl);
    const ws2 = new WSClient(wsUrl);
    await Promise.all([waitOpen(ws1), waitOpen(ws2)]);

    const received1: string[] = [];
    const received2: string[] = [];
    ws1.on("message", (m) => received1.push(m.toString()));
    ws2.on("message", (m) => received2.push(m.toString()));

    // ws1 を close、その close handler が wsClients から削除するまで少し待機
    ws1.close();
    await new Promise<void>((resolve) => ws1.once("close", () => resolve()));
    await new Promise((r) => setTimeout(r, 50));  // server 側の close handler 反映を待つ

    broadcast(testEnvelope);
    await waitForLength(received2, 1);

    // ws1 は close 済 → 受信なし、ws2 のみ受信
    expect(received1.length).toBe(0);
    expect(received2.length).toBe(1);

    ws2.close();
  });
});
