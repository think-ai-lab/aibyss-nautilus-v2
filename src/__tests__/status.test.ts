/**
 * status.test.ts — Phase 0.5-B-α: Character Status Dashboard smoke test
 *
 * public/status.html の構造的な妥当性を確認する。実 HTTP サーバや SSE 接続は
 * テストしない (= 動作確認は pnpm dev + ブラウザで実施)。本テストは「dashboard
 * 用 HTML が必要な要素を持っているか」を保証する軽量 sanity check。
 */

import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DEGRADED_KINDS } from "../events.js";

// events.ts は schema.ts を読み込むが、ここでは検証を使わない。fs アクセスなしで読み込めるようにする。
vi.mock("../schema.js", () => ({
  validateEvent: vi.fn(),
}));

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
    expect(STATUS_HTML).toContain('slug: "aruka"');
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

// L2 の失敗の知らせ (system.degraded) を V2 が hud.degraded にまとめて配り、このページだけが赤い帯に描く。
// 描画の動作は server.routes.test.ts が偽の DOM で確かめる。ここは、ページの文字列として欠けてはいけないものを見張る。
describe("status.html (劣化の帯)", () => {
  /** DEGRADED_LABELS の中の kind (キー) を、書かれた順に取り出す。 */
  function labelKeys(): string[] {
    const body = /const DEGRADED_LABELS = \{([\s\S]*?)\};/.exec(STATUS_HTML)?.[1];
    if (body === undefined) throw new Error("status.html に DEGRADED_LABELS が見つからない");
    return [...body.matchAll(/^\s*([a-z_]+):\s*"[^"]+"/gm)].map((m) => m[1]);
  }

  it("hud.degraded を受けて、帯を描画する", () => {
    expect(STATUS_HTML).toContain("hud.degraded");
    expect(STATUS_HTML).toContain("function renderDegraded");
    expect(STATUS_HTML).toContain('id="degraded-band"');
  });

  it("帯は最初は隠れていて、display: flex に負けずに隠せる", () => {
    // 失敗がなければ何も出さない。hidden 属性は author の display: flex に負けるので、CSS でも隠す。
    expect(STATUS_HTML).toMatch(/id="degraded-band"[^>]*\bhidden\b/);
    expect(STATUS_HTML).toMatch(/#degraded-band\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
  });

  it("kind ごとの日本語の名前が、許可リストの 13 種と過不足なく同じ", () => {
    // V2 が通す kind (events.ts の DEGRADED_KINDS) と、ページの名前の一覧がずれると、
    // 通っているのに名前のない kind (または、来ない名前) ができる。
    expect(labelKeys().sort()).toEqual([...DEGRADED_KINDS].sort());
  });

  it("値は textContent で入れ、プロトタイプの名前を kind の名前に使わない", () => {
    expect(STATUS_HTML).toContain("textContent");
    expect(STATUS_HTML).toContain("Object.hasOwn(DEGRADED_LABELS");
  });

  // スタジオのマイクで作る声の呼び方。オクタメイドは送り出し、ルカは話さないので、載らない。
  it("声の呼び方の表は、スタジオのマイクの 4 人を持つ", () => {
    const body = /const VOICE_CALL_NAMES = \{([\s\S]*?)\};/.exec(STATUS_HTML)?.[1] ?? "";
    expect([...body.matchAll(/^\s*([a-z]+):\s*"([^"]+)"/gm)].map((m) => [m[1], m[2]])).toEqual([
      ["mimi", "ミミ様"],
      ["chisame", "ちさめさん"],
      ["sakura", "さくらさん"],
      ["aruka", "アルカ"],
    ]);
  });

  /** public/ のページを読む。 */
  const readPage = (file: string): string =>
    readFileSync(fileURLToPath(new URL(`../../public/${file}`, import.meta.url)), "utf-8");

  // 帯は /status だけの機能。OBS に映るページが帯の部品を持ち始めないことを見る。
  it("bubble.html と index.html には、帯の部品がない", () => {
    for (const file of ["bubble.html", "index.html"]) {
      expect(readPage(file)).not.toContain("degraded-band");
    }
  });

  // bubble.html は声の不調のためだけに hud.degraded を受ける。開発用の index.html は受けない。
  it("index.html は hud.degraded を扱わない", () => {
    expect(readPage("index.html")).not.toContain("hud.degraded");
  });
});
