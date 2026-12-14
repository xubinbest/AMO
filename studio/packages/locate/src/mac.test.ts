import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agyCandidates, claudeCodeCandidates, codexOnPath, dshDesktopDir, locateDshDesktop, gitOnPath, macSearchPath } from "./index.js";

describe.runIf(process.platform === "darwin")("Finder CLI discovery", () => {
  it("keeps explicit directories ahead of fallbacks without adding the working directory", () => {
    const dirs = macSearchPath(":/tools:/usr/bin::.:/tools", "/Users/test").split(":");
    expect(dirs.slice(0, 2)).toEqual(["/tools", "/usr/bin"]);
    expect(dirs).toContain("/Users/test/.local/bin");
    expect(dirs).toContain("/opt/homebrew/bin");
    expect(dirs).toContain("/usr/local/bin");
    expect(dirs.every((d) => d.startsWith("/"))).toBe(true);
    expect(new Set(dirs).size).toBe(dirs.length);
  });

  it("finds a complete DeepSeek package by bundle or parent and respects an explicit opt-out", () => {
    const dir = mkdtempSync(join(tmpdir(), "amo-locate-dsh-"));
    try {
      const app = join(dir, "DeepSeek Harness.app");
      const resources = join(app, "Contents", "Resources");
      const bin = join(resources, "runtime", "cli", "bin");
      const cli = join(bin, "dsh");
      const exe = join(app, "Contents", "MacOS", "DeepSeek Harness");
      const env = { AMO_STUDIO_DSH_DESKTOP: app };
      mkdirSync(bin, { recursive: true });
      mkdirSync(join(app, "Contents", "MacOS"));
      writeFileSync(exe, "", { mode: 0o755 });
      writeFileSync(join(resources, "app.asar"), "");
      expect(dshDesktopDir({})).toBe("/Applications/DeepSeek Harness.app");
      expect(locateDshDesktop(env)).toBeNull();
      writeFileSync(cli, "", { mode: 0o755 });
      expect(locateDshDesktop(env)).toEqual({ dir: app, cli, exe, from: "env" });
      expect(locateDshDesktop({ AMO_STUDIO_DSH_DESKTOP: "" })).toBeNull();
      expect(locateDshDesktop({ AMO_STUDIO_DSH_DESKTOP: "" }, dir)).toEqual({ dir: app, cli, exe, from: "chosen" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("only accepts executable files, including Claude's local install", () => {
    const home = mkdtempSync(join(tmpdir(), "amo-locate-"));
    try {
      const bin = join(home, ".local", "bin");
      mkdirSync(bin, { recursive: true });
      mkdirSync(join(home, "codex"));
      writeFileSync(join(home, "git"), "", { mode: 0o644 });
      for (const tool of ["codex", "git", "agy", "claude"]) writeFileSync(join(bin, tool), "", { mode: 0o755 });
      const env = { PATH: `${home}:${bin}`, HOME: home };
      expect(codexOnPath(env)).toBe(join(bin, "codex"));
      expect(gitOnPath(env)).toBe(join(bin, "git"));
      expect(agyCandidates(env)[0]).toEqual(join(bin, "agy"));
      expect(agyCandidates({ ...env, PATH: "" })).toContain(join(bin, "agy"));
      expect(agyCandidates({ ...env, AMO_STUDIO_AGY: "/missing/agy" })).toEqual(["/missing/agy"]);
      expect(claudeCodeCandidates({ ...env, PATH: home })).toEqual([join(bin, "claude")]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
