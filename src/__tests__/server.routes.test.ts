/**
 * server.routes.test.ts — bubble 8 routes と /health の HTTP 検証
 *
 * server.ts の `server` const を ephemeral port (`.listen(0)`) で bind し、
 * fetch で各 URL を叩いて status code + Content-Type + body 先頭を検証する。
 *
 * 検証範囲:
 * - 8 valid bubble routes (= /bubble/raisehand/{mimi,chisame,sakura},
 *   /bubble/status/{mimi,chisame,sakura,octamaid}, /bubble/content) → 200
 * - 旧 /bubble / /bubble.html → 404 (= Phase 0.5-H で物理削除済)
 * - 旧 /sse → 404 (= Phase 0.5-L で物理削除済)
 * - 不正 URL (= 除外キャラ raisehand / 未知 usage / missing character 等) → 404
 * - /health の状態ごとの応答 (= Redis 未接続、REDIS_URL が空、判定の全分岐)
 * - /health の ws_clients の数え方 (= loopback と LAN の別、OPEN だけを数える)
 * - / の HTML (= /ws で受信し、本文を HTML として解釈せずに字幕へ出す)
 * - V2_HUD_HOST の読み替え (= 空と localhost は 127.0.0.1)
 * - V2_HUD_PORT の読み替え (= 空は既定の 3200。読めない値は NaN のまま)
 * - REDIS_URL の画面への出し方 (= 認証の部分を出さない。読めない URL は値を出さない)
 *
 * 実 Redis 接続はテストしない (= unit テスト範囲外、E2E 実走で確認)。
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { runInNewContext } from "node:vm";
import { WebSocket as WSClient } from "ws";
import { server, evaluateHealth, redactRedisUrl, resolveHudHost, resolveHudPort, resolveStaleEventSec } from "../server.js";

let baseUrl = "";

type ServerModule = typeof import("../server.js");

// 「Redis を使う設定だが繋がっていない」を作るための REDIS_URL。vitest の中では main() が走らず
// 接続自体をしないが、万一 guard が外れても本物の Redis へ届かないよう閉じたポートを指す。
const UNREACHABLE_REDIS_URL = "redis://127.0.0.1:1";

const NO_WS_CLIENTS = { total: 0, loopback: 0, lan: 0 };

// WHY: 手元や CI の REDIS_STREAM_KEY に結果を左右させないよう、テストの中の読み先を固定する。
const TEST_STREAM = "aibyss:events-test";

const freshServers: ServerModule["server"][] = [];

/**
 * REDIS_URL を指定して server.ts を読み直し、ephemeral port で待ち受ける。
 *
 * WHY: server.ts は REDIS_URL を import 時に定数へ読むので、値ごとに module を作り直す。
 *      テストを流す環境の REDIS_URL に結果を左右させないためでもある。
 *
 * @param redisUrl この module に読ませる REDIS_URL
 * @param streamKey この module に読ませる REDIS_STREAM_KEY。null は未設定
 * @returns 読み直した module と、待ち受け先の URL
 */
async function startFreshServer(
  redisUrl: string,
  streamKey: string | null = TEST_STREAM,
): Promise<{ mod: ServerModule; freshBaseUrl: string; freshWsUrl: string }> {
  vi.stubEnv("REDIS_URL", redisUrl);
  vi.stubEnv("REDIS_STREAM_KEY", streamKey ?? undefined);
  vi.resetModules();
  const mod = await import("../server.js");
  freshServers.push(mod.server);
  await new Promise<void>((resolve) => {
    mod.server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = mod.server.address() as AddressInfo;
  return {
    mod,
    freshBaseUrl: `http://127.0.0.1:${port}`,
    freshWsUrl: `ws://127.0.0.1:${port}/ws`,
  };
}

/**
 * 指定の接続元から繋いだことにした偽のクライアントを server.ts の接続処理へ渡す。
 *
 * WHY: テストからは LAN の別の機械として繋げないので、接続処理が読む remoteAddress を差し替える。
 *
 * @param mod 接続先の module
 * @param remoteAddress 接続元のアドレス
 * @param readyState クライアントの状態 (既定は OPEN)
 * @returns 偽のクライアント。readyState の書き換えと close / error の emit で切断を再現できる
 */
function connectFakeClient(mod: ServerModule, remoteAddress: string, readyState: number = WSClient.OPEN) {
  const ws = Object.assign(new EventEmitter(), { readyState });
  mod.wss.emit("connection", ws, { socket: { remoteAddress } });
  return ws;
}

/** /health の本文から ws_clients だけを取り出す。 */
async function fetchWsClients(url: string): Promise<unknown> {
  const res = await fetch(`${url}/health`);
  const body = (await res.json()) as { ws_clients: unknown };
  return body.ws_clients;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    freshServers.splice(0).map(
      (s) =>
        new Promise<void>((resolve, reject) => {
          s.close((err) => (err ? reject(err) : resolve()));
        }),
    ),
  );
});

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

