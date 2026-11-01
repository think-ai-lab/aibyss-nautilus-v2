/**
 * run-scripts.test.ts — scripts/run_dev.ps1 と scripts/run_prod.ps1 の起動前の検査
 *
 * 一時ディレクトリへスクリプトを写し、ダミーの .env と .env.dev と、呼ばれたことを記録するだけの
 * 偽の pnpm.cmd を置いて、本物の pwsh で流す。終了コードと、pnpm まで届いたか (= サービスを
 * 起動しようとしたか) を見る。
 *
 * 実サービスには触らない:
 * - スクリプトは自分の親のディレクトリをリポのルートとして読むので、写しが読むのは隣のダミーだけで、
 *   実の .env は開かない。偽の pnpm が記録した値と作業ディレクトリで確かめる。
 * - pnpm は偽物なのでサービスは起動せず、実の Redis にも実のポートにも繋がらない。
 *   万一のときも届かないよう、ダミーの REDIS_URL は閉じたポートを指す。
 *
 * 検証範囲:
 * - run_dev: REDIS_STREAM_KEY が未設定、空、空白だけ、本番の値なら起動しない
 * - run_prod: REDIS_STREAM_KEY が空、空白だけ、dev の値なら起動しない。未設定は既定の本番へ向くので起動する
 * - PowerShell の版: 1 行目で 7.5 以上を求め、Windows PowerShell では版が違うと伝えて止まる
 * - [ ] を含むパス: ワイルドカードと読まず、隣の .env と .env.dev を読んで起動する
 */

import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS_DIR = fileURLToPath(new URL("../../scripts/", import.meta.url));
const RUN_SCRIPTS = ["run_dev.ps1", "run_prod.ps1"] as const;
type RunScript = (typeof RUN_SCRIPTS)[number];

// ダミーの .env の共通の行。偽の pnpm が V2_HUD_PORT をこの値で記録すれば、ダミーを読んだと分かる。
const CLOSED_REDIS_URL = "redis://127.0.0.1:6";
const DUMMY_PORT = "13201";
const BASE_ENV_LINES = [`REDIS_URL=${CLOSED_REDIS_URL}`, `V2_HUD_PORT=${DUMMY_PORT}`];

// 呼ばれたときの引数と環境を、bin の隣の pnpm-calls.log へ追記する。リダイレクトを行の先頭に書くのは、
// 行末の数字がファイル記述子と読まれないようにするため。
const FAKE_PNPM_CMD = [
  "@echo off",
  '>>"%~dp0..\\pnpm-calls.log" echo args=%*',
  '>>"%~dp0..\\pnpm-calls.log" echo cwd=%CD%',
  '>>"%~dp0..\\pnpm-calls.log" echo REDIS_STREAM_KEY=%REDIS_STREAM_KEY%',
  '>>"%~dp0..\\pnpm-calls.log" echo REDIS_URL=%REDIS_URL%',
  '>>"%~dp0..\\pnpm-calls.log" echo V2_HUD_PORT=%V2_HUD_PORT%',
  "exit /b 0",
  "",
].join("\r\n");

// 手元のシェルの残りで結果が変わらないよう、子へ渡す環境から外す。PATH は偽の pnpm を先頭へ入れて渡し直す。
const SCRUBBED_ENV = new Set(["PATH", "REDIS_STREAM_KEY", "REDIS_URL", "V2_HUD_PORT", "V2_HUD_HOST"]);

/**
 * 本物の pwsh でスクリプトを流せる環境かを調べる。
 *
 * WHY: 偽の pnpm は .cmd なので Windows でしか呼ばれない。7.5 より古い pwsh は空の値を入れると環境変数ごと
 *      消すので、スクリプトの前提を満たさない。どちらも結果が検査の良し悪しを表さないので skip する。
 *
 * @returns 流せるなら true
 */
function canRunScripts(): boolean {
  if (process.platform !== "win32") return false;
  const probe = spawnSync(
    "pwsh",
    ["-NoProfile", "-NonInteractive", "-Command", "if ($PSVersionTable.PSVersion -ge [semver]'7.5.0') { exit 0 } else { exit 1 }"],
    { windowsHide: true },
  );
  return probe.status === 0;
}

const CAN_RUN_SCRIPTS = canRunScripts();

/**
 * Windows PowerShell (5.1) があるかを調べる。
 *
 * @returns 流せるなら true
 */
function hasWindowsPowerShell(): boolean {
  if (process.platform !== "win32") return false;
  return spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], { windowsHide: true }).status === 0;
}

