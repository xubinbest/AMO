import { McpDiscoverySection } from "./McpDiscoverySection.js";
import { ProjectMcp } from "../mcp/ProjectMcp.js";
import { isMac, vaultLabel } from "../lib/platform.js";
import { Fragment, useCallback, useEffect, useState } from "react";
import { MCP_SECRET_MASK, mcpSummary, type McpChoices, type McpGatewayState, type McpState, type Workspace, type StudioMcpServer } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { FormError, formErr, type FormErr } from "./FormError.js";
import { ChoiceChips, EntryLine, parsePasted, useMcpChanges } from "../mcp/shared.js";

// 设置 → MCP (2026-11-04, plans/done/mcp.md): the MCP servers sessions get besides Studio's own amo. Studio's list (pasted
// JSON, secrets kept in the Windows credential store), the person's own Claude Code servers, and whether each is on by
// default; projects and sessions can still turn one on or off (编辑项目, the composer's MCP button).

const EXAMPLE = `{
  "mcpServers": {
    "figma": { "type": "http", "url": "https://mcp.figma.com/mcp" }
  }
}`;

export function McpPage({ link, workspaces }: { link: HostLink; workspaces: Workspace[] }) {
  const [workspaceId, setWorkspaceId] = useState("");
  const projects = workspaces.filter((w) => !w.builtin && !w.archivedAt);
  const project = projects.find((w) => w.id === workspaceId);
  const [state, setState] = useState<McpState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<StudioMcpServer | "new" | null>(null);

  const reload = useCallback(() => {
    call(link, "GET /api/mcp")
      .then(setState)
      .catch((err: unknown) => setError(err instanceof HostApiError ? err.message : String(err)));
  }, [link]);
  useEffect(reload, [reload]);
  useMcpChanges(reload);

  async function run(work: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await work();
      reload();
    } catch (err) {
      setError(err instanceof HostApiError ? err.message : err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const setGlobal = (body: { loadLocal?: boolean; choices?: McpChoices }) => run(() => call(link, "PUT /api/mcp", {}, body));
  if (!state) return <section className="settings-section">{error ? <span className="form-error">{error}</span> : <span className="settings-hint">正在读取…</span>}</section>;
  const own = state.entries.filter((e) => e.source !== "studio");

  return (
    <>
      <section className="settings-section" aria-label="MCP">
        <span className="settings-heading">MCP</span>
        <span className="settings-hint">
          {isMac ? "Studio 自带 amo。Claude、Gemini 和 DeepSeek 会话可单独开关 MCP。Codex 只使用 Studio 中全局启用的配置，下次启动 Codex 生效。" : <>会话除了 Studio 自带的 amo，还能用哪些 MCP。这里是全局的默认；某个项目可以在「编辑项目」里另外开关，某个会话可以在输入框上方的「MCP」按钮里开关。改了以后，正在运行的 Claude 会话下一次调用工具就能用上 Studio 里加的；换掉本机配置的那几个，要等这一轮回复结束后从下一条消息起生效。DeepSeek 会话从下一条消息起生效。Codex 只用 Studio 里加的、全局开着的，要等 Codex 下次启动（比如重启 Studio）才生效，也不能按项目或会话开关。</>}
        </span>
        <label className="settings-row feature-row">
          <input type="checkbox" checked={state.loadLocal} disabled={busy} onChange={(e) => void setGlobal({ loadLocal: e.target.checked })} data-testid="mcp-load-local" />
          <span className="feature-text">
            <span className="settings-label">{isMac ? "加载隔离目录和项目的 MCP" : "加载本机已配置的 MCP"}</span>
            <span className="settings-hint">
              {isMac ? <>读取 Studio 的 Claude 独立配置和项目的 <code>.mcp.json</code>。下方的本机扫描不受此开关影响。</> : <>和在终端里开 Claude Code 一样：读 <code>{state.claudeConfig || "~/.claude.json"}</code> 里的 MCP（<code>claude mcp add</code> 加的就在这里）和项目里的 <code>.mcp.json</code>。Studio 只读这些文件，不会改。关掉后只用下面 Studio 里加的。</>}
            </span>
          </span>
        </label>
      </section>

      <section className="settings-section" aria-label="Studio 的 MCP">
        <div className="settings-row">
          <span className="settings-heading">Studio 里加的</span>
          <span className="spacer" />
          {editing === null && (
            <button type="button" className="btn-ghost small" onClick={() => setEditing("new")} disabled={busy} data-testid="mcp-add">
              添加 MCP
            </button>
          )}
        </div>
        <span className="settings-hint">后台网关统一连接下列服务，凭据保存在 {vaultLabel} 中。Figma 由各客户端自行验证。检测会启动所选服务、完成握手并读取工具列表，不调用业务工具。</span>
        {editing === "new" && <ServerForm link={link} onDone={() => (setEditing(null), reload())} />}
        <div className="mcp-list">
          {state.servers.length === 0 && editing !== "new" && <span className="settings-hint">还没有。</span>}
          {state.servers.map((s) => {
            const entry = state.entries.find((e) => e.serverId === s.id);
            if (editing !== "new" && editing?.id === s.id) return <ServerForm key={s.id} link={link} server={s} onDone={() => (setEditing(null), reload())} />;
            return (
              <Fragment key={s.id}>
              <EntryLine entry={entry ?? { name: s.name, source: "studio", summary: mcpSummary(s.spec), on: s.on, inherited: s.on, ...(s.note ? { note: s.note } : {}) }}>
                <span className="mcp-actions">
                  <label className="settings-hint" title="不勾：只在单独打开它的项目或会话里用">
                    <input type="checkbox" checked={s.on} disabled={busy} onChange={(e) => void run(() => call(link, "PATCH /api/mcp/servers/:id", { id: s.id }, { on: e.target.checked }))} data-testid={`mcp-default-${s.name}`} /> 默认启用
                  </label>
                  <button type="button" className="btn-ghost small" disabled={busy} onClick={() => setEditing(s)} data-testid={`mcp-edit-${s.name}`}>
                    编辑
                  </button>
                  <button
                    type="button"
                    className="btn-ghost small"
                    disabled={busy}
                    onClick={() => window.confirm(`删掉 MCP「${s.name}」？用到它的会话从下次启动起就没有了。`) && void run(() => call(link, "DELETE /api/mcp/servers/:id", { id: s.id }))}
                    data-testid={`mcp-remove-${s.name}`}
                  >
                    删除
                  </button>
                </span>
              </EntryLine>
              {entry?.clientAuth && <span className="settings-hint mcp-direct">Figma 直连 · 登录和连接状态由各客户端管理</span>}
              {entry?.gateway && <GatewayPanel link={link} server={s} state={entry.gateway} reload={reload} />}
              {/* R5-13: secrets an older Studio left in plain text, which would not go into the Credential Manager. */}
              {s.plainSecrets && <FormError error={{ text: s.plainSecrets.message, ...(s.plainSecrets.detail ? { detail: s.plainSecrets.detail } : {}) }} testId={`mcp-plain-${s.name}`} />}
              </Fragment>
            );
          })}
        </div>
      </section>

      {isMac && <McpDiscoverySection link={link} installed={state.servers} onImport={reload} />}
      {isMac && projects.length > 0 && (
        <section className="settings-section" aria-label="项目级 MCP">
          <div className="settings-row">
            <span className="settings-heading">项目级 MCP</span>
            <select className="field" aria-label="查看项目 MCP" value={project?.id ?? ""} onChange={(e) => setWorkspaceId(e.target.value)}>
              <option value="">选择项目…</option>
              {projects.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
            </select>
          </div>
          {!state.loadLocal && <span className="settings-hint">如需查看 .mcp.json，请先开启「加载隔离目录和项目的 MCP」。</span>}
          {project && <ProjectMcp key={project.id} workspace={project} link={link} />}
        </section>
      )}
      {state.loadLocal && (!isMac || own.length > 0) && (
        <section className="settings-section" aria-label="本机配置的 MCP">
          <span className="settings-heading">{isMac ? "Claude 隔离目录与会话" : "本机配置的"}</span>
          <span className="settings-hint">
            {isMac ? <>来自 <code>{state.claudeConfig}</code> 和 Claude 会话中发现的插件或连接器。</> : <>你的 Claude Code 里配置的用户级 MCP，以及 Claude 会话里见过的（插件、claude.ai 连接器等）。只属于某个项目的，在那个项目的「编辑项目」里看。「默认」是没人改过时的样子：<code>amo-relay</code> 和 Studio 自带的中转功能重复，默认不启用。</>}
          </span>
          <div className="mcp-list">
            {own.length === 0 && <span className="settings-hint">没有找到。</span>}
            {own.map((e) => (
              <EntryLine key={e.name} entry={e}>
                <ChoiceChips entry={e} aboveLabel="默认" disabled={busy} onChange={(choice) => void setGlobal({ choices: { [e.name]: choice } })} />
              </EntryLine>
            ))}
          </div>
        </section>
      )}
      {error && (
        <span className="form-error" role="alert">
          {error}
        </span>
      )}
    </>
  );
}

/** Adding (no server) or editing one of Studio's servers: a name and the pasted JSON. */
function ServerForm({ link, server, onDone }: { link: HostLink; server?: StudioMcpServer; onDone(): void }) {
  const [name, setName] = useState(server?.name ?? "");
  const [json, setJson] = useState(server ? JSON.stringify(server.spec, null, 2) : "");
  const [note, setNote] = useState(server?.note ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormErr | null>(null);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const found = parsePasted(json);
      if (server) {
        if (found.length !== 1) throw new Error("编辑时只能放一个 MCP 的配置");
        await call(link, "PATCH /api/mcp/servers/:id", { id: server.id }, { name: name.trim(), spec: found[0]!.spec, note });
      } else {
        // Several servers pasted at once (a whole mcpServers block): each under its own name.
        if (found.length > 1 && name.trim()) throw new Error("粘贴了好几个 MCP：名字留空，各用 JSON 里的名字");
        for (const f of found) {
          const n = found.length === 1 ? name.trim() || f.name : f.name;
          if (!n) throw new Error("给它起个名字（英文字母、数字、_ 和 -）");
          await call(link, "POST /api/mcp/servers", {}, { name: n, spec: f.spec, ...(note ? { note } : {}) });
        }
      }
      onDone();
    } catch (err) {
      setError(err instanceof SyntaxError ? { text: `JSON 格式不对：${err.message}` } : formErr(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mcp-form" data-testid="mcp-form">
      <label className="stack-field">
        名字{server ? "" : "（粘贴的 JSON 里带名字时可以留空）"}
        <input className="field" value={name} onChange={(e) => setName(e.target.value)} placeholder="例如 figma" data-testid="mcp-form-name" />
      </label>
      <label className="stack-field">
        配置（MCP 文档里给的 JSON，和 Claude Code 的 mcpServers 一样）
        <textarea className="field" value={json} onChange={(e) => setJson(e.target.value)} placeholder={EXAMPLE} spellCheck={false} data-testid="mcp-form-json" />
      </label>
      {server && <span className="settings-hint">显示成 {MCP_SECRET_MASK} 的是已保存的密钥，不改就原样保留。</span>}
      <label className="stack-field">
        备注（可以留空）
        <input className="field" value={note} onChange={(e) => setNote(e.target.value)} placeholder="例如：生图，用公司的账号" />
      </label>
      {error && <FormError error={error} testId="mcp-form-error" />}
      <div className="settings-row end">
        <button type="button" className="btn-ghost small" onClick={onDone} disabled={busy}>
          取消
        </button>
        <button type="button" className="btn-primary small" onClick={() => void save()} disabled={busy || !json.trim()} data-testid="mcp-form-save">
          保存
        </button>
      </div>
    </div>
  );
}

const runtimeLabels = { codex: "Codex", claude: "Claude", agy: "Gemini", dsh: "DeepSeek" } as const;

function GatewayPanel({ link, server, state, reload }: { link: HostLink; server: StudioMcpServer; state: McpGatewayState; reload(): void }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const { checks, oauth } = state;
  const id = server.id;
  const needsLogin = Object.values(checks).some((r) => r?.status === "needs-auth");
  async function action(kind: "check" | "login" | "clear") {
    if (kind === "clear" && !window.confirm("清除本机保存的授权并断开此 MCP 的连接？")) return;
    if (kind === "check" && server.spec.type === "stdio" && !window.confirm("检测将启动本机程序 " + server.spec.command + "，确认信任此程序？")) return;
    setBusy(true);
    setMessage("");
    try {
      if (kind === "check") await call(link, "POST /api/mcp/servers/:id/check", { id });
      if (kind === "clear") await call(link, "DELETE /api/mcp/servers/:id/oauth", { id });
      if (kind === "login") {
        const { url } = await call(link, "POST /api/mcp/servers/:id/oauth", { id });
        if (window.amo?.openExternal) await window.amo.openExternal(url);
        else window.open(url, "_blank", "noopener,noreferrer");
      }
    } catch (e) {
      setMessage(e instanceof HostApiError ? e.message : "操作未完成，请检查后台连接。");
    } finally {
      reload();
      setBusy(false);
    }
  }
  return <div className="mcp-gateway" data-testid={"mcp-gateway-" + server.name}>
    <div className="settings-row">
      <strong>后台网关</strong>
      <span role="status" className={"mcp-status mcp-status-" + (checks.probe?.status ?? "unknown")} title={checks.probe && new Date(checks.probe.at).toLocaleString()}>
        {busy ? "处理中…" : checks.probe?.detail ?? "尚未检测"}
      </span>
      <span className="spacer" />
      {oauth && <button type="button" className="link-btn" disabled={busy} onClick={() => void action("clear")}>清除授权</button>}
      {oauth !== undefined && needsLogin && <button type="button" className="link-btn" disabled={busy} onClick={() => void action("login")}>{oauth ? "重新授权" : "浏览器授权"}</button>}
      <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void action("check")}>{checks.probe ? "重新检测" : "检测握手"}</button>
    </div>
    <div className="mcp-clients">
      <span className="settings-hint">最近记录</span>
      {(Object.keys(runtimeLabels) as Array<keyof typeof runtimeLabels>).map((k) => {
        const r = checks[k];
        return <span key={k} className={"mcp-status mcp-status-" + (r?.status ?? "unknown")} title={r ? new Date(r.at).toLocaleString() + " · " + r.detail : "尚未收到该客户端的请求"}>
          {runtimeLabels[k]} · {r ? r.status === "connected" ? (r.detail === "工具调用成功" ? "调用成功" : "已获取工具") : r.status === "needs-auth" ? "需授权" : "失败" : "暂无"}
        </span>;
      })}
    </div>
    {message && <span className="settings-hint error" role="alert">{message}</span>}
  </div>;
}
