import { execFileSync, spawnSync } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { olderVersion, versionIn } from "@amo-studio/locate";

// Pin the identity of Google's standalone macOS binary, not a particular release hash. Never
// execute a chosen file (not even --version) until macOS has validated its signature and identity.
const REQUIREMENT = 'anchor apple generic and identifier "cli" and certificate leaf[subject.OU] = "EQHXZ8M8AV"';
type Result = { path: string; version: string } | { error: string };
const checked = new Map<string, { stamp: string; result: Result }>();

function stamp(path: string): string {
  const st = statSync(path, { bigint: true });
  if (!st.isFile()) throw new Error("not a file");
  accessSync(path, constants.X_OK);
  return `${st.dev}:${st.ino}:${st.size}:${st.ctimeNs}:${st.mtimeNs}`;
}

export function checkMacAgy(candidate: string, env: NodeJS.ProcessEnv, minimum: string): Result {
  if (!isAbsolute(candidate) || candidate.includes("\0")) return { error: "请选择官方 agy 程序的绝对路径，不要填命令或参数。" };
  let path: string;
  let before: string;
  try {
    path = realpathSync(candidate);
    if (/\/(?:\.t3(?:-nightly)?|\.t3code)\/|\.app\//i.test(path)) return { error: "请选择独立安装的 agy，不使用其他应用内的程序。" };
    before = stamp(path);
  } catch {
    return { error: `找不到可执行的 Antigravity CLI：${candidate}` };
  }
  const cached = checked.get(path);
  if (cached?.stamp === before) return cached.result;
  const inspect = (): Result => {
    try {
      execFileSync("/usr/bin/codesign", ["--verify", "--strict", `-R=${REQUIREMENT}`, path], { stdio: "ignore", timeout: 8000 });
    } catch {
      return { error: "无法验证 Google 官方 Antigravity CLI 签名，未运行该程序。请从 Google 官网重新安装。" };
    }
    try {
      const probe = (args: string[]) => {
        if (stamp(path) !== before) throw new Error("CLI changed during verification");
        const result = spawnSync(path, args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000, maxBuffer: 128 * 1024 });
        if (result.error || result.status !== 0) throw new Error("CLI probe failed");
        // agy 1.5.30 writes successful `acp --help` to stderr, unlike --version.
        return `${result.stdout}\n${result.stderr}`;
      };
      const version = versionIn(probe(["--version"]));
      if (!version || olderVersion(version, minimum)) return { error: `请从 Google 官网安装 ${minimum} 或更高版本的 Antigravity CLI。` };
      if (!/Agent Client Protocol/i.test(probe(["acp", "--help"]))) return { error: "此版本未提供 ACP，请更新 Google 官方 CLI。" };
      return { path, version };
    } catch {
      return { error: "官方 CLI 未能完成版本和 ACP 检查，请确认已安装适用本机的 macOS 版本。" };
    }
  };
  const result = inspect();
  if (checked.size >= 32) checked.clear();
  checked.set(path, { stamp: before, result });
  return result;
}

export function resetMacAgyCheck(): void {
  checked.clear();
}
