import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import { acceptDataDir, macTempDir, platformDataDir, readPortableConfig, removeStudioRunning, resolveDataDir, staleSetupProfiles, studioRunningFile, writePortableConfig, writeStudioRunning } from "./paths.js";

let root: string | undefined;
afterEach(() => {
  if (root) removeTempDir(root);
  root = undefined;
});
const portable = () => (root = mkdtempSync(join(tmpdir(), "amo-studio-test-paths-")));

it("Mac 临时目录仅采用本地配置中存在的绝对目录，外置盘不在时不创建目录", () => {
  const data = portable();
  const file = join(data, "temp-dir.txt");
  const dir = join(data, "Data 盘", "tmp");
  expect(macTempDir(data)).toBeNull();
  for (const invalid of [dir, ".", file]) {
    writeFileSync(file, invalid);
    expect(macTempDir(data)).toBeNull();
  }
  expect(existsSync(dir)).toBe(false);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, dir + "\n");
  expect(macTempDir(data)).toBe(dir);
});

describe("resolveDataDir", () => {
  it("uses studio/.data in development and the env var when set", () => {
    expect(resolveDataDir({ env: {}, portableDir: null, studioRoot: "D:\\studio" })).toEqual({ dataDir: join("D:\\studio", ".data"), source: "dev", configPath: null, firstRun: false });
    expect(resolveDataDir({ env: { AMO_STUDIO_DATA_DIR: join(tmpdir(), "elsewhere") }, portableDir: null, studioRoot: "D:\\studio" })).toMatchObject({ dataDir: join(tmpdir(), "elsewhere"), source: "env", firstRun: false });
  });

  it("keeps a Mac installation outside the app and respects an explicit data dir", () => {
    const applicationSupport = join(portable(), "Library", "Application Support", "AMO Studio");
    const input = { portableDir: null, studioRoot: "/Applications/AMO Studio.app", applicationSupport };
    expect(resolveDataDir({ ...input, env: {} })).toEqual({ dataDir: applicationSupport, source: "application-support", configPath: null, firstRun: false });
    const external = join(tmpdir(), "AMO 自定义");
    expect(resolveDataDir({ ...input, env: { AMO_STUDIO_DATA_DIR: external } }).dataDir).toBe(external);
  });

  it("in the portable build, defaults to data/ next to the exe and asks on first run", () => {
    const dir = portable();
    expect(resolveDataDir({ env: {}, portableDir: dir, studioRoot: "x" })).toEqual({ dataDir: join(dir, "data"), source: "portable-default", configPath: join(dir, "amo-studio.json"), firstRun: true });
  });

  it("installed by AMO 平台: the data dir set there, read only by a platform-mode build, after the env var", () => {
    const dir = portable();
    const app = join(dir, "resources", "app");
    const home = join(dir, "amo-home");
    mkdirSync(app, { recursive: true });
    mkdirSync(home, { recursive: true });
    const env = { AMO_HOME: home };
    writeFileSync(join(home, "platform.json"), JSON.stringify({ studioDataDir: join(home, "studio-data") }));
    writeFileSync(join(app, "package.json"), JSON.stringify({ amoBuild: { mode: "portable" } }));
    expect(platformDataDir(app, env)).toBeNull();
    writeFileSync(join(app, "package.json"), JSON.stringify({ amoBuild: { mode: "platform", runtime: "44.7.0" } }));
    expect(platformDataDir(app, env)).toBe(join(home, "studio-data"));
    expect(resolveDataDir({ env, portableDir: dir, studioRoot: "x", platformDataDir: platformDataDir(app, env) })).toEqual({ dataDir: join(home, "studio-data"), source: "platform", configPath: join(dir, "amo-studio.json"), firstRun: false });
    expect(resolveDataDir({ env: { ...env, AMO_STUDIO_DATA_DIR: "D:\\given" }, portableDir: dir, studioRoot: "x", platformDataDir: join(home, "studio-data") }).source).toBe("env");
    writeFileSync(join(home, "platform.json"), JSON.stringify({ studioDataDir: null }));
    expect(platformDataDir(app, env)).toBeNull();
  });

  it("uses the saved choice, relative paths against the exe's folder", () => {
    const dir = portable();
    writePortableConfig(join(dir, "amo-studio.json"), { dataDir: "my-data" });
    expect(resolveDataDir({ env: {}, portableDir: dir, studioRoot: "x" })).toMatchObject({ dataDir: join(dir, "my-data"), source: "config", firstRun: false });
    writePortableConfig(join(dir, "amo-studio.json"), { dataDir: join(dir, "data") });
    expect(resolveDataDir({ env: {}, portableDir: dir, studioRoot: "x" }).dataDir).toBe(join(dir, "data"));
  });

  it("treats a broken config as no choice", () => {
    const dir = portable();
    writeFileSync(join(dir, "amo-studio.json"), "{ nope");
    expect(readPortableConfig(join(dir, "amo-studio.json"))).toBeNull();
    expect(resolveDataDir({ env: {}, portableDir: dir, studioRoot: "x" }).firstRun).toBe(true);
    writeFileSync(join(dir, "amo-studio.json"), "\uFEFF{\"dataDir\":\"d\"}");
    expect(readPortableConfig(join(dir, "amo-studio.json"))).toEqual({ dataDir: "d" });
  });
});

describe("acceptDataDir", () => {
  it("creates the dir and saves it relative when it is inside the portable folder", () => {
    const dir = portable();
    expect(acceptDataDir(" my-data ", dir)).toEqual({ dataDir: join(dir, "my-data"), saved: "my-data" });
    expect(existsSync(join(dir, "my-data"))).toBe(true);
    const outside = `${dir}-outside`;
    try {
      expect(acceptDataDir(outside, dir)).toEqual({ dataDir: outside, saved: outside });
    } finally {
      removeTempDir(outside);
    }
  });
});

describe("studio running pointer (2026-11-05, 中转's 在 Studio 里打开)", () => {
  it("writes where the data dir is, removes only its own, and never from a test Studio without AMO_STUDIO_HOME", () => {
    const home = join(portable(), "studio-home");
    const env = { AMO_STUDIO_HOME: home, AMO_STUDIO_TEST: "1" };
    writeStudioRunning(env, { pid: 11, exe: "AMO Studio.exe", dataDir: "D:/studio-data" });
    const file = join(home, "running.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ pid: 11, exe: "AMO Studio.exe", dataDir: "D:/studio-data" });
    removeStudioRunning(env, 12);
    expect(existsSync(file)).toBe(true);
    removeStudioRunning(env, 11);
    expect(existsSync(file)).toBe(false);
    const appData = join(tmpdir(), "Roaming");
    expect(studioRunningFile({ AMO_STUDIO_TEST: "1", APPDATA: appData })).toBeNull();
    expect(studioRunningFile({ APPDATA: appData })).toBe(join(appData, "AMO Studio", "running.json"));
  });
});

describe("staleSetupProfiles", () => {
  it("leaves the setup profiles of processes still running (another Studio in its first-run setup) and other names", () => {
    const names = ["amo-studio-setup-100", "amo-studio-setup-200", "amo-studio-setup-x", "amo-studio-e2e-abc", "other"];
    expect(staleSetupProfiles(names, (pid) => pid === 200)).toEqual(["amo-studio-setup-100"]);
    expect(staleSetupProfiles(names, () => true)).toEqual([]);
  });
});
