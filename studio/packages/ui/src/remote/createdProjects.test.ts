import { expect, it } from "vitest";
import type { RemoteCatalog, Task } from "@amo-studio/protocol";
import { canCheckDirectory, createdProjects, linkCreatedProjects, projectScope } from "./createdProjects.js";

const catalog = {
  name: "Mac", projectRoot: { label: "Projects", revision: "1", auto: true, browse: true, folders: [] },
  projects: [
    { id: "one", name: "Demo", createdHere: true, grantedTaskIds: [], lastUsed: null },
    { id: "two", name: "Demo", createdHere: true, grantedTaskIds: ["granted"], lastUsed: null },
    { id: "shared", name: "Demo", lastUsed: null },
  ],
  models: [], topics: [], allowCommon: true,
} satisfies RemoteCatalog;
const projects = createdProjects("owner", "desktop", catalog);
const task = {
  id: "granted", workspaceId: "common",
  remote: { account: "owner", device: "desktop", project: "Demo", state: "active" },
} as Task;

it("recovers the exact scope of a copy from the per-device grants, never from duplicate names", () => {
  expect(projects).toHaveLength(2);
  const [linked] = linkCreatedProjects([task], projects);
  expect(projectScope(linked!)).toBe(projects[1]!.scopeId);
  expect(task.remote?.projectId).toBeUndefined();
  const unmatched = [
    { ...task, id: "ungranted" }, { ...task, remote: { ...task.remote!, device: "another" } },
    { ...task, remote: { ...task.remote!, account: "another" } }, { ...task, remote: { ...task.remote!, projectId: null } },
    { ...task, remote: { ...task.remote!, projectId: "shared" } }, { ...task, remote: { ...task.remote!, state: "revoked" as const } },
  ];
  expect(linkCreatedProjects(unmatched, projects)).toEqual(unmatched);
  expect(canCheckDirectory(unmatched[0]!, projects)).toBe(false);
});

it("only allows asking an older owner directly for a live copy missing its id on the correct device", () => {
  const old = projects.map((p) => ({ ...p, grantedTaskIds: undefined }));
  expect(canCheckDirectory(task, old)).toBe(true);
  expect(canCheckDirectory(task, old.map((p) => ({ ...p, browse: false })))).toBe(false);
  expect(canCheckDirectory(task, old.map((p) => ({ ...p, device: "other" })))).toBe(false);
  expect(canCheckDirectory({ ...task, remote: { ...task.remote!, projectId: "shared" } }, old)).toBe(false);
  expect(canCheckDirectory({ ...task, remote: { ...task.remote!, state: "revoked" } }, old)).toBe(false);
});
