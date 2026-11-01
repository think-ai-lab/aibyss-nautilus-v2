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
 * - 不正 URL (= 除外キャラ raisehand / 未知 usage / missing character 等) → 404
 * - /health の状態ごとの応答 (= Redis 未接続、REDIS_URL が空、判定の全分岐)
 *
 * 実 Redis 接続はテストしない (= unit テスト範囲外、E2E 実走で確認)。
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import type { AddressInfo } from "node:net";
import { server, evaluateHealth } from "../server.js";

let baseUrl = "";

type ServerModule = typeof import("../server.js");

// 「Redis を使う設定だが繋がっていない」を作るための REDIS_URL。vitest の中では main() が走らず
// 接続自体をしないが、万一 guard が外れても本物の Redis へ届かないよう閉じたポートを指す。
const UNREACHABLE_REDIS_URL = "redis://127.0.0.1:1";

const freshServers: ServerModule["server"][] = [];

/**
 * REDIS_URL を指定して server.ts を読み直し、ephemeral port で待ち受ける。
 *
 * WHY: server.ts は REDIS_URL を import 時に定数へ読むので、値ごとに module を作り直す。
 *      テストを流す環境の REDIS_URL に結果を左右させないためでもある。
 *
 * @param redisUrl この module に読ませる REDIS_URL
 * @returns 読み直した module と、待ち受け先の URL
 */
async function startFreshServer(redisUrl: string): Promise<{ mod: ServerModule; freshBaseUrl: string }> {
  vi.stubEnv("REDIS_URL", redisUrl);
  vi.resetModules();
  const mod = await import("../server.js");
  freshServers.push(mod.server);
  await new Promise<void>((resolve) => {
    mod.server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = mod.server.address() as AddressInfo;
  return { mod, freshBaseUrl: `http://127.0.0.1:${port}` };
}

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

  it("Redis 未接続 → 503 + degraded (= listen しているだけでは成功にしない)", async () => {
    const { freshBaseUrl } = await startFreshServer(UNREACHABLE_REDIS_URL);
    const res = await fetch(`${freshBaseUrl}/health`);
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      status: "degraded",
      redis: { sub: false, pub: false },
      consumer: "stopped",
    });
  });

  it("REDIS_URL が空 → 200 + disabled (= Consumer を動かさない設定は異常ではない)", async () => {
    const { freshBaseUrl } = await startFreshServer("");
    const res = await fetch(`${freshBaseUrl}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "disabled" });
  });

  it("sub と pub がどちらも ready で Consumer が動いている → 200 + ok", () => {
    expect(
      evaluateHealth({ redisEnabled: true, subReady: true, pubReady: true, consumerRunning: true }),
    ).toEqual({ httpStatus: 200, body: { status: "ok" } });
  });

  // どれか 1 つでも欠けたら字幕は届かないので、1 つずつ落として 503 になることを確かめる。
  it.each([
    ["sub が未接続", { subReady: false, pubReady: true, consumerRunning: true }, "running"],
    ["pub が未接続", { subReady: true, pubReady: false, consumerRunning: true }, "running"],
    ["Consumer が停止", { subReady: true, pubReady: true, consumerRunning: false }, "stopped"],
  ] as const)("%s → 503 + degraded", (_label, inputs, consumer) => {
    expect(evaluateHealth({ redisEnabled: true, ...inputs })).toEqual({
      httpStatus: 503,
      body: {
        status: "degraded",
        redis: { sub: inputs.subReady, pub: inputs.pubReady },
        consumer,
      },
    });
  });

  it("REDIS_URL が空なら接続の状態を見ない", () => {
    expect(
      evaluateHealth({ redisEnabled: false, subReady: false, pubReady: false, consumerRunning: false }),
    ).toEqual({ httpStatus: 200, body: { status: "disabled" } });
  });
});
