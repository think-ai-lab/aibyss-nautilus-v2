/**
 * events.bubble.test.ts — buildHudCaptionFromBubble ユニットテスト
 *
 * schema.ts をモックして fs アクセスなしでテストする。
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildHudCaptionFromBubble } from "../events.js";
import { validateEvent } from "../schema.js";

vi.mock("../schema.js", () => ({
  validateEvent: vi.fn(),
}));

const BUBBLE_UPDATE_BASE = {
  ver: "0.1",
  event_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  ts: "2026-04-05T10:00:00.000Z",
  stream_id: "stream-voice-001",
  session_id: "sess-20260405-abc",
  trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
  type: "bubble.update",
  source: "lab-lounge",
  payload: {
    character: "mimi",
    step: "searching",
    text: "記録を確認中ですわ",
  },
};

describe("buildHudCaptionFromBubble", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(validateEvent).mockReturnValue(undefined);
  });

  it("type が hud.caption である", () => {
    const caption = buildHudCaptionFromBubble(BUBBLE_UPDATE_BASE);
    expect(caption.type).toBe("hud.caption");
  });

  it("source が nautilus-v2 である", () => {
    const caption = buildHudCaptionFromBubble(BUBBLE_UPDATE_BASE);
    expect(caption.source).toBe("nautilus-v2");
  });

  it("payload.text に character と step が含まれる", () => {
    const caption = buildHudCaptionFromBubble(BUBBLE_UPDATE_BASE);
    const text = caption.payload.text as string;
    expect(text).toContain("[mimi]");
    expect(text).toContain("searching");
    expect(text).toContain("記録を確認中ですわ");
  });

  it("searching の display_ms が 3000 である", () => {
    const caption = buildHudCaptionFromBubble(BUBBLE_UPDATE_BASE);
    expect(caption.payload.display_ms).toBe(3000);
  });

  it("thinking の display_ms が 3000 である", () => {
    const event = {
      ...BUBBLE_UPDATE_BASE,
      payload: { ...BUBBLE_UPDATE_BASE.payload, step: "thinking" },
    };
    const caption = buildHudCaptionFromBubble(event);
    expect(caption.payload.display_ms).toBe(3000);
  });

  it("answering の display_ms が 3000 である", () => {
    const event = {
      ...BUBBLE_UPDATE_BASE,
      payload: { ...BUBBLE_UPDATE_BASE.payload, step: "answering" },
    };
    const caption = buildHudCaptionFromBubble(event);
    expect(caption.payload.display_ms).toBe(3000);
  });

  it("speaking の display_ms が 6000 である (Sprint Axis D Block 1: セリフテロップ)", () => {
    const event = {
      ...BUBBLE_UPDATE_BASE,
      payload: { ...BUBBLE_UPDATE_BASE.payload, step: "speaking" },
    };
    const caption = buildHudCaptionFromBubble(event);
    expect(caption.payload.display_ms).toBe(6000);
  });

  it("done の display_ms が 1000 である", () => {
    const event = {
      ...BUBBLE_UPDATE_BASE,
      payload: { ...BUBBLE_UPDATE_BASE.payload, step: "done" },
    };
    const caption = buildHudCaptionFromBubble(event);
    expect(caption.payload.display_ms).toBe(1000);
  });

  it("未知の step は display_ms が 3000 にフォールバック", () => {
    const event = {
      ...BUBBLE_UPDATE_BASE,
      payload: { ...BUBBLE_UPDATE_BASE.payload, step: "web_search" },
    };
    const caption = buildHudCaptionFromBubble(event);
    expect(caption.payload.display_ms).toBe(3000);
  });

  it("stream_id / session_id / trace_id を bubble.update から継承する", () => {
    const caption = buildHudCaptionFromBubble(BUBBLE_UPDATE_BASE);
    expect(caption.stream_id).toBe(BUBBLE_UPDATE_BASE.stream_id);
    expect(caption.session_id).toBe(BUBBLE_UPDATE_BASE.session_id);
    expect(caption.trace_id).toBe(BUBBLE_UPDATE_BASE.trace_id);
  });

  it("links に bubble.update の event_id が含まれる", () => {
    const caption = buildHudCaptionFromBubble(BUBBLE_UPDATE_BASE);
    expect(caption.links).toContain(BUBBLE_UPDATE_BASE.event_id);
  });

  it("position が bottom-center である", () => {
    const caption = buildHudCaptionFromBubble(BUBBLE_UPDATE_BASE);
    expect(caption.payload.position).toBe("bottom-center");
  });

  it("style が規定値を持つ", () => {
    const caption = buildHudCaptionFromBubble(BUBBLE_UPDATE_BASE);
    expect(caption.payload.style).toEqual({
      font_size: 18,
      background: "rgba(0,0,0,0.6)",
      color: "#ffffff",
    });
  });

  it("validateEvent が呼ばれる (G-6)", () => {
    buildHudCaptionFromBubble(BUBBLE_UPDATE_BASE);
    expect(vi.mocked(validateEvent)).toHaveBeenCalledOnce();
  });

  it("validateEvent が例外を投げると buildHudCaptionFromBubble も例外になる", () => {
    vi.mocked(validateEvent).mockImplementationOnce(() => {
      throw new Error("検証エラー");
    });
    expect(() => buildHudCaptionFromBubble(BUBBLE_UPDATE_BASE)).toThrow("検証エラー");
  });

  it("日本語テキストを正確に保持する", () => {
    const text = "過去のデータを参照中です";
    const event = {
      ...BUBBLE_UPDATE_BASE,
      payload: { character: "chisame", step: "searching", text },
    };
    const caption = buildHudCaptionFromBubble(event);
    expect(caption.payload.text).toContain(text);
  });

  it("ver が 0.1 である", () => {
    const caption = buildHudCaptionFromBubble(BUBBLE_UPDATE_BASE);
    expect(caption.ver).toBe("0.1");
  });
});