/** 写しのリポ 1 つ分。 */
interface Scene {
  /** 写しのリポのルート (= scripts の親)。 */
  root: string;
  /** 偽の pnpm.cmd を置いたディレクトリ。 */
  bin: string;
  /** 偽の pnpm の呼び出しの記録。呼ばれなければファイルはできない。 */
  log: string;
}

const createdDirs: string[] = [];

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

/**
 * 一時ディレクトリに写しのリポを作る。
 *
 * @param env .env に足す行。null なら .env を置かない
 * @param envDev .env.dev の行。null なら .env.dev を置かない
 * @param repoDir 写しのリポのディレクトリ名
 * @returns 作った写し
 */
function makeScene(env: string[] | null, envDev: string[] | null, repoDir = "repo"): Scene {
  const base = mkdtempSync(join(tmpdir(), "aibyss-v2-run-scripts-"));
  createdDirs.push(base);

  const root = join(base, repoDir);
  mkdirSync(join(root, "scripts"), { recursive: true });
  for (const script of RUN_SCRIPTS) {
    copyFileSync(join(SCRIPTS_DIR, script), join(root, "scripts", script));
  }
  if (env !== null) writeFileSync(join(root, ".env"), [...BASE_ENV_LINES, ...env, ""].join("\n"));
  if (envDev !== null) writeFileSync(join(root, ".env.dev"), [...envDev, ""].join("\n"));

  const bin = join(base, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "pnpm.cmd"), FAKE_PNPM_CMD);

  return { root, bin, log: join(base, "pnpm-calls.log") };
}

/**
 * 子へ渡す環境を作る。
 *
 * @param scene 偽の pnpm を PATH へ入れる写し
 * @param shell シェルに残っている値として足す環境変数
 * @returns spawn へ渡す環境
 */
function childEnv(scene: Scene, shell: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!SCRUBBED_ENV.has(key.toUpperCase())) env[key] = value;
  }
  env.PATH = `${scene.bin}${delimiter}${process.env.PATH ?? ""}`;
  return { ...env, ...shell };
}

/** スクリプトの終了コードと出力。 */
interface ScriptResult {
  exit: number | null;
  output: string;
}

/**
 * 写しのスクリプトを本物の pwsh で流す。
 *
 * WHY: -NoProfile は手元のプロファイルが PATH を変えて偽の pnpm が負けないようにするため。
 *
 * @param scene 流す写し
 * @param script 流すスクリプト
 * @param shell シェルに残っている値として足す環境変数
 * @returns 終了コードと出力
 */
function runScript(scene: Scene, script: RunScript, shell: Record<string, string> = {}): ScriptResult {
  const done = spawnSync(
    "pwsh",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(scene.root, "scripts", script)],
    { cwd: scene.root, env: childEnv(scene, shell), encoding: "utf8", timeout: 60_000, windowsHide: true },
  );
  return { exit: done.status, output: `${done.stdout}${done.stderr}` };
}

/**
 * 偽の pnpm の記録を読む。
 *
 * @param scene 読む写し
 * @returns 呼び出しごとの key=value。呼ばれていなければ空
 */
function readPnpmCalls(scene: Scene): Record<string, string>[] {
  if (!existsSync(scene.log)) return [];
  const calls: Record<string, string>[] = [];
  for (const line of readFileSync(scene.log, "utf8").split(/\r?\n/)) {
    if (!line) continue;
    const eq = line.indexOf("=");
    const key = line.slice(0, eq);
    if (key === "args") calls.push({});
    calls[calls.length - 1][key] = line.slice(eq + 1);
  }
  return calls;
}

/** 止まったこと (exit 1 で、pnpm まで届いていない) を確かめる。 */
function expectStopped(scene: Scene, result: ScriptResult): void {
  expect(result.exit, result.output).toBe(1);
  expect(readPnpmCalls(scene)).toEqual([]);
}

/**
 * 写しの中で pnpm dev まで届いたことを確かめる。
 *
 * @param scene 確かめる写し
 * @param result スクリプトの結果
 * @returns pnpm が受け取った環境の記録
 */
function expectStarted(scene: Scene, result: ScriptResult): Record<string, string> {
  expect(result.exit, result.output).toBe(0);
  const calls = readPnpmCalls(scene);
  expect(calls, result.output).toHaveLength(1);
  expect(calls[0].args).toBe("dev");
  // 記録は cmd の文字コードで書かれるので、ASCII の最後の階層だけを比べる。
  expect(basename(calls[0].cwd)).toBe(basename(scene.root));
  return calls[0];
}

/** run スクリプトの設定の 1 場面。 */
interface StreamCase {
  name: string;
  /** .env に足す行。null なら .env を置かない。 */
  env: string[] | null;
  /** .env.dev の行。null なら .env.dev を置かない。 */
  envDev: string[] | null;
  /** シェルに残っている値。 */
  shell?: Record<string, string>;
  /** 起動する場面で、V2 へ渡るストリームの名前。 */
  expected?: string;
}

