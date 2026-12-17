import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import { SkillLibrary } from "./skills.js";

let home: string;
let dataDir: string;
let src: string;
let lib: SkillLibrary;
const target = "codex-default";
const doc = "---\nname: example\ndescription: >-\n  A useful\n  skill\n---\nHello";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "amo-skill-"));
  dataDir = join(home, "studio");
  mkdirSync(dataDir);
  src = join(home, ".codex", "skills", "example");
  mkdirSync(join(src, "references"), { recursive: true });
  writeFileSync(join(src, "SKILL.md"), doc);
  writeFileSync(join(src, "references", "guide.md"), "Full package");
  lib = new SkillLibrary(() => ({ userHome: home, dataDir }), () => [{ id: target, runtime: "codex", label: "GPT", provider: null, model: null }]);
});
afterEach(() => removeTempDir(home));

describe("Studio skill library", () => {
  it("copies the whole package per target, validates edits, hides a disabled skill outside the runtime roots and removes only the copy", async () => {
    const local = (await lib.list(null)).entries[0]!;
    expect(local).toMatchObject({ name: "example", description: "A useful skill", source: "codex" });
    const copied = await lib.change({ action: "copy", target, ...local });
    const active = copied.entries[0]!;
    const dir = join(dataDir, "codex", "isolated", "homes", target, "skills", "example");
    expect(readFileSync(join(dir, "references", "guide.md"), "utf8")).toBe("Full package");
    expect((await lib.list("claude")).entries).toEqual([local]);
    await expect(lib.change({ action: "install", target, path: src })).rejects.toThrow("同名");
    await expect(lib.change({ action: "edit", target, ...active, text: "invalid" })).rejects.toThrow("SKILL.md");
    const updated = await lib.change({ action: "edit", target, ...active, text: doc + " world" });
    await expect(lib.change({ action: "remove", target, ...active })).rejects.toThrow("变化");
    const disabled = await lib.change({ action: "disable", target, ...updated.entries[0] });
    expect(existsSync(dir)).toBe(false);
    expect(disabled.entries[0]?.source).toBe("disabled");
    const enabled = await lib.change({ action: "enable", target, ...disabled.entries[0] });
    expect((await lib.read({ target, ...enabled.entries[0] })).text).toBe(doc + " world");
    await lib.change({ action: "remove", target, ...enabled.entries[0] });
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(join(src, "SKILL.md"), "utf8")).toBe(doc);
  });

  it("keeps system and terminal skills read-only and rejects paths outside the selected profile", async () => {
    const dir = join(dataDir, "codex", "isolated", "homes", target, "skills", ".system", "example");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), doc);
    const list = await lib.list(target);
    expect(list.entries.map((e) => e.source)).toEqual(["system", "codex"]);
    for (const item of list.entries) await expect(lib.change({ action: "remove", target, ...item })).rejects.toThrow("副本");
    await expect(lib.change({ action: "remove", target, ...list.entries[0], source: "enabled", folder: ".system" })).rejects.toThrow("无效");
    await expect(lib.change({ action: "install", target: "../x", path: src })).rejects.toThrow("渠道");
    await expect(lib.change({ action: "install", target, path: src })).rejects.toThrow("同名");
  });

  it("uses the terminal's built-ins read-only while sharing the Studio copies with isolated mode", async () => {
    const sharedCodexHome = join(home, "terminal");
    const system = join(sharedCodexHome, "skills", ".system", "builtin");
    mkdirSync(system, { recursive: true });
    writeFileSync(join(system, "SKILL.md"), doc.replace("example", "builtin"));
    const shared = new SkillLibrary(() => ({ userHome: home, dataDir, sharedCodexHome }), () => [{ id: target, runtime: "codex", label: "GPT", provider: null, model: null }]);
    const builtin = (await shared.list(target)).entries[0]!;
    expect(builtin).toMatchObject({ name: "builtin", source: "system" });
    expect((await shared.read({ target, ...builtin })).text).toContain("name: builtin");
    await expect(shared.change({ action: "remove", target, ...builtin })).rejects.toThrow("副本");
    await expect(shared.change({ action: "install", target, path: system })).rejects.toThrow("同名");
    await shared.change({ action: "install", target, path: src });
    const copy = (await lib.list(target)).entries[0]!;
    expect(copy).toMatchObject({ name: "example", source: "enabled" });
    await shared.change({ action: "edit", target, ...copy, text: doc + " Studio" });
    expect(readFileSync(join(src, "SKILL.md"), "utf8")).toBe(doc);
    expect(existsSync(join(sharedCodexHome, "skills", "example"))).toBe(false);
    expect((await shared.list("claude")).entries.map((e) => e.source)).toEqual(["codex"]);
  });

  it("copies a linked source but rejects nested and destination links", async () => {
    const kind = process.platform === "win32" ? "junction" : "dir";
    const path = join(home, "linked");
    symlinkSync(src, path, kind);
    await lib.change({ target: "claude", action: "install", path });
    expect(readFileSync(join(dataDir, "extensions/amo-studio/skills/example/SKILL.md"), "utf8")).toBe(doc);
    symlinkSync(src, join(src, "references", "link"), kind);
    await expect(lib.change({ target, action: "install", path })).rejects.toThrow("链接");
    expect((await lib.list(target)).entries.filter((e) => e.source === "enabled")).toEqual([]);
    const dest = join(dataDir, "codex/isolated/homes", target, "skills", "example");
    symlinkSync(src, dest, kind);
    await expect(lib.change({ action: "remove", target, ...(await lib.list(target)).entries[0], source: "enabled" })).rejects.toThrow("链接");
    expect(existsSync(src)).toBe(true);
  });
});
