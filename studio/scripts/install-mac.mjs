// Build into a private directory on the destination volume, then move the signed app into place.
//   npm run install:mac                      build and install /Applications/AMO Studio.app
//   npm run install:mac -- --build           same (explicit build)
//   npm run install:mac -- --user            install to ~/Applications/AMO Studio.app
//   npm run install:mac -- --open            open the installed app when done
//   npm run install:mac -- --from <p> --to <dir>
// Never stops a running Studio or Host (active sessions live there). If only the menu-bar AMO Notes
// helper is running from the target bundle (or from release/), it is stopped cleanly and relaunched
// from the installed bundle.
import { execFile, execFileSync, spawn } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { verifyUpgrade } from "./mac-signing.mjs";
import { studio } from "./amo-tools.mjs";

const APP_NAME = "AMO Studio.app";
const NOTES_REL = join("Contents", "Helpers", "AMO Notes.app");
const NOTES_EXE_REL = join(NOTES_REL, "Contents", "MacOS", "AMO Notes");
const STUDIO_EXE_REL = join("Contents", "MacOS", "AMO Studio");

export function parseInstallMacArgs(argv, home = homedir()) {
  const out = { build: false, open: false, to: "/Applications" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--build") out.build = true;
    else if (a === "--open") out.open = true;
    else if (a === "--user") out.to = join(home, "Applications");
    else if (a === "--from" || a === "--to") {
      const val = argv[++i];
      if (!val || val.startsWith("--")) throw new Error(`${a} 需要提供路径参数。`);
      out[a === "--from" ? "from" : "to"] = val;
    } else if (a === "--help" || a === "-h") out.help = true;
    else throw new Error(`未知参数：${a}`);
  }
  if (out.build && out.from) throw new Error("--build 和 --from 不能同时使用。");
  if (!out.from) out.build = true;
  return out;
}

/** Partition `ps -o pid=,args=` lines running out of `bundlePaths` into Studio/Host vs menu-bar Notes. */
export function classifyTargetProcesses(psText, bundlePaths, selfPid = process.pid) {
  const prefixes = [...new Set(bundlePaths.filter(Boolean).map((p) => p.replace(/\/+$/, "") + "/"))];
  const studioPids = [];
  const notesPids = [];
  for (const raw of psText.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(.+)$/.exec(raw);
    if (!m) continue;
    const pid = Number(m[1]);
    const args = m[2].trim();
    if (!pid || pid === selfPid) continue;
    const prefix = prefixes.find((p) => args.startsWith(p));
    if (!prefix) continue;
    if (args.startsWith(`${prefix}Contents/Helpers/AMO Notes.app/`)) notesPids.push(pid);
    else studioPids.push(pid);
  }
  return { studioPids, notesPids };
}

function defaultDeps() {
  return {
    platform: process.platform,
    home: homedir(),
    log: (msg) => console.log(msg),
    buildPackage: (dir) => {
      const opts = { cwd: studio, stdio: "inherit" };
      execFileSync("npm", ["run", "build"], opts);
      execFileSync(process.execPath, ["scripts/package-portable.mjs", dir, "--only", "studio", "--mac"], opts);
    },
    listProcesses: () => execFileSync("/bin/ps", ["-ww", "-u", String(process.getuid()), "-o", "pid=,args="], { encoding: "utf8", env: { LC_ALL: "C" } }),
    copyBundle: (src, dst) => execFileSync("/usr/bin/ditto", ["--noqtn", src, dst], { stdio: "inherit" }),
    verifyBundle: (bundle, previous) => {
      execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle], { stdio: "pipe" });
      if (previous) verifyUpgrade(previous, bundle);
    },
    stopNotes: async (notesExe) => {
      await promisify(execFile)(notesExe, ["--amo-app=notes", "--amo-quit"], { timeout: 8000 });
    },
    startNotes: (targetApp, notesHome) => {
      const env = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined && !/^(AMO_STUDIO_|ELECTRON_RUN_AS_NODE$|CLAUDE|ANTHROPIC_)/.test(k)) env[k] = v;
      }
      env.AMO_NOTES_HOME = notesHome;
      env.AMO_NOTES_UI_DIR = join(targetApp, "Contents", "Resources", "app", "packages", "ui", "dist");
      const child = spawn(join(targetApp, NOTES_EXE_REL), ["--amo-app=notes", "--hidden"], { env, stdio: "ignore", detached: true });
      child.unref();
    },
    openApp: (targetApp) => execFileSync("/usr/bin/open", [targetApp], { stdio: "inherit" }),
  };
}

function resolveSourceBundle(fromPath) {
  const candidate = resolve(fromPath);
  return candidate.endsWith(".app") ? candidate : join(candidate, APP_NAME);
}

function bundleIdentities(bundlePath) {
  const resolved = resolve(bundlePath);
  if (!existsSync(resolved)) return [resolved];
  try {
    return [resolved, realpathSync(resolved)];
  } catch {
    return [resolved];
  }
}

function studioBundleFromNotesExe(exe) {
  const marker = "/Contents/Helpers/AMO Notes.app/";
  const idx = typeof exe === "string" ? exe.indexOf(marker) : -1;
  return idx > 0 ? exe.slice(0, idx) : null;
}

