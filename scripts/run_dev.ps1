#Requires -Version 7.5
# ──────────────────────────────────────────────────────────────
# Nautilus V2 — dev プロファイル起動スクリプト
# ──────────────────────────────────────────────────────────────
# 開発 V2 を起動する。
# 本番 V2 とポートが同じなら同時には動かせないので、先に止める (aibyss stop)。
# 同時に動かすときは .env.dev の V2_HUD_PORT を変える。
#
# 【env 読み込み順 (後勝ち)】
#   1. .env       (本番と共通の設定を継承)
#   2. .env.dev   (dev プロファイル固有の上書き: ストリーム名等)
#   → .env.dev > .env > プロセス環境変数 の優先度 (シェルに残った値はファイルで上書きされる)
#
# 【起動前の検査】
#   REDIS_STREAM_KEY の最終値が未設定、空、空白だけ、本番の 'aibyss:events' のどれかなら、起動せず exit 1 で止まる。
#
# 前提:
#   - PowerShell 7.5 以上 (pwsh)。.env.dev の空の値で .env の値を消すには空の値の環境変数が要る (7.4 以前は空の値を
#     入れると環境変数ごと消える)。5.1 ではこのファイルが読めず文字化けした構文エラーになるので、先頭の #Requires で
#     原因を伝えて止める
#   - Redis が起動中 (docker compose up -d redis)
#   - .env.dev が存在する (cp .env.example .env.dev して REDIS_STREAM_KEY を変更)
#
# 使い方: PowerShell から実行
#   .\scripts\run_dev.ps1
# ──────────────────────────────────────────────────────────────

$ErrorActionPreference = "Stop"

# ── dotenv パーサー (C2/L2 と同一ロジック) ──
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

$DevEnvFile = Join-Path $RepoRoot ".env.dev"
if (-not (Test-Path -LiteralPath $DevEnvFile)) {
    Write-Error ".env.dev が見つかりません。先に 'cp .env.example .env.dev' を実行して REDIS_STREAM_KEY を変更してください。"
    exit 1
}

# ── 1. .env を base として読み込み (強制上書き) ──
$BaseEnvFile = Join-Path $RepoRoot ".env"
if (Test-Path -LiteralPath $BaseEnvFile) {
    Write-Host "[nautilus-v2/dev] .env を base として読み込み..." -ForegroundColor Gray
    Import-DotEnvFile -Path $BaseEnvFile -Override
} else {
    Write-Host "[nautilus-v2/dev] .env が無いので .env.dev のみで起動" -ForegroundColor Gray
}

# ── 2. .env.dev で上書き (後勝ち) ──
Write-Host "[nautilus-v2/dev] .env.dev で上書き中..." -ForegroundColor Cyan
Import-DotEnvFile -Path $DevEnvFile -Override

# ── 起動設定の表示 ──
Write-Host "[nautilus-v2/dev] 起動設定 (最終値):" -ForegroundColor Cyan
Write-Host "  REDIS_STREAM_KEY = $env:REDIS_STREAM_KEY"
Write-Host "  V2_HUD_PORT      = $env:V2_HUD_PORT"
Write-Host ""

# ── 分離違反の安全チェック ──
# WHY: V2 は未設定を本番の aibyss:events と読む (server.ts と bus.ts の既定) ので、.env.dev の行を書き忘れただけで
#      dev の V2 が本番のストリームを読み、hud.caption を本番へ書き戻す。
#      空の値は既定へ戻らず空の名前のストリームを読むので、どのイベントも届かない。これも止める。
if ([string]::IsNullOrWhiteSpace($env:REDIS_STREAM_KEY)) {
    Write-Warning "REDIS_STREAM_KEY が未設定か空です。未設定は本番 'aibyss:events' を読み、空の値にはどのイベントも届きません。"
    Write-Warning ".env.dev に REDIS_STREAM_KEY=aibyss:events-dev を書いてください。"
    exit 1
}
if ($env:REDIS_STREAM_KEY -eq "aibyss:events") {
    Write-Warning "REDIS_STREAM_KEY が本番ストリーム 'aibyss:events' を指しています。dev の V2 が本番のストリームを読み、hud.caption を本番へ書き戻します。"
    Write-Warning ".env.dev に REDIS_STREAM_KEY=aibyss:events-dev を書いてください。"
    exit 1
}

Write-Host "[nautilus-v2/dev] V2 HUD サーバを起動します..." -ForegroundColor Green
pnpm dev
