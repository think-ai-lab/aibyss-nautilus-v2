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
 * - 生存確認 (= pong を返さない相手を 2 周期で切る。sweepWsClients を直接呼ぶので時間に頼らない)
 *
 * 実 Redis Consumer ループ + L2 publish の統合は範囲外 (= E2E 実走で確認)。
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { connect, type AddressInfo, type Socket } from "node:net";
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

describe("WebSocket の生存確認 (sweepWsClients)", () => {
  let mod: typeof import("../server.js");
  let port = 0;
  // テストが途中で失敗しても server.close が待ち続けないよう、開いた接続は afterEach で必ず閉じる。
  const closeConnections: Array<() => void> = [];

  // WHY: 前のテストの接続が数に混ざらないよう、module を読み直して接続の一覧を空から始める。
  beforeEach(async () => {
    vi.stubEnv("REDIS_URL", "");
    vi.resetModules();
    mod = await import("../server.js");
    await new Promise<void>((resolve) => {
      mod.server.listen(0, "127.0.0.1", resolve);
    });
    port = (mod.server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    closeConnections.splice(0).forEach((close) => close());
    await new Promise<void>((resolve, reject) => {
      mod.server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  /** /health の本文から ws_clients だけを取り出す。 */
  async function fetchWsClients(): Promise<unknown> {
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    return ((await res.json()) as { ws_clients: unknown }).ws_clients;
  }

  /**
   * ハンドシェイクだけして、その後は何も返さない生ソケットで /ws へ繋ぐ。
   *
   * WHY: ws のクライアントは ping へ自動で pong を返すので、FIN を送らずに消えた相手
   *      (スリープした PC など) を再現できない。
   *
   * @returns 繋いだソケット
   */
  async function connectSilentSocket(): Promise<Socket> {
    const socket = connect(port, "127.0.0.1");
    socket.on("error", () => {});
    closeConnections.push(() => socket.destroy());
    socket.write(
      `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
    await once(socket, "data");
    return socket;
  }

  /**
   * ping と terminate の呼び出しを記録する偽のクライアントを接続処理へ渡す。
   *
   * @param remoteAddress 接続元のアドレス
   * @param readyState クライアントの状態 (既定は OPEN)
   * @returns 偽のクライアント
   */
  function connectFakeClient(remoteAddress: string, readyState: number = WSClient.OPEN) {
    const ws = Object.assign(new EventEmitter(), { readyState, ping: vi.fn(), terminate: vi.fn() });
    mod.wss.emit("connection", ws, { socket: { remoteAddress } });
    return ws;
  }

  it("生ソケットの無応答は 2 周期で切られ、pong を返す ws クライアントは残る", async () => {
    const serverSide: WSClient[] = [];
    mod.wss.on("connection", (ws) => serverSide.push(ws));
    const alive = new WSClient(`ws://127.0.0.1:${port}/ws`);
    closeConnections.push(() => alive.terminate());
    await waitOpen(alive);
    const silent = await connectSilentSocket();
    expect(await fetchWsClients()).toEqual({ total: 2, loopback: 2, lan: 0 });

    // 1 周期目は ping を送るだけで、まだ誰も消えない。pong の到着はイベントで待つ。
    const firstPong = once(serverSide[0], "pong");
    mod.sweepWsClients();
    await firstPong;
    expect(await fetchWsClients()).toEqual({ total: 2, loopback: 2, lan: 0 });

    // 2 周期目で、答えなかった相手だけが一覧から消え、接続も実際に切られる。
    const silentClosed = once(silent, "close");
    const secondPong = once(serverSide[0], "pong");
    mod.sweepWsClients();
    expect(await fetchWsClients()).toEqual({ total: 1, loopback: 1, lan: 0 });
    await Promise.all([silentClosed, secondPong]);

    // 答え続ける相手は、次の周期でも残る。
    mod.sweepWsClients();
    expect(await fetchWsClients()).toEqual({ total: 1, loopback: 1, lan: 0 });
    expect(alive.readyState).toBe(WSClient.OPEN);
  });

  it("LAN の相手が答えなければ lan の数から消える", async () => {
    const client = connectFakeClient("192.0.2.10");

    mod.sweepWsClients();
    expect(client.ping).toHaveBeenCalledTimes(1);
    expect(client.terminate).not.toHaveBeenCalled();
    expect(await fetchWsClients()).toEqual({ total: 1, loopback: 0, lan: 1 });

    mod.sweepWsClients();
    expect(client.ping).toHaveBeenCalledTimes(1);
    expect(client.terminate).toHaveBeenCalledTimes(1);
    expect(await fetchWsClients()).toEqual({ total: 0, loopback: 0, lan: 0 });
  });

  it("毎周期 pong を返せば切られない", () => {
    const client = connectFakeClient("192.0.2.10");
    for (let cycle = 0; cycle < 3; cycle += 1) {
      mod.sweepWsClients();
      client.emit("pong");
    }
    expect(client.ping).toHaveBeenCalledTimes(3);
    expect(client.terminate).not.toHaveBeenCalled();
  });

  it.each([WSClient.CONNECTING, WSClient.CLOSING, WSClient.CLOSED])(
    "OPEN でない相手 (readyState %i) には ping も terminate もしない",
    (readyState) => {
      const client = connectFakeClient("192.0.2.10", readyState);
      mod.sweepWsClients();
      mod.sweepWsClients();
      expect(client.ping).not.toHaveBeenCalled();
      expect(client.terminate).not.toHaveBeenCalled();
    },
  );

  // タイマーの中の例外はプロセスごと落とすので、1 つの接続の不調を HUD 全体へ広げない。
  it("ping が例外を投げても残りの相手へ送り、投げた相手は次の周期で切る", () => {
    const broken = connectFakeClient("192.0.2.10");
    broken.ping.mockImplementation(() => {
      throw new Error("socket is gone");
    });
    const healthy = connectFakeClient("192.0.2.11");

    expect(() => mod.sweepWsClients()).not.toThrow();
    expect(healthy.ping).toHaveBeenCalledTimes(1);

    healthy.emit("pong");
    mod.sweepWsClients();
    expect(broken.terminate).toHaveBeenCalledTimes(1);
    expect(healthy.terminate).not.toHaveBeenCalled();
  });
});
