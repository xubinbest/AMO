import { expect, it } from "vitest";
import type { RemoteProjectRecord, StateSnapshot } from "@amo-studio/protocol";
import { otherProjectIds, visibleHome } from "./projectVisibility.js";

it("only hides local projects actually created by another account, even after revocation", () => {
  const record = (id: string, fields: Partial<RemoteProjectRecord> = {}): RemoteProjectRecord => ({
    id, mode: "new", account: "someone", device: "pc", name: "Demo", createdAt: "", state: "approved", workspaceId: id, ...fields,
  });
  const projectSetup = {
    config: { root: "", peers: [], folders: [] },
    records: [
      record("incoming"), record("old", { state: "revoked" }), record("own", { account: "me", device: "laptop" }),
      record("shared", { mode: "existing" }), record("waiting", { state: "pending" }), record("no", { state: "refused" }),
    ],
  };
  expect(otherProjectIds({ account: { server: "team", name: "me" }, projectSetup })).toEqual(new Set(["incoming", "old"]));
  expect(otherProjectIds({ account: null, projectSetup }).size).toBe(0);
});

it("filters the home views by the task's own project and leaves the original snapshot untouched", () => {
  const state = {
    workspaces: [{ id: "incoming" }, { id: "mine" }, { id: "common" }],
    tasks: [{ id: "t1", workspaceId: "incoming" }, { id: "t2", workspaceId: "mine" }, { id: "copy", workspaceId: "common", remote: { projectId: "incoming" } }],
    sessions: [
      { id: "s1", taskId: "t1", workspaceId: "mine" }, { id: "s2", taskId: "t2", workspaceId: "mine" },
      { id: "s3", taskId: null, workspaceId: "incoming" }, { id: "s4", taskId: "copy", workspaceId: "common" },
    ],
  } as StateSnapshot;
  const visible = visibleHome(state, new Set(["incoming"]));
  expect(visible.workspaces.map((w) => w.id)).toEqual(["mine", "common"]);
  expect(visible.tasks.map((t) => t.id)).toEqual(["t2", "copy"]);
  expect(visible.sessions.map((s) => s.id)).toEqual(["s2", "s4"]);
  expect(state.tasks.length).toBe(3);
  expect(visibleHome(state, new Set())).toBe(state);
});
