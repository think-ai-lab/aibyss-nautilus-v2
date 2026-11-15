/**
 * bus.integration.test.ts — Consumer ループを実の Redis (redis-test) へつなぎ、障害から戻れるかを確かめる
 *
 * aibyss-workspace の check-all が compose の redis-test (127.0.0.1:16379、tmpfs) を起動し、REDIS_TEST_URL を
 * 渡したときだけ流れる。REDIS_TEST_URL がなければ skip する (AIBYSS_REQUIRE_REDIS_TEST=1 なら失敗にする)。
 *
 * 単体で流すとき (aibyss-workspace で起動し、このリポで流す):
 *   docker compose --profile test up -d --wait redis-test
 *   $env:REDIS_TEST_URL = "redis://127.0.0.1:16379/0"; pnpm vitest run src/__tests__/bus.integration.test.ts
 *   docker compose --profile test rm -sf redis-test
 *
 * 宛先は 127.0.0.1:16379 のときだけ受け付ける。
 * WHY: テストは CLIENT KILL や XGROUP DESTROY を流す。本番の Redis (6379) へ向くと、配信中の consumer を切り、
 *      group を消してしまう。
 *
 * テストごとに別のストリームを使う (前の回や他のテストの残りを読まない)。
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import net from "node:net";
import type { RedisClientOptions } from "redis";
import { createBusClient, type RedisClient } from "../bus.js";
import { startConsumeLoop, type ConsumerOptions } from "../server.js";

type Client = RedisClient;

/** createBusClient へ渡す、url と commandOptions 以外の設定。 */
type ClientOptions = Omit<RedisClientOptions, "url" | "commandOptions">;

const REDIS_TEST_URL = process.env.REDIS_TEST_URL ?? "";
const REQUIRED = process.env.AIBYSS_REQUIRE_REDIS_TEST === "1";
const REDIS_TEST_PORT = "16379";

// 直った実装なら 1〜2 秒で満たす。待ちすぎない上限。
const WAIT = { timeout: 10_000, interval: 50 };

const describeIntegration = REDIS_TEST_URL || REQUIRED ? describe : describe.skip;

interface Running {
  sub: Client;
  pub: Client;
  abort: AbortController;
  loop: Promise<void>;
}

const running: Running[] = [];
const extraClients: Client[] = [];

/**
 * redis-test へつないだクライアントを作る。
 *
 * V2 本体と同じ設定 (createBusClient) で作る。再接続の間隔を変えたいときだけ options を渡す。
 */
async function newClient(options: ClientOptions = {}, url: string = REDIS_TEST_URL): Promise<Client> {
  const client = createBusClient(url, options);
  // WHY: リスナがないと、CLIENT KILL の後の再接続の error でテストのプロセスごと落ちる。
  client.on("error", () => {});
  await client.connect();
  return client;
}

/** クライアントを閉じる (deprecated の disconnect の代わり)。すでに閉じているときの例外は無視する。 */
function destroyQuietly(client: Client): void {
  try {
    client.destroy();
  } catch {
    // 閉じ済み
  }
}

/**
 * redis-test の前に置く TCP 中継。
 *
 * stop() で中継をやめると、つながっている接続は切れ、つなぎ直しは ECONNREFUSED になる (Redis が落ちたときと同じ)。
 * resume() で同じポートに戻す。
 * WHY: CLIENT KILL だけでは、node-redis が切れた直後に 1 回目をすぐつなぎ直すので、5 秒より長い切断にならない。
 *      maxclients で断る方法は、断りの返事がオフラインキューの命令の返事と取り違えられて、本物の障害と違う失敗になる。
 */
async function startRelay(targetPort: number): Promise<{ url: string; stop: () => Promise<void>; resume: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const makeServer = (): net.Server =>
    net.createServer((client) => {
      const upstream = net.connect(targetPort, "127.0.0.1");
      sockets.add(client);
      sockets.add(upstream);
      const close = (): void => {
        client.destroy();
        upstream.destroy();
        sockets.delete(client);
        sockets.delete(upstream);
      };
      client.on("error", close).on("close", close);
      upstream.on("error", close).on("close", close);
      client.pipe(upstream);
      upstream.pipe(client);
    });
  let server = makeServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    url: `redis://127.0.0.1:${port}/0`,
    stop: async () => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
    resume: async () => {
      server = makeServer();
      await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    },
  };
}

/** テストごとのストリームと group の名前。 */
function testNames(): Pick<ConsumerOptions, "streamKey" | "group" | "consumerName"> {
  return { streamKey: `it:v2:${randomUUID().slice(0, 12)}`, group: "cg-v2-it", consumerName: "v2-it" };
}

