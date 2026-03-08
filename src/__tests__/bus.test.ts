/**
 * bus.test.ts — ensureConsumerGroup / publishEvent ユニットテスト
 *
 * Redis クライアントをモックして実接続なしでテストする。
 */

import { describe, it, expect, vi } from "vitest";
import { ensureConsumerGroup, publishEvent } from "../bus.js";
import type { RedisClient } from "../bus.js";

function makeClient(overrides: Partial<{ xGroupCreate: unknown; xAdd: unknown }>): RedisClient {
  return {
    xGroupCreate: vi.fn().mockResolvedValue(undefined),
    xAdd: vi.fn().mockResolvedValue("1234-0"),
    ...overrides,
  } as unknown as RedisClient;
}

describe("ensureConsumerGroup", () => {
  it("xGroupCreate を '$' で呼ぶ", async () => {
    const client = makeClient({});
    await ensureConsumerGroup(client);
    expect(client.xGroupCreate).toHaveBeenCalledWith(
      "aibyss:events",
      "cg-v2",
      "$",
      { MKSTREAM: true }
    );
  });

  it("BUSYGROUP エラーを無視する (G-4)", async () => {
    const client = makeClient({
      xGroupCreate: vi
        .fn()
        .mockRejectedValue(new Error("BUSYGROUP Consumer Group name already exists")),
    });
    await expect(ensureConsumerGroup(client)).resolves.not.toThrow();
  });

  it("BUSYGROUP 以外のエラーは再 throw する", async () => {
    const client = makeClient({
      xGroupCreate: vi.fn().mockRejectedValue(new Error("ERR unknown command")),
    });
    await expect(ensureConsumerGroup(client)).rejects.toThrow("ERR unknown command");
  });
});

describe("publishEvent", () => {
  it("event フィールドに JSON 文字列を渡して xAdd を呼ぶ", async () => {
    const client = makeClient({});
    const event = { type: "hud.caption", ver: "0.1" };
    const msgId = await publishEvent(client, event);
    expect(msgId).toBe("1234-0");
    expect(client.xAdd).toHaveBeenCalledWith("aibyss:events", "*", {
      event: JSON.stringify(event),
    });
  });

  it("日本語テキストを Unicode エスケープせずに保持する", async () => {
    const client = makeClient({});
    const event = { payload: { text: "今日の天気は晴れです。" } };
    await publishEvent(client, event);
    const calledWith = (client.xAdd as ReturnType<typeof vi.fn>).mock.calls[0][2].event as string;
    expect(calledWith).toContain("今日の天気は晴れです。");
    expect(calledWith).not.toContain("\\u");
  });

  it("xAdd が返した message ID をそのまま返す", async () => {
    const client = makeClient({ xAdd: vi.fn().mockResolvedValue("9999-1") });
    const id = await publishEvent(client, {});
    expect(id).toBe("9999-1");
  });
});
