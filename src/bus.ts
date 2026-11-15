/**
 * bus.ts — Redis Streams publish / consumer group 管理
 */

import { createClient, type RedisClientOptions, type RedisClientType } from "redis";

export type RedisClient = RedisClientType;

/**
 * V2 が使う Redis クライアントを作る (server.ts の sub / pub と、統合テストが同じ設定で作る)。
 *
 * commandOptions.timeout = 0 (= 命令にタイムアウトを付けない) にしている。
 * WHY: node-redis 6 は命令に既定で 5 秒のタイムアウトを付ける。切断中の命令はオフラインキューに積まれ、
 *      つなぎ直すと流れるが、切断が 5 秒より長く続くと、その前にキューの中で TimeoutError になって捨てられる。
 *      Consumer ループは Redis の失敗の後にやり直すので、待たせておいてつなぎ直した後に流す方が、
 *      切断中に処理した event の字幕 (hud.caption) を出し直しながら失敗のログを積むより素直。
 *      答えない Redis (接続は生きたまま止まった) は、これまでどおり /health の読み取りの鮮度 (stale) が見つける。
 *
 * @param url 接続先 (REDIS_URL)
 * @param options url と commandOptions 以外の設定 (統合テストが再接続の間隔を変えるために使う)
 * @returns 接続前のクライアント (connect() は呼び出し側が呼ぶ)
 */
export function createBusClient(url: string, options: Omit<RedisClientOptions, "url" | "commandOptions"> = {}): RedisClient {
  return createClient({ ...options, url, commandOptions: { timeout: 0 } });
}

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
