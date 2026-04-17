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

export interface BubbleUpdatePayload {
  character: string;
  step: string;
  text: string;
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
  const payload = ttsDone.payload as TtsDonePayload;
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
  const payload = bubble.payload as BubbleUpdatePayload;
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
