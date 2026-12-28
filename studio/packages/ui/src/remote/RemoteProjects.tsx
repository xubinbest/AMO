import { useState } from "react";
import type { RemotePeer, RemoteProjectConfig, RemoteProjectSetup } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { pickDirectory } from "../folders/FolderPicker.js";
import { relativeTime } from "../lib/status.js";

interface Props {
  link: HostLink;
  setup: RemoteProjectSetup;
  peers: RemotePeer[];
  busy: boolean;
  run(fn: () => Promise<unknown>, done?: string): Promise<void>;
}

const device = (peers: RemotePeer[], r: { account: string; device: string }) =>
  peers.find((p) => p.account === r.account && p.device === r.device)?.name ?? "已解除配对";

export function IncomingProjects({ link, setup, peers, busy, run }: Props) {
  return setup.records.filter((r) => r.state === "pending").map((r) => (
    <div key={r.id} className="remote-card attention" data-testid="project-request">
      <span className="remote-card-title">{r.account}（{device(peers, r)}）申请{r.mode === "new" ? "新建项目" : "添加已有文件夹"}「{r.name}」</span>
      <span className="settings-hint project-root-path">{[setup.config.root, ...(r.parent ?? []), r.name].join(setup.config.root.startsWith("/") ? "/" : "\\")}</span>
      <span className="settings-hint">{relativeTime(r.createdAt)}发来 · 同意后，这台设备可在该项目里建任务。任务仍遵循「安全」设置。</span>
      <div className="settings-row end">
        <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void run(() => call(link, "POST /api/remote/project-requests/:id", { id: r.id }, { action: "refuse" }), "已拒绝项目申请")}>拒绝</button>
        <button type="button" className="btn-primary small" disabled={busy} onClick={() => void run(() => call(link, "POST /api/remote/project-requests/:id", { id: r.id }, { action: "approve" }), `已添加项目「${r.name}」`)} data-testid="project-approve">
          {r.mode === "new" ? "同意并新建" : "同意并添加"}
        </button>
      </div>
    </div>
  ));
}

export function ProjectSettings({ link, setup, peers, busy, run }: Props) {
  const [config, setConfig] = useState<RemoteProjectConfig>(setup.config);
  const owners = peers.filter((p) => p.role === "owner");
  const changed = JSON.stringify(config) !== JSON.stringify(setup.config);
  const history = setup.records.filter((r) => r.state !== "pending");
  const chooseRoot = async () => {
    const root = await pickDirectory(config.root || null);
    if (root && root !== config.root) setConfig({ root, folders: [], peers: [] });
  };
  const chooseFolder = async () => {
    const folder = await pickDirectory(config.root);
    if (folder && !config.folders.includes(folder)) setConfig({ ...config, folders: [...config.folders, folder] });
  };
  return (
    <div className="remote-subsection" aria-label="远程创建项目" data-testid="project-settings">
      <span className="remote-subheading">远程创建项目</span>
      <span className="settings-hint">远程项目建在这个根目录下。允许查看目录的设备也可以选择其中的子目录作为新建位置。</span>
      <div className="settings-row">
        <span className="settings-label">根目录</span>
        <span className="project-root-path" data-testid="project-root">{config.root || "尚未设置，远程创建已关闭"}</span>
        <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void run(chooseRoot)} data-testid="project-root-choose">{config.root ? "更换目录" : "选择根目录"}</button>
        {config.root && <button type="button" className="link-btn" disabled={busy} onClick={() => setConfig({ root: "", folders: [], peers: [] })}>清除</button>}
      </div>
      {config.root && (
        <>
          {!owners.length && <span className="settings-hint">先允许对方的配对申请，再选择可创建项目的设备。</span>}
          {owners.map(({ account, device, name }) => {
            const other = config.peers.filter((p) => p.account !== account || p.device !== device);
            const grant = config.peers.find((p) => p.account === account && p.device === device);
            const setGrant = (auto: boolean | null, browse = false) => setConfig({
              ...config,
              peers: auto === null ? other : [...other, { account, device, auto, ...(browse ? { browse: true } : {}) }],
            });
            return (
              <div className="settings-row remote-security-row project-grant" key={device + account}>
                <span className="remote-security-who">{account} · {name}</span>
                {grant && (
                  <label className="remote-allowed-item">
                    <input type="checkbox" aria-label={`允许 ${account} 在 ${name} 上查看目录`} disabled={busy} checked={!!grant.browse} onChange={(e) => setGrant(grant.auto, e.target.checked)} data-testid="project-browse" />
                    允许查看目录
                  </label>
                )}
                <select disabled={busy} aria-label={`${account} 在 ${name} 上的项目权限`} value={grant ? grant.auto ? "auto" : "confirm" : "off"} data-testid="project-permission" onChange={(e) => {
                  const mode = e.target.value;
                  setGrant(mode === "off" ? null : mode === "auto", grant?.browse);
                }}>
                  <option value="off">不允许</option>
                  <option value="confirm">每次由我确认</option>
                  <option value="auto">允许直接新建空项目</option>
                </select>
              </div>
            );
          })}
          {!!config.peers.length && <span className="settings-hint">勾选「允许查看目录」后，该设备能看到整个根目录及子目录中的文件和文件夹名称，不能通过此功能读取文件内容。</span>}
          <div className="settings-row">
            <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void run(chooseFolder)} data-testid="project-folder-choose">选择已有文件夹</button>
            <span className="settings-hint">可选。对方只能申请添加你选出的一级子目录，每次都要你确认。</span>
          </div>
          {config.folders.map((path) => (
            <div key={path} className="settings-row">
              <span className="project-root-path">{path}</span>
              <button type="button" className="link-btn" disabled={busy} onClick={() => setConfig({ ...config, folders: config.folders.filter((f) => f !== path) })}>移除</button>
            </div>
          ))}
        </>
      )}
      <div className="settings-row">
        <span className="settings-hint project-root-path">更换或清除根目录、取消设备权限，会撤销对应申请和项目授权。已有文件和任务保留。</span>
        <button type="button" className="btn-primary small" disabled={busy || !changed} onClick={() => void run(() => call(link, "PUT /api/remote/project-root", {}, config), "已保存远程创建项目设置")} data-testid="project-root-save">保存</button>
      </div>
      {!!history.length && (
        <details>
          <summary className="settings-hint">项目授权与申请记录（{history.length}）</summary>
          <div className="remote-list">
            {history.map((r) => (
              <div className="remote-row" key={r.id}>
                <span className="remote-row-main">{[...(r.parent ?? []), r.name].join(" / ")} · {r.account}（{device(peers, r)}） · {r.mode === "new" ? "新建" : "添加"} · {new Date(r.createdAt).toLocaleString("zh-CN")}</span>
                {r.state === "approved" ? (
                  <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void run(() => call(link, "POST /api/remote/project-requests/:id", { id: r.id }, { action: "revoke" }), "已收回单独授权，所有设备共用的设置和已有任务保持不变")}>收回单独授权</button>
                ) : <span className="settings-hint">{r.state === "refused" ? "已拒绝" : "已撤销"}</span>}
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}
