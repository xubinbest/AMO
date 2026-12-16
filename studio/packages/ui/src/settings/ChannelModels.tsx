import { useEffect, useRef, useState } from "react";
import { CHANNEL_MODELS_MAX, type ModelChannel, type ModelOption } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { Modal } from "../lib/Modal.js";
import { showToast } from "../lib/toast.js";

type PickerProps = {
  value: string[];
  onChange(names: string[]): void;
  suggestions?: string[];
  disabled?: boolean;
  fetchDisabled?: boolean;
  fetchOnOpen?: boolean;
  load(): Promise<{ models: string[] }>;
};

/** Discovery only updates the candidates. Never silently check, uncheck or save a model on a refresh. */
export function ChannelModelPicker({ value, onChange, suggestions = [], disabled, fetchDisabled, fetchOnOpen, load }: PickerProps) {
  const [local, setLocal] = useState(value);
  const [remote, setRemote] = useState<string[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const initial = useRef(fetchOnOpen);
  async function fetchModels() {
    setLoading(true);
    setError("");
    try {
      const { models } = await load();
      if (!models.length) setError("上游返回了空列表，可以手动添加型号。");
      else setRemote(models);
    } catch (e) {
      setError(e instanceof HostApiError ? e.message : "未能获取模型，可以重试或手动添加。");
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    // Only when opened by the explicit 从上游获取模型 button, never on preview or after a URL change.
    if (!initial.current) return;
    initial.current = false;
    void fetchModels();
  }, []);

  const typed = query.trim();
  const upstream = remote && new Set(remote);
  const names = [...new Set([...local, ...(remote ?? suggestions), ...value])];
  const shown = names.filter((name) => name.toLowerCase().includes(typed.toLowerCase()));
  const full = value.length >= CHANNEL_MODELS_MAX;
  const canAdd = typed && !/\s/.test(typed) && !value.includes(typed) && !full && !disabled;
  function add() {
    if (!canAdd) return;
    if (!names.includes(typed)) setLocal([...local, typed]);
    onChange([...value, typed]);
    setQuery("");
  }
  return (
    <div className="channel-picker" data-testid="channel-picker">
      <div className="channel-picker-bar">
        <b>已选 {value.length} 个型号</b>
        <span className="settings-hint" role="status">{full ? `最多 ${CHANNEL_MODELS_MAX} 个` : remote ? `上游 ${remote.length} 个` : ""}</span>
        <button type="button" className="btn-ghost small" onClick={() => void fetchModels()} disabled={disabled || loading || fetchDisabled} data-testid="picker-refresh">{loading ? "正在获取…" : "从上游获取模型"}</button>
      </div>
      <div className="channel-picker-bar">
        <input className="field mono" value={query} disabled={disabled} maxLength={100} spellCheck={false} placeholder="搜索或输入完整型号 ID" aria-label="搜索或输入型号" onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); add(); }
        }} />
        <button type="button" className="btn-ghost small" disabled={!canAdd} onClick={add}>添加型号</button>
      </div>
      {error && <span className="form-error" role="alert">{error}</span>}
      {shown.length > 0 ? (
        <div className="channel-picker-list" role="group" aria-label="可选型号">
          {shown.map((id) => {
            const checked = value.includes(id);
            return (
              <label key={id} className="channel-picker-item" title={id}>
                <input type="checkbox" checked={checked} aria-label={id} disabled={disabled || (full && !checked)} onChange={() => onChange(checked ? value.filter((m) => m !== id) : [...value, id])} />
                <span>{id}</span>
                {upstream && !upstream.has(id) && <small>上游未列出</small>}
              </label>
            );
          })}
        </div>
      ) : <span className="settings-hint">{typed ? "没有匹配的型号，可以手动添加。" : "请从上游获取模型，或手动添加型号。"}</span>}
    </div>
  );
}

/** Standalone picker for an already imported channel. It works even when its CLI is unavailable. */
export function ChannelModelActions({ link, channel, catalog }: { link: HostLink; channel: ModelChannel; catalog: readonly ModelOption[] }) {
  const [editing, setEditing] = useState<{ names: string[]; fetch: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // ACP prepends a route. Only its first segment is internal; the site's ID may itself include slashes.
  const siteName = (id: string) => channel.kind === "dsh" ? id.replace(/^deepseek-official\//, "") : id;
  const defaultId = catalog.find((m) => m.isDefault)?.id;
  const current = defaultId ? siteName(defaultId) : channel.model;
  function open(fetch: boolean) {
    setEditing({ names: channel.models ?? (current && current !== "default" ? [current] : []), fetch });
    setError("");
  }
  async function save(models: string[]) {
    setBusy(true);
    setError("");
    try {
      // The default in Settings can differ from the one originally imported from CC Switch.
      const saved = await call(link, "PATCH /api/channels/:id", { id: channel.id }, { models, ...(!current || !models.includes(current) ? { model: models[0] } : {}) });
      setEditing(null);
      if (saved.note) showToast(saved.note);
    } catch (e) {
      setError(e instanceof HostApiError ? e.message : "保存失败，请重试。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <button type="button" className="btn-ghost small" onClick={() => open(false)} data-testid="manage-models">选择型号</button>
      <button type="button" className="btn-ghost small" onClick={() => open(true)} data-testid="fetch-models">从上游获取模型</button>
      {editing && (
        <Modal portal backdropClassName="confirm-backdrop" className="channel-modal" labelledBy="models-title" testId="channel-model-dialog" busy={busy} onClose={() => setEditing(null)}>
          <span className="modal-title" id="models-title">选择型号 · {channel.label}</span>
          <span className="settings-hint">{channel.baseUrl}　只保留勾选的型号。取消原默认型号后，改用第一个勾选的型号。</span>
          <ChannelModelPicker
            value={editing.names} onChange={(names) => setEditing({ ...editing, names })} disabled={busy}
            suggestions={catalog.map((m) => siteName(m.id)).filter((id) => id !== "default")}
            fetchOnOpen={editing.fetch} load={() => call(link, "POST /api/channels/models-test", {}, { id: channel.id })}
          />
          {error && <span className="form-error" role="alert">{error}</span>}
          <div className="settings-row end">
            <button type="button" className="btn-ghost" disabled={busy} onClick={() => setEditing(null)}>取消</button>
            <button type="button" className="btn-primary" disabled={busy || !editing.names.length} onClick={() => void save(editing.names)} data-testid="save-models">保存选择</button>
          </div>
        </Modal>
      )}
    </>
  );
}
