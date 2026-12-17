import { createHash, randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import type { ModelProfile, SkillEntry, SkillLibraryState, SkillRef, SkillSource } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";

export type ExtensionPaths = { userHome: string; dataDir: string; sharedCodexHome?: string; changed?: () => void };
type Roots = Partial<Record<SkillSource, string>>;
// Windows aliases trailing dots and device names even with an extension. Never address a Studio copy through an alias.
const component = process.platform === "win32" ? /^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$))(?!.*\.$)[a-z0-9][\w.-]{0,127}$/i : /^[a-zA-Z0-9][\w.-]{0,127}$/;
const ref = z.object({
  target: z.string(), folder: z.string().regex(component), revision: z.string(),
  source: z.enum(["enabled", "disabled", "system", "codex", "claude", "agents"]),
});
const change = z.union([
  z.object({ action: z.literal("install"), target: z.string(), path: z.string().min(1).max(4096) }),
  ref.extend({ action: z.enum(["copy", "enable", "disable", "remove"]) }),
  ref.extend({ action: z.literal("edit"), text: z.string() }),
]);
const limit = 1024 * 1024;
const external = (s: SkillSource) => s === "codex" || s === "claude" || s === "agents";
const missing = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT";

function metadata(text: string) {
  const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  try {
    if (header && Buffer.byteLength(text) <= limit && !text.includes("\0")) {
      const { name, description } = parse(header[1]!, { logLevel: "silent", maxAliasCount: 0 });
      if (typeof name === "string" && component.test(name) && typeof description === "string" && description.trim())
        return { name, description: description.trim().replace(/\s+/g, " ").slice(0, 600) };
    }
  } catch { /* Do not echo a YAML line in the error. */ }
  throw new HostError("bad_request", "SKILL.md 需小于等于 1 MB，开头用两行 --- 包住 name 和 description。名称以字母或数字开头，可含 -、_ 和 .。");
}

async function document(dir: string) {
  const path = join(dir, "SKILL.md");
  const file = await lstat(path);
  if (!file.isFile() || file.size > limit) throw new HostError("bad_request", "SKILL.md 必须是 1 MB 以内的普通文件");
  const text = await readFile(path, "utf8");
  return { text, revision: createHash("sha256").update(text).digest("hex") };
}

async function exists(path: string) {
  try { await lstat(path); return true; }
  catch (e) { if (missing(e)) return false; throw e; }
}

// A source folder may itself be a link (CC Switch and npm). Never follow links inside the package,
// or links in the Studio hierarchy: editing, moving and removing a copy must stay inside this data dir.
async function safeDir(base: string, path: string, create = false) {
  let dir = base;
  for (const part of relative(base, path).split(sep)) {
    if (!part || part === "..") throw new HostError("bad_request", "Skill 目录无效");
    dir = join(dir, part);
    if (create && !(await exists(dir))) await mkdir(dir, { mode: 0o700 });
    if (!(await lstat(dir)).isDirectory()) throw new HostError("bad_request", "Studio 的 Skill 目录不能使用链接");
  }
}

async function copyPackage(from: string, to: string) {
  let count = 0;
  let bytes = 0;
  async function copy(src: string, dest: string, depth: number) {
    if (depth > 24) throw new HostError("bad_request", "Skill 的目录层级过多");
    for (const name of await readdir(src)) {
      if ([".git", ".DS_Store"].includes(name)) continue;
      const path = join(src, name);
      const next = join(dest, name);
      const item = await lstat(path);
      if (++count > 3000 || (bytes += item.size) > 64 * 1024 * 1024) throw new HostError("bad_request", "每个 Skill 最多 3000 个文件和文件夹，合计不超过 64 MB");
      if (item.isDirectory()) {
        await mkdir(next, { mode: 0o700 });
        await copy(path, next, depth + 1);
      } else if (item.isFile()) await copyFile(path, next);
      else throw new HostError("bad_request", "Skill 内含链接或特殊文件，未安装");
    }
  }
  await copy(from, to, 0);
}

/** Both login modes use the same Studio copies. Only the read-only built-ins come from the active Codex home. */
export class SkillLibrary {
  private busy = false;
  constructor(private readonly paths: () => ExtensionPaths | undefined, private readonly profiles: () => readonly ModelProfile[]) {}

  private context(id: string | null) {
    const paths = this.paths();
    if (!paths) throw new HostError("bad_request", "当前客户端不支持管理 Skills");
    const { dataDir, userHome, sharedCodexHome } = paths;
    const targets = this.profiles().filter((p) => p.runtime === "codex" && component.test(p.id)).map((p) => ({ id: p.id, label: "Codex · " + p.label }));
    targets.push({ id: "claude", label: "Claude · 全部渠道" });
    const target = id ?? targets[0]!.id;
    if (!targets.some((t) => t.id === target)) throw new HostError("bad_request", "请选择有效的安装渠道");
    const enabled = target === "claude" ? join(dataDir, "extensions", "amo-studio", "skills") : join(dataDir, "codex", "isolated", "homes", target, "skills");
    const roots = {
      enabled, disabled: join(dataDir, "extensions", "disabled", target),
      ...(target !== "claude" ? { system: join(sharedCodexHome ? join(sharedCodexHome, "skills") : enabled, ".system") } : {}),
      codex: join(userHome, ".codex", "skills"), claude: join(userHome, ".claude", "skills"), agents: join(userHome, ".agents", "skills"),
    };
    return { paths, roots, targets, target };
  }