/** Consumer ループを自分のクライアントで始める。 */
async function startLoop(
  names: Pick<ConsumerOptions, "streamKey" | "group" | "consumerName">,
  overrides: Partial<ConsumerOptions> = {},
  clientOptions: ClientOptions = {},
  pubUrl: string = REDIS_TEST_URL,
): Promise<Running> {
  const sub = await newClient(clientOptions);
  const pub = await newClient(clientOptions, pubUrl);
  const abort = new AbortController();
  const options: ConsumerOptions = { ...names, staleEventSec: 60, retryDelayMs: 50, signal: abort.signal, ...overrides };
  const loop = startConsumeLoop(sub, pub, options);
  const entry = { sub, pub, abort, loop };
  running.push(entry);
  return entry;
}

/** tts.done の event を作る。ageMs だけ前の時刻にする。 */
function ttsDone(text = "統合テストの字幕", ageMs = 0): Record<string, unknown> {
  return {
    ver: "0.1",
    event_id: randomUUID(),
    ts: new Date(Date.now() - ageMs).toISOString(),
    stream_id: "it-stream",
    session_id: "it-session",
    trace_id: "it-trace",
    type: "tts.done",
    source: "lab-lounge",
    payload: { text, speaker: "octamaid", voice: "it", audio_url: "file:///it.wav", duration_ms: 1000, format: "wav", sample_rate: 24000 },
  };
}

async function xadd(admin: Client, streamKey: string, event: Record<string, unknown>): Promise<string> {
  return admin.xAdd(streamKey, "*", { event: JSON.stringify(event) });
}

/** ストリームにある hud.caption を、古い順に返す。 */
async function captions(admin: Client, streamKey: string): Promise<Array<Record<string, unknown>>> {
  // WHY: node-redis 6 の型は xRange の戻りに null を含める。空のストリームは [] で返る。
  const entries = (await admin.xRange(streamKey, "-", "+")) ?? [];
  return entries
    .map((entry) => JSON.parse(entry.message["event"]) as Record<string, unknown>)
    .filter((event) => event["type"] === "hud.caption");
}

/** group の未 ack の件数。group がなければ null。 */
async function pendingCount(admin: Client, streamKey: string, group: string): Promise<number | null> {
  try {
    const groups = await admin.xInfoGroups(streamKey);
    const found = groups.find((g) => g.name === group);
    return found ? found.pending : null;
  } catch {
    return null;
  }
}

/** group ができるまで待つ (V2 は新着だけを読むので、group の前に XADD した分は読まない)。 */
async function waitForGroup(admin: Client, streamKey: string, group: string): Promise<void> {
  await vi.waitFor(async () => expect(await pendingCount(admin, streamKey, group)).not.toBeNull(), WAIT);
}

