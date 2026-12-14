import { app, ipcMain, shell, systemPreferences, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { resolve } from "node:path";
import type { MacAccessInfo, MacAccessResult, MacAccessTarget, StateSnapshot } from "@amo-studio/protocol";
import { readHostJson, type HostConnection } from "./host-link.js";
import { checkFolder, checkNetwork, combineNetwork, installedCopies, signingKind } from "./mac-checks.js";

export function installMacAccess(main: () => BrowserWindow | null, host: () => HostConnection | null) {
  function connection(event: IpcMainInvokeEvent) {
    const conn = host();
    if (!conn || event.sender !== main()?.webContents || event.senderFrame !== event.sender.mainFrame) throw new Error("请在工作台主窗口打开系统权限");
    return conn;
  }

  ipcMain.handle("amo:mac-access-info", async (event): Promise<MacAccessInfo> => {
    const conn = connection(event);
    const bundle = resolve(app.getPath("exe"), "../../..");
    const [mcp, copies, signing] = await Promise.all([readHostJson<MacAccessTarget[]>(conn, "/api/mcp/network-targets"), installedCopies(), signingKind(bundle)]);
    return {
      bundle, signing,
      screen: systemPreferences.getMediaAccessStatus("screen"),
      copies,
      servers: mcp,
    };
  });
  ipcMain.handle("amo:mac-access-check", async (event, kind, id, expected): Promise<MacAccessResult> => {
    const conn = connection(event);
    // Resolve the id again. Never let a renderer supply an arbitrary host, port or file path to a native check.
    if (kind === "network") {
      const mcp = await readHostJson<MacAccessTarget[]>(conn, "/api/mcp/network-targets");
      const server = mcp?.find((s) => s.id === id && s.address === expected);
      if (server) {
        const port = fetch(conn.url + "/api/mcp/servers/" + encodeURIComponent(server.id) + "/port", {
          method: "POST", headers: { authorization: "Bearer " + conn.token, "content-type": "application/json" },
          body: JSON.stringify({ origin: server.address }), signal: AbortSignal.timeout(7000),
        }).then(async (r) => r.ok ? (await r.json() as MacAccessResult) : null).catch(() => null);
        const [foreground, background] = await Promise.all([checkNetwork(server.address), port]);
        return combineNetwork(foreground, background);
      }
    } else if (kind === "folder") {
      const state = await readHostJson<StateSnapshot>(conn, "/api/state");
      const workspace = state?.workspaces.find((w) => w.id === id && !w.archivedAt && w.path === expected);
      if (workspace) return checkFolder(workspace.path);
    }
    return { status: "warning", title: "无法确认检测对象", detail: "请刷新列表并重新选择。" };
  });
  ipcMain.handle("amo:mac-access-open", async (event, section) => {
    connection(event);
    // Some versions only open the parent pane for Local Network. Show the remaining step in the page.
    const privacy = "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension";
    if (section === "network") return shell.openExternal(privacy);
    if (section === "folder") return shell.openExternal(privacy + "?Privacy_FilesAndFolders");
    if (section === "screen") return shell.openExternal(privacy + "?Privacy_ScreenCapture");
    throw new Error("未知的权限设置");
  });
}