  async list(id: string | null): Promise<SkillLibraryState> {
    const { paths, roots, targets, target } = this.context(id);
    const entries: SkillEntry[] = [];
    const warnings: string[] = [];
    for (const source of Object.keys(roots) as SkillSource[]) {
      const root = roots[source]!;
      try {
        if (!external(source)) await safeDir(source === "system" ? paths.sharedCodexHome ?? paths.dataDir : paths.dataDir, root);
        for (const folder of (await readdir(root)).sort()) {
          if (!component.test(folder)) continue;
          const dir = join(root, folder);
          try {
            if (!external(source) && !(await lstat(dir)).isDirectory()) continue;
            const { text, revision } = await document(dir);
            try {
              entries.push({ folder, revision, source, ...metadata(text) });
            } catch (e) {
              entries.push({ folder, revision, source, name: folder, description: "", problem: (e as Error).message });
            }
          } catch (e) {
            if (!missing(e) && (e as NodeJS.ErrnoException).code !== "ENOTDIR") warnings.push("无法读取 " + folder + "/SKILL.md");
          }
        }
      } catch (e) {
        if (!missing(e)) warnings.push("无法读取 " + root);
      }
    }
    return { targets, target, entries, warnings };
  }

  private async current(item: SkillRef, roots: Roots, paths: ExtensionPaths) {
    const root = roots[item.source];
    if (!root) throw new HostError("not_found", "没有这个来源");
    const dir = join(root, item.folder);
    if (!external(item.source)) await safeDir(item.source === "system" ? paths.sharedCodexHome ?? paths.dataDir : paths.dataDir, dir);
    const doc = await document(dir);
    if (doc.revision !== item.revision) throw new HostError("conflict", "文件已经变化，请刷新后重试");
    return { ...doc, dir };
  }

  async read(input: unknown) {
    const result = ref.safeParse(input);
    if (!result.success) throw new HostError("bad_request", "请选择一个 Skill");
    const { roots, paths } = this.context(result.data.target);
    try {
      const { text } = await this.current(result.data, roots, paths);
      return { text };
    } catch (e) {
      if (e instanceof HostError) throw e;
      throw new HostError("bad_request", "无法读取 SKILL.md，请刷新后重试");
    }
  }

  async change(input: unknown): Promise<SkillLibraryState> {
    const result = change.safeParse(input);
    if (!result.success) throw new HostError("bad_request", "Skill 操作无效");
    if (this.busy) throw new HostError("conflict", "正在处理另一个 Skill，请稍后重试");
    this.busy = true;
    try {
      const item = result.data;
      const { roots, paths, target } = this.context(item.target);
      const base = paths.dataDir;
      if (item.action === "install" || item.action === "copy") {
        if (item.action === "copy" && !external(item.source)) throw new HostError("read_only", "仅支持从本机目录安装");
        const from = item.action === "install" ? item.path : (await this.current(item, roots, paths)).dir;
        if (!isAbsolute(from)) throw new HostError("bad_request", "请选择含 SKILL.md 的文件夹");
        const src = await realpath(from);
        const doc = await document(src);
        const { name } = metadata(doc.text);
        await safeDir(base, roots.enabled, true);
        await safeDir(base, roots.disabled, true);
        const dest = join(roots.enabled, name);
        if (await exists(dest) || await exists(join(roots.disabled, name)) || (roots.system && (await exists(join(roots.system, name)) || await exists(join(roots.enabled, ".system", name)))))
          throw new HostError("conflict", "已有同名 Skill，未覆盖");
        const staging = await mkdtemp(join(base, ".skill-install-"));
        try {
          if (!relative(src, await realpath(staging)).startsWith(".." + sep)) throw new HostError("bad_request", "请选择单个 Skill 的目录");
          await copyPackage(src, staging);
          if ((await document(staging)).revision !== doc.revision || (item.action === "copy" && item.revision !== doc.revision)) throw new HostError("conflict", "源文件已变化，请重试");
          await rename(staging, dest);
        } finally {
          await rm(staging, { force: true, recursive: true });
        }
      } else {
        if (item.source !== "enabled" && item.source !== "disabled") throw new HostError("read_only", "只能修改 Studio 内的副本");
        const { dir } = await this.current(item, roots, paths);
        if (item.action === "edit") {
          if (metadata(item.text).name !== item.folder) throw new HostError("bad_request", "name 需与目录名 " + item.folder + " 一致");
          const tmp = join(dir, ".SKILL-" + randomUUID());
          try {
            await writeFile(tmp, item.text, { flag: "wx", mode: 0o600 });
            await rename(tmp, join(dir, "SKILL.md"));
          } finally { await rm(tmp, { force: true }); }
        } else if (item.action === "remove") {
          await rm(dir, { recursive: true });
        } else {
          const root = item.action === "enable" ? roots.enabled : roots.disabled;
          await safeDir(base, root, true);
          const dest = join(root, item.folder);
          if (await exists(dest)) throw new HostError("conflict", "已有同名 Skill，请刷新");
          await rename(dir, dest);
        }
      }
      paths.changed?.();
      return await this.list(target);
    } catch (e) {
      if (e instanceof HostError) throw e;
      throw new HostError("bad_request", missing(e) ? "找不到 SKILL.md，请检查文件夹或刷新列表" : "操作失败，请检查目录和读写权限", String(e));
    } finally {
      this.busy = false;
    }
  }
}
