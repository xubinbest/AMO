import { useCallback, useEffect, useState } from "react";
import type { McpDiscovery, StudioMcpServer } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { vaultLabel } from "../lib/platform.js";

/** Terminal files stay read-only, even when the person imports a copy. */
export function McpDiscoverySection({ link, installed, onImport }: { link: HostLink; installed: StudioMcpServer[]; onImport: () => void }) {
  const [data, setData] = useState<McpDiscovery | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const reload = useCallback(async () => {
    setBusy(true);
    setMessage("");
    setError("");
    try { setData(await call(link, "GET /api/mcp/discover")); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }, [link]);
  useEffect(() => { void reload(); }, [reload]);

  async function add(row: McpDiscovery["servers"][number]) {
    if (!window.confirm(`从 ${row.source} 导入「${row.name}」的连接配置？\n${row.summary}\n请只导入可信配置。环境变量和请求头的值会保存到 ${vaultLabel}。导入后默认关闭，同名项目或会话的单独开关仍然有效。`)) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await call(link, "POST /api/mcp/import", {}, { id: row.id });
      onImport();
      setMessage(`已导入「${row.name}」。在上方「Studio 里加的」勾选「默认启用」即可使用。`);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  return (
    <section className="settings-section" aria-label="本机发现的 MCP">
      <div className="settings-row">
        <span className="settings-heading">本机发现的 MCP</span>
        {data && <span className="settings-hint">{new Set(data.servers.map((r) => r.name)).size} 个名称 · {data.servers.length} 份配置</span>}
        <span className="spacer" />
        <button type="button" className="btn-ghost small" onClick={() => void reload()} disabled={busy}>重新扫描</button>
      </div>
      <span className="settings-hint">只读扫描 <code>~/.claude.json</code> 和 <code>~/.codex/config.toml</code>。导入后由 Studio 单独管理，同名配置任选一份。</span>
      {error && <span role="alert" className="form-error">{error}</span>}
      {message && <span role="status" className="settings-hint">{message}</span>}
      {data?.warnings.map((w) => <span key={w} className="form-error">{w}</span>)}
      {!data && busy && <span className="settings-hint">正在读取…</span>}
      {data?.servers.length === 0 && <span className="settings-hint">未发现用户级 MCP 配置。</span>}
      {(["Claude Code", "Codex"] as const).map((source) => {
        const rows = data?.servers.filter((r) => r.source === source);
        return rows?.length ? (
          <div className="mcp-list" key={source} role="group" aria-label={source}>
            <strong className="settings-label">{source} · {rows.length}</strong>
            {rows.map((row) => (
              <div className="mcp-entry" key={row.id}>
                <div className="mcp-entry-main">
                  <span className="mcp-name">{row.name}</span>
                  <span className="mcp-source">{row.summary}{row.disabled && " · 来源已关闭"}</span>
                  {row.blocked && <span className="settings-hint mcp-note">{row.blocked}</span>}
                </div>
                {installed.some((s) => s.name === row.name) ? <span className="settings-hint">已有同名配置</span> :
                  !row.blocked && <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void add(row)} aria-label={`从 ${source} 导入 ${row.name}`}>导入</button>}
              </div>
            ))}
          </div>
        ) : null;
      })}
    </section>
  );
}
