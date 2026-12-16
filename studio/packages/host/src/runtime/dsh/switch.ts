import { CHANNEL_SWITCHED, type Id } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";
import type { AcpConnection } from "../acp.js";

export const DSH_PERMISSION_CHANGED = "dsh/permission";

/** DSH retains the sandbox it started in, even if Studio now shows a tighter permission. Older
 * notices lack a native ID, so check the current channel's stretch of conversation only. */
export function canParkDshSession(store: Store, sessionId: Id): boolean {
  const after = store.findItems(sessionId, "notice", { "raw.method": CHANNEL_SWITCHED }, { newest: true, limit: 1 })[0]?.seq ?? 0;
  return !store.findItems(sessionId, "notice", { "raw.method": DSH_PERMISSION_CHANGED }, { after, limit: 1 }).length;
}

/**
 * DSH and agy both list MCP tools while opening a session. The AMO row still describes the old
 * runtime, so only attach MCP and the transcript on the first normal resume after the switch.
 * Check that even an empty new session is resumable before committing its ID.
 */
export async function prepareAcpSwitch<T>(conn: AcpConnection, cwd: string, ref: string | null, configure: (acpId: string, setup: T) => Promise<void>): Promise<string> {
  const params = { cwd, mcpServers: [] };
  if (ref === null) {
    const created = await conn.request<{ sessionId: string }>("session/new", params);
    if (!created?.sessionId || typeof created.sessionId !== "string") throw new Error("没有收到新会话的 ID，请检查渠道。");
    ref = created.sessionId;
    await conn.request("session/close", { sessionId: ref }, 15_000);
  }
  const setup = await conn.request<T>("session/resume", { ...params, sessionId: ref });
  await configure(ref, setup);
  await conn.request("session/close", { sessionId: ref }, 15_000);
  return ref;
}
