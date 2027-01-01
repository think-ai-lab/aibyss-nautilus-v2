# aibyss-nautilus-v2 (V2)

A.I.byss Suite の **観測器（HUD）**。HUD サーバ + OBS オーバーレイ。
`tts.done` / `bubble.update` / `character.status.update` を Redis Streams から購読し、
ブラウザ (WebSocket) へリアルタイムに字幕・吹き出し・キャラクター状態を broadcast する。
`tts.done` からは `hud.caption` を生成して Redis に publish し直し、C2 にも残る。
L2 が LLM・TTS・OBS などの失敗を数えて送る `system.degraded` は、開発者向けの `/status` に赤い帯で出す。声の道の不調（`voice_*` の 3 種）だけは、OBS に映る当たるキャラの status の吹き出しにも赤く出す。

> 深海の潮流（配信の流れ）を読み、配信者がコンテンツに集中できるよう支える観測器。

関連リポジトリ: [L2 = aibyss-lab-lounge](https://github.com/think-ai-lab/aibyss-lab-lounge)（会話ランタイム / 発行元）・[C2 = aibyss-coral-chronicle](https://github.com/think-ai-lab/aibyss-coral-chronicle)（歴史書 / RAG）・[aibyss-workspace](https://github.com/think-ai-lab/aibyss-workspace)（港 / 共通スキーマ）。

> **テスト**: 435 件 (= bus + events + events.bubble + events.degraded + status + bubble + server.routes + server.ws + server.wiring + run-scripts + bus.integration)。bus.integration の 8 件は、テスト専用の Redis（aibyss-workspace の compose の `redis-test`、127.0.0.1:16379）を使い、`REDIS_TEST_URL` がないと skip する（aibyss-workspace の `scripts/check-all.ps1` が起動から片付けまでを行う）
> **いま動くもの**:
> - 字幕: `tts.done` と `bubble.update` から `hud.caption` を作り、Redis に送り、`/` に表示する
> - 吹き出し: 挙手と状態遷移はキャラ別、発話テロップは全キャラ共用。OBS のブラウザソース 8 個で出す
> - キャラの状態: `character.status.update` を `/status` のカードに出す
> - 不調の知らせ: `system.degraded` を `/status` の赤い帯に出す（[確かめ方](#劣化の赤い帯を確かめるstatus)）。声の不調は、当たるキャラの[吹き出し](#声の不調の吹き出しbubblestatus)にも出す
> - 運用: `/health` で状態を返す。Redis が落ちてもつなぎ直し、古いイベントは画面に流さない

### HUD エンドポイント

| URL | 用途 | OBS ブラウザソースサイズ目安 |
|-----|------|----------------------|
| `http://127.0.0.1:3200/` | 字幕 + イベントログ (= 開発用) | フル画面 |
| `http://127.0.0.1:3200/status` | キャラクター状態 dashboard + 劣化の赤い帯 (= 開発者向け、配信外) | フル画面 |
| `http://127.0.0.1:3200/ws` | WebSocket endpoint (= 全 bubble + status が接続) | (= 直接アクセス不要) |
| `http://127.0.0.1:3200/health` | サーバの状態 (= [読み方](#サーバの状態を確かめるhealth)) | (= OBS には置かない) |
| `http://127.0.0.1:3200/bubble/raisehand/{mimi,chisame,sakura}` | キャラ別挙手 bubble (= 3 sources) | 300×200 (= 立ち絵隣) |
| `http://127.0.0.1:3200/bubble/status/{mimi,chisame,sakura,octamaid}` | キャラ別状態遷移 bubble (= 4 sources、thinking/answering/done と声の不調) | 300×200 (= 立ち絵隣) |
| `http://127.0.0.1:3200/bubble/content` | 全キャラ共用発話テロップ (= 1 source、画面下端帯) | 2400×400〜600 |

**OBS browser source 合計 8 個** (= raisehand 3 + status 4 + content 1)。 各 source は WebSocket
で `/ws` に接続、bubble.html / status.html が URL pathname を parse して mode + character
を判定し client-side で filtering する設計。

## セットアップ

**前提**

- Node.js 24 以上（`.nvmrc` は 26。`package.json` の `engines` と合わせている） / pnpm 10 以上（`packageManager` は 10.31.0）
- PowerShell 7.5 以上（`pwsh`）。`scripts/run_dev.ps1` と `scripts/run_prod.ps1` で使う。古い版で開くと先頭の `#Requires` で版が違うと伝えて止まる（Windows に最初から入っている Windows PowerShell 5.1 では動かない）
- Redis（`aibyss-workspace` の `docker compose up -d` で起動）
- `aibyss-workspace` リポジトリが隣のディレクトリに存在する（スキーマ自動探索用）

```bash
# 依存インストール
pnpm install

# 環境変数
cp .env.example .env              # 本番の値（aibyss:events）
cp .env.dev.example .env.dev      # 開発で上書きする差分（aibyss:events-dev）
```

**新しい版は 7 日待つ**: `pnpm-workspace.yaml` の `minimumReleaseAge` で、公開から 7 日たっていない版は入れない（乗っ取られた版は、多くが数日のうちに取り下げられるため）。急ぎで要るときは、同じファイルの `minimumReleaseAgeExclude` に `名前@版` を理由のコメントつきで足し、7 日たったら外す。

### 起動

```powershell
# 開発 (.env の上に .env.dev を重ねる。aibyss:events-dev、L2 dev / C2 dev と同じ)
.\scripts\run_dev.ps1

# 本番 (.env を読む。aibyss:events)
.\scripts\run_prod.ps1
```

`pnpm dev` を直接流すと、読むのは `.env` だけで、起動前の確かめもない。`.env.example` のままなら本番のストリームを読む。ふだんは上の 2 つのスクリプトを使う。

**run スクリプトが止まる条件**: `scripts/run_dev.ps1` と `scripts/run_prod.ps1` は `pnpm dev` の前に設定を確かめ、次のときは起動せず exit 1 で止まる。理由は窓に出る。
`REDIS_STREAM_KEY` はファイルを読んだ後の最終値で判定する（`run_dev.ps1` は `.env.dev` > `.env` > シェルに残った値、`run_prod.ps1` は `.env` > シェルに残った値）。

| スクリプト | 止まる条件 | 理由 |
|-----------|-----------|------|
| `run_dev.ps1` | `.env.dev` がない | dev の設定なしで動かさない |
| `run_dev.ps1` | `REDIS_STREAM_KEY` が未設定、空、空白だけ | V2 は未設定を本番の `aibyss:events` と読む。空の値は既定へ戻らず空の名前のストリームを読むので、どのイベントも届かない |
| `run_dev.ps1` | `REDIS_STREAM_KEY` が `aibyss:events` | dev の V2 が本番のストリームを読み、`hud.caption` を本番へ書き戻す |
| `run_prod.ps1` | `.env` がない | 本番の設定なしで動かさない |
| `run_prod.ps1` | `REDIS_STREAM_KEY` が空、空白だけ | 空の名前のストリームを読むので、本番の字幕が出ない。未設定は既定の `aibyss:events` へ向くので止めない |
| `run_prod.ps1` | `REDIS_STREAM_KEY` が `aibyss:events-dev` | dev のストリームでは本番の字幕が出ない |

## 動作確認

開発のストリームで確かめる。先に `.\scripts\run_dev.ps1` で V2 を起動しておく。

```powershell
# ブラウザで HUD を開く
start http://127.0.0.1:3200

# L2 エミッタでイベントを流す（aibyss-lab-lounge リポジトリで）
$env:REDIS_STREAM_KEY = "aibyss:events-dev"   # この窓だけ開発のストリームへ送る（.env より優先）
uv run python -m lab_lounge.emitter "テスト字幕"
```

字幕エリアにテキストが表示されれば疎通成功。

### サーバの状態を確かめる（`/health`）

`GET /health` は、字幕を届けられる状態かどうかを HTTP ステータスと JSON で返す。
ポートが開いているだけでは分からないこと（Redis へ繋がっているか、Consumer が読み続けているか、どのストリームを読んでいるか）を見るためのもので、起動の点検もこれを読む。

```bash
# Windows PowerShell 5.1 では curl が別のコマンドを指すので curl.exe と書く
curl -s -w "\n%{http_code}\n" http://127.0.0.1:3200/health
```

期待する出力（別の PC の OBS から 8 sources が繋がっている場合）:

```
{"status":"ok","stream":"aibyss:events","ws_clients":{"total":8,"loopback":0,"lan":8}}
200
```

| 状態 | HTTP | 本文 |
|------|------|------|
| `REDIS_URL` が空（Consumer を動かさない設定） | 200 | `{"status":"disabled","stream":"aibyss:events","ws_clients":{...}}` |
| Redis の sub と pub がどちらも ready で、Consumer ループが動いていて、最後の読み取りから 10 秒以内 | 200 | `{"status":"ok","stream":"aibyss:events","ws_clients":{...}}` |
| それ以外（起動時に Redis へ繋がらず再試行している間、Redis が落ちてつなぎ直しを待っている間、Redis が接続を保ったまま答えない間など） | 503 | `{"status":"degraded","stream":"aibyss:events","redis":{"sub":false,"pub":false},"consumer":"stopped","ws_clients":{...}}` |

- `stream`: 読んでいるストリームの名前（`REDIS_STREAM_KEY`。秘匿値ではない）。V2 は dev と prod で同じポートを使うので、`status` が `ok` でも別のモードの V2 が動いていることがある。起動の点検はこの名前を期待と比べる
- `redis.sub` / `redis.pub`: 購読用と発行用の接続が、それぞれコマンドを受けられる状態か
- `consumer`: Consumer ループが動いていれば `running`、動いているのに 10 秒を超えて進んでいなければ `stale`、まだ始まっていないか、想定外の例外で止まっていれば `stopped`。「進んだ」のは、未 ack（PEL）が空で新着の読み取り（`XREADGROUP`）が返ったときと、1 件を片付けた（ack した）とき。読み取りは新着がなくても 2 秒ごとに返るので、`stale` は Redis が落ちているか、接続を保ったまま答えていない（`docker pause` など）か、字幕の publish だけが失敗し続けている（Redis のメモリ不足で `XADD` だけが拒まれる、など）ことを表す。字幕は止まっていて、原因が消えれば再起動なしで `running` に戻る
- `ws_clients`: 開いている WebSocket の数。`loopback` はこの機械から（`127.0.0.1` / `::1` / `::ffff:127.0.0.1`）、`lan` はそれ以外から、`total` はその合計。`/health` は認証なしで LAN に出ることがあるので、接続元のアドレス自体は返さない

**生存確認**: V2 は WebSocket の相手へ 15 秒ごとに ping を送り、次の周期までに pong を返さなかった相手を切る。PC のスリープや NIC の切り替えのように切断の通知なしに消えた相手も、30 秒以内に `ws_clients` の数から消える。ブラウザは自動で pong を返すので、OBS 側の設定は要らない。切られたページは 3 秒後に自分で繋ぎ直す。

**Redis が落ちたとき**: V2 は終了せず、1 秒待ってからつなぎ直し、group の作成からやり直す（group が消えていれば作り直す）。その間の `/health` は 503（`consumer: stale`）で、Redis が戻れば再起動なしで 200 に戻る。publish に失敗した `tts.done` などは ack せずに残し、つなぎ直した後に自分の未 ack（PEL）から読み直して字幕を作り直す（G-5）。publish の後、ack の前に切れたときは、同じ `tts.done` の字幕が 2 回出ることがある（取りこぼさない側に倒しているため）。`ts` が `V2_STALE_EVENT_SEC`（既定 60 秒）より古い event は ack だけにし、字幕も bubble も劣化の帯も流さない（止まっていた間の分を OBS へ一斉に流さないため）。

> **`consumer: stopped` のまま戻らないとき**: Consumer ループが想定外の例外で止まっている。V2 は終了せず `/health` を 503 で返し続けるので、V2 のログの `Consumer ループが想定外の例外で止まりました` を確かめて、V2 を起動し直す。`/health` に繋がらないのは、V2 が起動していないか、ポートが違うとき。

### OBS を別の PC で動かすときの確認

`V2_HUD_HOST=0.0.0.0` で HUD を LAN へ出しているのに OBS に何も映らないときは、次の順に確かめる。
`192.0.2.10` は HUD を動かしている機械のアドレスに読み替える。2 と 3 のコマンドは OBS の PC が macOS の場合の例。

1. **HUD の機械で `ws_clients.lan` を見る。** 0 なら OBS の PC は繋がっていない。繋がった後に OBS の PC がスリープなどで消えた場合も、30 秒以内に数から消える。

   ```bash
   curl -s http://127.0.0.1:3200/health
   ```

2. **OBS の PC から HUD へ届くかを確かめる。** タイムアウトするなら Firewall かネットワークで止まっている。

   ```bash
   curl -s --max-time 3 http://192.0.2.10:3200/health
   ```

3. **OBS の PC の送信元アドレスが Firewall の許可先と同じかを確かめる。** Wi-Fi と有線の両方が繋がっている PC では、HUD へ向かう通信が思っていたのとは別の NIC から出ることがある。

   ```bash
   route -n get 192.0.2.10 | grep interface   # HUD へ向かう通信が出ていく NIC（例: en0）
   ipconfig getifaddr en0                     # その NIC のアドレス。HUD の機械の Firewall ではこれを許可する
   ```

### 劣化の赤い帯を確かめる（`/status`）

L2 は LLM・TTS・OBS などの失敗を種類ごとに数え、続いている間だけ `system.degraded` を Redis へ送る。V2 はそれを種類ごとの最新の状態にまとめ、開発者向けの `/status` の上部に赤い帯で出す。配信の画面に映るページへ出すのは声の 3 種だけで、当たるキャラの `/bubble/status/*` に限る（[声の不調の吹き出し](#声の不調の吹き出しbubblestatus)）。ほかの種類は `/bubble/*` に出さず、`/` はどの種類も出さない。

```
⚠ 劣化中  [ルーターの判定失敗 3 回連続 claude-haiku-4-5 HTTP 429]  [OBS 未接続 12 回連続]
```

`system.degraded` の payload は次の 4 項目だけ（例: `aibyss-workspace/specs/examples/system.degraded.json`）。V2 は 4 項目以外を読まず、`/ws` にも流さない。

| 項目 | 意味 | V2 の検査 |
|------|------|-----------|
| `kind` | 失敗の種類（下の 13 種） | 許可リストにない kind は捨てる |
| `count` | 連続の回数。**0 は回復** | 0 以上の整数でなければ捨てる |
| `model` | 失敗したモデルの ID、または `null`（声の 3 種では、道や声のキー） | 英数字と `. - _ : /` だけ、64 字まで。外れたら `null` にして続ける |
| `status` | HTTP status、または `null` | 100〜599 の整数でなければ `null` にして続ける |

| kind | 帯の名前 | 意味 |
|------|----------|------|
| `router_none` | ルーターの判定失敗 | 発話の振り分けに使う LLM から、判定が得られなかった |
| `filler_none` | つなぎ台詞の生成失敗 | つなぎの一言を作る LLM から、台詞が得られなかった |
| `agent_fallback` | Agent の代替応答 | Agent（道具を使う経路）が失敗し、代わりの応答に切り替えた |
| `collab_error` | 協働の失敗 | 別のキャラへの問いかけ（`ask_character`）が失敗した |
| `empty_response` | 空の応答 | LLM の応答の本文が空だった |
| `refusal` | 応答の拒否 | モデルが回答を拒否した |
| `tts_error` | 音声合成の失敗 | 音声合成（TTS）が失敗した（声の 3 種を送る L2 では、その 3 種で見張らない声だけ） |
| `pipeline_error` | Pipeline 失敗 | 1 ターンの処理が最後まで通らなかった |
| `publish_fail` | イベント送信の失敗 | Redis へのイベントの送信が失敗した |
| `obs_disconnected` | OBS 未接続 | OBS（立ち絵）へ繋がっていない |
| `voice_studio_down` | スタジオのマイク：不調 | スタジオのマイク（irodori で作る声）の道が不調 |
| `voice_sender_down` | オクタメイド 送り出し：不調 | オクタメイドの送り出し（VOICEVOX）の道が不調 |
| `voice_studio_missed` | スタジオのマイク：ちさめさんの声を拾えず | 一人の声だけ作れない。`model` の声のキー（例 `chisame`）から名前を出し、表にないキーなら「スタジオのマイク：声を拾えず」 |

声の 3 種では、帯に `model` を出さない。

- **種類ごとの最新の状態**: V2 は kind ごとに最新の `count` / `model` / `status` だけを持つ。`count` が 0 の知らせ（回復）を受けると、その kind を帯から外す。
- **180 秒の失効**: 続いている間、L2 は同じ kind を 60 秒ごとに送り直す。180 秒（送り直し 3 回分）更新がなければ、V2 が帯から外す。L2 が止まったり回復の知らせを送れなかったりしても、赤い帯が残り続けない。確認は 5 秒ごとなので、実際に消えるのは 180〜185 秒後。
- **配り方**: 一覧が変わったときだけ、`/ws` の全員へ `{"type":"hud.degraded","active":[{"kind":"router_none","count":3,"model":"claude-haiku-4-5","status":429}]}` を送る。`hud.degraded` は V2 からブラウザへだけ流れる。Event Envelope ではなく、Redis にも流れない。`active` は毎回、今続いている全体で、kind の許可リストの順に並ぶ。
- **ページを開き直したとき**: `/ws` へ繋いだ直後にも、今の状態を 1 通送る（劣化がなければ空の `active`）。ページを再読込しても、V2 を再起動して繋ぎ直しても、帯は今の状態に揃う。V2 を再起動すると状態は空に戻り、続いている種類は L2 が 60 秒以内に送り直す。
- **古い知らせ**: `ts` が `V2_STALE_EVENT_SEC`（既定 60 秒）より古い知らせは使わない。

#### 声の不調の吹き出し（`/bubble/status/*`）

声の 3 種の帯があるあいだ、当たるキャラの status の吹き出しは、赤い背景で名前と次の 2 行を出し続ける。見ている人には、事故ではなくマイクの不調として伝わる。2 行目を大きくし、300×200 の source で言葉の途中で折れないようにしてある。

| キャラ | 当たる帯 | 1 行目（どこが） | 2 行目（どうなったか） |
|--------|----------|------|------|
| オクタメイド | `voice_sender_down` | 送り出し | 不調 |
| ミミ様・ちさめさん・さくらさん | `voice_studio_down` | スタジオのマイク | 不調 |
| ミミ様・ちさめさん・さくらさん | `voice_studio_missed`（`model` が自分の声のキー） | スタジオのマイク | 声を拾えず |

- 赤い表示は、30 秒の安全弁でも、`done` や発話開始の合図でも消えない。帯から外れたときに消える（外れ方は上の「`count` 0」と「180 秒の失効」）。消えたあとの表示は、次の合図で新しく出る。
- V2 との接続が切れている間は、赤いまま残る。つなぎ直すと、直後の 1 通で今の状態に揃う。
- アルカは吹き出しがないので、`/status` の帯とカードだけに出る。

帯が出ない・消えないときは、次を確かめる。

| 症状 | 確かめること |
|------|--------------|
| L2 が失敗しているのに帯が出ない | `/health` の `stream` が、L2 の送り先と同じストリームか（dev は `aibyss:events-dev`）。Redis が止まっている間は、L2 も V2 も知らせを届けられない。V2 の窓に `system.degraded の payload が契約の外です` が出ていれば、L2 の送る値が契約と食い違っている（値は出さない） |
| 帯が消えない | 回復（`count` 0）の知らせが届いていなければ、最後の知らせから 180〜185 秒後に消える。それより長く残るなら、L2 が送り直し続けている（失敗が続いている） |
| ページを開いたとき、帯が一瞬遅れて出る | `/ws` へ繋いだ直後の 1 通で描くので、接続が済むまでは出ない（右上が「接続済み」になっているか） |

## real E2E での HUD 確認（Phase 1〜5 完了後）

L2 が real LLM + real TTS で動作している状態では、  
`tts.done` を受信した V2 が **実際の LLM 応答テキスト**を字幕として表示する。

### 確認手順

1. Redis / VOICEVOX / C2 / V2 を開発の設定で起動する（`aibyss-workspace` の `.\scripts\aibyss.ps1 start` でまとめて起動できる）
2. ブラウザで http://127.0.0.1:3200 を開いておく
3. L2 エミッタを実行する

```powershell
# 録音ファイルで（推奨。何度でも同じ声で試せる）。最初の 1 回だけ、VOICEVOX で声のファイルを作る
cd aibyss-lab-lounge
uv run python scripts/generate_smoke_wav.py --output samples/test_q.wav
$env:REDIS_STREAM_KEY = "aibyss:events-dev"   # この窓だけ開発のストリームへ送る
$SID = "hud-$(Get-Date -Format 'HHmmss')"
uv run python -m lab_lounge.emitter --audio-file samples/test_q.wav --stream-id $SID

# または マイク 1 往復
uv run python -m lab_lounge.run_once --stream-id $SID
```

4. ブラウザに字幕が表示されることを確認する
5. C2 で `hud.caption` が保存されたことを確認する

```powershell
(Invoke-RestMethod "http://127.0.0.1:8101/timeline?stream_id=$SID").events |
  Where-Object { $_.type -eq "hud.caption" } | ConvertTo-Json -Depth 4
```

### hud.caption イベントの構造

```json
{
  "type": "hud.caption",
  "source": "nautilus-v2",
  "payload": {
    "text": "<LLM 応答テキスト>",
    "duration_ms": <tts.done の duration_ms>
  },
  "links": ["<tts.done の event_id>"]
}
```

> `hud.caption.payload.text` は `tts.done.payload` から文字起こしを引用します。  
> ダミーモードでは `"ダミー応答: <入力テキスト>"` が表示されます。

## テスト

```bash
pnpm test
```

Redis がなくても流せる（実の Redis を使う `bus.integration` は、`REDIS_TEST_URL` がないと skip する）。手元の `.env` は開かない（`vitest.config.ts` で `envDir` と `DOTENV_CONFIG_PATH` を `.env` のない場所へ向けている）。

`run-scripts.test.ts` だけは本物の PowerShell を使う。Windows で pwsh 7.5 以上があるときに流し、それ以外は skip する。スクリプトを一時ディレクトリへ写し、ダミーの `.env` と記録するだけの偽の `pnpm.cmd` を置いて流すので、手元の `.env` は読まず、サービスも起動しない。

GitHub では、`main` と `ci/` で始まる枝への push、pull request、手動の実行で、`.github/workflows/ci.yml` が Windows で `pnpm typecheck` と `pnpm test` を流す（`aibyss-workspace` は既定の枝を隣に置く）。Redis の統合テスト（`bus.integration`）は GitHub では流れず skip になるので、手元の `check-all.ps1` で流す。

## アーキテクチャ

内部構造の編集可能な詳細図（Consumer ハンドラ・hud.caption publish・WebSocket broadcast・HTTP routes）:
[`../aibyss-workspace/docs/diagrams/nautilus-v2-internals.drawio`](../aibyss-workspace/docs/diagrams/nautilus-v2-internals.drawio)

```mermaid
flowchart TD
    RS["Redis Streams（aibyss:events）"] -->|Consumer Group cg-v2| SV["src/server.ts<br/>（Phase 0.5-L で WebSocket 経由に統一）"]
    SV --> H1["tts.done → buildHudCaption()<br/>→ XADD hud.caption + broadcast"]
    SV --> H2["bubble.update → normalizeBubbleCategory()<br/>→ broadcast（raisehand / speech_status / speech_content）"]
    SV --> H3["character.status.update → broadcast（素通し）"]
    SV --> H4["system.degraded → parseDegradedPayload()<br/>→ 種類ごとの最新の状態（count 0 で消す・180 秒で失効）<br/>→ 変わったときだけ hud.degraded を broadcast"]
    H1 --> WSB["WebSocket broadcast<br/>（/ws、wsClients Set 全員に同報）"]
    H2 --> WSB
    H3 --> WSB
    H4 --> WSB
    WSB --> BH["public/bubble.html<br/>（8 sources、URL pathname で mode + character 判定。hud.degraded は status mode が声の不調だけを出す）"]
    WSB --> SH["public/status.html<br/>（/status dashboard、全キャラ状態 card + 劣化の赤い帯）"]
    WSB --> IH["public/index.html<br/>（開発用、字幕 + event ログ。hud.degraded は無視）"]
```

**Guardrails**

| # | 内容 |
|---|------|
| G-1 | `stream_idx` は Event Envelope に含めない（C2 の専権事項） |
| G-2 | `POST /events` への HTTP 呼び出し禁止。Redis Streams（XADD）のみ |
| G-3 | `seq` を全体ソートキーに使わない。全体順序は C2 の `stream_idx` による |
| G-4 | Consumer Group 再起動時の `BUSYGROUP` エラーを握り潰す |
| G-5 | publish 成功後にのみ `XACK`（処理前・例外時に ACK しない） |
| G-6 | `hud.caption` publish 前にスキーマ検証 |
| G-7 | `trace_id` は将来 W3C Trace Context に揃える（TODO コメント有り） |

## 環境変数一覧

「既定値」は、書かなかったときの値。`.env.example` は本番の値で、開発で変える分は `.env.dev`（雛形は `.env.dev.example`）に書く。

| 変数 | 既定値 | 説明 |
|------|--------|------|
| `REDIS_URL` | `redis://127.0.0.1:6379` | Redis 接続 URL。**未設定時はローカル既定値を自動使用**（`.env` 不要）。空文字列にすると Consumer 無効（`/health` は `disabled`） |
| `REDIS_STREAM_KEY` | `aibyss:events` | Redis Streams キー。空の値は既定へ戻らない（[run スクリプトは止める](#起動)） |
| `V2_HUD_PORT` | `3200` | HUD サーバのポート。空と空白だけは未指定と同じく `3200`。数として読めない値は既定へ戻さず、起動に失敗する |
| `V2_HUD_HOST` | `127.0.0.1` | HUD サーバのバインドホスト。HUD は認証なしなので既定は同じ機械からだけ見える。空と `localhost` も `127.0.0.1` として扱う（空のままだと全 NIC で待ち受け、`localhost` のままだと `::1` で待ち受けて起動の点検と食い違うため）。OBS を別の PC で動かすときは `0.0.0.0` にし、Firewall で受信元をその PC に絞る（OBS の URL は `http://<この機械の IP>:3200/...`、繋がらないときは[確認の手順](#obs-を別の-pc-で動かすときの確認)） |
| `AIBYSS_SCHEMA_PATH` | （自動探索） | `event-envelope-0.1.schema.json` への絶対パス |
| `V2_STALE_EVENT_SEC` | `60` | これより古い event（`ts` で判定）は ack だけにし、字幕も bubble も劣化の帯も流さない。空、0 以下、数として読めない値は 60 |

## Step 6 スモークテスト — V2 の役割と成功判定

> **前提**: `.env.dev.example` を `.env.dev` にコピー済みであること。  
> Redis と開発の C2（8101）が起動済み。`.\scripts\run_dev.ps1` で V2 を起動してから L2 エミッタを実行する（エミッタを流す窓では `$env:REDIS_STREAM_KEY = "aibyss:events-dev"` を先に設定する）。

### V2 成功ログ

```
[v2] HUD サーバ起動: http://127.0.0.1:3200
[v2] Redis 接続完了: redis://127.0.0.1:6379
```

`REDIS_URL` にパスワードがあっても、ログにはスキームとホストとポートだけを出す。

`tts.done` を受信したとき追加で出力するログ（`console.error` ではなく正常フロー）:

```
(ログには出ないが)  → hud.caption が XADD されブラウザへ broadcast される
```

### ブラウザでの確認

1. `http://127.0.0.1:3200` を開く（字幕エリアが白枠＝待機中）
2. L2 エミッタを実行する
3. 字幕エリアに `llm.final.payload.text`（LLM ダミー応答テキスト）が数秒表示されれば **E 条件クリア**
4. 右上のイベントログ欄に `hud.caption` が追記されれば、V2 が字幕を作れている

### C2 タイムラインで V2 分の保存を確認

```powershell
$sid = "L2 エミッタの stream_id"
Invoke-RestMethod "http://127.0.0.1:8101/timeline?stream_id=$sid" | ConvertTo-Json -Depth 5
# type="hud.caption" source="nautilus-v2" で、links に tts.done の event_id を持つ 1 件があることを確認
# (吹き出し bubble.update の字幕も hud.caption になるので、件数はこれより多い)
```

---

## 3. Nautilus-V2（V2）機能概要（将来構想を含む）

> **現状**: 上記のとおり、実装済みなのは HUD（字幕・吹き出し・キャラ状態オーバーレイ）と
> `tts.done` → `hud.caption` の生成・broadcast。以下 3.x はコメント潮流分析・モデレーション等を
> 含む **設計ビジョン**で、多くは未実装。実態と区別して読むこと。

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
    
    → 正史はC2。V2は読み解いて、結果をC2へ書き戻す。

---

## 設計ドキュメント

| ドキュメント | 場所 |
|------------|------|
| システム連携全体図 / イベントライフサイクル | [`../aibyss-workspace/docs/diagrams/`](../aibyss-workspace/docs/diagrams/) |
| システム全体設計（アーキテクチャ） | [`../aibyss-workspace/docs/architecture.md`](../aibyss-workspace/docs/architecture.md) |
| V2 詳細設計 | `../aibyss-workspace/docs/design/nautilus-v2.md` |
| Event Envelope スキーマ | [`../aibyss-workspace/specs/event-envelope-0.1.schema.json`](../aibyss-workspace/specs/event-envelope-0.1.schema.json) |