// WHY: pwsh の起動を待つので、既定の 5 秒では足りないことがある。
describe.skipIf(!CAN_RUN_SCRIPTS)("run_dev.ps1 の REDIS_STREAM_KEY の検査", { timeout: 60_000 }, () => {
  // V2 は未設定を本番の aibyss:events と読むので、行を書き忘れただけで dev の V2 が本番のストリームを読む。
  // 空の値は既定へ戻らず空の名前のストリームを読むので、どのイベントも届かない。
  it.each<StreamCase>([
    { name: "どのファイルにも行がない", env: [], envDev: [] },
    { name: ".env.dev が空の値", env: [], envDev: ["REDIS_STREAM_KEY="] },
    { name: ".env.dev が空白だけの値", env: [], envDev: ['REDIS_STREAM_KEY="   "'] },
    { name: ".env.dev が本番の値", env: [], envDev: ["REDIS_STREAM_KEY=aibyss:events"] },
    { name: ".env.dev に行がなく .env が本番の値", env: ["REDIS_STREAM_KEY=aibyss:events"], envDev: ["V2_HUD_PORT=13202"] },
    { name: ".env の dev の値を .env.dev の空の値が消す", env: ["REDIS_STREAM_KEY=aibyss:events-dev"], envDev: ["REDIS_STREAM_KEY="] },
    { name: "ファイルに行がなくシェルに本番の値が残っている", env: [], envDev: [], shell: { REDIS_STREAM_KEY: "aibyss:events" } },
  ])("$name → 起動しない", ({ env, envDev, shell }) => {
    const scene = makeScene(env, envDev);
    expectStopped(scene, runScript(scene, "run_dev.ps1", shell));
  });

  it.each<StreamCase>([
    { name: "本番の .env の上に .env.dev の dev の値", env: ["REDIS_STREAM_KEY=aibyss:events"], envDev: ["REDIS_STREAM_KEY=aibyss:events-dev"], expected: "aibyss:events-dev" },
    { name: ".env.dev に行がなく .env が dev の値", env: ["REDIS_STREAM_KEY=aibyss:events-dev"], envDev: [], expected: "aibyss:events-dev" },
    { name: "本番でも dev でもない独自の名前", env: [], envDev: ["REDIS_STREAM_KEY=aibyss:events-trial"], expected: "aibyss:events-trial" },
    { name: "ファイルに行がなくシェルに dev の値が残っている", env: [], envDev: [], shell: { REDIS_STREAM_KEY: "aibyss:events-dev" }, expected: "aibyss:events-dev" },
  ])("$name → 起動する", ({ env, envDev, shell, expected }) => {
    const scene = makeScene(env, envDev);
    const call = expectStarted(scene, runScript(scene, "run_dev.ps1", shell));
    expect(call.REDIS_STREAM_KEY).toBe(expected);
    // ダミーの .env を読んだ印。閉じたポートの URL まで渡っていれば、実の Redis へ向かう設定ではない。
    expect(call.V2_HUD_PORT).toBe(DUMMY_PORT);
    expect(call.REDIS_URL).toBe(CLOSED_REDIS_URL);
  });

  it(".env.dev がない → 起動しない", () => {
    const scene = makeScene([], null);
    expectStopped(scene, runScript(scene, "run_dev.ps1"));
  });

  it(".env がなくても .env.dev だけで起動する", () => {
    const scene = makeScene(null, ["REDIS_STREAM_KEY=aibyss:events-dev"]);
    const call = expectStarted(scene, runScript(scene, "run_dev.ps1"));
    expect(call.REDIS_STREAM_KEY).toBe("aibyss:events-dev");
  });
});

