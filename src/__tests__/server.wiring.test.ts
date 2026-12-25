/**
 * server.wiring.test.ts — Redis の接続から /health までの配線の検証
 *
 * redis だけを偽物にして、createClient → startRedis → Consumer ループ → route を通す。
 * evaluateHealth の表のテストだけでは、main() の配線や route の isReady の読み取りを壊しても
 * 赤くならないので、ここで見張る。実 Redis と実ポート 3200 には繋がない。
 *
 * 検証範囲:
 * - 接続を待つ間は 503、sub と pub の両方が ready で 200
 * - sub / pub の isReady が 1 つでも落ちると 503
 * - xReadGroup の鮮度 (= 10 秒を超えると stale、null の戻りでも回復する)
 * - Consumer ループは Redis の失敗で exit せず、待ってから読み直す。想定外の例外では止まって 503 + stopped (exit しない)
 * - system.degraded の配線 (= Redis の entry → 検査 → 帯の状態 → /ws の相手への hud.degraded。ack、古い event、契約の外の payload)
 * - main() の配線 (= 待ち受けアドレス、生存確認と劣化の失効のタイマー、Redis の開始)
 * - V2_HUD_PORT の配線 (= 定数 PORT が resolveHudPort の結果になる)
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { WebSocket as WSClient } from "ws";

const fake = await vi.hoisted(async () => {
  const { EventEmitter } = await import("node:events");

  /** xReadGroup の呼び出し 1 回分。テストが戻り値を決める (null は新着なし、配列は XREADGROUP の戻り)。 */
  interface PendingRead {
    resolve: (value: unknown) => void;
    reject: (err: Error) => void;
  }

  const state = {
    /** connect() はこれが解決するまで待つ。接続待ちを作るためにテストが差し替える。 */
    connectGate: Promise.resolve() as Promise<unknown>,
    /** 作られた順の偽クライアント。startRedis は sub → pub の順に作る。 */
    clients: [] as FakeRedisClient[],
    /** 返っていない xReadGroup。 */
    pendingReads: [] as PendingRead[],
    /** null 以外なら、xAdd (字幕の publish) はこの例外で失敗する。 */
    publishError: null as Error | null,
    /** xAck された ID。 */
    acks: [] as string[],
    /** 成功した xAdd (字幕の publish) の引数。system.degraded が字幕を作らないことを確かめるのに使う。 */
    published: [] as unknown[][],
  };

  /**
   * 偽の Redis クライアント。実物と同じく、リスナのない "error" は例外になり (EventEmitter)、
   * isOpen は接続を始めると true のまま、isReady だけが接続の状態で動く。
   */
  class FakeRedisClient extends EventEmitter {
    isOpen = false;
    isReady = false;

    constructor(readonly url: string) {
      super();
    }

    async connect(): Promise<void> {
      this.isOpen = true;
      await state.connectGate;
      this.isReady = true;
    }

    async xGroupCreate(): Promise<string> {
      return "OK";
    }

    /** 引き取る未 ack はない。 */
    async xAutoClaim(): Promise<{ nextId: string; messages: [] }> {
      return { nextId: "0-0", messages: [] };
    }

    xReadGroup(): Promise<unknown> {
      return new Promise((resolve, reject) => {
        state.pendingReads.push({ resolve, reject });
      });
    }

    async xAdd(...args: unknown[]): Promise<string> {
      if (state.publishError) throw state.publishError;
      state.published.push(args);
      return "1-0";
    }

    async xAck(_stream: string, _group: string, id: string): Promise<number> {
      state.acks.push(id);
      return 1;
    }
  }

  return { state, FakeRedisClient };
});

vi.mock("redis", () => ({
  createClient: (options: { url: string }) => {
    const client = new fake.FakeRedisClient(options.url);
    fake.state.clients.push(client);
    return client;
  },
}));

type ServerModule = typeof import("../server.js");

const TEST_STREAM = "aibyss:events-test";
const NO_WS_CLIENTS = { total: 0, loopback: 0, lan: 0 };

