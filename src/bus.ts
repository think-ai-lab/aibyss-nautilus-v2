/**
 * bus.ts — Redis Streams publish / consumer group 管理
 */

import type { createClient } from "redis";

export type RedisClient = ReturnType<typeof createClient>;

const STREAM_KEY = process.env.REDIS_STREAM_KEY ?? "aibyss:events";
const CONSUMER_GROUP = "cg-v2";

/**
 * Consumer Group を作成する。BUSYGROUP は正常動作として無視する (G-4)。
 *
 * つなぎ直すたびに呼ぶ。Redis のデータごと group が消えていたとき (NOGROUP) も、ここで作り直す。
 *
 * @param client Redis クライアント
 * @param streamKey 読むストリーム (既定は REDIS_STREAM_KEY)。統合テストが別のストリームを渡す
 * @param group Consumer Group の名前 (既定は cg-v2)
 */
export async function ensureConsumerGroup(
  client: RedisClient,
  streamKey: string = STREAM_KEY,
  group: string = CONSUMER_GROUP,
): Promise<void> {
  try {
    // "$" = サーバ起動後の新着メッセージのみ購読
    await client.xGroupCreate(streamKey, group, "$", { MKSTREAM: true });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("BUSYGROUP")) throw err;
  }
}

/**
 * Event Envelope を Redis Streams に publish する。
 * フィールド名 "event"、値は UTF-8 エンコード済み JSON 文字列。
 *
 * @param client Redis クライアント
 * @param event 送る Event Envelope
 * @param streamKey 送り先のストリーム (既定は REDIS_STREAM_KEY)。統合テストが別のストリームを渡す
 * @returns XADD のメッセージ ID
 */
export async function publishEvent(
  client: RedisClient,
  event: unknown,
  streamKey: string = STREAM_KEY,
): Promise<string> {
  const json = JSON.stringify(event);
  return client.xAdd(streamKey, "*", { event: json });
}
