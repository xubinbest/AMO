import { createContext, useContext, useEffect, useMemo, useState } from "react";
import type { RemoteCatalog, RemoteState, Task } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { watchLive } from "../host/live.js";
import { catalogProjectLabel, remoteTargets, targetKey } from "../newtask/remoteTargets.js";

export interface CreatedProject {
  scopeId: string;
  projectId: string;
  account: string;
  device: string;
  deviceName: string;
  name: string;
  grantedTaskIds?: readonly string[];
  browse: boolean;
  revision: string;
}

// These ids exist only in the navigation and filter. Never register remote folders as local workspaces.
const scopeId = (account: string, device: string, projectId: string) => "remote:" + JSON.stringify([account, device, projectId]);
export const isRemoteScope = (id: string) => id.startsWith("remote:");
export function projectScope(task: Task): string {
  const r = task.remote;
  return r?.projectId ? scopeId(r.account, r.device, r.projectId) : task.workspaceId;
}

export function createdProjects(account: string, device: string, catalog: RemoteCatalog): CreatedProject[] {
  const root = catalog.projectRoot;
  if (!root) return [];
  return catalog.projects.filter((p) => p.createdHere).map((p) => ({
    account, device, deviceName: catalog.name, projectId: p.id, name: catalogProjectLabel(catalog, p),
    grantedTaskIds: p.grantedTaskIds, scopeId: scopeId(account, device, p.id), browse: !!root.browse, revision: root.revision,
  }));
}

// Some copies have only a project name. Names can repeat even on one device, so use the owner's exact
// task grants. Keep this a view of the current catalog, without changing the stored task or its permissions.
export function linkCreatedProjects(tasks: Task[], projects: readonly CreatedProject[]): Task[] {
  if (!projects.length || !tasks.some((t) => t.remote && t.remote.projectId === undefined)) return tasks;
  const byTask = new Map<string, CreatedProject>();
  for (const p of projects) {
    for (const id of p.grantedTaskIds ?? []) byTask.set(JSON.stringify([p.account, p.device, id]), p);
  }
  if (!byTask.size) return tasks;
  return tasks.map((t) => {
    const r = t.remote;
    if (!r || r.state !== "active" || r.projectId !== undefined || t.archivedAt) return t;
    const project = byTask.get(JSON.stringify([r.account, r.device, t.id]));
    return project ? { ...t, remote: { ...r, projectId: project.projectId } } : t;
  });
}

// With an older owner and no project id, the task-directory endpoint can still check the task itself.
// This never selects a folder by name or falls back to browsing the shared creation root.
export function canCheckDirectory(task: Task, projects: readonly CreatedProject[]): boolean {
  const r = task.remote;
  return !!r?.project && r.state === "active" && !task.archivedAt && r.projectId === undefined && projects.some((p) =>
    p.grantedTaskIds === undefined && p.account === r.account && p.device === r.device && p.browse);
}

export const CreatedProjects = createContext<CreatedProject[]>([]);
export const useCreatedProjects = () => useContext(CreatedProjects);

/** Subscribe once per online device. The owner's catalog also covers projects with no task yet. */
export function useCreatedProjectFeed(link: HostLink | null, remote: RemoteState | null) {
  const online = remote?.enabled && remote.account && remote.connection.state === "online"
    ? remoteTargets(remote).filter((p) => p.presence === "online").map(({ account, device }) => ({ account, device })) : [];
  const onlineKey = JSON.stringify(online);
  const [byPeer, setByPeer] = useState<Record<string, CreatedProject[]>>({});
  useEffect(() => {
    if (!link) return;
    const keys = new Set(online.map(targetKey));
    setByPeer((cur) => Object.fromEntries(Object.entries(cur).filter(([key]) => keys.has(key))));
    // A slow peer shouldn't block the others. watchLive also replays pushes during a load and re-reads on reconnect.
    const feeds = online.map((peer) => {
      const key = targetKey(peer);
      const projects = (c: RemoteCatalog) => createdProjects(peer.account, peer.device, c);
      return watchLive<CreatedProject[]>(() => ({
        initial: [],
        load: async () => projects(await call(link, "GET /api/remote/catalog", {}, undefined, peer)),
        onEvent: (cur, e) => e.type === "remote.catalog" && targetKey(e) === key ? projects(e.catalog) : cur,
      }), (update) => setByPeer((cur) => {
        const prev = cur[key] ?? [];
        const next = update(prev);
        return prev === next ? cur : { ...cur, [key]: next };
      }));
    });
    return () => feeds.forEach((f) => f.stop());
  }, [onlineKey, link?.url, link?.token, remote?.account?.server, remote?.account?.name]);
  return useMemo(() => online.flatMap((peer) => byPeer[targetKey(peer)] ?? []), [onlineKey, byPeer]);
}
