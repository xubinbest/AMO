import { useEffect, useState } from "react";
import type { ModelChannel } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { Modal } from "../lib/Modal.js";
import { showToast } from "../lib/toast.js";

type Props = { link: HostLink; channels: ModelChannel[] };

export function RouteHealth({ link, channels, channel }: Props & { channel: ModelChannel }) {
  const [rows, setRows] = useState(channel.routeStatus ?? []);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setRows(channel.routeStatus ?? []);
    const timer = setInterval(async () => {
      try {
        const data = await call(link, "GET /api/channels/:id/route-status", { id: channel.id });
        if (active) { setRows(data); setError(""); }
      } catch { if (active) setError("线路状态读取失败"); }
    }, 3000);
    return () => { active = false; clearInterval(timer); };
  }, [channel, link]);
  async function reset(id: string) {
    try {
      const data = await call(link, "PATCH /api/channels/:id", { id: channel.id }, { resetMember: id });
      setRows(data.routeStatus ?? []);
    } catch (e) { setError(String(e)); }
  }
  return <div className="route-list" data-testid="route-health">
    {rows.map((row, i) => {
      const member = channels.find((c) => c.id === row.id);
      const wait = Math.ceil((row.retryAt - Date.now()) / 1000);
      const status = !member?.keySaved ? "未设置 Key" : !channel.route?.failover && i ? "已停用" : row.probing ? "探测中" : wait > 0 && channel.route?.failover ? `暂停 ${wait} 秒` : row.retryAt ? "等待探测" : row.error ? "上次请求失败" : row.lastUsed ? "最近使用" : "待命";
      return <div className="route-row" key={row.id}>
        <span className="scheme-chip">{i ? `备用 ${i}` : "首选"}</span>
        <b>{member?.label ?? row.id}</b><span className="settings-hint">{status}{row.error && row.error !== status && ` · ${row.error}`}</span>
        {wait > 0 && channel.route?.failover && <button className="btn-ghost small" onClick={() => void reset(row.id)}>解除暂停</button>}
      </div>;
    })}
    {error && <span role="alert" className="form-error">{error}</span>}
  </div>;
}

export function RouteDialog({ link, channels, channel, onSaved, onClose }: Props & { channel: ModelChannel | null; onSaved(c: ModelChannel): void; onClose(): void }) {
  const options = channels.filter((c) => c.kind === "codex" && !c.route);
  const [label, setLabel] = useState(channel?.label ?? "Codex 自动路由");
  const [members, setMembers] = useState(channel?.route?.members ?? []);
  const [failover, setFailover] = useState(channel?.route?.failover ?? true);
  const [timeout, setTimeoutValue] = useState(String(channel?.route?.timeoutSeconds ?? 30));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  function move(from: number, to: number) {
    if (from < 0 || to < 0 || to >= members.length) return;
    const next = [...members];
    next.splice(to, 0, ...next.splice(from, 1));
    setMembers(next);
  }
  async function save() {
    setBusy(true);
    const input = { label, route: { members, failover, timeoutSeconds: Number(timeout) } };
    try {
      if (channel) {
        const saved = await call(link, "PATCH /api/channels/:id", { id: channel.id }, input);
        onSaved(saved);
        if (saved.note) showToast(saved.note);
      } else onSaved(await call(link, "POST /api/channels", {}, { ...input, kind: "codex" }));
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); setBusy(false); }
  }
  return <Modal portal backdropClassName="confirm-backdrop" className="channel-modal" labelledBy="route-title" testId="route-dialog" onClose={onClose}>
    <span className="modal-title" id="route-title">{channel ? "编辑" : "新建"} Codex 路由组</span>
    <label className="channel-field"><span>路由组名称</span><input className="field" maxLength={40} value={label} onChange={(e) => setLabel(e.target.value)} /></label>
    <div className="route-list">
      {members.map((id, i) => <div key={id} className="route-row" draggable onDragStart={(e) => e.dataTransfer.setData("text/plain", id)} onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); move(members.indexOf(e.dataTransfer.getData("text/plain")), i); }}>
        <span className="scheme-chip">{i ? `备用 ${i}` : "首选"}</span><b>{options.find((c) => c.id === id)?.label}</b>
        <button className="btn-ghost small" title="上移" disabled={!i} onClick={() => move(i, i - 1)}>↑</button>
        <button className="btn-ghost small" title="下移" disabled={i === members.length - 1} onClick={() => move(i, i + 1)}>↓</button>
        <button className="btn-ghost small" title="移除线路" onClick={() => setMembers(members.filter((m) => m !== id))}>×</button>
      </div>)}
      <select className="field" aria-label="添加线路" value="" onChange={(e) => setMembers([...members, e.target.value])}>
        <option value="" disabled>添加线路</option>
        {options.filter((c) => !members.includes(c.id)).map((c) => <option key={c.id} value={c.id} disabled={!c.keySaved}>{c.label}{c.keySaved ? "" : "（未设置 Key）"}</option>)}
      </select>
      {members.length < 2 && <span className="settings-hint">至少需要两个已设置 Key、支持相同型号的第三方 Codex 渠道。</span>}
    </div>
    <label className="settings-row"><input type="checkbox" checked={failover} onChange={(e) => setFailover(e.target.checked)} />自动故障转移</label>
    <label className="channel-field"><span>首响超时（秒）</span><input className="field" type="number" min={5} max={300} value={timeout} onChange={(e) => setTimeoutValue(e.target.value)} /></label>
    {error && <span className="form-error" role="alert">{error}</span>}
    <div className="settings-row end"><button className="btn-ghost small" onClick={onClose}>取消</button><button className="btn-primary small" disabled={busy || members.length < 2 || !label.trim()} onClick={() => void save()}>保存</button></div>
  </Modal>;
}
