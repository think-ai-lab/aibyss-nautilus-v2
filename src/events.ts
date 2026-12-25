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

// ── system.degraded (L2 → V2) と hud.degraded (V2 → ブラウザ) ─────────────

/**
 * system.degraded の kind の許可リスト。
 *
 * WHY: L2 (degradation.py) が数える失敗の種類と同じ 13 種。V2 はここにない kind を捨てる。
 *      /status の帯へ出すのは許可リストを通った値だけにして、L2 が想定外の文字列を送っても
 *      そのまま画面へ出さない。status.html の日本語の名前の一覧とは、status.test.ts が本数を突き合わせる。
 *
 * 末尾の 3 種 (voice_*) は、声の道の不調。これだけは /status の帯に加えて、bubble.html が
 * 当たるキャラの status の吹き出しにも出す。voice_studio_missed の model は、拾えなかった声の
 * キー (キャラの slug) が入る。
 */
export const DEGRADED_KINDS = [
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
] as const;

export type DegradedKind = (typeof DEGRADED_KINDS)[number];

/**
 * 1 種類ぶんの劣化の状態。system.degraded の payload と、hud.degraded の active の 1 件は同じ 4 項目。
 * 例外の本文や URL は入らない (L2 が送らない約束で、V2 も payload のそれ以外の項目を読まない)。
 */
export interface DegradedItem {
  kind: DegradedKind;
  /** 連続の回数。0 は回復 (V2 は 0 を受けると、その kind を帯から外す)。 */
  count: number;
  /** 失敗したモデルの ID。分からなければ null。 */
  model: string | null;
  /** HTTP status。分からなければ null。 */
  status: number | null;
}

/**
 * V2 → ブラウザの WebSocket だけで流れる、今続いている劣化の一覧 (毎回、全体を送る)。
 * Event Envelope ではなく、Redis にも流れない。
 */
export interface HudDegradedMessage {
  type: "hud.degraded";
  active: DegradedItem[];
}

const DEGRADED_KIND_SET: ReadonlySet<string> = new Set(DEGRADED_KINDS);

/**
 * model に使える文字と長さ。L2 の規則と同じ: 英数字と . - _ : / だけ、64 字まで。
 * WHY: モデル名の形をしたものだけを画面へ出す。例外の文言 (空白や引用符を含む) は、通らない。
 *      JS の $ は末尾の改行の前には一致しないので、"abc\n" も通らない。
 */
const DEGRADED_MODEL_PATTERN = /^[A-Za-z0-9._:/-]{1,64}$/;

/** value が許可リストにある kind か。 */
export function isDegradedKind(value: unknown): value is DegradedKind {
  return typeof value === "string" && DEGRADED_KIND_SET.has(value);
}

/**
 * system.degraded の payload を検査して、帯に出せる 4 項目へ直す。
 *
 * - kind が許可リストにない、count が 0 以上の整数でない、payload がオブジェクトでない → null (捨てる)
 * - model が model の規則に合わない (空文字、長すぎる、使えない文字を含む) → null にして続ける
 * - status が HTTP status (100〜599 の整数) でない → null にして続ける
 * - 4 項目以外の項目は読まない (hud.degraded にも載らない)
 *
 * WHY: kind と count は帯の中身そのものなので、読めなければ捨てる。model と status は添え物なので、
 *      読めなくても「劣化している」ことは伝える (捨てると、L2 の小さな不具合で失敗が帯から消える)。
 *      読めなかった値はそのまま出さず、ログにも出さない (例外の本文が混ざりうるため)。
 *
 * @param payload event.payload (信頼しない値。JSON.parse の結果をそのまま渡してよい)
 * @returns 検査を通した 1 件。捨てるときは null
 */
export function parseDegradedPayload(payload: unknown): DegradedItem | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const { kind, count, model, status } = payload as Record<string, unknown>;
  if (!isDegradedKind(kind)) return null;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return null;
  return {
    kind,
    count,
    model: typeof model === "string" && DEGRADED_MODEL_PATTERN.test(model) ? model : null,
    status: typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
  };
}

/**
 * 今続いている劣化の一覧から、/ws へ配る hud.degraded を作る。
 *
 * WHY: 項目は 4 項目だけを写して渡す。呼び出し側の項目に別の値が付いていても、/ws へは出ない。
 */
export function buildHudDegraded(active: readonly DegradedItem[]): HudDegradedMessage {
  return {
    type: "hud.degraded",
    active: active.map(({ kind, count, model, status }) => ({ kind, count, model, status })),
  };
}
