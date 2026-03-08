/**
 * events.test.ts — buildHudCaption ユニットテスト
 *
 * schema.ts をモックして fs アクセスなしでテストする。
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildHudCaption } from "../events.js";
import { validateEvent } from "../schema.js";

vi.mock("../schema.js", () => ({
  validateEvent: vi.fn(),
}));

const TTS_DONE_BASE = {
  ver: "0.1",
  event_id: "11111111-2222-4333-8444-555555555555",
  ts: "2026-01-01T00:00:00.000Z",
  stream_id: "stream-voice-001",
  session_id: "sess-20260101-abc",
  trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
  type: "tts.done",
  source: "lab-lounge",
  payload: {
    text: "今日の東京の天気は晴れです。",
    speaker: "reimu",
    voice: "ja-JP-NanamiNeural",
    audio_url: "s3://bucket/test.opus",
    duration_ms: 2300,
    format: "opus",
    sample_rate: 24000,
  },
};

describe("buildHudCaption", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(validateEvent).mockReturnValue(undefined);
  });

  it("type が hud.caption である", () => {
    const caption = buildHudCaption(TTS_DONE_BASE);
    expect(caption.type).toBe("hud.caption");
  });

  it("source が nautilus-v2 である", () => {
    const caption = buildHudCaption(TTS_DONE_BASE);
    expect(caption.source).toBe("nautilus-v2");
  });

  it("tts.done のテキストを payload.text にコピーする", () => {
    const caption = buildHudCaption(TTS_DONE_BASE);
    expect(caption.payload.text).toBe("今日の東京の天気は晴れです。");
  });

  it("duration_ms を display_ms に使う", () => {
    const caption = buildHudCaption(TTS_DONE_BASE);
    expect(caption.payload.display_ms).toBe(2300);
  });

  it("duration_ms が未定義なら display_ms は 4000 にフォールバック", () => {
    const event = {
      ...TTS_DONE_BASE,
      payload: { ...TTS_DONE_BASE.payload, duration_ms: undefined },
    };
    const caption = buildHudCaption(event);
    expect(caption.payload.display_ms).toBe(4000);
  });

  it("stream_id / session_id / trace_id を tts.done から継承する", () => {
    const caption = buildHudCaption(TTS_DONE_BASE);
    expect(caption.stream_id).toBe(TTS_DONE_BASE.stream_id);
    expect(caption.session_id).toBe(TTS_DONE_BASE.session_id);
    expect(caption.trace_id).toBe(TTS_DONE_BASE.trace_id);
  });

  it("links に tts.done の event_id が含まれる", () => {
    const caption = buildHudCaption(TTS_DONE_BASE);
    expect(caption.links).toContain(TTS_DONE_BASE.event_id);
  });

  it("position が bottom-center である", () => {
    const caption = buildHudCaption(TTS_DONE_BASE);
    expect(caption.payload.position).toBe("bottom-center");
  });

  it("style が規定値を持つ", () => {
    const caption = buildHudCaption(TTS_DONE_BASE);
    expect(caption.payload.style).toEqual({
      font_size: 18,
      background: "rgba(0,0,0,0.6)",
      color: "#ffffff",
    });
  });

  it("validateEvent が呼ばれる (G-6)", () => {
    buildHudCaption(TTS_DONE_BASE);
    expect(vi.mocked(validateEvent)).toHaveBeenCalledOnce();
  });

  it("validateEvent が例外を投げると buildHudCaption も例外になる", () => {
    vi.mocked(validateEvent).mockImplementationOnce(() => {
      throw new Error("検証エラー");
    });
    expect(() => buildHudCaption(TTS_DONE_BASE)).toThrow("検証エラー");
  });

  it("日本語テキストを正確に保持する", () => {
    const text = "今日の天気は晴れ、気温は 15 度の見込みです。";
    const event = { ...TTS_DONE_BASE, payload: { ...TTS_DONE_BASE.payload, text } };
    const caption = buildHudCaption(event);
    expect(caption.payload.text).toBe(text);
  });

  it("ver が 0.1 である", () => {
    const caption = buildHudCaption(TTS_DONE_BASE);
    expect(caption.ver).toBe("0.1");
  });
});
