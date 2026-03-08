# aibyss-nautilus-v2

Walking Skeleton Step 5 — 最小 HUD サーバ。  
`tts.done` を Redis Streams から購読し `hud.caption` を生成、ブラウザ（SSE）へリアルタイムに字幕を表示する。

## セットアップ

**前提**

- Node.js 20+ / pnpm 9+
- Redis（`aibyss-workspace` の `docker compose up -d` で起動）
- `aibyss-workspace` リポジトリが隣のディレクトリに存在する（スキーマ自動探索用）

```bash
# 依存インストール
pnpm install

# 環境変数
cp .env.example .env   # 必要に応じて編集

# 開発サーバ起動
pnpm dev
```

## 動作確認

```bash
# ブラウザで HUD を開く
start http://localhost:3200

# L2 エミッタでイベントを流す（aibyss-lab-lounge リポジトリで）
uv run python -m lab_lounge.emitter "テスト字幕"
```

字幕エリアにテキストが表示されれば疎通成功。

## テスト

```bash
pnpm test
```

Redis 接続不要。全テストはモックベース。

## アーキテクチャ

```
tts.done (Redis Streams)
    │
    ▼ [Consumer Group: cg-v2]
src/server.ts
    │  buildHudCaption() ← src/events.ts
    │  validateEvent()   ← src/schema.ts  (G-6)
    │
    ├─ XADD → hud.caption (Redis Streams)
    └─ SSE broadcast
         │
         ▼
   public/index.html  (ブラウザ字幕 HUD)
```

**Guardrails**

| # | 内容 |
|---|------|
| G-1 | `stream_idx` は Event Envelope に含めない（C2 の専権事項） |
| G-2 | `POST /events` への HTTP 呼び出し禁止。Redis Streams（XADD）のみ |
| G-4 | Consumer Group 再起動時の `BUSYGROUP` エラーを握り潰す |
| G-5 | publish 成功後にのみ `XACK`（処理前・例外時に ACK しない） |
| G-6 | `hud.caption` publish 前にスキーマ検証 |
| G-7 | `trace_id` は将来 W3C Trace Context に揃える（TODO コメント有り） |

## 環境変数一覧

| 変数 | 既定値 | 説明 |
|------|--------|------|
| `REDIS_URL` | `redis://localhost:6379` | Redis 接続 URL。空欄なら Consumer 無効 |
| `REDIS_STREAM_KEY` | `aibyss:events` | Redis Streams キー |
| `V2_HUD_PORT` | `3200` | HUD サーバのポート |
| `AIBYSS_SCHEMA_PATH` | （自動探索） | `event-envelope-0.1.schema.json` への絶対パス |

---

## 3. Nautilus-V2（V2）機能概要

### 3.1 目的

配信中の潮流（コメントの波）を読み、配信者が **コンテンツに集中できる**よう支援する。配信後は、C2を参照して **反省会と次回企画**を加速する。

### 3.2 機能（想定）

- **ライブ中支援（HUD）**
    - コメントのトレンド分析（流速、急増ワード、話題クラスタ）
    - 注目コメントのピックアップ（質問・新規視点・盛り上がり起点）
    - 悪意あるコメントの検出と扱い（ヒューマンインザループ前提）
- **配信後支援（舞台裏）**
    - コメント取得（ライブ後、投稿動画）
    - トレンド集計、話題の変遷、ハイライト抽出
    - 悪意コメントの抽出→許可に基づく削除/ブロック補助
    - 反省会サポート（C2連動：根拠リンクつき）
    - 次回企画会議サポート（C2連動：過去回の成功/失速パターン参照）
- **UI**
    - Webアプリ（HUD）＋チャットベース（対話で分析/提案）

### 3.3 リアルタイム分析の二段構え（安定運用）

- **低遅延レーン（数百ms〜数秒）**
    
    ルール/特徴量中心：流速、語バースト、偏り、急なネガティブ増など
    
- **深掘りレーン（数十秒〜数分）**
    
    埋め込みクラスタリング、重要コメント抽出、後追い要約
    
    → 結果はNOTEとしてC2へ保存（後で反省会に効く）
    

### 3.4 モデレーション（安全運用の段階制御）

自動削除を前提にするほど「誤爆」が痛いので、段階を踏むのが堅い。

1. HUD上で非表示
2. 保留キュー（承認待ち）
3. 自動非表示/タイムアウト（高確度のスパム等）
4. 削除/ブロック（最終手段）

さらに **「なぜそう判断したか（証拠/理由）」を監査ログとしてC2へ保存**

→ 閾値調整・説明責任・心理安全に効く。

### 3.5 何が嬉しいのか（価値）

- **配信者の認知負荷が下がる**（重要な波だけ見れば良い）
- **コミュニティの健全性が上がる**（悪意の処理が“仕組み化”される）
- **反省会が感想戦で終わらない**（C2根拠リンクで検証できる）
- **企画が積み上がる**（過去の潮流パターンが再利用できる）
- **L2の会話品質にも波及**（注目コメント→会話ネタ→盛り上がり）

### 3.6 境界線（非目標）

- V2は「一次情報の正史」を持たない
    
    → 正史はC2。V2は読み解いて操舵し、結果をC2へ書き戻す。