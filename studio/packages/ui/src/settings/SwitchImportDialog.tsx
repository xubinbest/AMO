import { useEffect, useState } from "react";
import type { SwitchCandidate, SwitchImportResult } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { vaultLabel } from "../lib/platform.js";
import { Modal } from "../lib/Modal.js";
import { ChannelModelPicker } from "./ChannelModels.js";

/** No API key is displayed or sent by this dialog. The Host imports a confirmed selection once. */
export function SwitchImportDialog({ link, onClose, onImported }: { link: HostLink; onClose(): void; onImported(result: SwitchImportResult): void }) {
  const [rows, setRows] = useState<SwitchCandidate[] | null>(null);
  const [ids, setIds] = useState<string[]>([]);
  const [models, setModels] = useState<Record<string, string[]>>({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [tick, reload] = useState(0);
  useEffect(() => {
    let live = true;
    setRows(null);
    setIds([]);
    setError("");
    call(link, "GET /api/channels/cc-switch").then((list) => {
      if (!live) return;
      setRows(list);
      setModels(Object.fromEntries(list.map((r) => [r.id, r.model ? [r.model] : []])));
    }).catch((e) => {
      if (live) setError(e instanceof HostApiError ? e.message : "无法读取配置，请重试。");
    });
    return () => { live = false; };
  }, [link, tick]);

  const missing = ids.some((id) => !models[id]?.length);
  async function confirm() {
    if (!ids.length || missing || busy) return;
    setBusy(true);
    setError("");
    try {
      const selected = Object.fromEntries(ids.map((id) => [id, models[id]!]));
      const result = await call(link, "POST /api/channels/cc-switch", {}, { ids, models: selected });
      if (result.added.length) onImported(result);
      else setError(result.failed.map((f) => `${f.label}：${f.reason}`).join("；"));
    } catch (e) {
      setError(e instanceof HostApiError ? e.message : "未能确认导入结果，请刷新后核对。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal portal backdropClassName="confirm-backdrop" className="channel-modal switch-import" labelledBy="switch-title" testId="switch-import" busy={busy} onClose={onClose}>
      <span className="modal-title" id="switch-title">从 CC Switch 导入</span>
      <span className="settings-hint">勾选渠道后选择型号。「从上游获取模型」会用该渠道的 Key 查询对应网址。确认导入后，Key 存入 {vaultLabel}，之后由 Studio 单独管理，不改动 CC Switch。</span>
      {!rows && !error && <span role="status">正在读取供应商…</span>}
      {rows?.length === 0 && <span className="settings-hint">未找到 GPT 或 Claude 的第三方配置，可以手动添加。</span>}
      {(["codex", "claude"] as const).map((kind) => {
        const items = rows?.filter((r) => r.kind === kind);
        return items?.length ? (
          <div key={kind} className="switch-family">
            <div className="switch-family-name">{kind === "codex" ? "GPT" : "Claude"}</div>
            {items.map((r) => (
              <div key={r.id} className="switch-entry" data-testid="switch-entry">
                <label className="switch-provider" aria-disabled={!!r.problem}>
                  <input type="checkbox" aria-label={r.label} checked={ids.includes(r.id)} disabled={!!r.problem || busy} onChange={(e) => setIds(e.target.checked ? [...ids, r.id] : ids.filter((id) => id !== r.id))} />
                  <span className="switch-details">
                    <span className="switch-label">{r.label}{r.current && <span className="claude-account-tag">CC Switch 当前</span>}</span>
                    <span className="settings-hint">{[r.baseUrl, r.model].filter(Boolean).join(" · ")}</span>
                  </span>
                  {r.problem && <span className="settings-hint">{r.problem}</span>}
                </label>
                {ids.includes(r.id) && (
                  <ChannelModelPicker value={models[r.id] ?? []} onChange={(names) => setModels((prev) => ({ ...prev, [r.id]: names }))}
                    suggestions={[...(r.model ? [r.model] : []), ...(r.suggestions ?? [])]} disabled={busy}
                    load={() => call(link, "POST /api/channels/cc-switch/models", {}, { id: r.id })} />
                )}
              </div>
            ))}
          </div>
        ) : null;
      })}
      {error && <span className="form-error" role="alert">{error}</span>}
      <div className="switch-actions">
        <button type="button" className="btn-ghost small" onClick={() => reload(tick + 1)} disabled={busy || (!rows && !error)}>刷新预览</button>
        {missing && <span className="settings-hint">每个渠道至少选一个型号</span>}
        <span className="spacer" />
        <button type="button" className="btn-ghost" onClick={onClose} disabled={busy}>取消</button>
        <button type="button" className="btn-primary" disabled={!ids.length || missing || busy} onClick={() => void confirm()} data-testid="switch-confirm">{busy ? "正在保存密钥…" : `导入 ${ids.length} 个渠道`}</button>
      </div>
    </Modal>
  );
}

export function ChatGptLogin({ link }: { link: HostLink }) {
  const [message, setMessage] = useState("登录和凭据由 Codex 管理。首次使用需在这里登录一次。");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  async function act(action: "check" | "login") {
    setBusy(true);
    setError(false);
    try {
      const result = await call(link, "POST /api/channels/chatgpt", {}, { action });
      setSignedIn(result.signedIn);
      if (result.authUrl) {
        if (!window.amo?.openExternal) throw new Error();
        await window.amo.openExternal(result.authUrl);
        setMessage("请在浏览器中完成登录，返回后点「检查登录」。");
      } else setMessage(result.signedIn ? "已登录 ChatGPT" : "尚未登录 ChatGPT，请先登录。");
    } catch (e) {
      setError(true);
      setMessage(e instanceof HostApiError ? e.message : "无法打开登录页面，请在 Studio 桌面端重试。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="claude-login" data-testid="chatgpt-account">
      <div className="settings-row">
        <button type="button" className="btn-primary small" disabled={busy} onClick={() => void act("login")}>{signedIn ? "重新登录 ChatGPT" : "登录 ChatGPT"}</button>
        <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void act("check")}>检查登录</button>
      </div>
      <span role="status" className={error ? "form-error" : "settings-hint"}>{busy ? "正在连接 Codex…" : message}</span>
    </div>
  );
}
