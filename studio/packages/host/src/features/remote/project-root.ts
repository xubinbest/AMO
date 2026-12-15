import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, rmdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { RemoteProjectConfig, RemoteProjectOffer, RemoteProjectRecord, RemoteProjectResult, RemoteProjectSetup } from "@amo-studio/protocol";
import type { DeviceRef } from "@amo-studio/relay";
import { HostError } from "../../core/shared.js";
import type { RemoteContext } from "./grants.js";

const KEY = "remote.projectRoot";
const same = (a: DeviceRef, b: DeviceRef) => a.account === b.account && a.device === b.device;
const empty = (): RemoteProjectSetup => ({ config: { root: "", peers: [], folders: [] }, records: [] });
interface Saved extends RemoteProjectSetup {
  owner: string;
  revision: string;
  rootId: string;
  // Directories the owner offered and the ones already registered. Never follow a replacement.
  identities: Record<string, string>;
}

function leaf(value: unknown): string {
  if (typeof value !== "string" || !value || value !== value.trim() || value.length > 80 ||
      /^[.]|[.]$|[\\/:*?"<>|\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(value) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(value) || /[\ud800-\udfff]/u.test(value)) {
    throw new HostError("bad_request", "请填写单个文件夹名（最多 80 个字符），不能填路径、隐藏目录或特殊名称");
  }
  return value;
}

// Bind to a directory, not just its spelling. A disconnected volume, symlink or a different
// directory placed at the same path must never receive a delayed approval or an old grant.
function identity(path: string): string | null {
  try {
    const s = lstatSync(path, { bigint: true });
    if (!s.isDirectory() || s.isSymbolicLink() || realpathSync.native(path) !== path) return null;
    return [s.dev, s.ino, s.birthtimeNs].join(":");
  } catch {
    return null;
  }
}

function canonical(path: string): string {
  if (typeof path === "string" && isAbsolute(path)) {
    try {
      if (!lstatSync(path).isSymbolicLink()) return realpathSync.native(path);
    } catch { /* local error below */ }
  }
  throw new HostError("bad_request", "请选择本机上已有的文件夹，不能选择链接");
}

const result = ({ id, name, state, workspaceId }: RemoteProjectRecord): RemoteProjectResult =>
  ({ id, name, state, ...(workspaceId && state === "approved" ? { workspaceId } : {}) });

/** The only writer of project folders. The other device supplies a leaf and the revision it saw, never a path. */
export class RemoteProjectRoot {
  constructor(private readonly ctx: RemoteContext) {}

  private owner(): string {
    const a = this.ctx.host.teamLink.account;
    return a ? JSON.stringify([a.server, a.name]) : "";
  }

  private read(): Saved {
    const owner = this.owner();
    try {
      const saved = JSON.parse(this.ctx.host.store.getKv(KEY)?.value ?? "null") as Saved | null;
      if (owner && saved?.owner === owner && saved.config && Array.isArray(saved.records)) return saved;
    } catch { /* never open a default location */ }
    return { ...empty(), owner, revision: "", rootId: "", identities: {} };
  }

  state(): RemoteProjectSetup {
    const { config, records } = this.read();
    return { config, records };
  }

  private save(s: Saved): void {
    // Keep current grants and requests, with a short history of closed requests.
    let closed = 0;
    s.records = s.records.filter((r) => r.state === "approved" || r.state === "pending" || ++closed <= 30);
    this.ctx.host.store.setKv(KEY, JSON.stringify(s));
    this.ctx.changed();
  }

  private registered(path: string): boolean {
    const normalized = (p: string) => resolve(p).normalize("NFC").toLowerCase();
    const want = normalized(path);
    return this.ctx.host.store.listWorkspaces().some((w) => normalized(w.path) === want);
  }

  configure(input: Record<string, unknown>): void {
    const s = this.read();
    if (!s.owner) throw new HostError("bad_request", "请先登录团队账号");
    if (typeof input.root !== "string" || !Array.isArray(input.peers) || !Array.isArray(input.folders)) throw new HostError("bad_request", "项目根目录设置不完整");
    const root = input.root ? canonical(input.root) : "";
    const rootId = root ? identity(root) : "";
    if (root && (!rootId || dirname(root) === root)) throw new HostError("bad_request", "请选择一个项目专用文件夹，不能使用磁盘根目录");
    if (!root && (input.peers.length || input.folders.length)) throw new HostError("bad_request", "先指定新建项目的根目录");
    const peers: RemoteProjectConfig["peers"] = [];
    for (const p of input.peers) {
      if (!p || typeof p.auto !== "boolean" || !this.ctx.peer(p, "owner") || peers.some((x) => same(x, p))) throw new HostError("bad_request", "请重新选择已允许配对的设备");
      peers.push({ account: p.account, device: p.device, auto: p.auto });
    }
    const folders: string[] = [];
    const identities: Record<string, string> = {};
    for (const value of input.folders) {
      const path = canonical(value);
      const id = identity(path);
      if (!id || dirname(path) !== root) throw new HostError("bad_request", "只能选根目录下的一级文件夹");
      leaf(basename(path));
      if (this.registered(path)) throw new HostError("conflict", "该文件夹已有项目，可在「远端允许的项目」里管理");
      if (!folders.includes(path)) folders.push(path);
      identities[path] = id;
    }
    const changedRoot = s.config.root !== root || s.rootId !== rootId;
    for (const r of s.records) {
      if (r.state !== "approved" && r.state !== "pending") continue;
      const path = join(root, r.name);
      const removed = r.state === "pending" && r.mode === "existing" && identities[path] !== s.identities[path];
      if (changedRoot || removed || !peers.some((p) => same(p, r))) {
        r.state = "revoked";
      } else if (r.state === "approved") identities[path] = s.identities[path]!;
    }
    this.save({ ...s, config: { root, peers, folders }, rootId: rootId || "", identities, revision: randomUUID() });
  }

  dropPeer(peer: DeviceRef): void {
    const s = this.read();
    if (!s.config.peers.some((p) => same(p, peer))) return;
    s.config.peers = s.config.peers.filter((p) => !same(p, peer));
    for (const r of s.records) if (same(r, peer) && (r.state === "approved" || r.state === "pending")) r.state = "revoked";
    s.revision = randomUUID();
    this.save(s);
  }

  offer(from: DeviceRef): RemoteProjectOffer | undefined {
    const s = this.read();
    const p = s.config.peers.find((x) => same(x, from));
    if (!s.config.root || !p) return undefined;
    const latest = s.records.find((r) => same(r, from));
    return { revision: s.revision, label: basename(s.config.root), auto: p.auto, folders: s.config.folders.map((f) => basename(f)), ...(latest ? { latest: result(latest) } : {}) };
  }

  /** Extra grants never enter the allowlist shared by all devices. */
  granted(from: DeviceRef): string[] {
    const s = this.read();
    if (!s.config.peers.some((p) => same(p, from)) || identity(s.config.root) !== s.rootId) return [];
    return s.records.flatMap((r) => {
      if (r.state !== "approved" || !r.workspaceId || !same(r, from)) return [];
      const path = join(s.config.root, r.name);
      const ws = this.ctx.host.store.getWorkspace(r.workspaceId);
      return ws?.path === path && s.identities[path] && identity(path) === s.identities[path] ? [r.workspaceId] : [];
    });
  }

  private check(s: Saved, r: RemoteProjectRecord): string {
    const { root, peers, folders } = s.config;
    if (!root || !this.ctx.peer(r, "owner") || !peers.some((p) => same(p, r))) throw new HostError("bad_request", "此设备未获准在这里创建项目");
    if (!s.rootId || identity(root) !== s.rootId) throw new HostError("conflict", "根目录已变更或不可用，请联系设备主人重新设置");
    const path = join(root, leaf(r.name));
    if (dirname(path) !== root) throw new HostError("bad_request", "只能在指定根目录下创建项目");
    if (r.mode === "existing" && (!folders.includes(path) || !s.identities[path] || identity(path) !== s.identities[path])) throw new HostError("bad_request", "该文件夹未获授权或已变更");
    if (this.registered(path)) throw new HostError("conflict", "该名称已被项目使用，请换一个名称");
    if (r.mode === "new" && lstatSync(path, { throwIfNoEntry: false })) throw new HostError("conflict", "已有同名文件或文件夹，请换一个名称");
    return path;
  }

  private approve(s: Saved, r: RemoteProjectRecord, path: string): void {
    // No recursive mkdir or fallback. A late collision never attaches an existing folder.
    if (r.mode === "new") mkdirSync(path, { mode: 0o700 });
    const id = identity(path);
    if (!id || identity(s.config.root) !== s.rootId || (r.mode === "existing" && id !== s.identities[path])) throw new HostError("conflict", "文件夹已变更，请重新设置");
    try {
      r.workspaceId = this.ctx.host.projects.addWorkspace({ path, name: r.name }).id;
    } catch (err) {
      if (r.mode === "new" && identity(path) === id && !this.registered(path)) {
        try { rmdirSync(path); } catch { /* Never remove contents. */ }
      }
      throw err;
    }
    r.state = "approved";
    s.identities[path] = id;
    s.config.folders = s.config.folders.filter((f) => f !== path);
    for (const other of s.records) if (other.state === "pending" && other.name === r.name) other.state = "refused";
  }

  receive(from: DeviceRef, body: Record<string, unknown>): RemoteProjectResult {
    const s = this.read();
    const p = s.config.peers.find((x) => same(x, from));
    if (!p || !this.ctx.peer(from, "owner")) throw new HostError("bad_request", "此设备未获准创建项目");
    if (body.revision !== s.revision) throw new HostError("conflict", "项目根目录设置已更改，请刷新后重试");
    if (body.mode !== "new" && body.mode !== "existing") throw new HostError("bad_request", "请选择新建或添加已有项目");
    if (s.records.some((r) => r.state === "pending" && same(r, from))) throw new HostError("conflict", "还有一个项目申请在等待确认");
    const r: RemoteProjectRecord = { id: randomUUID(), account: from.account, device: from.device, name: leaf(body.name), mode: body.mode, state: "pending", createdAt: new Date().toISOString() };
    try {
      const path = this.check(s, r);
      if (p.auto && r.mode === "new") this.approve(s, r, path);
      s.records.unshift(r);
      this.save(s);
      return result(r);
    } catch (err) {
      // Raw filesystem errors can include the owner's absolute paths.
      if (err instanceof HostError && r.state === "pending" && !err.message.includes(s.config.root)) throw err;
      throw new HostError("conflict", "项目创建失败，请联系设备主人检查根目录和写入权限");
    }
  }

  answer(id: string, action: unknown): void {
    const s = this.read();
    const r = s.records.find((x) => x.id === id);
    if (!r) throw new HostError("not_found", "找不到该项目申请");
    if (action === "revoke" && r.state === "approved") r.state = "revoked";
    else if (action === "refuse" && r.state === "pending") r.state = "refused";
    else if (action === "approve" && r.state === "pending") this.approve(s, r, this.check(s, r));
    else throw new HostError("conflict", "项目申请已处理或已失效");
    this.save(s);
  }
}
