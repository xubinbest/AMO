import { spawnSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, win32 } from "node:path";
import { agyCandidates, olderVersion, versionIn } from "@amo-studio/locate";
import type { AgyCheck } from "@amo-studio/protocol";
import { withoutHostEnv } from "../agent-env.js";
import { checkMacAgy, resetMacAgyCheck } from "./mac-cli.js";

// Where the Gemini sessions' agy comes from and what Studio keeps about it (plans/agy.md, 2026-11-24). agy is the
// person's own install (AMO 平台's 环境 page, Google's installer or winget); Studio never installs or updates it, and
// starts it with its own updater off (AGY_CLI_DISABLE_AUTO_UPDATE: updates are the platform's, AGENTS.md 第 3 条).

export const AGY_CHECK_KEY = "agy:check";
const AGY_MAC_PATH_KEY = "settings:agy-mac-path";
const AGY_WINDOWS_PATH_KEY = "settings:agy-windows-path";
export const AGY_PATH_KEY = process.platform === "darwin" ? AGY_MAC_PATH_KEY : AGY_WINDOWS_PATH_KEY;

/** The same selection for channel availability, Settings, login and every new ACP process. */
export function agyLaunchEnv(kv: { getKv(key: string): { value: string } | undefined }, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (env.AMO_STUDIO_AGY?.trim()) return env;
  const chosen = kv.getKv(AGY_PATH_KEY)?.value;
  return chosen ? { ...env, AMO_STUDIO_AGY: chosen } : env;
}
/** The model, thinking level and mode options agy offered last (session/new, 「检查」), for the pickers. */
export const AGY_OPTIONS_KEY = "agy:config-options";
/** Models besides Gemini the person turned on in 设置 (2026-11-24: off by default). */
export const AGY_MODELS_KEY = "settings:agy-models";
/** The plan agy last named in `_meta.antigravity` (2026-11-25, usage.ts tierName), for 设置. */
export const AGY_TIER_KEY = "agy:tier";
/** A turn ran into a used-up quota: when, which model's (null: not known), when it resets (null: agy did not say). */
export const AGY_QUOTA_KEY = "agy:quota";
/** agy's own `/usage` last read (2026-11-26, usage.ts parseAgyUsage): when, its rows, or why it gave none. */
export const AGY_USAGE_KEY = "agy:usage";

export function readAgyTier(kv: { getKv(key: string): { value: string } | undefined }, key = AGY_TIER_KEY): string | null {
  return kv.getKv(key)?.value || null;
}

export function readAgyQuota(kv: { getKv(key: string): { value: string } | undefined }, key = AGY_QUOTA_KEY): { at: string; resetsAt: string | null; model: string | null } | null {
  try {
    const v = JSON.parse(kv.getKv(key)?.value ?? "null") as { at?: unknown; resetsAt?: unknown; model?: unknown } | null;
    return v && typeof v.at === "string" ? { at: v.at, resetsAt: typeof v.resetsAt === "string" ? v.resetsAt : null, model: typeof v.model === "string" && v.model ? v.model : null } : null;
  } catch {
    return null;
  }
}

/** ACP's ids of agy's session options (seen at session/new, spikes/gemini/a02). */
export const AGY_MODEL_OPTION = "model";
export const AGY_THOUGHT_OPTION = "thought_level";
export const AGY_MODE_OPTION = "mode";
export const AGY_ALLOW = "allow_once";
export const AGY_REJECT = "reject_once";

/**
 * The oldest agy Studio runs on: t3code's driver needs 1.5 (1.5.0 steers a running turn with the next prompt, 1.5.1
 * offers non-Gemini models to any ACP client). 1.5.16 is what was tried here.
 */
export const AGY_MIN_VERSION = "1.5.0";

export const AGY_MISSING = process.platform === "darwin"
  ? "未找到 Google 官方 Antigravity CLI（agy）。请按官方说明安装独立 CLI，再点「重新检测」。只装桌面版还不够。"
  : "没有找到 Antigravity CLI。请选择已安装的 agy.exe，或在 AMO 平台的「环境」页安装后点「重新检测」。";

/**
 * The environment agy runs in: its updater off, and what the Host's own environment says about Google accounts left
 * out (a GEMINI_API_KEY or GOOGLE_* there would switch agy from the person's sign-in to that key; t3code clears them
 * too). Windows names are case-insensitive, so they are matched that way.
 */
export function agyEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    const u = k.toUpperCase();
    if (u.startsWith("GEMINI_") || u.startsWith("GOOGLE_")) continue;
    if (process.platform === "darwin" && /^(?:AGY_|ANTIGRAVITY_|DYLD_|CLOUDSDK_|AMO_STUDIO_AGY$|BROWSER$|SSH_(?:CLIENT|CONNECTION|TTY)$)/.test(u)) continue;
    env[k] = v;
  }
  // "true", not "1" (R5-15, 2026-12-09, tried on agy 1.5.27): agy takes only "true". With "1" each `usage --json` 15
  // minutes after the last still started agy's background updater, whose `agy --version` opened a console of its own
  // (a Windows Terminal window flashed on the screen).
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  return env;
}

const versions = new Map<string, { stamp: string; version: string | null; verified?: boolean; acp?: boolean }>();

export function resetAgyCheck(): void {
  versions.clear();
  resetMacAgyCheck();
}

