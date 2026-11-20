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
 * - 劣化の帯 (= hud.degraded): 接続直後の 1 通、変わったときだけ全員へ配る、回復 (count 0) で消える、
 *   180 秒の失効 (= performance.now を差し替えて進める)
 *
 * 実 Redis Consumer ループ + L2 publish の統合は範囲外 (= E2E 実走で確認)。
 * system.degraded が Redis の entry から hud.degraded になるまでの配線は server.wiring.test.ts が通す。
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

/** V2 が /ws へ配る hud.degraded (今続いている劣化の一覧)。 */
interface DegradedMessage {
  type: string;
  active: Array<Record<string, unknown>>;
}

/**
 * WebSocket client の open と、接続直後に V2 が必ず送る hud.degraded (今の劣化の状態) の受信を待つ helper。
 *
 * WHY: この 1 通を待たずに message を数え始めると、broadcast より前に届いたこの 1 通が混ざり、
 *      「最初の message が自分の broadcast」という前提の確認が、届く順次第で崩れる。
 *      message が届くのは open の後なので、open の完了も確かめたことになる。
 *
 * @returns 接続直後に届いた hud.degraded
 */
function waitOpen(ws: WSClient): Promise<DegradedMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("接続直後の hud.degraded が届かない")), 2000);
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    ws.once("message", (data) => {
      clearTimeout(timer);
      resolve(JSON.parse(data.toString()) as DegradedMessage);
    });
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

