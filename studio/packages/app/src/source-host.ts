import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RouteResponse } from "@amo-studio/protocol";
import { HostStartError, readHostJson, requestShutdown, waitForExit, type HostConnection, type HostLinkOptions } from "./host-link.js";

// Source builds all report "dev". An incremental build can update just one route, leaving bin.js untouched.
function builtSinceStart(link: HostLinkOptions, conn: HostConnection): boolean {
  try {
    const info = JSON.parse(readFileSync(join(link.dataDir, "host.json"), "utf8"));
    if (info.pid !== conn.pid || info.url !== conn.url || typeof info.startedAt !== "string") return false;
    const started = Date.parse(info.startedAt);
    if (!Number.isFinite(started)) return false;
    return readdirSync(dirname(link.hostBin), { recursive: true, withFileTypes: true }).some((entry) => {
      if (!entry.isFile() || !entry.name.endsWith(".js")) return false;
      const file = statSync(join(entry.parentPath, entry.name), { throwIfNoEntry: false });
      return file && Math.floor(file.mtimeMs) > started;
    });
  } catch {
    return false; // A missing file or unreadable build must not prevent opening Studio.
  }
}

/** Only at source shell startup, never in the keepalive. True means the person chose to restart and the old Host exited. */
export async function offerSourceHostRestart(link: HostLinkOptions, conn: HostConnection, ask: (running: number) => Promise<boolean>): Promise<boolean> {
  if (link.version !== "dev" || conn.child || !conn.pid || !Number.isSafeInteger(conn.pid) || conn.pid < 1) return false;
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(conn.url) || !builtSinceStart(link, conn)) return false;
  const health = async () => {
    const state = await readHostJson<RouteResponse<"GET /api/health">>(conn, "/api/health");
    return state?.ok && state.pid === conn.pid && state.version === "dev" && Number.isInteger(state.running) && state.running >= 0 ? state : null;
  };
  const before = await health();
  if (!before || !(await ask(before.running)) || before.running > 0) return false;

  // The person may have left the question open. Check again, and let the Host refuse any last-moment new session.
  const now = await health();
  if (!now) throw new HostStartError("Host changed", "刚才连接的后台已变化或没有回应，请重新连接。", { step: "connect" });
  if (now.running > 0) {
    await ask(now.running);
    return false;
  }
  const answer = await requestShutdown(conn, false);
  if (!answer.ok) {
    if (answer.reason === "running") {
      await ask(answer.running);
      return false;
    }
    throw new HostStartError("Host shutdown failed", `无法确认后台（进程 ${conn.pid}）已关闭，请重试。`, { step: "connect" });
  }
  if (!(await waitForExit(conn.pid, 30_000))) throw new HostStartError("Host still running", `后台（进程 ${conn.pid}）仍在退出，请稍后重试。`, { step: "connect" });
  return true;
}
