/**
 * events.ts — hud.caption イベント構築
 */

import { randomUUID } from "node:crypto";
import { validateEvent } from "./schema.js";

export interface EventEnvelope {
  ver: string;
  event_id: string;
  ts: string;
  stream_id: string;
  session_id: string;
  trace_id: string;
  type: string;
  source: string;
  payload: Record<string, unknown>;
  seq?: number;
  links?: string[];
}

/**
 * Phase 0.5-E (bubble 3 系統分離) で導入された category 値。
 * V2 HUD 側で表示エリアを分岐させる。
 */
export type BubbleCategory = "speech_status" | "speech_content" | "raisehand";

export interface BubbleUpdatePayload {
  character: string;
  step: string;
  text: string;
  /** Phase 0.5-E: V2 HUD 側の表示エリア分岐軸。旧 "speech"/"handraise" も受信側で
   *  normalize される (= 後方互換、normalizeBubbleCategory 参照)。 */
  category?: BubbleCategory | "speech" | "handraise";
  /** dispatcher の denied/lapsed は ttl_ms=2000、handraise は ttl_ms=null (永続) */
  ttl_ms?: number | null;
}

/**
 * Phase 0.5-E: bubble.update payload の category を新 category に正規化する。
 *
 * 旧名 (= Phase 0.5-A〜D で使われていた "speech" / "handraise") を新名
 * ("speech_status" / "raisehand") に変換することで、L2/V2 の deploy 順序が
 * 乱れた場合でも HUD 表示崩れを防ぐ (= 二重防衛、bubble.html 側でも同等の
 * mapping を実装している)。
 *
 * - 未定義 → "speech_status" (default)
 * - "speech" (旧) → "speech_status"
 * - "handraise" (旧) → "raisehand"
 * - 新 3 種類 → そのまま
 * - 未知 → "speech_status" fallback
 */
export function normalizeBubbleCategory(category: string | undefined | null): BubbleCategory {
  if (!category) return "speech_status";
  if (category === "speech") return "speech_status";
  if (category === "handraise") return "raisehand";
  if (
    category === "speech_status" ||
    category === "speech_content" ||
    category === "raisehand"
  ) {
    return category;
  }
  return "speech_status";  // unknown future category fallback
}

export interface TtsDonePayload {
  text: string;
  speaker: string;
  voice: string;
  audio_url: string;
  duration_ms?: number;
  format: string;
  sample_rate: number;
}

/**
 * tts.done イベントから hud.caption イベントを構築する。
 * G-6: publish 前に Event Envelope スキーマ検証を通す。
 */
export function buildHudCaption(ttsDone: EventEnvelope): EventEnvelope {
  // WHY: payload は Record<string, unknown> で、TtsDonePayload とは型が重ならない。
  // 形は envelope の type で保証される前提なので、unknown を経由して読み替える（実行時の挙動は変わらない）。
  const payload = ttsDone.payload as unknown as TtsDonePayload;
  const event: EventEnvelope = {
    ver: "0.1",
    event_id: randomUUID(),
    ts: new Date().toISOString(),
    stream_id: ttsDone.stream_id,
    session_id: ttsDone.session_id,
    // TODO: G-7 将来 W3C Trace Context (traceparent) に揃える
    trace_id: ttsDone.trace_id,
    type: "hud.caption",
    source: "nautilus-v2",
    links: [ttsDone.event_id],
    payload: {
      text: payload.text,
      display_ms: payload.duration_ms ?? 4000,
      position: "bottom-center",
      style: {
        font_size: 18,
        background: "rgba(0,0,0,0.6)",
        color: "#ffffff",
      },
    },
  };
  validateEvent(event);
  return event;
}

const BUBBLE_DISPLAY_MS: Record<string, number> = {
  searching: 3000,
  thinking: 3000,
  answering: 3000,
  speaking: 6000,
  done: 1000,
};

/**
 * bubble.update イベントから開発者向け hud.caption を構築する。
 * G-6: publish 前に Event Envelope スキーマ検証を通す。
 */
export function buildHudCaptionFromBubble(bubble: EventEnvelope): EventEnvelope {
  // WHY: buildHudCaption と同じ理由で、unknown を経由して読み替える。
  const payload = bubble.payload as unknown as BubbleUpdatePayload;
  const step = payload.step ?? "unknown";
  const event: EventEnvelope = {
    ver: "0.1",
    event_id: randomUUID(),
    ts: new Date().toISOString(),
    stream_id: bubble.stream_id,
    session_id: bubble.session_id,
    trace_id: bubble.trace_id,
    type: "hud.caption",
    source: "nautilus-v2",
    links: [bubble.event_id],
    payload: {
      text: `[${payload.character}] ${step}: ${payload.text}`,
      display_ms: BUBBLE_DISPLAY_MS[step] ?? 3000,
      position: "bottom-center",
      style: {
        font_size: 18,
        background: "rgba(0,0,0,0.6)",
        color: "#ffffff",
      },
    },
  };
  validateEvent(event);
  return event;
}
