/**
 * bubble.test.ts — Phase 0.5-H: bubble.html sanity smoke test
 *
 * public/bubble.html の構造的妥当性を文字列マッチで確認する。 status.test.ts と
 * 同パターン (= readFileSync + string match)。 実ブラウザでの DOM 動作 / SSE
 * dispatch は E2E 検証範囲のため、本テストでは「mode 切替 + character filter +
 * 後方互換 mapping の logic が消失していない」ことを保証する軽量 sanity check。
 *
 * Phase 0.5-H で導入された設計:
 * - 8 sources で単一 bubble.html を共有 (= URL pathname parse)
 * - mode-{raisehand,status,content} + char-<slug> の body class 切替
 * - mode-content の character bypass (= 全キャラ共用)
 * - mode-raisehand の ttl_ms ハンドリング (= 既存 Phase 0.5-E 踏襲)
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const BUBBLE_HTML = readFileSync(
  fileURLToPath(new URL("../../public/bubble.html", import.meta.url)),
  "utf-8",
);

describe("bubble.html (Phase 0.5-H)", () => {
  it("有効な HTML5 ドキュメント構造を持つ", () => {
    expect(BUBBLE_HTML).toContain("<!DOCTYPE html>");
    expect(BUBBLE_HTML).toContain("</html>");
  });

  it("WebSocket 接続経路 /ws を持つ (= Phase 0.5-L、per-origin 接続上限 6 突破用)", () => {
    expect(BUBBLE_HTML).toContain("new WebSocket");
    expect(BUBBLE_HTML).toContain("/ws");
  });

  it("URL pathname を parse する logic を含む (= mode + character の決定)", () => {
    expect(BUBBLE_HTML).toContain("window.location.pathname");
    expect(BUBBLE_HTML).toContain("const mode = parts[1]");
    expect(BUBBLE_HTML).toContain("parts[2]");
  });

  it("mode 切替の 3 種類すべてを dispatch logic で扱う", () => {
    // handleBubbleUpdate / isForMe で 3 mode を判定する分岐が存在することを確認。
    // CSS class は `mode-${mode}` テンプレート文字列で動的構築されるため、
    // literal の文字列存在は dispatch 側の `mode === "..."` で間接確認する。
    expect(BUBBLE_HTML).toContain('mode === "raisehand"');
    expect(BUBBLE_HTML).toContain('mode === "status"');
    expect(BUBBLE_HTML).toContain('mode === "content"');
  });

  it("character × usage matrix のキャラ slug 5 種類を含む", () => {
    // CHARACTER_NAMES table に登場する全キャラ (= mimi/chisame/sakura/octamaid/ruka)
    expect(BUBBLE_HTML).toContain('mimi:');
    expect(BUBBLE_HTML).toContain('chisame:');
    expect(BUBBLE_HTML).toContain('sakura:');
    expect(BUBBLE_HTML).toContain('octamaid:');
    expect(BUBBLE_HTML).toContain('ruka:');
  });

  it("category 別判定の 3 値を含む (= raisehand / speech_status / speech_content)", () => {
    // isForMe() の filter ロジックで mode と category の対応を判定
    expect(BUBBLE_HTML).toContain('"raisehand"');
    expect(BUBBLE_HTML).toContain('"speech_status"');
    expect(BUBBLE_HTML).toContain('"speech_content"');
  });

  it("後方互換 mapping normalizeCategory を維持 (= 旧 speech/handraise 名対応)", () => {
    // L2 deploy 順序乱れ時の二重防衛、Phase 0.5-E 設計を継承
    expect(BUBBLE_HTML).toContain("function normalizeCategory");
    expect(BUBBLE_HTML).toContain('"speech"');     // 旧名 → "speech_status"
    expect(BUBBLE_HTML).toContain('"handraise"');  // 旧名 → "raisehand"
  });

  it("キャラアクセントカラー (.char-*) を 4 主要キャラ分定義", () => {
    // body.char-* と .bubble-area.char-* の両方で border-left-color を定義
    // (= raisehand/status は body 固定、content は動的切替)
    expect(BUBBLE_HTML).toContain("char-mimi");
    expect(BUBBLE_HTML).toContain("char-chisame");
    expect(BUBBLE_HTML).toContain("char-sakura");
    expect(BUBBLE_HTML).toContain("char-octamaid");
  });

  it("mode-content の character bypass logic を含む (= 全キャラ共用)", () => {
    // content mode のみ「character は問わず全キャラの speech_content を受信」
    // 順次処理前提なので衝突原理的になし
    expect(BUBBLE_HTML).toContain('mode === "content"');
    // 共用 mode で character ごとにアクセントカラー切替するための CHAR_CLASSES 配列
    expect(BUBBLE_HTML).toContain("CHAR_CLASSES");
  });

  it("raisehand mode の ttl_ms ハンドリング + 永続表示 fallback を含む", () => {
    // dispatcher の denied/lapsed: ttl_ms=2000 → 自動非表示
    // handraise: ttl_ms=null → approval まで永続 (= 10 分 safety fallback、Phase 0.5-L-7)
    // 旧 60 秒 (= Phase 0.5-E) では L2 lapse 300 秒より先に発火して raisehand bubble が
    // 予期せず消える事象が発生したため、L-7 で 600 秒に延長。
    expect(BUBBLE_HTML).toContain("ttl_ms");
    expect(BUBBLE_HTML).toContain("RAISEHAND_SAFETY_MS");  // 定数化
    expect(BUBBLE_HTML).toContain("600000");  // safety timer (= 10 分、L-7 で 60000 から拡張)
  });

  it("status mode の stepping logic を維持 (= Phase 0.5-E 既存踏襲)", () => {
    // thinking → searching → answering → speaking → done の lifecycle、
    // 同 trace_id 内で逆方向 step は無視する制御
    expect(BUBBLE_HTML).toContain("STATUS_STEP_ORDER");
    expect(BUBBLE_HTML).toContain('"thinking"');
    expect(BUBBLE_HTML).toContain('"searching"');
    expect(BUBBLE_HTML).toContain('"answering"');
    expect(BUBBLE_HTML).toContain('"speaking"');
    expect(BUBBLE_HTML).toContain('"done"');
  });

  // Phase 0.5-H-6: content mode を Phase 0.5-E 速報 speech_content と同じ下端帯
  // スタイルに復元 (= 中央寄せだと立ち絵が覆われ、配信品質低下)。
  it("content mode は下端帯配置 (= bottom: 24px + left/right: 24px、Phase 0.5-E 同等)", () => {
    expect(BUBBLE_HTML).toContain("bottom: 24px");
    expect(BUBBLE_HTML).toContain("left: 24px");
    expect(BUBBLE_HTML).toContain("right: 24px");
  });

  it("content mode は自然サイズ + flexbox 解除 (= 全画面 fill 解除)", () => {
    // top/width/height: auto と display: block の指定が含まれる
    expect(BUBBLE_HTML).toContain("top: auto");
    expect(BUBBLE_HTML).toContain("width: auto");
    expect(BUBBLE_HTML).toContain("height: auto");
    expect(BUBBLE_HTML).toContain("display: block");
  });

  it("content mode のフォントサイズが Phase 0.5-E に完全復元 (= character 36px / text 52px)", () => {
    // body.mode-content .bubble-character: 36px
    // body.mode-content .bubble-text: 52px / line-height 1.5
    // padding: 32px 48px は raisehand/status 共通の default なので別途確認
    expect(BUBBLE_HTML).toMatch(/body\.mode-content \.bubble-character\s*\{[^}]*font-size:\s*36px/);
    expect(BUBBLE_HTML).toMatch(/body\.mode-content \.bubble-text\s*\{[^}]*font-size:\s*52px/);
    expect(BUBBLE_HTML).toMatch(/body\.mode-content \.bubble-text\s*\{[^}]*line-height:\s*1\.5/);
  });

  // Phase 0.5-K: approval 時に raisehand bubble を能動的に消すロジックが存在することを確認。
  // L2 側 (dispatcher.py の _approve_after_bg_complete) から step="approved" の
  // bubble.update が発行される設計に対応する V2 側の hide ハンドラ。
  it("raisehand mode は step=approved を受信したら即 hide する (= Phase 0.5-K)", () => {
    // STEP_LABELS に approved が含まれる (= unknown step ではない、明示的に handle)
    expect(BUBBLE_HTML).toContain("approved:");
    // showRaisehand 内に step === "approved" 分岐があり hideBubble を呼ぶ
    expect(BUBBLE_HTML).toMatch(/step === "approved"[\s\S]*?hideBubble\(\)/);
  });

  // Phase 0.5-K-3: status mode は自キャラの speech_content を受信したら hide する
  // (= 発話開始 → status は主役を譲る、content bubble に切替)。
  it("status mode は自キャラの speech_content を受信したら hide する (= Phase 0.5-K-3)", () => {
    // isForMe: status mode で speech_content も受信 (= 自キャラ限定)
    expect(BUBBLE_HTML).toMatch(/mode === "status"[\s\S]*?speech_status[\s\S]*?speech_content/);
    // handleBubbleUpdate: status mode で speech_content event は hideBubble に振り分け
    expect(BUBBLE_HTML).toMatch(/mode === "status"[\s\S]*?speech_content[\s\S]*?hideBubble\(\)/);
  });

  // Phase 0.5-K-5: content mode は speech_status done event を hide signal として受信する
  // (= 発話終了 5 秒後の終了 signal、立ち絵 neutral 戻しと同 timing で content bubble も消える)。
  it("content mode は speech_status done event を hide signal として扱う (= Phase 0.5-K-5)", () => {
    // isForMe: content mode で speech_content + speech_status done を受信
    expect(BUBBLE_HTML).toMatch(/mode === "content"[\s\S]*?speech_content[\s\S]*?speech_status[\s\S]*?"done"/);
    // handleBubbleUpdate: content mode で speech_status done event は hideBubble に振り分け
    expect(BUBBLE_HTML).toMatch(/mode === "content"[\s\S]*?speech_status[\s\S]*?"done"[\s\S]*?hideBubble\(\)/);
  });

  // 声の不調は status の吹き出しにも出す。キャラと道の対応は L2 の声の作り方 (characters.py) に合わせる。
  // アルカは吹き出しがないので、表に載らない。
  it("声の不調の表は、オクタメイドが sender、3 人が studio", () => {
    const body = /const VOICE_PATHS = \{([\s\S]*?)\};/.exec(BUBBLE_HTML)?.[1] ?? "";
    expect(Object.fromEntries([...body.matchAll(/^\s*([a-z]+):\s*"([a-z]+)"/gm)].map((m) => [m[1], m[2]]))).toEqual({
      mimi: "studio",
      chisame: "studio",
      sakura: "studio",
      octamaid: "sender",
    });
  });

  // 赤の指定がキャラ別のアクセントカラーに負けると、赤くならない。
  it("声の不調の赤い表示は、status mode に限った指定を持つ", () => {
    expect(BUBBLE_HTML).toMatch(/body\.mode-status \.bubble-area\.voice-trouble\s*\{[^}]*border-left-color:\s*#e44/);
    expect(BUBBLE_HTML).toContain("hud.degraded");
  });

  // 1 行の文のままだと「スタジオのマ / イク：不調」のように言葉の途中で折れて、一目で読めなかった。
  // 折り返さない指定なので、字を大きくしたり文を長くしたりすると、今度は右へはみ出す。
  it("声の不調の 2 行は、300x200 の source で折れず、はみ出さない", () => {
    const red = String.raw`body\.mode-status \.bubble-area\.voice-trouble`;
    const px = (selector: string, property: string): number =>
      Number(new RegExp(`${red}${selector}\\s*\\{[^}]*${property}:[^;]*?(\\d+)px;`).exec(BUBBLE_HTML)?.[1]);
    const body = /function voiceTroubleText\([\s\S]*?\n    \}/.exec(BUBBLE_HTML)?.[0] ?? "";
    const texts = [...body.matchAll(/"([^"]*\\n[^"]*)"/g)].map((m) => m[1].split("\\n"));
    const room = 300 - 10 - 2 * px("", "padding"); // 左の線 (10px) と左右の余白を引いた幅

    expect(texts).toHaveLength(3);
    expect(BUBBLE_HTML).toMatch(new RegExp(`${red} \\.bubble-text\\s*\\{[^}]*white-space:\\s*pre;`));
    for (const [where, what] of texts) {
      // 全角 1 字の幅は、字の大きさと同じ
      expect(where.length * px(" \\.bubble-text::first-line", "font-size")).toBeLessThanOrEqual(room);
      expect(what.length * px(" \\.bubble-text", "font-size")).toBeLessThanOrEqual(room);
    }
  });

  // アルカは表示名の table と 2 種類のアクセントカラーに加え、content mode が動的に切り替える
  // CHAR_CLASSES にも載っていないと、前のキャラの色が残る。
  // "ruka:" の部分一致は aruka でも通ってしまうので、値まで含めて確認する。
  it("アルカの表示名とアクセントカラーを定義し、content mode の切替対象に含める", () => {
    expect(BUBBLE_HTML).toMatch(/\baruka:\s+"アルカ"/);
    expect(BUBBLE_HTML).toMatch(/body\.char-aruka\s+\.bubble-area[^{]*\{\s*border-left-color/);
    expect(BUBBLE_HTML).toMatch(/body\.char-aruka\s+\.bubble-character[^{]*\{\s*color/);
    expect(BUBBLE_HTML).toMatch(/const CHAR_CLASSES = \[[^\]]*"char-aruka"/);
  });

  // 長尺セリフ（最長 41 秒）が表示の途中で消えないよう、content mode の safety timer は 60 秒。
  // RAISEHAND_SAFETY_MS の 600000 も文字列 "60000" を含むので、部分一致ではなく代入文で確認する。
  it("content mode の safety timer は 60 秒 (= 長尺セリフでも切れない)", () => {
    expect(BUBBLE_HTML).toMatch(/contentSafetyTimer = setTimeout\(\(\) => hideBubble\(\), 60000\)/);
  });
});
