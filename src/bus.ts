/**
 * bus.ts — Redis Streams publish / consumer group 管理
 */

import type { createClient } from "redis";

export type RedisClient = ReturnType<typeof createClient>;

const STREAM_KEY = process.env.REDIS_STREAM_KEY ?? "aibyss:events";
const CONSUMER_GROUP = "cg-v2";

/**
 * Consumer Group を作成する。BUSYGROUP は正常動作として無視する (G-4)。
 */
export async function ensureConsumerGroup(client: RedisClient): Promise<void> {
  try {
    // "$" = サーバ起動後の新着メッセージのみ購読
    await client.xGroupCreate(STREAM_KEY, CONSUMER_GROUP, "$", { MKSTREAM: true });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("BUSYGROUP")) throw err;
  }
}

/**
 * Event Envelope を Redis Streams に publish する。
 * フィールド名 "event"、値は UTF-8 エンコード済み JSON 文字列。
 */
export async function publishEvent(
  client: RedisClient,
  event: unknown
): Promise<string> {
  const json = JSON.stringify(event);
  return client.xAdd(STREAM_KEY, "*", { event: json });
}
