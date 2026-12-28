import { useEffect, useMemo, useState } from "react";
import type { RemoteState, StateSnapshot, Workspace } from "@amo-studio/protocol";
import { readStored, writeStored, writeStoredJson } from "../lib/stored.js";
import { readIds } from "../lib/storedIds.js";

const HIDE_KEY = "amo.hideOtherProjects";
const IDS_KEY = "amo.otherCreatedProjectIds";

// This computer is the owner. A shared existing folder or another device of my account is still my project.
// Revoking access after creation does not change who created the project.
export function otherProjectIds(remote: Pick<RemoteState, "account" | "projectSetup"> | null): Set<string> {
  const ids = new Set<string>();
  if (!remote?.account) return ids;
  for (const r of remote.projectSetup?.records ?? []) {
    if (r.mode === "new" && r.account !== remote.account.name && r.workspaceId && (r.state === "approved" || r.state === "revoked")) ids.add(r.workspaceId);
  }
  return ids;
}

// Apply to the list and board together, including their counts, filters and search. An opened task,
// the settings and the grant on the other computer continue to see the unfiltered state.
export function visibleHome(state: StateSnapshot, hidden: ReadonlySet<string>): StateSnapshot {
  if (!hidden.size) return state;
  const hiddenTasks = new Set(state.tasks.filter((t) => hidden.has(t.workspaceId)).map((t) => t.id));
  return {
    ...state,
    tasks: state.tasks.filter((t) => !hiddenTasks.has(t.id)),
    workspaces: state.workspaces.filter((w) => !hidden.has(w.id)),
    sessions: state.sessions.filter((s) => s.taskId ? !hiddenTasks.has(s.taskId) : !hidden.has(s.workspaceId)),
  };
}

export interface OtherProjects {
  ids: ReadonlySet<string>;
  hidden: boolean;
  toggle(): void;
}

export function useOtherProjects(remote: RemoteState | null, workspaces: Workspace[] | undefined): OtherProjects {
  const [hidden, setHidden] = useState(() => readStored(HIDE_KEY) === "1");
  // The owner keeps only a short history of closed requests. Remember the local workspace ids
  // through sign-out, history pruning and the first render before /api/remote has answered.
  const [known, setKnown] = useState(() => new Set(readIds(IDS_KEY)));
  const ids = useMemo(() => {
    if (!workspaces) return known;
    const incoming = otherProjectIds(remote);
    const next = new Set(workspaces.filter((w) => known.has(w.id) || incoming.has(w.id)).map((w) => w.id));
    return next.size === known.size && [...next].every((id) => known.has(id)) ? known : next;
  }, [known, workspaces, remote?.account?.name, remote?.projectSetup]);
  useEffect(() => {
    if (ids === known) return;
    setKnown(ids);
    writeStoredJson(IDS_KEY, [...ids]);
  }, [ids, known]);
  const toggle = () => {
    writeStored(HIDE_KEY, hidden ? null : "1");
    setHidden(!hidden);
  };
  return { ids, hidden, toggle };
}