describe("劣化の帯 (hud.degraded)", () => {
  let mod: typeof import("../server.js");
  let hudUrl = "";
  // テストが途中で失敗しても server.close が待ち続けないよう、開いた接続は afterEach で必ず閉じる。
  const opened: WSClient[] = [];
  // 失効の確認で時計を差し替えるときの、基準の時刻 (ミリ秒)。
  const T0 = 1_000_000;

  // WHY: 劣化の状態は module の変数なので、テストごとに module を読み直して、空から始める。
  beforeEach(async () => {
    vi.stubEnv("REDIS_URL", "");
    vi.resetModules();
    mod = await import("../server.js");
    await new Promise<void>((resolve) => {
      mod.server.listen(0, "127.0.0.1", resolve);
    });
    hudUrl = `ws://127.0.0.1:${(mod.server.address() as AddressInfo).port}/ws`;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    opened.splice(0).forEach((ws) => ws.terminate());
    await new Promise<void>((resolve, reject) => {
      mod.server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  /**
   * /ws へつなぎ、接続直後の 1 通を受けてから、以降の message を messages へ集める。
   *
   * @returns つないだクライアントと、接続直後の 1 通と、その後に届いた message の配列
   */
  async function connectHud(): Promise<{ ws: WSClient; snapshot: DegradedMessage; messages: DegradedMessage[] }> {
    const ws = new WSClient(hudUrl);
    opened.push(ws);
    const snapshot = await waitOpen(ws);
    const messages: DegradedMessage[] = [];
    ws.on("message", (data) => messages.push(JSON.parse(data.toString()) as DegradedMessage));
    return { ws, snapshot, messages };
  }

  /** 何も届かないことを確かめるための、短い待ち。 */
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 80));

  /** performance.now を固定して、時計を進められるようにする。 */
  function freezeClock(): { at: (ms: number) => void } {
    const now = vi.spyOn(performance, "now").mockReturnValue(T0);
    return { at: (ms) => void now.mockReturnValue(T0 + ms) };
  }

  const item = (kind: string, count: number, model: string | null = null, status: number | null = null) =>
    ({ kind, count, model, status }) as import("../events.js").DegradedItem;

  describe("接続直後の 1 通", () => {
    it("今続いている劣化がなければ、空の active を 1 通だけ送る", async () => {
      const { snapshot, messages } = await connectHud();
      expect(snapshot).toEqual({ type: "hud.degraded", active: [] });
      await settle();
      expect(messages).toEqual([]);
    });

    it("劣化が続いていれば、今の状態を kind の順に並べて送る (ページを再読込しても帯が戻る)", async () => {
      // 届いた順と、kind の並びを逆にして、並びが到着順でないことも確かめる。
      mod.applyDegraded(item("obs_disconnected", 12));
      mod.applyDegraded(item("router_none", 3, "claude-haiku-4-5", 429));

      const { snapshot } = await connectHud();

      expect(snapshot).toEqual({
        type: "hud.degraded",
        active: [
          { kind: "router_none", count: 3, model: "claude-haiku-4-5", status: 429 },
          { kind: "obs_disconnected", count: 12, model: null, status: null },
        ],
      });
    });

    it("つなぎ直した相手にも、その時点の状態が届く", async () => {
      const first = await connectHud();
      mod.applyDegraded(item("tts_error", 1));
      await waitForLength(first.messages, 1);
      first.ws.close();
      await new Promise<void>((resolve) => first.ws.once("close", () => resolve()));

      const second = await connectHud();

      expect(second.snapshot.active).toEqual([{ kind: "tts_error", count: 1, model: null, status: null }]);
    });

    it("回復した後につないだ相手には、空が届く (V2 を再起動したあとの再接続も、前の帯を残さない)", async () => {
      mod.applyDegraded(item("tts_error", 1));
      mod.applyDegraded(item("tts_error", 0));

      const { snapshot } = await connectHud();

      expect(snapshot.active).toEqual([]);
    });
  });

  describe("全員へ配る", () => {
    it("状態が変わるたびに、つながっている全員へ active の全体を配る", async () => {
      const a = await connectHud();
      const b = await connectHud();

      mod.applyDegraded(item("router_none", 1, "claude-haiku-4-5", 429));
      mod.applyDegraded(item("router_none", 2, "claude-haiku-4-5", 429));
      mod.applyDegraded(item("tts_error", 1));
      await waitForLength(a.messages, 3);
      await waitForLength(b.messages, 3);

      const expected = [
        [{ kind: "router_none", count: 1, model: "claude-haiku-4-5", status: 429 }],
        [{ kind: "router_none", count: 2, model: "claude-haiku-4-5", status: 429 }],
        [
          { kind: "router_none", count: 2, model: "claude-haiku-4-5", status: 429 },
          { kind: "tts_error", count: 1, model: null, status: null },
        ],
      ];
      for (const client of [a, b]) {
        expect(client.messages.map((m) => m.type)).toEqual(["hud.degraded", "hud.degraded", "hud.degraded"]);
        expect(client.messages.map((m) => m.active)).toEqual(expected);
      }
    });

    // L2 は続いている間、同じ内容を 60 秒ごとに送り直す。そのたびに全員の帯を描き直させない。
    it("同じ内容を送り直されても、配り直さない", async () => {
      const { messages } = await connectHud();

      mod.applyDegraded(item("refusal", 2, "gpt-5.4-mini"));
      mod.applyDegraded(item("refusal", 2, "gpt-5.4-mini"));
      mod.applyDegraded(item("refusal", 2, "gpt-5.4-mini"));
      await waitForLength(messages, 1);
      await settle();

      expect(messages).toHaveLength(1);
    });

    it("count 0 (回復) で、その kind だけが消えて、全員へ配る", async () => {
      const { messages } = await connectHud();
      mod.applyDegraded(item("router_none", 2));
      mod.applyDegraded(item("tts_error", 1));

      mod.applyDegraded(item("router_none", 0));
      mod.applyDegraded(item("tts_error", 0));
      await waitForLength(messages, 4);

      expect(messages.map((m) => m.active.map((i) => i.kind))).toEqual([
        ["router_none"],
        ["router_none", "tts_error"],
        ["tts_error"],
        [],
      ]);
    });

    it("続いていない kind の回復 (count 0) は、何も配らない", async () => {
      const { messages } = await connectHud();

      mod.applyDegraded(item("publish_fail", 0));
      await settle();

      expect(messages).toEqual([]);
    });

    it("/ws へ出るのは契約の 4 項目だけで、Event Envelope の項目を持たない", async () => {
      const { messages } = await connectHud();

      mod.applyDegraded(item("agent_fallback", 1, "gpt-5.4", 503));
      await waitForLength(messages, 1);

      const [message] = messages;
      expect(Object.keys(message).sort()).toEqual(["active", "type"]);
      expect(Object.keys(message.active[0]).sort()).toEqual(["count", "kind", "model", "status"]);
    });
  });

  // L2 が止まったり、回復の 0 を送れなかったりしても、赤い帯が残り続けないための失効。
  describe("180 秒の失効", () => {
    it("180 秒更新がなければ消えて、全員へ空を配る。ちょうど 180 秒はまだ残る", async () => {
      const clock = freezeClock();
      const { messages } = await connectHud();
      mod.applyDegraded(item("router_none", 2));
      await waitForLength(messages, 1);

      clock.at(180_000);
      mod.sweepDegraded();
      await settle();
      expect(messages).toHaveLength(1);
      expect(mod.activeDegraded().map((i) => i.kind)).toEqual(["router_none"]);

      clock.at(180_001);
      mod.sweepDegraded();
      await waitForLength(messages, 2);
      expect(messages[1]).toEqual({ type: "hud.degraded", active: [] });
      expect(mod.activeDegraded()).toEqual([]);
    });

    it("同じ内容でも、送り直されるたびに失効の時刻が延びる", async () => {
      const clock = freezeClock();
      const { messages } = await connectHud();
      mod.applyDegraded(item("router_none", 2));
      await waitForLength(messages, 1);

      // 100 秒後の送り直し (内容は同じなので配り直さない) で、失効は 100 秒の時点から数え直す。
      clock.at(100_000);
      mod.applyDegraded(item("router_none", 2));
      clock.at(279_999);
      mod.sweepDegraded();
      await settle();
      expect(messages).toHaveLength(1);

      clock.at(280_001);
      mod.sweepDegraded();
      await waitForLength(messages, 2);
      expect(messages[1].active).toEqual([]);
    });

    it("kind ごとに別々に失効する", async () => {
      const clock = freezeClock();
      const { messages } = await connectHud();
      mod.applyDegraded(item("router_none", 1));
      clock.at(100_000);
      mod.applyDegraded(item("tts_error", 1));
      await waitForLength(messages, 2);

      clock.at(180_001);
      mod.sweepDegraded();
      await waitForLength(messages, 3);
      expect(messages[2].active.map((i) => i.kind)).toEqual(["tts_error"]);

      clock.at(280_001);
      mod.sweepDegraded();
      await waitForLength(messages, 4);
      expect(messages[3].active).toEqual([]);
    });

    it("失効した後に同じ kind が戻ってくれば、また出る", async () => {
      const clock = freezeClock();
      const { messages } = await connectHud();
      mod.applyDegraded(item("obs_disconnected", 5));
      clock.at(180_001);
      mod.sweepDegraded();

      mod.applyDegraded(item("obs_disconnected", 1));
      await waitForLength(messages, 3);

      expect(messages.map((m) => m.active.map((i) => `${i.kind}:${i.count}`))).toEqual([
        ["obs_disconnected:5"],
        [],
        ["obs_disconnected:1"],
      ]);
    });

    // 失効の確認 (5 秒ごと) の前でも、期限を過ぎた状態を新しい相手へ見せない。
    it("失効の確認が走る前でも、つないだ相手には失効した kind を送らない", async () => {
      const clock = freezeClock();
      mod.applyDegraded(item("router_none", 2));
      mod.applyDegraded(item("tts_error", 1));
      clock.at(100_000);
      mod.applyDegraded(item("tts_error", 1));

      clock.at(181_000);
      const { snapshot } = await connectHud();

      expect(snapshot.active.map((i) => i.kind)).toEqual(["tts_error"]);
    });

    it("期限を過ぎた kind は、次の更新のときにも一覧へ残さない", async () => {
      const clock = freezeClock();
      const { messages } = await connectHud();
      mod.applyDegraded(item("router_none", 2));
      await waitForLength(messages, 1);

      clock.at(181_000);
      mod.applyDegraded(item("tts_error", 1));
      await waitForLength(messages, 2);

      expect(messages[1].active.map((i) => i.kind)).toEqual(["tts_error"]);
    });
  });
});