describe("server bubble routes (Phase 0.5-H)", () => {
  // ─── 8 valid bubble routes (= キャラ × 用途分割の全組み合わせ) ───
  const VALID_ROUTES = [
    "/bubble/raisehand/mimi",
    "/bubble/raisehand/chisame",
    "/bubble/raisehand/sakura",
    "/bubble/status/mimi",
    "/bubble/status/chisame",
    "/bubble/status/sakura",
    "/bubble/status/octamaid",
    "/bubble/content",
  ];

  it.each(VALID_ROUTES)("%s → 200 + text/html + bubble.html 本体", async (path) => {
    const res = await fetch(`${baseUrl}${path}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const body = await res.text();
    // bubble.html の DOCTYPE と単一 bubble area DOM の存在を確認 (= H-2 で集約済)
    expect(body.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(body).toContain('class="bubble-area"');
  });

  // Phase 0.5-H-5: OBS CEF cache 問題対策で Cache-Control: no-store 付与済を保証する。
  it.each(VALID_ROUTES)("%s → Cache-Control: no-store (= OBS CEF cache 無効化)", async (path) => {
    const res = await fetch(`${baseUrl}${path}`);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  // Phase 0.5-H-7: V2 起動時刻を HTML コメントで注入し、V2 restart 時に必ず
  // CEF cache が invalidate されることを保証する (= H-5 で防げない既存 cache 問題への対策)。
  it("/bubble/raisehand/mimi → body に v2-startup タイムスタンプ comment が含まれる", async () => {
    const res = await fetch(`${baseUrl}/bubble/raisehand/mimi`);
    const body = await res.text();
    // ISO 8601 形式の startup 時刻が HTML コメントとして埋め込まれている
    expect(body).toMatch(/<!-- v2-startup: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  });

  // ─── 旧 endpoint の物理削除確認 (= Phase 0.5-H で /bubble・/bubble.html を削除) ───
  it("旧 /bubble → 404 (= Phase 0.5-H で物理削除済)", async () => {
    const res = await fetch(`${baseUrl}/bubble`);
    expect(res.status).toBe(404);
  });

  it("旧 /bubble.html → 404 (= Phase 0.5-H で物理削除済)", async () => {
    const res = await fetch(`${baseUrl}/bubble.html`);
    expect(res.status).toBe(404);
  });

  // WHY: SSE は、1 つの接続元から同時に 6 本までしか繋げない (= Chromium の HTTP 接続の上限)。/sse が戻ると、
  //      8 つある bubble の一部が、OBS でだけ黙って表示されなくなる。
  it("旧 /sse → 404 (= Phase 0.5-L で WebSocket の /ws へ移し、物理削除済)", async () => {
    // 戻った /sse は、応答を閉じずに待たせ続けることがある。1 秒で見切って、テストを失敗にする。
    const res = await fetch(`${baseUrl}/sse`, { signal: AbortSignal.timeout(1000) });
    expect(res.status).toBe(404);
  });

  // ─── 設計上除外されている組み合わせ → 404 (= ハードコード ALLOWED_BUBBLE_ROUTES) ───
  it("/bubble/raisehand/ruka → 404 (= ruka 用 bubble なし、設計通り)", async () => {
    const res = await fetch(`${baseUrl}/bubble/raisehand/ruka`);
    expect(res.status).toBe(404);
  });

  it("/bubble/raisehand/octamaid → 404 (= octamaid 挙手しない、§5.5 C1 設計通り)", async () => {
    const res = await fetch(`${baseUrl}/bubble/raisehand/octamaid`);
    expect(res.status).toBe(404);
  });

  it("/bubble/status/ruka → 404 (= ruka 用 bubble なし、設計通り)", async () => {
    const res = await fetch(`${baseUrl}/bubble/status/ruka`);
    expect(res.status).toBe(404);
  });

  // ─── 構文不正 URL → 404 ───
  it("/bubble/foo (= 未知 usage) → 404", async () => {
    const res = await fetch(`${baseUrl}/bubble/foo`);
    expect(res.status).toBe(404);
  });

  it("/bubble/raisehand (= character 欠落) → 404", async () => {
    const res = await fetch(`${baseUrl}/bubble/raisehand`);
    expect(res.status).toBe(404);
  });

  it("/bubble/raisehand/ (= 末尾スラッシュ + character 欠落) → 404", async () => {
    const res = await fetch(`${baseUrl}/bubble/raisehand/`);
    expect(res.status).toBe(404);
  });

  it("/bubble/content/extra (= 余計なセグメント) → 404", async () => {
    const res = await fetch(`${baseUrl}/bubble/content/extra`);
    expect(res.status).toBe(404);
  });
});

describe("GET /health", () => {
  it("Redis 未接続 → 503 + degraded (= listen しているだけでは成功にしない)", async () => {
    const { freshBaseUrl } = await startFreshServer(UNREACHABLE_REDIS_URL);
    const res = await fetch(`${freshBaseUrl}/health`);
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      status: "degraded",
      stream: TEST_STREAM,
      redis: { sub: false, pub: false },
      consumer: "stopped",
      ws_clients: NO_WS_CLIENTS,
    });
  });

  it("REDIS_URL が空 → 200 + disabled (= Consumer を動かさない設定は異常ではない)", async () => {
    const { freshBaseUrl } = await startFreshServer("");
    const res = await fetch(`${freshBaseUrl}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "disabled",
      stream: TEST_STREAM,
      ws_clients: NO_WS_CLIENTS,
    });
  });

  // 別のモードで動いているサービスを見分ける材料なので、読み先を本文からそのまま確かめる。
  it.each([
    ["aibyss:events-dev", "aibyss:events-dev"],
    ["aibyss:events", "aibyss:events"],
    [null, "aibyss:events"],
  ])("REDIS_STREAM_KEY が %s → stream は %s", async (streamKey, expected) => {
    const { freshBaseUrl } = await startFreshServer("", streamKey);
    const res = await fetch(`${freshBaseUrl}/health`);
    expect(((await res.json()) as { stream: unknown }).stream).toBe(expected);
  });

  it("sub と pub がどちらも ready で Consumer が動いている → 200 + ok", () => {
    expect(
      evaluateHealth({
        redisEnabled: true,
        stream: TEST_STREAM,
        subReady: true,
        pubReady: true,
        consumerRunning: true,
        readAgeMs: 0,
        wsClients: NO_WS_CLIENTS,
      }),
    ).toEqual({
      httpStatus: 200,
      body: { status: "ok", stream: TEST_STREAM, ws_clients: NO_WS_CLIENTS },
    });
  });

  // どれか 1 つでも欠けたら字幕は届かないので、1 つずつ落として 503 になることを確かめる。
  it.each([
    ["sub が未接続", { subReady: false, pubReady: true, consumerRunning: true, readAgeMs: 0 }, "running"],
    ["pub が未接続", { subReady: true, pubReady: false, consumerRunning: true, readAgeMs: 0 }, "running"],
    ["Consumer が停止", { subReady: true, pubReady: true, consumerRunning: false, readAgeMs: 0 }, "stopped"],
    // 接続を保ったまま Redis が答えなくなると、isReady もループの生存も変わらない。
    ["読み取りが 10 秒を超えて返らない", { subReady: true, pubReady: true, consumerRunning: true, readAgeMs: 10_001 }, "stale"],
    ["動いているのに読み取りの記録がない", { subReady: true, pubReady: true, consumerRunning: true, readAgeMs: null }, "stale"],
    ["止まったループの古い記録", { subReady: true, pubReady: true, consumerRunning: false, readAgeMs: 10_001 }, "stopped"],
  ] as const)("%s → 503 + degraded", (_label, inputs, consumer) => {
    expect(
      evaluateHealth({ redisEnabled: true, stream: TEST_STREAM, wsClients: NO_WS_CLIENTS, ...inputs }),
    ).toEqual({
      httpStatus: 503,
      body: {
        status: "degraded",
        stream: TEST_STREAM,
        redis: { sub: inputs.subReady, pub: inputs.pubReady },
        consumer,
        ws_clients: NO_WS_CLIENTS,
      },
    });
  });

  it("読み取りからちょうど 10 秒なら、まだ 200 + ok", () => {
    expect(
      evaluateHealth({
        redisEnabled: true,
        stream: TEST_STREAM,
        subReady: true,
        pubReady: true,
        consumerRunning: true,
        readAgeMs: 10_000,
        wsClients: NO_WS_CLIENTS,
      }).httpStatus,
    ).toBe(200);
  });

  it("REDIS_URL が空なら接続の状態を見ない", () => {
    expect(
      evaluateHealth({
        redisEnabled: false,
        stream: TEST_STREAM,
        subReady: false,
        pubReady: false,
        consumerRunning: false,
        readAgeMs: null,
        wsClients: NO_WS_CLIENTS,
      }),
    ).toEqual({
      httpStatus: 200,
      body: { status: "disabled", stream: TEST_STREAM, ws_clients: NO_WS_CLIENTS },
    });
  });
});