/** A Windows selection must name the local program, never a command, script or network share. */
export function windowsAgyPath(path: string): boolean {
  return /^[a-z]:[\\/](?:[^\\/:*?"<>|\x00-\x1f]+[\\/])*agy\.exe$/i.test(path);
}

// A path submitted from Settings cannot establish the publisher's identity by reporting a version.
// Ask Windows first. Keep the path out of the script, even when it contains quotes or dollar signs.
const VERIFY_GOOGLE = [
  "$ErrorActionPreference = 'Stop'",
  "$s = Microsoft.PowerShell.Security\\Get-AuthenticodeSignature -LiteralPath $env:AMO_AGY_FILE",
  "if ($s.Status -ne 'Valid' -or $s.SignerCertificate.GetNameInfo('SimpleName', $false) -cne 'Google LLC') { exit 1 }",
  "[Console]::Write('verified')",
].join("; ");

function signedByGoogle(path: string): boolean {
  const shell = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = spawnSync(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", VERIFY_GOOGLE], {
    windowsHide: true, timeout: 10_000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...withoutHostEnv(process.env), AMO_AGY_FILE: path },
  });
  return result.status === 0 && !result.error && result.stdout.trim() === "verified";
}

function fileStamp(path: string): string {
  const file = statSync(path, { bigint: true });
  if (!file.isFile()) throw new Error("not a file");
  return `${file.dev}:${file.ino}:${file.size}:${file.ctimeNs}:${file.mtimeNs}`;
}

/** Automatic discovery keeps its version-only check. Explicit paths require a verified Google signature and ACP support. */
function probeAgy(candidate: string, base: NodeJS.ProcessEnv, explicit: boolean) {
  try {
    const path = explicit ? realpathSync(candidate) : candidate;
    if (explicit && !windowsAgyPath(path)) return null;
    const stamp = fileStamp(path);
    let entry = versions.get(path);
    const run = (args: string[]) => {
      if (explicit && fileStamp(path) !== stamp) throw new Error("CLI changed during verification");
      const result = spawnSync(path, args, { env: agyEnv(withoutHostEnv(base)), windowsHide: true, encoding: "utf8", timeout: explicit ? 5000 : 15_000, maxBuffer: 128 * 1024, stdio: ["ignore", "pipe", "pipe"] });
      return result.status === 0 && !result.error ? `${result.stdout}\n${result.stderr}` : "";
    };
    if (entry?.stamp !== stamp || (explicit && entry.verified === undefined)) {
      const verified = !explicit || signedByGoogle(path);
      entry = { stamp, version: verified ? versionIn(run(["--version"])) : null, ...(explicit ? { verified } : {}) };
      if (versions.size >= 32) versions.clear();
      versions.set(path, entry);
    }
    if (explicit && entry.version && !olderVersion(entry.version, AGY_MIN_VERSION)) entry.acp ??= /Agent Client Protocol/i.test(run(["acp", "--help"]));
    if (explicit && fileStamp(path) !== stamp) return null;
    return { ...entry, path };
  } catch {
    return null;
  }
}

/** The agy sessions run on: the first candidate that says its version. */
export function resolveAgy(env: NodeJS.ProcessEnv = process.env): { path: string; version: string } | { error: string } {
  // The platform also uses agyCandidates. Only Studio's explicit selection must never fall back to another install.
  const selected = process.platform === "win32" ? env.AMO_STUDIO_AGY?.trim() : null;
  const candidates = selected ? [selected] : agyCandidates(env);
  if (process.platform === "darwin") {
    let error: string | undefined;
    for (const path of candidates) {
      const result = checkMacAgy(path, agyEnv(env), AGY_MIN_VERSION);
      if (!("error" in result)) return result;
      error ??= result.error;
    }
    return { error: error ?? AGY_MISSING };
  }
  const explicit = !!selected;
  for (const path of candidates) {
    if (explicit && !windowsAgyPath(path)) return { error: "请选择本机 agy.exe 的绝对路径，不要填命令或参数。" };
    const probe = probeAgy(path, env, explicit);
    if (probe?.verified === false) return { error: "无法验证 agy.exe 的 Google 数字签名，未运行该程序。请检查所选文件，或从 AMO 平台安装官方 CLI。" };
    if (!probe?.version) continue;
    const { version } = probe;
    if (olderVersion(version, AGY_MIN_VERSION)) return { error: `agy ${version} 太旧了（要 ${AGY_MIN_VERSION} 以上）：在 AMO 平台的环境页更新` };
    if (explicit && !probe.acp) return { error: "没有检测到 ACP 支持，请选择 Google 官方 Antigravity CLI（agy.exe）。" };
    return { path: probe.path, version };
  }
  if (explicit) return { error: "找不到指定的 agy.exe 或无法读取版本，请重新选择程序或检查安装。" };
  return { error: candidates.length ? `找到了 agy（${candidates[0]}），但它运行不起来` : AGY_MISSING };
}

/** Availability only. Never log in or create a session here. */
export function agyUnavailable(env: NodeJS.ProcessEnv = process.env): string | null {
  const r = resolveAgy(env);
  return "error" in r ? r.error : null;
}

/** agy's own data folder (its sign-in, sessions and logs): `~/.gemini/antigravity-cli`. */
export function agyDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.USERPROFILE ?? homedir(), ".gemini", "antigravity-cli");
}

export function readAgyCheck(kv: { getKv(key: string): { value: string } | undefined }, key = AGY_CHECK_KEY): AgyCheck | null {
  try {
    return JSON.parse(kv.getKv(key)?.value ?? "null") as AgyCheck | null;
  } catch {
    return null;
  }
}

export function readAgyModels(kv: { getKv(key: string): { value: string } | undefined }): string[] {
  try {
    const v = JSON.parse(kv.getKv(AGY_MODELS_KEY)?.value ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** The sign-in methods agy offers (initialize), in Studio's words. */
export const AGY_SIGN_IN_LABEL: Record<string, string> = {
  "oauth-personal": "Google 账号",
  "oauth-business": "Gemini Enterprise",
  "gemini-api-key": "Gemini API Key",
  "agent-platform": "Gemini Enterprise Agent Platform",
};
