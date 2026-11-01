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
# 前提:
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
    if (-not (Test-Path $Path)) { return }
    foreach ($rawLine in Get-Content $Path) {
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

$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

$DevEnvFile = Join-Path $RepoRoot ".env.dev"
if (-not (Test-Path $DevEnvFile)) {
    Write-Error ".env.dev が見つかりません。先に 'cp .env.example .env.dev' を実行して REDIS_STREAM_KEY を変更してください。"
    exit 1
}

# ── 1. .env を base として読み込み (強制上書き) ──
$BaseEnvFile = Join-Path $RepoRoot ".env"
if (Test-Path $BaseEnvFile) {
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

Write-Host "[nautilus-v2/dev] V2 HUD サーバを起動します..." -ForegroundColor Green
pnpm dev
