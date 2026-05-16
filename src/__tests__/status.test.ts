/**
 * status.test.ts — Phase 0.5-B-α: Character Status Dashboard smoke test
 *
 * public/status.html の構造的な妥当性を確認する。実 HTTP サーバや SSE 接続は
 * テストしない (= 動作確認は pnpm dev + ブラウザで実施)。本テストは「dashboard
 * 用 HTML が必要な要素を持っているか」を保証する軽量 sanity check。
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const STATUS_HTML = readFileSync(
  fileURLToPath(new URL("../../public/status.html", import.meta.url)),
  "utf-8",
);

describe("status.html (Phase 0.5-B-α)", () => {
  it("有効な HTML5 ドキュメント構造を持つ", () => {
    expect(STATUS_HTML).toContain("<!DOCTYPE html>");
    expect(STATUS_HTML).toContain("</html>");
  });

  it("WebSocket 接続経路 /ws を持つ (= Phase 0.5-L、per-origin 接続上限 6 突破用)", () => {
    expect(STATUS_HTML).toContain("new WebSocket");
    expect(STATUS_HTML).toContain("/ws");
  });

  it("character.status.update event を解釈する", () => {
    // 受信 event の type 判定文字列を含む
    expect(STATUS_HTML).toContain("character.status.update");
  });

  it("KNOWN_CHARACTERS に主要キャラ slug が含まれる", () => {
    // L2 の characters.json と同期した初期表示用リスト
    expect(STATUS_HTML).toContain('slug: "mimi"');
    expect(STATUS_HTML).toContain('slug: "chisame"');
    expect(STATUS_HTML).toContain('slug: "sakura"');
    expect(STATUS_HTML).toContain('slug: "octamaid"');
    expect(STATUS_HTML).toContain('slug: "ruka"');
  });

  it("7 status 値すべてに対する CSS スタイルを持つ", () => {
    // L2 の CharacterStatus enum 7 値すべて
    // Phase 0.5-B-α (5 値): ready / thinking / tool_calling / raisehand / talking
    // Phase 0.5-D-d-1 (+2 値): raisehand_progressing / raisehand_ready
    expect(STATUS_HTML).toContain("status-ready");
    expect(STATUS_HTML).toContain("status-thinking");
    expect(STATUS_HTML).toContain("status-tool_calling");
    expect(STATUS_HTML).toContain("status-raisehand");
    expect(STATUS_HTML).toContain("status-raisehand_progressing");
    expect(STATUS_HTML).toContain("status-raisehand_ready");
    expect(STATUS_HTML).toContain("status-talking");
  });

  it("Phase 0.5-D-d-1 新ステータスに視認性向上のためのアニメーション/ラベルを持つ", () => {
    // RAISEHAND_PROGRESSING は pulse アニメーション (= BG LLM 思考中の鼓動感)
    expect(STATUS_HTML).toContain("pulse-progressing");
    expect(STATUS_HTML).toContain("@keyframes pulse-progressing");

    // ラベルはルカが HUD で approval タイミングを判断するための記号付き
    // RAISEHAND_PROGRESSING: 「…」で思考中を示唆
    expect(STATUS_HTML).toContain("RH_PROGRESSING");
    // RAISEHAND_READY: 「✓」で準備完了、approval 待ちを示唆
    expect(STATUS_HTML).toContain("RH_READY ✓");
  });

  it("XSS 防止のため textContent でエスケープしている", () => {
    // LLM response (metadata.text) は外部由来なのでエスケープ必須
    expect(STATUS_HTML).toContain("textContent");
    expect(STATUS_HTML).toContain("escapeHtml");
  });

  it("metadata の pose / text を表示する", () => {
    // ルカ要件 (Talking 時の立ち絵 + 発話全文) を満たす表示ロジック
    expect(STATUS_HTML).toContain("metadata.pose");
    expect(STATUS_HTML).toContain("metadata.text");
  });
});
