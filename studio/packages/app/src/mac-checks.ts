import { execFile } from "node:child_process";
import { lookup } from "node:dns/promises";
import { constants, access, opendir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { MacAccessResult } from "@amo-studio/protocol";

const run = promisify(execFile);
const helper = fileURLToPath(new URL("./amo-mac-access", import.meta.url));

export async function signingKind(bundle: string) {
  try {
    const { stdout } = await run("/usr/bin/codesign", ["-d", "-r-", bundle], { timeout: 3000 });
    if (/designated => cdhash /.test(stdout)) return "adhoc" as const;
    if (/designated => .*anchor apple/.test(stdout)) return "certificate" as const;
  } catch { /* A development shell may not have an application signature. */ }
  return "unknown" as const;
}

export function combineNetwork(window: MacAccessResult, host: MacAccessResult | null): MacAccessResult {
  if (!host) return { status: "warning", title: "后台未返回检测结果", detail: "窗口检测结果为「" + window.title + "」。请检查后台版本和连接。" };
  if (host.status !== "ok") return { ...host, detail: "窗口检测结果为「" + window.title + "」。" + host.detail };
  if (window.status !== "ok") return { status: "warning", title: "后台端口可连接，窗口检测未通过", detail: host.detail + window.detail };
  return { status: "ok", title: "后台和窗口端口可连接", detail: host.detail + "请在 MCP 设置中检测实际握手和工具列表。" };
}

export async function installedCopies(): Promise<string[] | null> {
  try {
    const { stdout } = await run(helper, ["copies"], { timeout: 3000 });
    return [...new Set<string>(JSON.parse(stdout))];
  } catch {
    return null;
  }
}

export async function checkNetwork(origin: string): Promise<MacAccessResult> {
  const url = new URL(origin);
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  let timer: NodeJS.Timeout | undefined;
  let address: string;
  try {
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(reject, 4000); });
    address = (await Promise.race([lookup(host), timeout])).address;
  } catch {
    return { status: "warning", title: "无法解析地址", detail: "请检查服务器地址、DNS 和内网连接。暂时无法判断授权状态。" };
  } finally {
    clearTimeout(timer);
  }
  const endpoint = address.includes(":") ? `[${address}]:${port}` : `${address}:${port}`;
  try {
    const { stdout } = await run(helper, [address, port], { timeout: 7000 });
    return networkResult(stdout.trim(), endpoint);
  } catch {
    return networkResult("unavailable", endpoint);
  }
}

export function networkResult(code: string, endpoint: string): MacAccessResult {
  switch (code) {
    case "connected": return { status: "ok", title: "端口可连接", detail: `${endpoint} 已连通。仅验证这个地址，未测试 MCP 登录或握手。` };
    case "denied": return { status: "error", title: "本地网络访问被拒绝", detail: `macOS 阻止了对 ${endpoint} 的访问。在「隐私与安全性 → 本地网络」允许当前工作台，然后重新检测。` };
    case "refused": return { status: "warning", title: "端口拒绝连接", detail: `请检查 ${endpoint} 的端口和服务是否已启动。` };
    case "timeout": return { status: "warning", title: "连接超时", detail: `${endpoint} 没有及时响应，无法判断授权状态。` };
    case "unreachable": return { status: "warning", title: "无法连接", detail: `请检查到 ${endpoint} 的网络或 VPN 连接，系统未明确报告权限问题。` };
    default: return { status: "warning", title: "检测工具不可用", detail: "请检查工作台安装是否完整。" };
  }
}

export async function checkFolder(path: string): Promise<MacAccessResult> {
  try {
    // access() alone can pass for folders blocked by macOS. Actually open the directory, without reading any files.
    const dir = await opendir(path);
    await dir.close();
    await access(path, constants.X_OK | constants.R_OK);
    try {
      await access(path, constants.W_OK);
      return { status: "ok", title: "可读取，写权限检查通过", detail: "未创建或修改文件。子目录和文件可能有单独的权限。" };
    } catch {
      return { status: "warning", title: "可读取，写权限检查未通过", detail: "请检查文件夹的「共享与权限」和磁盘是否只读。" };
    }
  } catch (err) {
    switch ((err as NodeJS.ErrnoException).code) {
      case "ENOENT": case "ENOTDIR": return { status: "warning", title: "找不到文件夹", detail: "请检查项目路径或确认外置磁盘已连接。" };
      case "EACCES": case "EPERM": return { status: "error", title: "无法读取文件夹", detail: "请检查「隐私与安全性 → 文件和文件夹」和 Finder 中的「共享与权限」。" };
      default: return { status: "warning", title: "检查未完成", detail: "请检查磁盘连接后重试。" };
    }
  }
}
