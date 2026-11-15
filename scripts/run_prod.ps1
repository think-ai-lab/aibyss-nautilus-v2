#Requires -Version 7.5
# ──────────────────────────────────────────────────────────────
# Nautilus V2 — prod プロファイル起動スクリプト
# ──────────────────────────────────────────────────────────────
# 本番運用 / 実配信用の HUD サーバを起動する。
# .env のみ読み込み (.env.dev は触らない)。
#
# 【env 読み込み】
#   .env (本番設定: REDIS_STREAM_KEY=aibyss:events 等)
#   → .env > プロセス環境変数 の優先度 (シェルに残った値はファイルで上書きされる)
#
# 【起動前の検査】
#   REDIS_STREAM_KEY の最終値が dev の 'aibyss:events-dev'、空、空白だけのどれかなら、起動せず exit 1 で止まる。
#   未設定は V2 の既定の 'aibyss:events' へ向くので通す。
#
# 前提:
#   - PowerShell 7.5 以上 (pwsh)。REDIS_STREAM_KEY= の検査には空の値の環境変数が要る (7.4 以前は空の値を入れると
#     環境変数ごと消え、未設定に見えて検査を通る)。5.1 ではこのファイルが読めず文字化けした構文エラーになるので、
#     先頭の #Requires で原因を伝えて止める
#   - Redis が起動中 (aibyss-workspace で docker compose up -d redis)
#   - .env が存在する (cp .env.example .env)
#   - .env で REDIS_STREAM_KEY=aibyss:events になっていること
#     (.env.example のデフォルト値は dev 用のため、本番では書き換えが必要)
#
# 使い方: PowerShell から実行
#   .\scripts\run_prod.ps1
#
# 【dev/prod の違い】
#   prod は本番ストリーム 'aibyss:events' を購読し、本番 L2 の発話を HUD に表示する。
#   dev は 'aibyss:events-dev' を購読するため、dev L2 の発話のみ表示される。
# ──────────────────────────────────────────────────────────────

$ErrorActionPreference = "Stop"

# ── dotenv パーサー (run_dev.ps1 と同一ロジック) ──
function Import-DotEnvFile {
    param(
        [string]$Path,
        [switch]$Override
    )
    if (-not (Test-Path -LiteralPath $Path)) { return }
    foreach ($rawLine in Get-Content -LiteralPath $Path) {
        $line = $rawLine.Trim()
        if (-not $line -or $line.StartsWith("#")) { continue }
        if ($line.StartsWith("export ")) {
            $line = $line.Substring(7).Trim()
        }
        if (-not $line.Contains("=")) { continue }
        $eqIdx = $line.IndexOf("=")
        $key = $line.Substring(0, $eqIdx).Trim()
        $value = $line.Substring($eqIdx + 1).Trim()

        $isQuoted = $false
        if ($value.Length -ge 2) {
            $first = $value[0]
            if ($first -eq '"' -or $first -eq "'") {
                $closeIdx = $value.IndexOf($first, 1)
                if ($closeIdx -gt 0) {
                    $value = $value.Substring(1, $closeIdx - 1)
                    $isQuoted = $true
                }
            }
        }

        if (-not $isQuoted) {
            $spaceHash = $value.IndexOf(" #")
            $tabHash = $value.IndexOf("`t#")
            $commentIdx = -1
            if ($spaceHash -ge 0 -and $tabHash -ge 0) {
                $commentIdx = [Math]::Min($spaceHash, $tabHash)
            } elseif ($spaceHash -ge 0) {
                $commentIdx = $spaceHash
            } elseif ($tabHash -ge 0) {
                $commentIdx = $tabHash
            }
            if ($commentIdx -ge 0) {
                $value = $value.Substring(0, $commentIdx).TrimEnd()
            }
        }

        if ($Override -or -not [Environment]::GetEnvironmentVariable($key, "Process")) {
            [Environment]::SetEnvironmentVariable($key, $value, "Process")
        }
    }
}

# WHY: パスは -LiteralPath で渡す。既定では [ ] をワイルドカードと読むので、clone 先のパスに [ ] があると
#      Set-Location が失敗し、Test-Path はファイルがあっても false を返す。
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $RepoRoot

$EnvFile = Join-Path $RepoRoot ".env"
if (-not (Test-Path -LiteralPath $EnvFile)) {
    Write-Error ".env が見つかりません。先に 'cp .env.example .env' を実行してください。"
    exit 1
}

# ── .env を読み込み (強制上書き) ──
# セッション横断の env 残留を防ぐため、ファイルを source of truth とする。
Write-Host "[nautilus-v2/prod] .env を読み込み中..." -ForegroundColor Cyan
Import-DotEnvFile -Path $EnvFile -Override

Write-Host ""
Write-Host "[nautilus-v2/prod] 起動設定 (最終値):" -ForegroundColor Cyan
Write-Host "  REDIS_STREAM_KEY = $env:REDIS_STREAM_KEY"
Write-Host "  V2_HUD_PORT      = $env:V2_HUD_PORT"
Write-Host ""

# ── 安全チェック (prod モードに不適切な設定を検知) ──
if ($env:REDIS_STREAM_KEY -eq "aibyss:events-dev") {
    Write-Warning "REDIS_STREAM_KEY が dev ストリーム 'aibyss:events-dev' を指しています。"
    Write-Warning "prod モードでは 'aibyss:events' が期待値です。.env を編集してください。"
    Write-Error ".env を本番設定に修正してください。"
    exit 1
}
# WHY: 未設定は V2 の既定の aibyss:events へ向くので、prod では正しい。空の値は既定へ戻らず空の名前の
#      ストリームを読むので、本番の字幕が 1 つも出ない。
if ($null -ne $env:REDIS_STREAM_KEY -and [string]::IsNullOrWhiteSpace($env:REDIS_STREAM_KEY)) {
    Write-Warning "REDIS_STREAM_KEY が空です。V2 は空の名前のストリームを読むので、本番の字幕が出ません。"
    Write-Warning ".env の行を消すか、'aibyss:events' を指定してください。"
    exit 1
}

# ── HUD サーバ起動 (pnpm dev = tsx src/server.ts) ──
# V2 には現状 build/start スクリプトが無いため dev/prod とも tsx で起動する。
# tsx は ts ファイルを直接実行できるため本番運用にも実用上問題ない。
Write-Host "[nautilus-v2/prod] V2 HUD サーバを起動します..." -ForegroundColor Green
pnpm dev
