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

  it.skipIf(process.platform === "win32")("copies a linked source but rejects nested and destination links", async () => {
    const path = join(home, "linked");
    symlinkSync(src, path);
    await lib.change({ target: "claude", action: "install", path });
    expect(readFileSync(join(dataDir, "extensions/amo-studio/skills/example/SKILL.md"), "utf8")).toBe(doc);
    symlinkSync(src, join(src, "references", "link"));
    await expect(lib.change({ target, action: "install", path })).rejects.toThrow("链接");
    expect((await lib.list(target)).entries.filter((e) => e.source === "enabled")).toEqual([]);
    const dest = join(dataDir, "codex/isolated/homes", target, "skills", "example");
    symlinkSync(src, dest);
    await expect(lib.change({ action: "remove", target, ...(await lib.list(target)).entries[0], source: "enabled" })).rejects.toThrow("链接");
    expect(existsSync(src)).toBe(true);
  });
});
