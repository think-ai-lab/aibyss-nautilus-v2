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
import { createClient } from "redis";
import { startConsumeLoop, type ConsumerOptions } from "../server.js";

type Client = ReturnType<typeof createClient>;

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

/** redis-test へつないだクライアントを作る。後片付けの対象に入れる。 */
async function newClient(): Promise<Client> {
  const client = createClient({ url: REDIS_TEST_URL });
  // WHY: リスナがないと、CLIENT KILL の後の再接続の error でテストのプロセスごと落ちる。
  client.on("error", () => {});
  await client.connect();
  return client;
}

/** テストごとのストリームと group の名前。 */
function testNames(): Pick<ConsumerOptions, "streamKey" | "group" | "consumerName"> {
  return { streamKey: `it:v2:${randomUUID().slice(0, 12)}`, group: "cg-v2-it", consumerName: "v2-it" };
}

/** Consumer ループを自分のクライアントで始める。 */
async function startLoop(
  names: Pick<ConsumerOptions, "streamKey" | "group" | "consumerName">,
  overrides: Partial<ConsumerOptions> = {},
): Promise<Running> {
  const sub = await newClient();
  const pub = await newClient();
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
  const entries = await admin.xRange(streamKey, "-", "+");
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
      await Promise.allSettled([entry.sub.disconnect(), entry.pub.disconnect()]);
      await entry.loop.catch(() => {});
    }
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    for (const client of extraClients.splice(0)) {
      await client.disconnect().catch(() => {});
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

    const killed = await admin.sendCommand(["CLIENT", "KILL", "TYPE", "normal", "SKIPME", "yes"]);
    expect(Number(killed)).toBeGreaterThanOrEqual(1);
    await xadd(admin, names.streamKey, ttsDone("切った後"));

    await vi.waitFor(async () => expect(await captions(admin, names.streamKey)).toHaveLength(2), WAIT);
    expect(exit).not.toHaveBeenCalled();
  });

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