// 偽物なので接続はしないが、万一 mock が外れても本物の Redis へ届かないよう閉じたポートを指す。
const CLOSED_REDIS_URL = "redis://127.0.0.1:1";

const started: ServerModule["server"][] = [];

/**
 * 環境を指定して server.ts を読み直す。
 *
 * WHY: server.ts は環境変数を import 時に定数へ読むので、値ごとに module を作り直す。
 *
 * @param redisUrl この module に読ませる REDIS_URL
 * @returns 読み直した module
 */
async function importServer(redisUrl: string): Promise<ServerModule> {
  vi.stubEnv("REDIS_URL", redisUrl);
  vi.stubEnv("REDIS_STREAM_KEY", TEST_STREAM);
  vi.resetModules();
  fake.state.clients.length = 0;
  fake.state.pendingReads.length = 0;
  fake.state.connectGate = Promise.resolve();
  fake.state.publishError = null;
  fake.state.acks.length = 0;
  fake.state.published.length = 0;
  const mod = await import("../server.js");
  started.push(mod.server);
  return mod;
}

/**
 * server.ts を読み直して ephemeral port で待ち受ける。
 *
 * @returns 読み直した module と、/health の読み取り関数
 */
async function startServer(): Promise<{ mod: ServerModule; readHealth: () => Promise<HealthResponse> }> {
  const mod = await importServer(CLOSED_REDIS_URL);
  await new Promise<void>((resolve) => {
    mod.server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = mod.server.address() as AddressInfo;
  return { mod, readHealth: () => fetchHealth(port) };
}

interface HealthResponse {
  status: number;
  body: Record<string, unknown>;
}

/** /health の HTTP ステータスと本文を読む。 */
async function fetchHealth(port: number): Promise<HealthResponse> {
  const res = await fetch(`http://127.0.0.1:${port}/health`);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** 接続の待ちを作り、それを解く関数を返す。 */
function holdConnect(): () => void {
  let open = (): void => {};
  fake.state.connectGate = new Promise<void>((resolve) => {
    open = resolve;
  });
  return open;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(
    started.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          // 待ち受けていない server の ERR_SERVER_NOT_RUNNING は、後始末としては捨ててよい。
          s.close(() => resolve());
        }),
    ),
  );
});

