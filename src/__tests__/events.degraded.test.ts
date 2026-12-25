/**
 * events.degraded.test.ts — system.degraded の payload の検査 (parseDegradedPayload) と hud.degraded の組み立て
 *
 * schema.ts をモックして fs アクセスなしでテストする。
 *
 * L2 との契約 (aibyss-workspace の specs/examples/system.degraded.json が例):
 * - payload は kind / count / model / status の 4 項目だけ
 * - kind は 13 種の許可リスト。知らない kind は捨てる
 * - count は 0 以上の整数 (連続の回数。0 は回復)
 * - model は英数字と . - _ : / だけの 64 字まで、または null
 * - status は HTTP status の整数、または null
 */

import { describe, it, expect, vi } from "vitest";
import {
  DEGRADED_KINDS,
  buildHudDegraded,
  isDegradedKind,
  parseDegradedPayload,
  type DegradedItem,
} from "../events.js";

vi.mock("../schema.js", () => ({
  validateEvent: vi.fn(),
}));

/** 契約の 13 種。DEGRADED_KINDS をそのまま写さず、ここで別に書いて突き合わせる。 */
const CONTRACT_KINDS = [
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

const VALID = { kind: "router_none", count: 2, model: "claude-haiku-4-5", status: 429 };

describe("DEGRADED_KINDS", () => {
  // 帯に出す kind の許可リスト。増減は L2 との契約の変更なので、気づかず変わらないよう固定する。
  it("契約の 13 種だけを、この順で持つ", () => {
    expect([...DEGRADED_KINDS]).toEqual(CONTRACT_KINDS);
  });
});

describe("isDegradedKind", () => {
  it.each(CONTRACT_KINDS)("%s は許可する", (kind) => {
    expect(isDegradedKind(kind)).toBe(true);
  });

  it.each([
    ["知らない kind", "unknown_kind"],
    ["空文字", ""],
    ["大文字", "ROUTER_NONE"],
    ["前後の空白", " router_none"],
    ["Object のプロトタイプの名前", "constructor"],
    ["__proto__", "__proto__"],
    ["数", 1],
    ["null", null],
    ["undefined", undefined],
    ["配列", ["router_none"]],
    ["オブジェクト", { kind: "router_none" }],
  ])("%s は許可しない", (_label, value) => {
    expect(isDegradedKind(value)).toBe(false);
  });
});

describe("parseDegradedPayload", () => {
  it("4 項目がそろった payload をそのまま読む", () => {
    expect(parseDegradedPayload(VALID)).toEqual(VALID);
  });

  it.each(CONTRACT_KINDS)("kind %s を読む", (kind) => {
    expect(parseDegradedPayload({ ...VALID, kind })?.kind).toBe(kind);
  });

  it("count 0 (回復) も読む。帯から外すかどうかは、受け取った側が決める", () => {
    expect(parseDegradedPayload({ ...VALID, count: 0 })).toEqual({ ...VALID, count: 0 });
  });

  // 声の不調の model は、モデル ID ではなく道や声のキー。model の規則に合うので、そのまま読める。
  it.each([
    ["voice_studio_down", "irodori_vd"],
    ["voice_sender_down", "voicevox"],
    ["voice_studio_missed", "chisame"],
  ])("%s の model %s を読む", (kind, model) => {
    expect(parseDegradedPayload({ kind, count: 1, model, status: null })).toEqual({
      kind,
      count: 1,
      model,
      status: null,
    });
  });

  it("model と status が null でも読む", () => {
    expect(parseDegradedPayload({ kind: "obs_disconnected", count: 1, model: null, status: null })).toEqual({
      kind: "obs_disconnected",
      count: 1,
      model: null,
      status: null,
    });
  });

  it("model と status の項目がなければ null にする", () => {
    expect(parseDegradedPayload({ kind: "tts_error", count: 1 })).toEqual({
      kind: "tts_error",
      count: 1,
      model: null,
      status: null,
    });
  });

  describe("捨てる (null を返す)", () => {
    it.each([
      ["null", null],
      ["undefined", undefined],
      ["文字列", "router_none"],
      ["数", 42],
      ["配列", [VALID]],
    ])("payload が %s", (_label, payload) => {
      expect(parseDegradedPayload(payload)).toBeNull();
    });

    it.each([
      ["知らない kind (L2 だけ先に種類を足したとき)", "future_kind"],
      ["空文字", ""],
      ["大文字", "ROUTER_NONE"],
      ["数", 7],
      ["null", null],
      ["undefined", undefined],
      ["Object のプロトタイプの名前", "toString"],
    ])("kind が %s", (_label, kind) => {
      expect(parseDegradedPayload({ ...VALID, kind })).toBeNull();
    });

    it("kind の項目がない", () => {
      expect(parseDegradedPayload({ count: 1, model: null, status: null })).toBeNull();
    });

    it.each([
      ["負の数", -1],
      ["小数", 1.5],
      ["文字列", "3"],
      ["null", null],
      ["undefined", undefined],
      ["NaN", Number.NaN],
      ["Infinity", Number.POSITIVE_INFINITY],
      ["安全でない整数", 2 ** 53],
      ["真偽値", true],
      ["配列", [1]],
    ])("count が %s", (_label, count) => {
      expect(parseDegradedPayload({ ...VALID, count })).toBeNull();
    });

    it("count の項目がない", () => {
      expect(parseDegradedPayload({ kind: "router_none", model: null, status: null })).toBeNull();
    });
  });

  describe("model", () => {
    // L2 が使う 3 社のモデル ID の形と、契約が許す文字 (. - _ : /)、64 字ちょうど。
    it.each([
      ["claude-sonnet-5-5"],
      ["claude-haiku-4-5-20251001"],
      ["gpt-5.1"],
      ["gemini-3-pro-preview"],
      ["models/gemini-2.5-flash"],
      ["us.anthropic.model_v1:0"],
      ["a".repeat(64)],
    ])("%s はそのまま読む", (model) => {
      expect(parseDegradedPayload({ ...VALID, model })?.model).toBe(model);
    });

    // 読めない model は捨てるのではなく null にして、「劣化している」ことは伝える。
    // 例外の文言や URL が混ざっていても、画面へ出さない。
    it.each([
      ["空文字", ""],
      ["65 字", "a".repeat(65)],
      ["空白を含む", "claude sonnet"],
      ["例外の文言", "Error: 401 Unauthorized (invalid x-api-key)"],
      ["タグ", "<script>alert(1)</script>"],
      ["引用符", "gpt-5'; --"],
      ["末尾の改行", "gpt-5.1\n"],
      ["日本語", "モデル"],
      ["クエリ付きの URL", "https://api.example.com/v1/messages?key=abc"],
      ["数", 123],
      ["オブジェクト", { id: "gpt-5.1" }],
      ["配列", ["gpt-5.1"]],
    ])("%s は null にして、payload は捨てない", (_label, model) => {
      expect(parseDegradedPayload({ ...VALID, model })).toEqual({ ...VALID, model: null });
    });
  });

  describe("status", () => {
    it.each([[100], [401], [429], [500], [503], [599]])("HTTP status %i はそのまま読む", (status) => {
      expect(parseDegradedPayload({ ...VALID, status })?.status).toBe(status);
    });

    it.each([
      ["99", 99],
      ["600", 600],
      ["0", 0],
      ["負の数", -1],
      ["小数", 429.5],
      ["文字列", "429"],
      ["NaN", Number.NaN],
      ["Infinity", Number.POSITIVE_INFINITY],
      ["真偽値", true],
      ["オブジェクト", { code: 429 }],
    ])("%s は null にして、payload は捨てない", (_label, status) => {
      expect(parseDegradedPayload({ ...VALID, status })).toEqual({ ...VALID, status: null });
    });
  });

  // 例外の本文や URL を、うっかり別の項目名で送ってきても、帯へも /ws へも出ない。
  it("4 項目以外の項目は読まない", () => {
    const parsed = parseDegradedPayload({
      ...VALID,
      error: "Error: connection to https://api.example.com failed",
      text: "読み上げの本文",
      url: "https://api.example.com/v1",
    });
    expect(Object.keys(parsed ?? {}).sort()).toEqual(["count", "kind", "model", "status"]);
    expect(JSON.stringify(parsed)).not.toContain("api.example.com");
    expect(JSON.stringify(parsed)).not.toContain("読み上げの本文");
  });

  it("渡した payload とは別のオブジェクトを返す", () => {
    const payload = { ...VALID };
    const parsed = parseDegradedPayload(payload);
    expect(parsed).not.toBe(payload);
    payload.count = 99;
    expect(parsed?.count).toBe(2);
  });

  it("JSON.parse の結果をそのまま渡せる (__proto__ のキーがあっても、読む 4 項目だけを見る)", () => {
    const payload: unknown = JSON.parse(
      '{"__proto__":{"kind":"tts_error"},"kind":"router_none","count":1,"model":null,"status":null}',
    );
    expect(parseDegradedPayload(payload)).toEqual({ kind: "router_none", count: 1, model: null, status: null });
  });
});

describe("buildHudDegraded", () => {
  it("type が hud.degraded で、active に一覧をそのまま入れる", () => {
    const active: DegradedItem[] = [
      { kind: "router_none", count: 3, model: "claude-haiku-4-5", status: 429 },
      { kind: "obs_disconnected", count: 1, model: null, status: null },
    ];
    expect(buildHudDegraded(active)).toEqual({ type: "hud.degraded", active });
  });

  it("劣化がなければ空の active", () => {
    expect(buildHudDegraded([])).toEqual({ type: "hud.degraded", active: [] });
  });

  // 状態の持ち方が変わって項目に別の値が付いても、/ws へは契約の 4 項目だけが出る。
  it("項目は 4 項目だけを写す", () => {
    const item = { kind: "tts_error", count: 1, model: null, status: null, seenAt: 12345, note: "内部の値" };
    const message = buildHudDegraded([item as DegradedItem]);
    expect(Object.keys(message.active[0]).sort()).toEqual(["count", "kind", "model", "status"]);
    expect(JSON.stringify(message)).not.toContain("12345");
  });

  it("Event Envelope の項目 (event_id など) を持たない", () => {
    const message = buildHudDegraded([]);
    expect(Object.keys(message).sort()).toEqual(["active", "type"]);
  });
});