describe("GET /health の ws_clients", () => {
  it("127.0.0.1 から /ws へ繋ぐと loopback に数え、切断すると減る", async () => {
    const { freshBaseUrl, freshWsUrl } = await startFreshServer("");
    const ws = new WSClient(freshWsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    expect(await fetchWsClients(freshBaseUrl)).toEqual({ total: 1, loopback: 1, lan: 0 });

    ws.close();
    await new Promise<void>((resolve) => ws.once("close", () => resolve()));
    expect(await fetchWsClients(freshBaseUrl)).toEqual(NO_WS_CLIENTS);
  });

  it.each([
    ["127.0.0.1", "loopback"],
    ["::1", "loopback"],
    ["::ffff:127.0.0.1", "loopback"],
    ["192.0.2.10", "lan"],
    ["::ffff:192.0.2.10", "lan"],
    ["2001:db8::10", "lan"],
  ])("接続元 %s → %s", async (remoteAddress, origin) => {
    const { mod, freshBaseUrl } = await startFreshServer("");
    connectFakeClient(mod, remoteAddress);
    expect(await fetchWsClients(freshBaseUrl)).toEqual({
      total: 1,
      loopback: origin === "loopback" ? 1 : 0,
      lan: origin === "lan" ? 1 : 0,
    });
  });

  it("loopback と LAN を別々に数え、合計を total に出す", async () => {
    const { mod, freshBaseUrl } = await startFreshServer("");
    connectFakeClient(mod, "127.0.0.1");
    connectFakeClient(mod, "192.0.2.10");
    connectFakeClient(mod, "192.0.2.11");
    expect(await fetchWsClients(freshBaseUrl)).toEqual({ total: 3, loopback: 1, lan: 2 });
  });

  it("OPEN でないクライアントは数えない", async () => {
    const { mod, freshBaseUrl } = await startFreshServer("");
    const closing = connectFakeClient(mod, "192.0.2.10");
    expect(await fetchWsClients(freshBaseUrl)).toEqual({ total: 1, loopback: 0, lan: 1 });

    closing.readyState = WSClient.CLOSING;
    expect(await fetchWsClients(freshBaseUrl)).toEqual(NO_WS_CLIENTS);

    connectFakeClient(mod, "192.0.2.11", WSClient.CLOSED);
    expect(await fetchWsClients(freshBaseUrl)).toEqual(NO_WS_CLIENTS);
  });

  it.each(["close", "error"])("%s で一覧から外れる", async (eventName) => {
    const { mod, freshBaseUrl } = await startFreshServer("");
    const client = connectFakeClient(mod, "192.0.2.10");
    client.emit(eventName);
    // readyState は OPEN のままなので、0 件なら一覧から外れたと分かる。
    expect(await fetchWsClients(freshBaseUrl)).toEqual(NO_WS_CLIENTS);
  });

  it("Redis 未接続の 503 でも接続数を返す", async () => {
    const { mod, freshBaseUrl } = await startFreshServer(UNREACHABLE_REDIS_URL);
    connectFakeClient(mod, "192.0.2.10");
    const res = await fetch(`${freshBaseUrl}/health`);
    expect(res.status).toBe(503);
    const body = (await res.json()) as { ws_clients: unknown };
    expect(body.ws_clients).toEqual({ total: 1, loopback: 0, lan: 1 });
  });

  it("接続元のアドレスは本文に出さない (= /health は認証なしで LAN に出るため)", async () => {
    const { mod, freshBaseUrl } = await startFreshServer("");
    connectFakeClient(mod, "192.0.2.10");
    const res = await fetch(`${freshBaseUrl}/health`);
    expect(await res.text()).not.toContain("192.0.2.10");
  });
});

describe("resolveHudHost", () => {
  // 空を listen へそのまま渡すと全 NIC で待ち受けるので、値を消しただけで認証のない HUD が LAN へ出る。
  it.each([[undefined], [""], ["  "]])("未指定の %j → 127.0.0.1", (raw) => {
    expect(resolveHudHost(raw)).toBe("127.0.0.1");
  });

  // Node は localhost を ::1 へ解決することがあり、127.0.0.1 を見る起動の点検と食い違う。
  it.each([["localhost"], [" localhost "], ["LOCALHOST"]])("%j → 127.0.0.1", (raw) => {
    expect(resolveHudHost(raw)).toBe("127.0.0.1");
  });

  it.each([
    ["0.0.0.0", "0.0.0.0"],
    [" 0.0.0.0 ", "0.0.0.0"],
    ["192.0.2.10", "192.0.2.10"],
  ])("明示のアドレス %j → %j", (raw, expected) => {
    expect(resolveHudHost(raw)).toBe(expected);
  });
});

describe("resolveHudPort", () => {
  // 空を parseInt へそのまま渡すと NaN になり、起動の点検は通るのに listen だけが落ちる。
  it.each([[undefined], [""], ["  "]])("未指定の %j → 3200", (raw) => {
    expect(resolveHudPort(raw)).toBe(3200);
  });

  it.each([
    ["13200", 13200],
    [" 13200 ", 13200],
  ])("明示のポート %j → %j", (raw, expected) => {
    expect(resolveHudPort(raw)).toBe(expected);
  });

  // 書き損じを既定のポートへ戻すと、設定とは別のポートで黙って動く。listen の失敗で止まるよう NaN のまま返す。
  it("読めない値は既定へ戻さず NaN のまま", () => {
    expect(resolveHudPort("oops")).toBeNaN();
  });
});

describe("resolveStaleEventSec", () => {
  // 古い event を ack だけにする境目。空や書き損じで 0 にすると、全部の event を古いとみなして字幕が出なくなる。
  it.each([[undefined], [""], ["  "], ["0"], ["-5"], ["oops"]])("未指定や使えない値の %j → 60", (raw) => {
    expect(resolveStaleEventSec(raw)).toBe(60);
  });

  it.each([
    ["30", 30],
    [" 120 ", 120],
    ["0.5", 0.5],
  ])("明示の値 %j → %j", (raw, expected) => {
    expect(resolveStaleEventSec(raw)).toBe(expected);
  });
});

describe("redactRedisUrl", () => {
  it.each([
    ["redis://127.0.0.1:6379", "redis://127.0.0.1:6379"],
    ["redis://:MARKER@127.0.0.1:6379", "redis://127.0.0.1:6379"],
    ["redis://MARKER:MARKER@redis.example:6380", "redis://redis.example:6380"],
    ["rediss://:MARKER%40@redis.example:6380", "rediss://redis.example:6380"],
    ["redis://:MARKER@[::1]:6379", "redis://[::1]:6379"],
    ["redis:///2", "redis://"],
    // URL の書き方を間違えると、パスワードの一部がパスやクエリへ入ることがある。
    ["redis://127.0.0.1:6379/MARKER?MARKER#MARKER", "redis://127.0.0.1:6379"],
  ])("%s → %s", (raw, expected) => {
    expect(redactRedisUrl(raw)).toBe(expected);
  });

  // パスワードに / や # をそのまま書くと URL として読めず、値を丸ごと出すと秘匿値が画面へ残る。
  // URL はスキームを小文字へ直して返すので、小文字へ揃えて比べる。そのまま比べると、MARKER:abc の
  // パスワードが marker:// の形で画面へ出ても見つけられない。
  it.each([["redis://:MARK/ER@127.0.0.1:6379"], ["redis://:MARK#ER@127.0.0.1:6379"], ["MARKER"], ["MARKER:abc"], [""]])(
    "読めない %j は値を出さない",
    (raw) => {
      const shown = redactRedisUrl(raw).toLowerCase();
      expect(shown).not.toContain("mark");
      expect(shown).not.toContain("er");
      expect(shown.length).toBeGreaterThan(0);
    },
  );

  it("読めない URL は createClient へ渡さず、起動失敗のログへ値を出さない", async () => {
    // 実物の createClient は URL を読めないと、値を input に入れた TypeError を投げる (接続はしない)。
    const { mod } = await startFreshServer("redis://:MARK/ER@127.0.0.1:1");
    const err: unknown = await mod.startRedis().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect(inspect(err)).not.toContain("MARK/ER");
  });
});

/** / のインライン script が触る範囲だけを持つ、偽の DOM 要素。 */
class FakeElement {
  className = "";
  textContent = "";
  children: Array<FakeElement | string> = [];
  /** classList で今付いているクラス。 */
  readonly classes = new Set<string>();
  classList = {
    add: (name: string): void => void this.classes.add(name),
    remove: (name: string): void => void this.classes.delete(name),
  };

  append(...nodes: Array<FakeElement | string>): void {
    this.children.push(...nodes);
  }

  prepend(node: FakeElement): void {
    this.children.unshift(node);
  }
}

/** テストから受信と切断を起こせる、偽の WebSocket。 */
class FakeWebSocket {
  onopen = (): void => {};
  onmessage = (_e: { data: string }): void => {};
  onclose = (): void => {};
  onerror = (_e: unknown): void => {};

  constructor(readonly url: string) {}
}

/**
 * / のインライン script を実ブラウザなしで動かす。
 *
 * WHY: このページは受信経路が消えても HTTP では 200 を返し続けるので、文字列の確認だけでは
 *      受信から字幕の表示までが繋がっていることを確かめられない。依存を増やさないよう、DOM は
 *      script が触る範囲だけを偽物で用意する。ページは別の PC から開かれた想定にしておく。
 *
 * @param html / の HTML
 * @returns 要素の取得関数、作られた WebSocket の一覧、予約されたタイマーとその待ち時間の一覧
 */
function runIndexScript(html: string) {
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
  if (!script) throw new Error("/ の HTML にインライン script が見つからない");

  const elements = new Map<string, FakeElement>();
  const element = (id: string): FakeElement => {
    const found = elements.get(id) ?? new FakeElement();
    elements.set(id, found);
    return found;
  };
  const sockets: FakeWebSocket[] = [];
  const timers: Array<() => void> = [];
  const timerDelays: number[] = [];

  runInNewContext(script, {
    document: { getElementById: element, createElement: () => new FakeElement() },
    WebSocket: class extends FakeWebSocket {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
    },
    location: { protocol: "http:", host: "192.0.2.10:3200" },
    setTimeout: (fn: () => void, delay: number) => {
      timerDelays.push(delay);
      return timers.push(fn);
    },
    clearTimeout: () => {},
    console,
  });
  return { element, sockets, timers, timerDelays };
}

describe("GET / (字幕 HUD)", () => {
  /** / の HTML を実際の route から取得する。 */
  async function fetchIndexHtml(): Promise<string> {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
    return res.text();
  }

  it("EventSource を使わず /ws を使う", async () => {
    const html = await fetchIndexHtml();
    expect(html).not.toContain("EventSource");
    expect(html).not.toContain("/sse");
    expect(html).toContain("/ws");
  });

  it("本文を innerHTML へ入れない (= 字幕が HTML として解釈されない)", async () => {
    expect(await fetchIndexHtml()).not.toContain("innerHTML");
  });

  it("開いたページと同じ host の /ws へ繋ぐ", async () => {
    const { sockets } = runIndexScript(await fetchIndexHtml());
    expect(sockets.map((s) => s.url)).toEqual(["ws://192.0.2.10:3200/ws"]);
  });

  it("hud.caption を受けると字幕とログに本文を文字列のまま出す", async () => {
    const { element, sockets } = runIndexScript(await fetchIndexHtml());
    const text = "<img src=x onerror=alert(1)>";

    sockets[0].onmessage({
      data: JSON.stringify({ type: "hud.caption", payload: { text, display_ms: 1000 } }),
    });

    expect(element("caption-area").textContent).toBe(text);
    const [entry] = element("log-entries").children as FakeElement[];
    const [typeEl, , textEl] = entry.children as FakeElement[];
    expect(typeEl.textContent).toBe("hud.caption");
    expect(textEl.textContent).toBe(text);
  });

  it("hud.caption の字幕は display_ms の後に消える", async () => {
    const { element, sockets, timers, timerDelays } = runIndexScript(await fetchIndexHtml());

    sockets[0].onmessage({
      data: JSON.stringify({ type: "hud.caption", payload: { text: "字幕", display_ms: 1500 } }),
    });
    expect(element("caption-area").classes.has("visible")).toBe(true);
    expect(timerDelays).toEqual([1500]);

    timers[0]();
    expect(element("caption-area").classes.has("visible")).toBe(false);
  });

  it("bubble.update はログにだけ出し、字幕は変えない", async () => {
    const { element, sockets } = runIndexScript(await fetchIndexHtml());

    sockets[0].onmessage({
      data: JSON.stringify({ type: "bubble.update", payload: { text: "考えています" } }),
    });

    const [entry] = element("log-entries").children as FakeElement[];
    const [typeEl, , textEl] = entry.children as FakeElement[];
    expect(typeEl.textContent).toBe("bubble.update");
    expect(textEl.textContent).toBe("考えています");
    expect(element("caption-area").textContent).toBe("");
    expect(element("caption-area").classes.has("visible")).toBe(false);
  });

  it("接続と切断を表示し、切断後に繋ぎ直す", async () => {
    const { element, sockets, timers } = runIndexScript(await fetchIndexHtml());

    sockets[0].onopen();
    expect(element("status").className).toBe("connected");

    sockets[0].onclose();
    expect(element("status").className).toBe("disconnected");
    expect(sockets.length).toBe(1);

    timers[0]();
    expect(sockets.length).toBe(2);
  });

  it("error では繋ぎ直さない (= 続く close に任せて接続を二重にしない)", async () => {
    const { sockets, timers } = runIndexScript(await fetchIndexHtml());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    sockets[0].onerror(new Error("connection refused"));

    expect(timers).toEqual([]);
    warn.mockRestore();
  });

  // 劣化の帯は /status だけの機能。OBS の PC からも開かれうるこのページは、知らない type として無視し続ける。
  it("hud.degraded は無視する (= 字幕もログも変えず、タイマーも使わない)", async () => {
    const { element, sockets, timers } = runIndexScript(await fetchIndexHtml());

    sockets[0].onmessage({ data: JSON.stringify(HUD_DEGRADED) });

    expect(element("caption-area").textContent).toBe("");
    expect(element("caption-area").classes.has("visible")).toBe(false);
    expect(element("log-entries").children).toEqual([]);
    expect(timers).toEqual([]);

    // 受信の経路が生きていることの確認 (hud.caption は今までどおり字幕とログに出る)
    sockets[0].onmessage({ data: JSON.stringify({ type: "hud.caption", payload: { text: "字幕", display_ms: 1000 } }) });
    expect(element("caption-area").textContent).toBe("字幕");
    expect(element("log-entries").children).toHaveLength(1);
  });
});

/** 劣化が続いているときに V2 が /ws へ配る hud.degraded (Event Envelope ではなく、payload を持たない)。 */
const HUD_DEGRADED = {
  type: "hud.degraded",
  active: [
    { kind: "router_none", count: 3, model: "claude-haiku-4-5", status: 429 },
    { kind: "obs_disconnected", count: 12, model: null, status: null },
  ],
};

/**
 * /status と /bubble/* のインライン script が触る範囲だけを持つ、偽の DOM。
 *
 * WHY: / の FakeElement より多くを持つ。
 *      - textContent への代入は子要素を消す (本物と同じ。帯は毎回これで空にしてから描き直す)
 *      - innerHTML への代入を記録する (帯の描画が HTML として解釈する経路を通っていないことを確かめるため)
 *      - id を付けた要素が getElementById で見つかる (キャラのカードの更新が、帯の追加のあとも動くことを確かめるため)
 */
class FakePage {
  /** getElementById で見つかる要素。HTML に最初からある要素は、聞かれたときに作る。 */
  readonly elements = new Map<string, FakePageElement>();
  /** innerHTML へ代入された文字列を、代入された順に。 */
  readonly innerHtmlWrites: string[] = [];
  readonly body = new FakePageElement(this);
  private readonly selected = new Map<string, FakePageElement>();

  getElementById = (id: string): FakePageElement => {
    const found = this.elements.get(id) ?? new FakePageElement(this);
    this.elements.set(id, found);
    return found;
  };

  createElement = (): FakePageElement => new FakePageElement(this);

  /** 同じセレクタには同じ要素を返す (HTML を解釈しない偽の DOM での、固定の部品の代わり)。 */
  querySelector = (selector: string): FakePageElement => {
    const found = this.selected.get(selector) ?? new FakePageElement(this);
    this.selected.set(selector, found);
    return found;
  };
}

class FakePageElement {
  className = "";
  hidden = false;
  readonly children: Array<FakePageElement | string> = [];
  readonly classes = new Set<string>();
  readonly classList = {
    add: (name: string): void => void this.classes.add(name),
    remove: (name: string): void => void this.classes.delete(name),
  };
  private ownText = "";
  private ownHtml = "";
  private ownId = "";
  private readonly selected = new Map<string, FakePageElement>();

  constructor(private readonly page: FakePage) {}

  /** 子要素があればその文字列をつないだもの (本物の textContent と同じ)。なければ代入された文字列。 */
  get textContent(): string {
    if (this.children.length === 0) return this.ownText;
    return this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join("");
  }

  set textContent(value: string) {
    this.children.length = 0;
    this.ownText = String(value);
    // 本物と同じく、textContent で入れた文字列は innerHTML からはエスケープされて読める (status.html の escapeHtml が使う)。
    this.ownHtml = this.ownText.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  get innerHTML(): string {
    return this.ownHtml;
  }

  set innerHTML(value: string) {
    this.ownHtml = value;
    this.page.innerHtmlWrites.push(value);
  }

  get id(): string {
    return this.ownId;
  }

  set id(value: string) {
    this.ownId = value;
    this.page.elements.set(value, this);
  }

  append(...nodes: Array<FakePageElement | string>): void {
    this.children.push(...nodes);
  }

  appendChild(node: FakePageElement): FakePageElement {
    this.children.push(node);
    return node;
  }

  querySelector(selector: string): FakePageElement {
    const found = this.selected.get(selector) ?? new FakePageElement(this.page);
    this.selected.set(selector, found);
    return found;
  }
}

/**
 * ページのインライン script を実ブラウザなしで動かすための、共通の材料を作る。
 *
 * @param html ページの HTML
 * @param extraGlobals script に渡す、そのページ固有のグローバル
 */
function runPageScript(html: string, extraGlobals: Record<string, unknown> = {}) {
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
  if (!script) throw new Error("HTML にインライン script が見つからない");

  const page = new FakePage();
  const sockets: FakeWebSocket[] = [];
  const timers: Array<() => void> = [];

  runInNewContext(script, {
    document: page,
    WebSocket: class extends FakeWebSocket {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
    },
    location: { protocol: "http:", host: "192.0.2.10:3200" },
    setTimeout: (fn: () => void) => timers.push(fn),
    // 取り消されたタイマーは、テストが後から呼んでも何もしないようにする (ID は timers の位置 + 1)。
    clearTimeout: (id: number) => {
      if (id > 0) timers[id - 1] = () => {};
    },
    console,
    ...extraGlobals,
  });
  return { dom: page, sockets, timers, element: page.getElementById };
}

/** /status のインライン script を動かす。 */
function runStatusScript(html: string) {
  return runPageScript(html);
}

/**
 * /bubble/* のインライン script を、指定の URL のパスで動かす。
 *
 * @param pathname 開いたページのパス (例: /bubble/status/mimi)。モードとキャラはこれから決まる
 */
function runBubbleScript(html: string, pathname: string) {
  return runPageScript(html, { window: { location: { pathname } } });
}

describe("GET /status (劣化の帯)", () => {
  async function fetchStatusHtml(): Promise<string> {
    const res = await fetch(`${baseUrl}/status`);
    expect(res.status).toBe(200);
    return res.text();
  }

  /** 帯の中の項目 (li) を、1 件ずつの文字列にする。 */
  function bandItems(page: ReturnType<typeof runStatusScript>): string[] {
    return (page.element("degraded-list").children as FakePageElement[]).map((li) => li.textContent);
  }

  it("HTML に、最初は隠れている帯の要素がある", async () => {
    const html = await fetchStatusHtml();
    expect(html).toMatch(/<div id="degraded-band"[^>]*\bhidden\b/);
    expect(html).toContain('id="degraded-list"');
  });

  it("hud.degraded の active を、kind の名前・回数・モデル・status で帯に描く", async () => {
    const page = runStatusScript(await fetchStatusHtml());

    page.sockets[0].onmessage({ data: JSON.stringify(HUD_DEGRADED) });

    expect(page.element("degraded-band").hidden).toBe(false);
    expect(bandItems(page)).toEqual(["ルーターの判定失敗3 回連続claude-haiku-4-5HTTP 429", "OBS 未接続12 回連続"]);
    // 部品ごとに class が付く (見た目はこの class で決まる)
    const [first] = page.element("degraded-list").children as FakePageElement[];
    expect((first.children as FakePageElement[]).map((part) => part.className)).toEqual([
      "degraded-kind",
      "degraded-count",
      "degraded-model",
      "degraded-status",
    ]);
  });

  it("13 種の kind のどれにも、日本語の名前が付く (kind の文字列をそのまま出さない)", async () => {
    const page = runStatusScript(await fetchStatusHtml());
    const kinds = [
      "router_none",
      "filler_none",
      "agent_fallback",
      "collab_error",
      "empty_response",
      "refusal",
      "tts_error",
      "pipeline_error",
      "publish_fail",
      "obs_disconnected",
      "voice_studio_down",
      "voice_sender_down",
      "voice_studio_missed",
    ];

    page.sockets[0].onmessage({
      data: JSON.stringify({ type: "hud.degraded", active: kinds.map((kind) => ({ kind, count: 1, model: null, status: null })) }),
    });

    const names = bandItems(page).map((text) => text.replace(/1 回連続$/, ""));
    expect(names).toHaveLength(13);
    for (const [i, kind] of kinds.entries()) {
      expect(names[i]).not.toBe(kind);
      expect(names[i]).not.toContain("_");
    }
  });

  it("モデルと status がない項目は、名前と回数だけを描く", async () => {
    const page = runStatusScript(await fetchStatusHtml());

    page.sockets[0].onmessage({
      data: JSON.stringify({ type: "hud.degraded", active: [{ kind: "tts_error", count: 1, model: null, status: null }] }),
    });

    expect(bandItems(page)).toEqual(["音声合成の失敗1 回連続"]);
  });

  it("active が空の hud.degraded で、帯を隠して項目を消す (回復と失効)", async () => {
    const page = runStatusScript(await fetchStatusHtml());
    page.sockets[0].onmessage({ data: JSON.stringify(HUD_DEGRADED) });
    expect(page.element("degraded-band").hidden).toBe(false);

    page.sockets[0].onmessage({ data: JSON.stringify({ type: "hud.degraded", active: [] }) });

    expect(page.element("degraded-band").hidden).toBe(true);
    expect(bandItems(page)).toEqual([]);
  });

  it("hud.degraded は毎回、前の描画を置き換える (項目を積み上げない)", async () => {
    const page = runStatusScript(await fetchStatusHtml());
    page.sockets[0].onmessage({ data: JSON.stringify(HUD_DEGRADED) });

    page.sockets[0].onmessage({
      data: JSON.stringify({ type: "hud.degraded", active: [{ kind: "refusal", count: 1, model: "gpt-5.4-mini", status: null }] }),
    });

    expect(bandItems(page)).toEqual(["応答の拒否1 回連続gpt-5.4-mini"]);
    expect(page.element("degraded-band").hidden).toBe(false);
  });

  // 値は L2 の失敗に由来する。タグに見える文字列も、書かれたとおりの文字列として出す。
  it("本文を HTML として解釈しない (= kind・モデルにタグが入っていても、文字列のまま)", async () => {
    const page = runStatusScript(await fetchStatusHtml());
    const writesAfterLoad = page.dom.innerHtmlWrites.length;
    const tag = "<img src=x onerror=alert(1)>";

    page.sockets[0].onmessage({
      data: JSON.stringify({ type: "hud.degraded", active: [{ kind: tag, count: 2, model: "<script>alert(1)</script>", status: 503 }] }),
    });

    expect(bandItems(page)).toEqual([`${tag}2 回連続<script>alert(1)</script>HTTP 503`]);
    // 帯の描画では innerHTML を使わない (使えば、代入された文字列が HTML として解釈される)
    expect(page.dom.innerHtmlWrites.length).toBe(writesAfterLoad);
    expect(page.dom.innerHtmlWrites.join("")).not.toContain("<img");
  });

  it("Object のプロトタイプの名前 (constructor など) を kind に使われても、名前の代わりに kind を出す", async () => {
    const page = runStatusScript(await fetchStatusHtml());

    page.sockets[0].onmessage({
      data: JSON.stringify({
        type: "hud.degraded",
        active: [
          { kind: "constructor", count: 1, model: null, status: null },
          { kind: "__proto__", count: 1, model: null, status: null },
        ],
      }),
    });

    expect(bandItems(page)).toEqual(["constructor1 回連続", "__proto__1 回連続"]);
  });

  it("壊れた active や項目があっても落ちず、読める項目だけを描く", async () => {
    const page = runStatusScript(await fetchStatusHtml());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    page.sockets[0].onmessage({
      data: JSON.stringify({
        type: "hud.degraded",
        active: [null, 5, {}, { kind: 3 }, { kind: "tts_error", count: "x", model: 7, status: 1.5 }],
      }),
    });
    expect(bandItems(page)).toEqual(["音声合成の失敗"]);

    // active が配列でなければ、帯は隠れる
    page.sockets[0].onmessage({ data: JSON.stringify({ type: "hud.degraded", active: "tts_error" }) });
    expect(bandItems(page)).toEqual([]);
    expect(page.element("degraded-band").hidden).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  /** 1 件だけの帯を描かせて、その項目の文字列を返す。 */
  async function bandOf(item: object): Promise<string[]> {
    const page = runStatusScript(await fetchStatusHtml());
    page.sockets[0].onmessage({ data: JSON.stringify({ type: "hud.degraded", active: [item] }) });
    return bandItems(page);
  }

  it.each([
    ["voice_studio_down", "irodori_vd", "スタジオのマイク：不調"],
    ["voice_sender_down", "voicevox", "オクタメイド 送り出し：不調"],
    ["voice_studio_missed", "mimi", "スタジオのマイク：ミミ様の声を拾えず"],
    ["voice_studio_missed", "chisame", "スタジオのマイク：ちさめさんの声を拾えず"],
    ["voice_studio_missed", "sakura", "スタジオのマイク：さくらさんの声を拾えず"],
    ["voice_studio_missed", "aruka", "スタジオのマイク：アルカの声を拾えず"],
  ])("声の不調 %s (%s) は「%s」と出し、model は出さない", async (kind, model, label) => {
    expect(await bandOf({ kind, count: 2, model, status: 503 })).toEqual([`${label}2 回連続HTTP 503`]);
  });

  it.each([
    ["表にないキー", "octamaid"],
    ["知らないキー", "zzz"],
    ["プロトタイプの名前", "constructor"],
    ["null", null],
  ])("voice_studio_missed の model が%sなら、名前を出さない", async (_label, model) => {
    expect(await bandOf({ kind: "voice_studio_missed", count: 1, model, status: null })).toEqual([
      "スタジオのマイク：声を拾えず1 回連続",
    ]);
  });

  it("アルカのカードを、最初から並べる", async () => {
    const page = runStatusScript(await fetchStatusHtml());
    const cards = page.element("cards").children as FakePageElement[];
    const aruka = cards.find((card) => card.id === "card-aruka");
    expect(aruka?.innerHTML).toContain("アルカ");
  });

  // L2 は届かなかった文を、READY のカードの metadata (text と voice) に入れる。今のカードがそのまま描く。
  it("READY のカードに、届かなかった文と「届いていません」を描く", async () => {
    const page = runStatusScript(await fetchStatusHtml());

    page.sockets[0].onmessage({
      data: JSON.stringify({
        type: "character.status.update",
        payload: {
          character: "chisame",
          status: "ready",
          metadata: { text: "<b>届かなかった台詞</b>", voice: "届いていません" },
        },
      }),
    });

    expect(page.element("card-chisame").className).toBe("card status-ready");
    const rows = (page.element("meta-chisame").children as FakePageElement[]).map((row) => row.innerHTML);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("text:");
    expect(rows[0]).toContain("&lt;b&gt;届かなかった台詞&lt;/b&gt;");
    expect(rows[1]).toContain("voice:");
    expect(rows[1]).toContain("届いていません");
  });

  // 帯を足しても、今までのキャラの状態カードの更新は変わらない。
  it("character.status.update のカード更新は、帯の追加のあとも動き、hud.degraded はカードを変えない", async () => {
    const page = runStatusScript(await fetchStatusHtml());

    page.sockets[0].onmessage({ data: JSON.stringify(HUD_DEGRADED) });
    expect(page.element("card-mimi").className).toBe("card status-ready");

    page.sockets[0].onmessage({
      data: JSON.stringify({
        type: "character.status.update",
        payload: { character: "mimi", status: "thinking", metadata: null },
      }),
    });

    expect(page.element("card-mimi").className).toBe("card status-thinking");
    expect(page.element("card-mimi").querySelector(".status-badge").textContent).toBe("THINKING");
    // カードの更新は、帯を変えない
    expect(bandItems(page)).toHaveLength(2);
  });

  it("切断と再接続は、帯をそのままにする (再接続の直後に届く hud.degraded が、最新の状態に置き換える)", async () => {
    const page = runStatusScript(await fetchStatusHtml());
    page.sockets[0].onmessage({ data: JSON.stringify(HUD_DEGRADED) });

    page.sockets[0].onclose();
    expect(bandItems(page)).toHaveLength(2);

    page.timers[0]();
    expect(page.sockets).toHaveLength(2);
    // V2 が再起動して状態が空に戻っていれば、接続直後の 1 通 (空の active) で帯が消える
    page.sockets[1].onmessage({ data: JSON.stringify({ type: "hud.degraded", active: [] }) });
    expect(page.element("degraded-band").hidden).toBe(true);
  });
});

// 配信の画面に映るページ。ここへ出すのは声の不調だけで、当たるキャラの status の吹き出しに限る。
// ほかの劣化は、開発者が /status の帯で見る。
describe("GET /bubble/* (声の不調だけを、当たるキャラの status の吹き出しに出す)", () => {
  const STATUS_PATHS = [
    "/bubble/status/mimi",
    "/bubble/status/chisame",
    "/bubble/status/sakura",
    "/bubble/status/octamaid",
  ];
  const ALL_PATHS = [
    ...STATUS_PATHS,
    "/bubble/raisehand/mimi",
    "/bubble/raisehand/chisame",
    "/bubble/raisehand/sakura",
    "/bubble/content",
  ];

  const item = (kind: string, model: string | null = null) => ({ kind, count: 1, model, status: null });
  const SENDER_DOWN = item("voice_sender_down", "voicevox");
  const STUDIO_DOWN = item("voice_studio_down", "irodori_vd");
  const missed = (character: string) => item("voice_studio_missed", character);

  // 声の道に関係ない 10 種。model が自分のキャラの slug でも、吹き出しには当たらない。
  const OTHER_KINDS = [
    "router_none",
    "filler_none",
    "agent_fallback",
    "collab_error",
    "empty_response",
    "refusal",
    "tts_error",
    "pipeline_error",
    "publish_fail",
    "obs_disconnected",
  ];

  /** /bubble/* のページを開いて、帯と合図を送る操作と、見えている中身を返す。 */
  async function openBubble(path: string) {
    const html = await (await fetch(`${baseUrl}${path}`)).text();
    const page = runBubbleScript(html, path);
    const root = page.dom.querySelector(".bubble-area");
    const textOf = (selector: string): string => page.dom.querySelector(selector).textContent;
    const receive = (socket: number, message: object): void =>
      page.sockets[socket].onmessage({ data: JSON.stringify(message) });
    return {
      ...page,
      root,
      /** hud.degraded を受け取らせる。 */
      degraded: (active: object[], socket = 0) => receive(socket, { type: "hud.degraded", active }),
      /** bubble.update を受け取らせる。 */
      update: (payload: object, traceId = "t-1") => receive(0, { type: "bubble.update", trace_id: traceId, payload }),
      /** 予約されているタイマー (安全弁など) を、すべて発火させる。 */
      runTimers: () => page.timers.slice().forEach((fire) => fire()),
      isVisible: (): boolean => root.classes.has("visible"),
      isRed: (): boolean => root.classes.has("visible") && root.classes.has("voice-trouble"),
      shown: () => ({
        character: textOf(".bubble-character"),
        text: textOf(".bubble-text"),
        step: textOf(".bubble-step"),
      }),
    };
  }

  /** そのキャラの status の吹き出しに出る「思考中」の合図。 */
  const thinking = (character: string) => ({ character, category: "speech_status", step: "thinking", text: "考え中" });

  /** 帯を 1 通だけ送って、赤くなった status の吹き出しのキャラを返す。 */
  async function redCharacters(active: object[]): Promise<string[]> {
    const red: string[] = [];
    for (const path of STATUS_PATHS) {
      const bubble = await openBubble(path);
      bubble.degraded(active);
      if (bubble.isRed()) red.push(path.split("/").pop()!);
    }
    return red;
  }

  it.each(ALL_PATHS)("%s は、声に関係ない 10 種の帯では何も描かず、エラーも出さない", async (path) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bubble = await openBubble(path);
    const character = path.split("/").pop()!;

    bubble.degraded(OTHER_KINDS.map((kind) => item(kind, character)));

    expect(bubble.root.classes.size).toBe(0);
    expect(bubble.shown()).toEqual({ character: "", text: "", step: "" });
    expect(bubble.timers).toEqual([]);
    expect(error).not.toHaveBeenCalled();
    // 「知らない mode」の警告は出ない (出るなら、hud.degraded を bubble として扱い始めている)
    expect(warn).not.toHaveBeenCalled();

    // 対照: このページが描く bubble.update なら、同じ経路で描かれる (= 上の無表示は、受信が死んでいたからではない)
    const [, , mode] = path.split("/");
    bubble.update(
      mode === "raisehand"
        ? { character, category: "raisehand", step: "handraise", text: "挙手" }
        : mode === "status"
          ? thinking(character)
          : { character: "mimi", category: "speech_content", step: "speaking", text: "発話" },
    );
    expect(bubble.isVisible()).toBe(true);
    error.mockRestore();
    warn.mockRestore();
  });

  it("声に関係ない帯と空の帯は、出ている「思考中」を変えない", async () => {
    const bubble = await openBubble("/bubble/status/mimi");
    bubble.update(thinking("mimi"));
    const before = bubble.shown();

    bubble.degraded(OTHER_KINDS.map((kind) => item(kind, "mimi")));
    bubble.degraded([]);

    expect(bubble.isVisible()).toBe(true);
    expect(bubble.isRed()).toBe(false);
    expect(bubble.shown()).toEqual(before);
  });

  it.each(ALL_PATHS.filter((path) => !STATUS_PATHS.includes(path)))("%s は声の不調の帯でも何も描かない", async (path) => {
    const bubble = await openBubble(path);

    bubble.degraded([SENDER_DOWN, STUDIO_DOWN, missed("mimi"), missed("chisame")]);

    expect(bubble.root.classes.size).toBe(0);
    expect(bubble.shown()).toEqual({ character: "", text: "", step: "" });
  });

  it.each([
    ["送り出しの不調はオクタメイドだけ", [SENDER_DOWN], ["octamaid"]],
    ["スタジオの不調は 3 人だけ", [STUDIO_DOWN], ["mimi", "chisame", "sakura"]],
    ["一人だけの不調はその人だけ", [missed("chisame")], ["chisame"]],
    ["吹き出しのないアルカの不調は、どこにも出ない", [missed("aruka")], []],
    ["2 つの帯が同時なら、それぞれ当たるキャラ", [SENDER_DOWN, missed("sakura")], ["sakura", "octamaid"]],
    ["両方の道が不調なら 4 人とも", [STUDIO_DOWN, SENDER_DOWN], ["mimi", "chisame", "sakura", "octamaid"]],
  ])("%s が赤くなる", async (_label, active, expected) => {
    expect(await redCharacters(active)).toEqual(expected);
  });

  it.each([
    ["/bubble/status/octamaid", [SENDER_DOWN], "オクタメイド", "送り出し\n不調"],
    ["/bubble/status/mimi", [STUDIO_DOWN], "ミミ・オクタヴィア", "スタジオのマイク\n不調"],
    ["/bubble/status/chisame", [missed("chisame")], "波心ちさめ", "スタジオのマイク\n声を拾えず"],
    // L2 が missed を消す前に道の不調が出る瞬間は、道の不調を出す。
    ["/bubble/status/sakura", [missed("sakura"), STUDIO_DOWN], "八重笠さくら", "スタジオのマイク\n不調"],
  ])("%s は名前と、「どこが」「どうなったか」の 2 行を出す", async (path, active, character, text) => {
    const bubble = await openBubble(path);

    bubble.degraded(active);

    expect(bubble.shown()).toEqual({ character, text, step: "" });
  });

  it("「思考中」は、帯が出た時点で不調の表示に替わり、前の安全弁でも消えない", async () => {
    const bubble = await openBubble("/bubble/status/octamaid");
    bubble.update(thinking("octamaid"));
    expect(bubble.shown().step).toBe("思考中");

    bubble.degraded([SENDER_DOWN]);
    bubble.runTimers();

    expect(bubble.isRed()).toBe(true);
    expect(bubble.shown().text).toBe("送り出し\n不調");
  });

  it("帯がある間は、30 秒の安全弁、done、発話開始の合図、ほかの step でも消さず、書き換えない", async () => {
    const bubble = await openBubble("/bubble/status/mimi");
    bubble.degraded([STUDIO_DOWN]);
    const red = bubble.shown();

    bubble.update(thinking("mimi"), "t-2");
    bubble.update({ character: "mimi", category: "speech_status", step: "answering", text: "応答準備" }, "t-2");
    bubble.update({ character: "mimi", category: "speech_content", step: "speaking", text: "発話" }, "t-2");
    bubble.update({ character: "mimi", category: "speech_status", step: "done", text: "" }, "t-2");
    bubble.runTimers();

    expect(bubble.isRed()).toBe(true);
    expect(bubble.shown()).toEqual(red);
  });

  it("帯から外れたら消し、次の合図は赤ではない通常の表示になる", async () => {
    const bubble = await openBubble("/bubble/status/chisame");
    bubble.degraded([missed("chisame")]);

    // 一人の不調が別の人へ移っても、自分は外れる。
    bubble.degraded([missed("mimi")]);
    expect(bubble.isVisible()).toBe(false);

    bubble.update(thinking("chisame"), "t-2");
    expect(bubble.isVisible()).toBe(true);
    expect(bubble.isRed()).toBe(false);
    expect(bubble.shown().step).toBe("思考中");
  });

  it("つなぎ直した直後の一覧で、赤い表示が戻る", async () => {
    const bubble = await openBubble("/bubble/status/octamaid");
    bubble.degraded([SENDER_DOWN]);

    // V2 の再起動: 切断の間は出したままにし、つなぎ直した直後の 1 通 (空) で消える。
    bubble.sockets[0].onclose();
    expect(bubble.isRed()).toBe(true);
    bubble.timers.at(-1)!();  // 最後に予約されたのが、つなぎ直し
    expect(bubble.sockets).toHaveLength(2);
    bubble.degraded([], 1);
    expect(bubble.isVisible()).toBe(false);

    // 次のつなぎ直しで、不調が続いている一覧が届けば、また赤くなる。
    bubble.sockets[1].onclose();
    bubble.timers.at(-1)!();
    expect(bubble.sockets).toHaveLength(3);
    bubble.degraded([SENDER_DOWN], 2);
    expect(bubble.isRed()).toBe(true);
    expect(bubble.shown().text).toBe("送り出し\n不調");
  });

  it("active がない hud.degraded でも落とさない", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const bubble = await openBubble("/bubble/status/mimi");

    bubble.sockets[0].onmessage({ data: JSON.stringify({ type: "hud.degraded" }) });
    bubble.degraded([null as unknown as object]);

    expect(bubble.root.classes.size).toBe(0);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });
});