describe("/health の配線 (redis だけ偽物)", () => {
  it("接続を待つ間は 503、両方 ready で 200 + ok", async () => {
    const { mod, readHealth } = await startServer();
    const openConnect = holdConnect();
    vi.spyOn(console, "log").mockImplementation(() => {});

    const starting = mod.startRedis();
    expect(await readHealth()).toEqual({
      status: 503,
      body: {
        status: "degraded",
        stream: TEST_STREAM,
        redis: { sub: false, pub: false },
        consumer: "stopped",
        ws_clients: NO_WS_CLIENTS,
      },
    });

    // connect() が戻る前から route がクライアントの状態を読めている。
    fake.state.clients[0].isReady = true;
    expect(await readHealth()).toMatchObject({
      status: 503,
      body: { redis: { sub: true, pub: false }, consumer: "stopped" },
    });

    openConnect();
    await starting;
    expect(await readHealth()).toEqual({
      status: 200,
      body: { status: "ok", stream: TEST_STREAM, ws_clients: NO_WS_CLIENTS },
    });
  });

  // 再接続中は isOpen が true のまま isReady だけが落ちるので、isOpen を見ていると赤くならない。
  it.each([
    ["sub", 0, { sub: false, pub: true }],
    ["pub", 1, { sub: true, pub: false }],
  ] as const)("%s の isReady が落ちると 503、戻ると 200", async (_name, index, redisFlags) => {
    const { mod, readHealth } = await startServer();
    vi.spyOn(console, "log").mockImplementation(() => {});
    await mod.startRedis();
    expect((await readHealth()).status).toBe(200);

    fake.state.clients[index].isReady = false;
    expect(await readHealth()).toEqual({
      status: 503,
      body: {
        status: "degraded",
        stream: TEST_STREAM,
        redis: redisFlags,
        consumer: "running",
        ws_clients: NO_WS_CLIENTS,
      },
    });

    fake.state.clients[index].isReady = true;
    expect((await readHealth()).status).toBe(200);
  });

  it("xReadGroup が 10 秒を超えて返らなければ 503 + stale、null でも返れば 200 に戻る", async () => {
    const { mod, readHealth } = await startServer();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const now = vi.spyOn(performance, "now").mockReturnValue(1_000);

    await mod.startRedis();
    await vi.waitFor(() => expect(fake.state.pendingReads).toHaveLength(1));
    expect((await readHealth()).status).toBe(200);

    now.mockReturnValue(1_000 + 10_000);
    expect((await readHealth()).status).toBe(200);

    now.mockReturnValue(1_000 + 10_001);
    expect(await readHealth()).toEqual({
      status: 503,
      body: {
        status: "degraded",
        stream: TEST_STREAM,
        redis: { sub: true, pub: true },
        consumer: "stale",
        ws_clients: NO_WS_CLIENTS,
      },
    });

    // BLOCK の時間切れ (null) も Redis と話せている証拠なので、回復として扱う。
    fake.state.pendingReads.shift()?.resolve(null);
    await vi.waitFor(() => expect(fake.state.pendingReads).toHaveLength(1));
    expect((await readHealth()).status).toBe(200);
  });

  it("Redis の失敗 (読み取りの reject) では exit せず、待ってから読み直す", async () => {
    // WHY: プロセスごと落とすと、Redis が戻っても誰も V2 を起こし直さない (P2 の手動確認で実際に落ちていた)。
    const { mod, readHealth } = await startServer();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

    await mod.startRedis();
    await vi.waitFor(() => expect(fake.state.pendingReads).toHaveLength(1));
    fake.state.pendingReads.shift()?.reject(new Error("connection lost"));

    // 待ち (1 秒) の後に、group の作成からやり直して読み取りを出し直す
    await vi.waitFor(() => expect(fake.state.pendingReads).toHaveLength(1), { timeout: 3_000 });
    expect(exit).not.toHaveBeenCalled();
    expect(errorLog).toHaveBeenCalled();
    expect(await readHealth()).toMatchObject({ status: 200 });
  });

  it("publish だけが失敗し続けると、PEL を読めていても 10 秒で 503 + stale になり、片付けば 200 に戻る", async () => {
    // WHY: PEL を読めただけで鮮度を記録すると、XADD だけが拒まれる (Redis のメモリ不足など) とき、字幕を 1 件も
    //      出せないまま 200 のままになる (査読で見つかった)。片付けた (ack した) ときにだけ記録する。
    const { mod, readHealth } = await startServer();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
    fake.state.publishError = new Error("OOM command not allowed when used memory > 'maxmemory'.");
    // ts は今にする (60 秒より古い event は字幕を作らずに ack だけで片付くので、この経路を通らない)
    const ttsDone = {
      ver: "0.1",
      event_id: "11111111-1111-4111-8111-111111111111",
      ts: new Date().toISOString(),
      stream_id: "stream-wiring",
      session_id: "session-wiring",
      trace_id: "trace-wiring",
      type: "tts.done",
      source: "lab-lounge",
      payload: { text: "字幕のテスト", duration_ms: 1000 },
    };
    const pel = [{ name: TEST_STREAM, messages: [{ id: "7-0", message: { event: JSON.stringify(ttsDone) } }] }];

    await mod.startRedis();
    // 1 周目: PEL の先頭の tts.done から字幕を作り、publish に失敗する
    await vi.waitFor(() => expect(fake.state.pendingReads).toHaveLength(1));
    fake.state.pendingReads.shift()?.resolve(pel);
    // 1 秒待ってやり直す。2 周目は、時計を 10 秒進めてから同じ先頭を返す (PEL は読めている)
    await vi.waitFor(() => expect(fake.state.pendingReads).toHaveLength(1), { timeout: 3_000 });
    now.mockReturnValue(1_000 + 10_001);
    fake.state.pendingReads.shift()?.resolve(pel);
    await vi.waitFor(() => expect(fake.state.pendingReads).toHaveLength(1), { timeout: 3_000 });

    expect(await readHealth()).toMatchObject({
      status: 503,
      body: { redis: { sub: true, pub: true }, consumer: "stale" },
    });
    expect(fake.state.acks).toEqual([]);

    // publish が戻れば、片付けた時点で鮮度が戻る
    fake.state.publishError = null;
    fake.state.pendingReads.shift()?.resolve(pel);
    await vi.waitFor(() => expect(fake.state.acks).toEqual(["7-0"]));
    expect((await readHealth()).status).toBe(200);
  });

  it("想定外の例外では Consumer ループが止まり、503 + stopped になる (exit はしない)", async () => {
    // WHY: 何でもやり直すと、コードの不具合で毎回落ちていても読み取りの鮮度は保たれ、ok のまま止まって見える。
    const { mod, readHealth } = await startServer();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

    await mod.startRedis();
    await vi.waitFor(() => expect(fake.state.pendingReads).toHaveLength(1));
    // XREADGROUP の戻りとして読めない値 (Redis の失敗ではない、想定外の形)
    fake.state.pendingReads.shift()?.resolve(42 as never);

    await vi.waitFor(async () => expect(await readHealth()).toMatchObject({ status: 503, body: { consumer: "stopped" } }));
    expect(exit).not.toHaveBeenCalled();
    expect(errorLog).toHaveBeenCalled();
  });

  it("接続完了のログに認証の部分を出さず、接続には元の URL を使う", async () => {
    const url = "redis://user:MARKER@127.0.0.1:1";
    const mod = await importServer(url);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await mod.startRedis();

    const printed = log.mock.calls.flat().join(" ");
    expect(printed).toContain("Redis 接続完了");
    expect(printed).toContain("redis://127.0.0.1:1");
    expect(printed).not.toContain("MARKER");
    expect(fake.state.clients.map((c) => c.url)).toEqual([url, url]);
  });

  // 実物の createClient はホストのない URL も受け付けるので、起動の検査で止めない。
  it.each([["redis:///2"], ["redis://"]])("ホストを省いた %s でも接続を始める", async (url) => {
    const mod = await importServer(url);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await mod.startRedis();

    expect(fake.state.clients.map((c) => c.url)).toEqual([url, url]);
    expect(log.mock.calls.flat().join(" ")).toContain("Redis 接続完了: redis://");
  });

  // リスナがないと EventEmitter が例外を投げ、Redis の一時的な切断でプロセスごと落ちる。
  it.each([
    ["sub", 0],
    ["pub", 1],
  ] as const)("%s の error イベントでプロセスを落とさない", async (_name, index) => {
    const { mod } = await startServer();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    await mod.startRedis();

    expect(() => fake.state.clients[index].emit("error", new Error("reconnecting"))).not.toThrow();
    expect(errorLog).toHaveBeenCalled();
  });
});