describe.skipIf(!CAN_RUN_SCRIPTS)("run_prod.ps1 の REDIS_STREAM_KEY の検査", { timeout: 60_000 }, () => {
  // 空の値は既定へ戻らず空の名前のストリームを読むので、本番の字幕が 1 つも出ない。
  it.each<StreamCase>([
    { name: ".env が空の値", env: ["REDIS_STREAM_KEY="], envDev: null },
    { name: ".env が空白だけの値", env: ['REDIS_STREAM_KEY="   "'], envDev: null },
    { name: ".env に行がなくシェルに空の値が残っている", env: [], envDev: null, shell: { REDIS_STREAM_KEY: "" } },
    { name: ".env が dev の値", env: ["REDIS_STREAM_KEY=aibyss:events-dev"], envDev: null },
  ])("$name → 起動しない", ({ env, envDev, shell }) => {
    const scene = makeScene(env, envDev);
    expectStopped(scene, runScript(scene, "run_prod.ps1", shell));
  });

  // 未設定は V2 の既定の aibyss:events へ向くので、prod では正しい。pnpm の記録が空なら V2 の既定に任せている。
  it.each<StreamCase>([
    { name: ".env が本番の値", env: ["REDIS_STREAM_KEY=aibyss:events"], envDev: null, expected: "aibyss:events" },
    { name: ".env に行がなく未設定", env: [], envDev: null, expected: "" },
    // run_prod は .env.dev を読まない。
    { name: ".env.dev の dev の値を読まない", env: ["REDIS_STREAM_KEY=aibyss:events"], envDev: ["REDIS_STREAM_KEY=aibyss:events-dev"], expected: "aibyss:events" },
  ])("$name → 起動する", ({ env, envDev, shell, expected }) => {
    const scene = makeScene(env, envDev);
    const call = expectStarted(scene, runScript(scene, "run_prod.ps1", shell));
    expect(call.REDIS_STREAM_KEY).toBe(expected);
    expect(call.V2_HUD_PORT).toBe(DUMMY_PORT);
    expect(call.REDIS_URL).toBe(CLOSED_REDIS_URL);
  });

  it(".env がない → 起動しない", () => {
    const scene = makeScene(null, ["REDIS_STREAM_KEY=aibyss:events"]);
    expectStopped(scene, runScript(scene, "run_prod.ps1"));
  });
});

describe("run スクリプトが求める PowerShell の版", { timeout: 60_000 }, () => {
  // 流さなくても分かる約束なので、pwsh がない環境でも確かめる。
  // WHY: 7.5 は空の値の環境変数を残す最初の版。古い版では REDIS_STREAM_KEY= が未設定に見え、run_prod の検査を通る。
  it.each(RUN_SCRIPTS)("%s の 1 行目は #Requires -Version 7.5", (script) => {
    const [firstLine] = readFileSync(join(SCRIPTS_DIR, script), "utf8").split(/\r?\n/);
    expect(firstLine).toBe("#Requires -Version 7.5");
  });

  // WHY: BOM のない UTF-8 を日本語の Windows の 5.1 は Shift_JIS と読むので、#Requires がなければ文字化けした
  //      構文エラーだけが出て、原因が版だと分からない。
  it.skipIf(!hasWindowsPowerShell()).each(RUN_SCRIPTS)("%s を Windows PowerShell で開くと版が違うと伝えて止まる", (script) => {
    const scene = makeScene([], ["REDIS_STREAM_KEY=aibyss:events-dev"]);
    const done = spawnSync(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(scene.root, "scripts", script)],
      { cwd: scene.root, env: childEnv(scene), encoding: "utf8", timeout: 60_000, windowsHide: true },
    );
    // 文面は OS の言語で変わるので、エラーの識別子で確かめる。
    expect(`${done.stdout}${done.stderr}`).toContain("ScriptRequiresUnmatchedPSVersion");
    expect(done.status).toBe(1);
    expect(readPnpmCalls(scene)).toEqual([]);
  });
});

describe.skipIf(!CAN_RUN_SCRIPTS)("[ ] を含むパスの run スクリプト", { timeout: 60_000 }, () => {
  // Set-Location, Test-Path, Get-Content は既定で [ ] をワイルドカードと読む。Set-Location は失敗し、Test-Path は
  // ファイルがあっても false を返すので、.env を読まないまま進む経路もある。値が渡ったことまで確かめる。
  const BRACKET_DIR = "work[2026]";

  it("run_dev.ps1 は .env の上に .env.dev を重ねて起動する", () => {
    const scene = makeScene(["REDIS_STREAM_KEY=aibyss:events"], ["REDIS_STREAM_KEY=aibyss:events-dev"], BRACKET_DIR);
    const call = expectStarted(scene, runScript(scene, "run_dev.ps1"));
    expect(call.REDIS_STREAM_KEY).toBe("aibyss:events-dev");
    expect(call.V2_HUD_PORT).toBe(DUMMY_PORT);
    expect(call.REDIS_URL).toBe(CLOSED_REDIS_URL);
  });

  it("run_prod.ps1 は .env を読んで起動する", () => {
    const scene = makeScene(["REDIS_STREAM_KEY=aibyss:events"], null, BRACKET_DIR);
    const call = expectStarted(scene, runScript(scene, "run_prod.ps1"));
    expect(call.REDIS_STREAM_KEY).toBe("aibyss:events");
    expect(call.V2_HUD_PORT).toBe(DUMMY_PORT);
    expect(call.REDIS_URL).toBe(CLOSED_REDIS_URL);
  });
});
