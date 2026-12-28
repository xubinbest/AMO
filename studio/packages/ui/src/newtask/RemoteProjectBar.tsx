import { useCallback, useState } from "react";
import { createPortal } from "react-dom";
import type { RemoteProjectAsk, RemoteProjectOffer } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import type { RemoteTarget } from "./remoteTargets.js";
import { DirectoryTree } from "../folders/DirectoryTree.js";

/** The caller chooses one name. No folder picker or path from this machine goes to the other computer. */
export function RemoteProjectBar({ link, target, offer, busy, onRequest, directoryPanel }: {
  directoryPanel: HTMLDivElement | null;
  link: HostLink;
  target: RemoteTarget;
  offer: RemoteProjectOffer;
  busy: boolean;
  onRequest(id: string | null): void;
}) {
  const [mode, setMode] = useState<RemoteProjectAsk["mode"] | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const [parent, setParent] = useState<string[]>([]);
  const { account, device } = target;
  const { revision } = offer;
  const load = useCallback((parts: string[], page: number) =>
    call(link, "POST /api/remote/project-directory", {}, { account, device, revision, parts, page }),
    [link, account, device, revision, offer.latest?.state, offer.latest?.id]);
  const destination = [offer.label, ...parent].join(" / ");
  const [name, setName] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState<string | null>(null);
  const { latest } = offer;
  const waiting = latest?.state === "pending";
  const requested = latest && [...(latest.parent ?? []), latest.name].join(" / ");
  const auto = mode === "new" && offer.auto;
  const change = (next: typeof mode) => {
    setError("");
    setSent(null);
    setName(next === "existing" ? offer.folders[0] ?? "" : "");
    setMode(next);
  };
  const submit = async () => {
    if (!mode || !name.trim() || sending || waiting) return;
    setError("");
    setSending(true);
    onRequest("sending");
    try {
      const r = await call(link, "POST /api/remote/project", {}, { account: target.account, device: target.device, revision, mode, name: name.trim(), ...(mode === "new" && parent.length ? { parent } : {}) });
      setMode(null);
      setSent(r.id);
      onRequest(r.id);
    } catch (err) {
      onRequest(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };
  return (
    <div className="remote-project-bar" data-testid="remote-project-bar">
      <div className="pick-row">
        <span className="pick-lab">新建到</span>
        <strong data-testid="remote-destination">{destination}</strong>
        {!!parent.length && <button type="button" className="link-btn" disabled={sending} onClick={() => setParent([])}>选回根目录</button>}
        <span className="drawer-note">由 {target.name} 指定</span>
        {offer.browse !== undefined && (
          <button type="button" className="link-btn primary" aria-expanded={browsing} onClick={() => setBrowsing(!browsing)} data-testid="remote-project-browse">{browsing ? "收起目录" : "查看目录"}</button>
        )}
        <span className="spacer" />
        <button type="button" className="chip" disabled={waiting || busy || sending} aria-pressed={mode === "new"} onClick={() => change(mode === "new" ? null : "new")} data-testid="remote-project-new">+ 新建项目</button>
        {!!offer.folders.length && <button type="button" className="chip" disabled={waiting || busy || sending} aria-pressed={mode === "existing"} onClick={() => change(mode === "existing" ? null : "existing")} data-testid="remote-project-existing">添加已有项目</button>}
      </div>
      {browsing && (offer.browse ? directoryPanel && createPortal(
        <DirectoryTree label={offer.label} title="远程目录" load={load} close={() => setBrowsing(false)}
          selected={offer.subfolders ? parent : undefined} select={offer.subfolders && !sending ? setParent : undefined}
          note={offer.subfolders ? "点文件夹名选择新建位置，点箭头展开或收起。" : "远端版本只支持在根目录新建项目。"} />,
        directoryPanel,
      ) : (
        <span className="drawer-note" role="status">请在 {target.name} 的「远程 → 远程设置 → 远程创建项目」里为这台设备勾选「允许查看目录」并保存。</span>
      ))}
      {mode && !waiting && (
        <div className="pick-row">
          <span className="pick-lab">{mode === "new" ? "项目名" : "文件夹"}</span>
          {mode === "new" ? (
            <input autoFocus className="field" aria-label="新项目名" maxLength={80} value={name} disabled={sending} onChange={(e) => setName(e.target.value)} placeholder="填写文件夹名，例如 UnityDemo" onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); void submit(); }
            }} />
          ) : (
            <select aria-label="已有文件夹" value={name} onChange={(e) => setName(e.target.value)} disabled={sending}>
              {offer.folders.map((folder) => <option key={folder}>{folder}</option>)}
            </select>
          )}
          <button type="button" className="btn-ghost small" disabled={sending} onClick={() => change(null)}>取消</button>
          <button type="button" className="btn-primary small" disabled={busy || sending || !name.trim()} onClick={() => void submit()} data-testid="remote-project-submit">{sending ? "正在发送…" : auto ? "新建空项目" : "申请确认"}</button>
        </div>
      )}
      {error && <span className="form-error" role="alert">{error}</span>}
      {waiting ? <span className="drawer-note" role="status">「{requested}」等待 {target.name} 在「远程」中确认，确认后会加入项目列表。</span>
        : !mode && sent && latest?.id !== sent ? <span className="drawer-note" role="status">已发送，正在更新项目列表…</span>
        : !mode && latest?.state === "refused" ? <span className="remote-draft-problem" role="status">「{requested}」的申请已被拒绝。</span>
        : !mode && latest?.state === "revoked" ? <span className="drawer-note" role="status">「{requested}」的申请或单独授权已撤销。</span>
        : !mode && latest?.state === "approved" && sent === latest.id && <span className="remote-draft-notice" role="status">「{requested}」已添加到 {target.name}。</span>}
    </div>
  );
}