describe("system.degraded の配線 (redis だけ偽物)", () => {
  // 失効の確認で時計を差し替えるときの、基準の時刻 (ミリ秒)。
  const T0 = 1_000_000;
  const sockets: WSClient[] = [];
  let nextEntry = 1;
  let nextEvent = 1;

  afterEach(() => {
    sockets.splice(0).forEach((ws) => ws.terminate());
  });

  /**
   * system.degraded の event を作る。
   *
   * @param payload event.payload
   * @param ageMs ts を、今からこのミリ秒だけ前にする (60 秒より古いものは、ack だけで片付く)
   */
  function degradedEvent(payload: unknown, ageMs = 0): Record<string, unknown> {
    const id = String(nextEvent++).padStart(12, "0");
    return {
      ver: "0.1",
      event_id: `00000000-0000-4000-8000-${id}`,
      ts: new Date(Date.now() - ageMs).toISOString(),
      stream_id: "stream-wiring",
      session_id: "session-wiring",
      trace_id: "trace-wiring",
      type: "system.degraded",
      source: "lab-lounge",
      payload,
    };
  }

  /**
   * 偽の XREADGROUP の次の読み取りへ、この event 群を返す (1 回の読み取りの戻りとして)。
   *
   * @returns Redis の entry ID。ack された ID と突き合わせるために返す
   */
  async function feed(events: Array<Record<string, unknown>>): Promise<string[]> {
    await vi.waitFor(() => expect(fake.state.pendingReads).toHaveLength(1));
    const messages = events.map((event) => ({ id: `${nextEntry++}-0`, message: { event: JSON.stringify(event) } }));
    fake.state.pendingReads.shift()?.resolve([{ name: TEST_STREAM, messages }]);
    return messages.map((m) => m.id);
  }

  /**
   * V2 を偽の redis で起動し、/ws へつないで、接続直後の 1 通 (今の状態) を受けるまで待つ。
   *
   * @returns 読み直した module と、受信した message の配列 (先頭は接続直後の 1 通)、ログの記録、時計
   */
  async function startHud() {
    const { mod } = await startServer();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const now = vi.spyOn(performance, "now").mockReturnValue(T0);
    await mod.startRedis();

    const { port } = mod.server.address() as AddressInfo;
    const ws = new WSClient(`ws://127.0.0.1:${port}/ws`);
    sockets.push(ws);
    const messages: Array<Record<string, unknown>> = [];
    ws.on("message", (data) => messages.push(JSON.parse(data.toString()) as Record<string, unknown>));
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    return { mod, messages, warn, error, now };
  }

  it("Redis の system.degraded が /ws の相手へ hud.degraded として届き、ack される。字幕は作らず publish もしない", async () => {
    const { messages } = await startHud();
    expect(messages[0]).toEqual({ type: "hud.degraded", active: [] });

    const ids = await feed([degradedEvent({ kind: "router_none", count: 3, model: "claude-haiku-4-5", status: 429 })]);

    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(messages[1]).toEqual({
      type: "hud.degraded",
      active: [{ kind: "router_none", count: 3, model: "claude-haiku-4-5", status: 429 }],
    });
    await vi.waitFor(() => expect(fake.state.acks).toEqual(ids));
    // 字幕 (hud.caption) は作らない。Redis へ書き戻すものはない。
    expect(fake.state.published).toEqual([]);
  });

  it("count 0 の system.degraded (回復) で、その kind が /ws の相手の帯から消える", async () => {
    const { messages } = await startHud();

    await feed([degradedEvent({ kind: "tts_error", count: 2, model: null, status: null })]);
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    await feed([degradedEvent({ kind: "tts_error", count: 0, model: null, status: null })]);
    await vi.waitFor(() => expect(messages).toHaveLength(3));

    expect(messages.map((m) => m.active)).toEqual([
      [],
      [{ kind: "tts_error", count: 2, model: null, status: null }],
      [],
    ]);
  });

  it("声の不調の 3 種も、model (道や声のキー) を付けて届く", async () => {
    const { messages } = await startHud();

    await feed([
      degradedEvent({ kind: "voice_studio_missed", count: 1, model: "chisame", status: null }),
      degradedEvent({ kind: "voice_sender_down", count: 2, model: "voicevox", status: 500 }),
      degradedEvent({ kind: "voice_studio_down", count: 1, model: "irodori_vd", status: null }),
    ]);
    await vi.waitFor(() => expect(messages).toHaveLength(4));

    expect(messages[3].active).toEqual([
      { kind: "voice_studio_down", count: 1, model: "irodori_vd", status: null },
      { kind: "voice_sender_down", count: 2, model: "voicevox", status: 500 },
      { kind: "voice_studio_missed", count: 1, model: "chisame", status: null },
    ]);
  });

  it("1 回の読み取りに複数の kind があれば、順に反映する", async () => {
    const { messages } = await startHud();

    await feed([
      degradedEvent({ kind: "obs_disconnected", count: 1, model: null, status: null }),
      degradedEvent({ kind: "filler_none", count: 2, model: "gemini-3.1-flash-lite", status: null }),
    ]);
    await vi.waitFor(() => expect(messages).toHaveLength(3));

    // 並びは到着順ではなく、kind の順 (filler_none が先)
    expect((messages[2].active as Array<{ kind: string }>).map((i) => i.kind)).toEqual(["filler_none", "obs_disconnected"]);
  });

  // 契約の外の値は、帯にも V2 の窓にも出さない。後ろの正しい event は、止まらずに処理する。
  it("契約の外の payload は捨てて ack し、帯に出さず、値をログへ出さない", async () => {
    const { messages, warn, error } = await startHud();
    const marker = "MARKER-secret-text";

    const ids = await feed([
      degradedEvent({ kind: "future_kind", count: 1, model: marker, status: null }),
      degradedEvent({ kind: "router_none", count: -1, model: null, status: null }),
      degradedEvent(marker),
      degradedEvent({ kind: "tts_error", count: 1, model: null, status: null }),
    ]);

    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(messages[1].active).toEqual([{ kind: "tts_error", count: 1, model: null, status: null }]);
    await vi.waitFor(() => expect(fake.state.acks).toEqual(ids));
    expect(warn).toHaveBeenCalledTimes(3);
    expect([...warn.mock.calls, ...error.mock.calls].flat().join(" ")).not.toContain(marker);
  });

  // V2 を再起動したとき、cg-v2 に残っていた古い知らせで、もう終わった劣化の帯を出さない (字幕の古い event と同じ決まり)。
  it("60 秒より古い system.degraded は ack だけにして、帯に出さない", async () => {
    const { messages } = await startHud();

    const ids = await feed([
      degradedEvent({ kind: "tts_error", count: 4, model: null, status: null }, 120_000),
      degradedEvent({ kind: "obs_disconnected", count: 1, model: null, status: null }),
    ]);

    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(messages[1].active).toEqual([{ kind: "obs_disconnected", count: 1, model: null, status: null }]);
    await vi.waitFor(() => expect(fake.state.acks).toEqual(ids));
  });

  it("180 秒更新が来なければ、/ws の相手の帯から消える (L2 が止まっても、赤い帯が残らない)", async () => {
    const { mod, messages, now } = await startHud();
    await feed([degradedEvent({ kind: "agent_fallback", count: 1, model: "gpt-5.4", status: 503 })]);
    await vi.waitFor(() => expect(messages).toHaveLength(2));

    now.mockReturnValue(T0 + 180_001);
    mod.sweepDegraded();

    await vi.waitFor(() => expect(messages).toHaveLength(3));
    expect(messages[2]).toEqual({ type: "hud.degraded", active: [] });
  });

  it("送り直された system.degraded で、失効の時刻が延びる", async () => {
    const { mod, messages, now } = await startHud();
    await feed([degradedEvent({ kind: "refusal", count: 2, model: "gpt-5.4", status: null })]);
    await vi.waitFor(() => expect(messages).toHaveLength(2));

    // 120 秒後に、同じ内容が送り直される (配り直しはしない)
    now.mockReturnValue(T0 + 120_000);
    const ids = await feed([degradedEvent({ kind: "refusal", count: 2, model: "gpt-5.4", status: null })]);
    await vi.waitFor(() => expect(fake.state.acks).toEqual([expect.any(String), ...ids]));

    // 最初の知らせから 180 秒を過ぎても、送り直しから数えて 180 秒以内なので残る
    now.mockReturnValue(T0 + 240_000);
    mod.sweepDegraded();
    expect(messages).toHaveLength(2);
    expect(mod.activeDegraded().map((i) => i.kind)).toEqual(["refusal"]);
  });
});