describeIntegration("Consumer ループ (実の Redis: redis-test)", () => {
  let admin: Client;

  beforeAll(async () => {
    if (!REDIS_TEST_URL) {
      throw new Error("AIBYSS_REQUIRE_REDIS_TEST=1 なのに REDIS_TEST_URL がありません");
    }
    const target = new URL(REDIS_TEST_URL);
    if (target.hostname !== "127.0.0.1" || target.port !== REDIS_TEST_PORT) {
      // 宛先の値は出さない (パスワードを含む URL を誤って渡したときに、ログへ残さないため)
      throw new Error(`統合テストは 127.0.0.1:${REDIS_TEST_PORT} の redis-test でしか流しません`);
    }
    admin = await newClient();
    extraClients.push(admin);
  });

  afterEach(async () => {
    for (const entry of running.splice(0)) {
      entry.abort.abort();
      destroyQuietly(entry.sub);
      destroyQuietly(entry.pub);
      await entry.loop.catch(() => {});
    }
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    for (const client of extraClients.splice(0)) {
      destroyQuietly(client);
    }
  });

  it("tts.done から hud.caption を作り、日本語も化けずに往復する", async () => {
    const names = testNames();
    await startLoop(names);
    await waitForGroup(admin, names.streamKey, names.group);

    const event = ttsDone("深海の静けさ、生体発光のゆらぎ 🐙");
    await xadd(admin, names.streamKey, event);

    await vi.waitFor(async () => expect(await captions(admin, names.streamKey)).toHaveLength(1), WAIT);
    const [caption] = await captions(admin, names.streamKey);
    expect(caption["links"]).toEqual([event["event_id"]]);
    expect((caption["payload"] as Record<string, unknown>)["text"]).toBe("深海の静けさ、生体発光のゆらぎ 🐙");
    await vi.waitFor(async () => expect(await pendingCount(admin, names.streamKey, names.group)).toBe(0), WAIT);
  });

  it("接続を Redis 側から切られても (CLIENT KILL) exit せず、つなぎ直して読み続ける", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const names = testNames();
    await startLoop(names);
    await waitForGroup(admin, names.streamKey, names.group);
    await xadd(admin, names.streamKey, ttsDone("切る前"));
    await vi.waitFor(async () => expect(await captions(admin, names.streamKey)).toHaveLength(1), WAIT);
    // WHY: 字幕を publish した後、ack する前に切ると、つなぎ直した後に同じ event をもう一度処理して字幕が 2 件になる
    //      (publish してから ack する at-least-once の設計どおり。G-5)。このテストは切断からの復帰だけを見たいので、
    //      ack まで済んでから切る。
    await vi.waitFor(async () => expect(await pendingCount(admin, names.streamKey, names.group)).toBe(0), WAIT);

    const killed = await admin.sendCommand(["CLIENT", "KILL", "TYPE", "normal", "SKIPME", "yes"]);
    expect(Number(killed)).toBeGreaterThanOrEqual(1);
    await xadd(admin, names.streamKey, ttsDone("切った後"));

    await vi.waitFor(async () => expect(await captions(admin, names.streamKey)).toHaveLength(2), WAIT);
    expect(exit).not.toHaveBeenCalled();
  });

  it("publish 側の切断が 5 秒より長く続いても、処理した event の字幕を捨てず、つなぎ直した後に 1 件出す", async () => {
    // WHY: node-redis 6 は命令に既定で 5 秒のタイムアウトを付ける。切断中の命令はオフラインキューで待つので、
    //      切断が 5 秒を超えるとキューの中で TimeoutError になる。V2 は commandOptions.timeout = 0 にして、
    //      つなぎ直すまで待たせる (失敗として数えず、やり直しのログも積まない)。
    // 作り方: pub だけを TCP 中継 (startRelay) 越しにつなぎ、中継を止めて 5.5 秒後に戻す。
    //      中継が止まっている間のつなぎ直しは ECONNREFUSED で失敗し、次のつなぎ直しは 6.5 秒後になる。
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const names = testNames();
    const relay = await startRelay(Number(REDIS_TEST_PORT));
    // つなぎ直しに失敗した後の待ち。既定のタイムアウト (5 秒) より長くする
    const RECONNECT_AFTER_MS = 6500;
    try {
      await startLoop(names, {}, { socket: { reconnectStrategy: () => RECONNECT_AFTER_MS } }, relay.url);
      await waitForGroup(admin, names.streamKey, names.group);
      await xadd(admin, names.streamKey, ttsDone("切る前"));
      await vi.waitFor(async () => expect(await captions(admin, names.streamKey)).toHaveLength(1), WAIT);
      // 1 件目の ack まで済んでから切る (publish と ack の間に切ると、同じ event を処理し直して字幕が重なる)
      await vi.waitFor(async () => expect(await pendingCount(admin, names.streamKey, names.group)).toBe(0), WAIT);

      await relay.stop();
      const stoppedAt = Date.now();

      // pub が切れている間に届いた event。sub は読めるので、字幕を作って publish を試みる
      const during = ttsDone("切れている間に届いた字幕");
      await xadd(admin, names.streamKey, during);

      // 5 秒を過ぎても、字幕はまだ出ない (publish がキューで待っている)
      await new Promise((resolve) => setTimeout(resolve, 5500));
      expect(await captions(admin, names.streamKey)).toHaveLength(1);
      // つなぎ直しの 2 回目 (6.5 秒後) の前に戻す
      await relay.resume();

      await vi.waitFor(async () => expect(await captions(admin, names.streamKey)).toHaveLength(2), {
        timeout: 15_000,
        interval: 100,
      });
      expect(Date.now() - stoppedAt).toBeGreaterThan(5000);
      expect((await captions(admin, names.streamKey))[1]["links"]).toEqual([during["event_id"]]);
      await vi.waitFor(async () => expect(await pendingCount(admin, names.streamKey, names.group)).toBe(0), WAIT);
      // つなぎ直した後にもう少し待っても、字幕は重ならない (2 件のまま)
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await captions(admin, names.streamKey)).toHaveLength(2);
    } finally {
      await relay.stop().catch(() => {});
    }
    expect(exit).not.toHaveBeenCalled();
    // Consumer ループは Redis の失敗のログを 1 件も出さない (5 秒のタイムアウトで失敗にならなかった)
    const failures = errors.mock.calls.filter((call) => String(call[0]).includes("Redis の読み書きに失敗しました"));
    expect(failures).toHaveLength(0);
  }, 40_000);

  it("group が消えても (NOGROUP) 作り直して読み続ける", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const names = testNames();
    await startLoop(names);
    await waitForGroup(admin, names.streamKey, names.group);
    await xadd(admin, names.streamKey, ttsDone("消す前"));
    await vi.waitFor(async () => expect(await captions(admin, names.streamKey)).toHaveLength(1), WAIT);

    await admin.xGroupDestroy(names.streamKey, names.group);
    // 作り直しは新着だけを読むので、できてから送る
    await waitForGroup(admin, names.streamKey, names.group);
    await xadd(admin, names.streamKey, ttsDone("作り直した後"));

    await vi.waitFor(async () => expect(await captions(admin, names.streamKey)).toHaveLength(2), WAIT);
  });

  it("publish に失敗した分は ack せず、つなぎ直した後に作り直す (G-5)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const names = testNames();
    const loop = await startLoop(names);
    const originalXAdd = loop.pub.xAdd.bind(loop.pub);
    let failed = false;
    // 1 回目の publish だけを失敗させる (Redis が切れた状態)
    (loop.pub as unknown as { xAdd: typeof originalXAdd }).xAdd = (async (...args: Parameters<typeof originalXAdd>) => {
      if (!failed) {
        failed = true;
        throw new Error("injected: publish failed");
      }
      return originalXAdd(...args);
    }) as typeof originalXAdd;
    await waitForGroup(admin, names.streamKey, names.group);

    const event = ttsDone("作り直す字幕");
    await xadd(admin, names.streamKey, event);

    await vi.waitFor(async () => expect(await captions(admin, names.streamKey)).toHaveLength(1), WAIT);
    expect(failed).toBe(true);
    expect((await captions(admin, names.streamKey))[0]["links"]).toEqual([event["event_id"]]);
    await vi.waitFor(async () => expect(await pendingCount(admin, names.streamKey, names.group)).toBe(0), WAIT);
  });

  it("古い event は ack だけにし、hud.caption を作らない", async () => {
    const names = testNames();
    await startLoop(names, { staleEventSec: 60 });
    await waitForGroup(admin, names.streamKey, names.group);

    const old = ttsDone("2 分前の字幕", 120_000);
    await xadd(admin, names.streamKey, old);
    // 新しい分も送り、古い分を読み終えたことを新しい分の字幕で確かめる
    const fresh = ttsDone("今の字幕");
    await xadd(admin, names.streamKey, fresh);

    await vi.waitFor(async () => expect(await captions(admin, names.streamKey)).toHaveLength(1), WAIT);
    const [caption] = await captions(admin, names.streamKey);
    expect(caption["links"]).toEqual([fresh["event_id"]]);
    await vi.waitFor(async () => expect(await pendingCount(admin, names.streamKey, names.group)).toBe(0), WAIT);
  });

  it("他の consumer 名が残した未 ack を引き取って片付ける", async () => {
    const names = testNames();
    // 旧版の V2 (プロセス ID 入りの名前) が読んだまま ack せずに落ちた状態を作る
    await admin.xGroupCreate(names.streamKey, names.group, "$", { MKSTREAM: true });
    const event = ttsDone("取り残された字幕");
    await xadd(admin, names.streamKey, event);
    await admin.xReadGroup(names.group, "v2-12345", [{ key: names.streamKey, id: ">" }], { COUNT: 10 });
    expect(await pendingCount(admin, names.streamKey, names.group)).toBe(1);

    await startLoop(names, { orphanMinIdleMs: 0 });

    await vi.waitFor(async () => expect(await captions(admin, names.streamKey)).toHaveLength(1), WAIT);
    await vi.waitFor(async () => expect(await pendingCount(admin, names.streamKey, names.group)).toBe(0), WAIT);
  });

  it("新着がなければ BLOCK の時間切れで null が返る", async () => {
    const names = testNames();
    await admin.xGroupCreate(names.streamKey, names.group, "$", { MKSTREAM: true });
    const reply = await admin.xReadGroup(names.group, names.consumerName, [{ key: names.streamKey, id: ">" }], {
      COUNT: 10,
      BLOCK: 100,
    });
    expect(reply).toBeNull();
  });
});
