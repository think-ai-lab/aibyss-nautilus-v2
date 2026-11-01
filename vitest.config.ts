/**
 * vitest の設定。テストが手元の .env を開かないようにする。
 *
 * WHY: .env には秘匿値が入りうる。テストの結果がその中身に左右されてはいけないし、テストが
 *      秘匿値のファイルに触る理由もない。.env を開く経路は 2 つあるので、両方を塞ぐ。
 *      - vite は起動時に envDir の .env を読む (VITE_ で始まる値は import.meta.env まで届く)。
 *        既定のリポジトリのルートから、.env を置かないテストのディレクトリへ向ける。
 *      - src/server.ts の dotenv/config は、import されると .env を読んで process.env へ入れる。
 *        DOTENV_CONFIG_PATH を存在しないファイルへ向けて、何も読ませない。
 *
 * REDIS_STREAM_KEY は既定の値へ固定する。
 * WHY: bus.ts と server.ts は読み込みの時点でこの値を読むので、run スクリプトの残りがシェルにあると、
 *      既定のストリームを前提にするテストが赤くなる。別の値が要るテストは vi.stubEnv で差し替える。
 */

import { defineConfig } from "vitest/config";

export default defineConfig({
  envDir: "src/__tests__",
  test: {
    env: {
      DOTENV_CONFIG_PATH: "src/__tests__/.env.not-a-real-file",
      REDIS_STREAM_KEY: "aibyss:events",
    },
  },
});