export async function installMacApp(options = {}, overrides = {}) {
  const deps = { ...defaultDeps(), ...overrides };
  if (deps.platform !== "darwin") throw new Error("install:mac 仅支持在 macOS 上运行。");

  const destDir = resolve(options.to ?? "/Applications");
  const targetApp = basename(destDir) === APP_NAME ? destDir : join(destDir, APP_NAME);
  const targetDir = resolve(targetApp, "..");
  const targetIds = bundleIdentities(targetApp);
  const srcApp = options.from ? resolveSourceBundle(options.from) : null;
  if (srcApp) {
    if (options.build) throw new Error("--build 和 --from 不能同时使用。");
    if (bundleIdentities(srcApp).some((id) => targetIds.includes(id))) throw new Error(`源应用与目标路径相同：${targetApp}`);
    if (!existsSync(join(srcApp, STUDIO_EXE_REL))) throw new Error(`未找到打包好的应用：${srcApp}`);
    deps.verifyBundle(srcApp);
  }

  mkdirSync(targetDir, { recursive: true });
  try {
    accessSync(targetDir, constants.W_OK);
  } catch {
    throw new Error(`没有写入目录的权限：${targetDir}\n可使用管理员账号运行，或加 --user 安装到 ~/Applications。`);
  }

  function checkTarget() {
    const { studioPids, notesPids } = classifyTargetProcesses(deps.listProcesses(), targetIds);
    if (studioPids.length > 0) {
      throw new Error(`目标应用正在运行（PID ${studioPids.join(", ")}）：${targetApp}\n请先在工作台按 ⌘Q 完全退出后再安装，以免中断正在运行的会话。`);
    }
    if (existsSync(targetApp) && !existsSync(join(targetApp, STUDIO_EXE_REL))) throw new Error(`目标不是 AMO Studio，已取消替换：${targetApp}`);
    return notesPids;
  }

  // The checkout may be on another volume. Build alongside the destination so the final move
  // is a rename, and never overwrite (or consume) a separately packaged --from bundle.
  checkTarget();
  const dir = mkdtempSync(join(targetDir, ".amo-install-"));
  const stage = join(dir, APP_NAME);
  const backup = join(dir, "previous");
  let swapped = false;
  let notesHome = null;
  try {
    if (srcApp) {
      deps.copyBundle(srcApp, stage);
    } else {
      deps.log("正在编译源码并打包 AMO Studio…");
      deps.buildPackage(dir);
    }
    if (!existsSync(join(stage, STUDIO_EXE_REL))) throw new Error(`未生成应用：${stage}`);
    deps.verifyBundle(stage, existsSync(targetApp) ? targetApp : undefined);
    // Someone may have reopened Studio during compilation. Leave Notes alone until the build passes.
    notesHome = await stopNotesForInstall(deps, targetApp, targetDir, targetIds, checkTarget());
    if (existsSync(targetApp)) renameSync(targetApp, backup);
    try {
      renameSync(stage, targetApp);
      swapped = true;
    } catch (err) {
      if (existsSync(backup) && !existsSync(targetApp)) renameSync(backup, targetApp);
      throw err;
    }
  } finally {
    // A failed rollback must never delete the last working app.
    if (swapped || !existsSync(backup)) rmSync(dir, { recursive: true, force: true });
    else deps.log(`恢复旧版失败，保留在 ${backup}`);
    if (notesHome && existsSync(join(targetApp, NOTES_EXE_REL))) {
      deps.startNotes(targetApp, notesHome);
      deps.log("已重新启动后台便签。");
    }
  }

  deps.log(`已安装：${targetApp}`);
  if (options.open) deps.openApp(targetApp);
  return targetApp;
}

async function stopNotesForInstall(deps, targetApp, targetDir, targetIds, notesPids) {
  const notesHome = process.env.AMO_NOTES_HOME ?? join(deps.home, "Library", "Application Support", "AMO Notes");
  const standardInstall = targetDir === "/Applications" || targetDir === join(deps.home, "Applications");
  let notesExeToStop = notesPids.length > 0 && existsSync(join(targetApp, NOTES_EXE_REL)) ? join(targetApp, NOTES_EXE_REL) : null;
  if (!notesExeToStop && standardInstall && process.env.AMO_STUDIO_TEST !== "1") {
    try {
      const rec = JSON.parse(readFileSync(join(notesHome, "running.json"), "utf8"));
      const releasePrefix = resolve(studio, "release") + "/";
      const releaseBundle = studioBundleFromNotesExe(rec.exe);
      if (releaseBundle && rec.exe.startsWith(releasePrefix) && existsSync(rec.exe)) {
        const runningFromRelease = classifyTargetProcesses(deps.listProcesses(), [releaseBundle]).notesPids.length > 0;
        if (runningFromRelease) notesExeToStop = rec.exe;
      }
    } catch {
      // No running.json or unreadable: nothing to migrate.
    }
  }

  if (notesExeToStop) {
    deps.log("正在退出后台便签以便切换至新安装的应用…");
    await deps.stopNotes(notesExeToStop);
    const stopTargets = [...targetIds, studioBundleFromNotesExe(notesExeToStop)];
    for (let i = 0; i < 40; i++) {
      const left = classifyTargetProcesses(deps.listProcesses(), stopTargets);
      if (left.studioPids.length === 0 && left.notesPids.length === 0) break;
      if (i === 39) throw new Error(`后台便签未能在超时内退出（PID ${[...left.studioPids, ...left.notesPids].join(", ")}），已取消替换。`);
      await delay(200);
    }
  }

  return notesExeToStop ? notesHome : null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const opts = parseInstallMacArgs(process.argv.slice(2));
  if (opts.help) {
    console.log("用法：npm run install:mac [-- [--build | --from <path>] [--user] [--open] [--to <dir>]]");
    process.exit(0);
  }
  try {
    await installMacApp(opts);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