describe("main() の配線", () => {
  // main() が始めたタイマーを次のテストへ残さない。
  const startedTimers: NodeJS.Timeout[] = [];

  afterEach(() => {
    startedTimers.splice(0).forEach((timer) => clearInterval(timer));
  });

  /**
   * main() を走らせて server.ts を読み直す。
   *
   * WHY: vitest の中では VITEST の guard で main() が走らないので、それを外して配線を確かめる。
   *      V2_HUD_PORT=0 と 127.0.0.1 を指定して、実サービスの 3200 にも LAN にも触らない。
   *
   * @param redisUrl この module に読ませる REDIS_URL
   * @param hudHost この module に読ませる V2_HUD_HOST
   * @returns 読み直した module と、setInterval の呼び出しの記録
   */
  async function importWithMain(redisUrl: string, hudHost = "127.0.0.1") {
    vi.stubEnv("VITEST", "");
    vi.stubEnv("V2_HUD_PORT", "0");
    vi.stubEnv("V2_HUD_HOST", hudHost);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");

    const mod = await importServer(redisUrl);
    if (!mod.server.listening) await once(mod.server, "listening");

    startedTimers.push(...setIntervalSpy.mock.results.map((r) => r.value as NodeJS.Timeout));
    return { mod, setIntervalSpy };
  }

  it.each([[""], ["localhost"]])("V2_HUD_HOST=%j でも 127.0.0.1 で待ち受ける", async (host) => {
    const { mod } = await importWithMain("", host);
    expect((mod.server.address() as AddressInfo).address).toBe("127.0.0.1");
  });

  it("生存確認のタイマーを 15 秒で始め、プロセスの終了を止めない", async () => {
    const { mod, setIntervalSpy } = await importWithMain("");
    expect(setIntervalSpy).toHaveBeenCalledWith(mod.sweepWsClients, 15_000);
    const index = setIntervalSpy.mock.calls.findIndex(([fn]) => fn === mod.sweepWsClients);
    expect(startedTimers[index].hasRef()).toBe(false);
  });

  // 失効の確認が止まると、L2 が止まったあとも赤い帯が残り続ける。
  it("劣化の失効のタイマーを 5 秒で始め、プロセスの終了を止めない", async () => {
    const { mod, setIntervalSpy } = await importWithMain("");
    expect(setIntervalSpy).toHaveBeenCalledWith(mod.sweepDegraded, 5_000);
    const index = setIntervalSpy.mock.calls.findIndex(([fn]) => fn === mod.sweepDegraded);
    expect(startedTimers[index].hasRef()).toBe(false);
  });

  it("REDIS_URL があれば Redis を始めて /health が 200 になる", async () => {
    const { mod } = await importWithMain(CLOSED_REDIS_URL);
    await vi.waitFor(() => expect(fake.state.pendingReads).toHaveLength(1));
    const { port } = mod.server.address() as AddressInfo;
    expect((await fetchHealth(port)).status).toBe(200);
  });

  it("REDIS_URL が空なら Redis へ繋がず、/health は disabled", async () => {
    const { mod } = await importWithMain("");
    const { port } = mod.server.address() as AddressInfo;
    expect(fake.state.clients).toHaveLength(0);
    expect(await fetchHealth(port)).toMatchObject({ status: 200, body: { status: "disabled" } });
  });
});

describe("V2_HUD_PORT の配線", () => {
  // WHY: 空のポートで main() を走らせると実の 3200 へ bind する。VITEST の guard を立てたまま読み込み、
  //      待ち受けずに定数だけを見る。resolveHudPort の表のテストだけでは、PORT がこの関数を通らなくなっても赤くならない。
  it.each([
    ["", 3200],
    ["  ", 3200],
    ["13200", 13200],
  ])("V2_HUD_PORT=%j で読み込むと PORT は %j", async (raw, expected) => {
    vi.stubEnv("VITEST", "true");
    vi.stubEnv("V2_HUD_PORT", raw);

    const mod = await importServer("");

    expect(mod.server.listening).toBe(false);
    expect(mod.PORT).toBe(expected);
  });
});
