import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { classifyTargetProcesses, installMacApp, parseInstallMacArgs } from "./install-mac.mjs";

const cleanups = [];
afterEach(() => {
  while (cleanups.length) rmSync(cleanups.pop(), { recursive: true, force: true });
});

function makeFakeBundle(dir, marker) {
  const bundle = join(dir, "AMO Studio.app");
  const studioExe = join(bundle, "Contents", "MacOS", "AMO Studio");
  const notesExe = join(bundle, "Contents", "Helpers", "AMO Notes.app", "Contents", "MacOS", "AMO Notes");
  mkdirSync(join(bundle, "Contents", "MacOS"), { recursive: true });
  mkdirSync(join(bundle, "Contents", "Helpers", "AMO Notes.app", "Contents", "MacOS"), { recursive: true });
  writeFileSync(studioExe, marker);
  writeFileSync(notesExe, marker);
  return bundle;
}

it("解析命令行参数并校验缺失值的选项", () => {
  expect(parseInstallMacArgs([])).toEqual({ build: true, to: "/Applications", open: false });
  expect(parseInstallMacArgs(["--build", "--open"])).toEqual({ build: true, to: "/Applications", open: true });
  expect(() => parseInstallMacArgs(["--build", "--from", "/tmp/src"])).toThrow(/不能同时使用/);
  const opts = parseInstallMacArgs(["--user", "--open", "--from", "/tmp/src"], "/Users/demo");
  expect(opts).toEqual({
    build: false,
    open: true,
    from: "/tmp/src",
    to: "/Users/demo/Applications",
  });
  expect(() => parseInstallMacArgs(["--to"])).toThrow(/路径参数/);
  expect(() => parseInstallMacArgs(["--unknown"])).toThrow(/未知参数/);
});

it("默认从源码构建，验签后移入应用程序，重复安装也只留一份，打开的是安装版", async () => {
  const to = mkdtempSync(join(tmpdir(), "amo-install-mac-"));
  cleanups.push(to);
  const target = join(to, "AMO Studio.app");
  const events = [];
  for (const marker of ["first", "second"]) {
    let built;
    const result = await installMacApp({ to, open: true }, {
      platform: "darwin", log: () => {}, listProcesses: () => "",
      buildPackage(dir) {
        events.push("build");
        built = makeFakeBundle(dir, marker);
        expect(built).not.toBe(target);
      },
      copyBundle() { throw new Error("不应复制已有应用"); },
      verifyBundle(p) { expect(p).toBe(built); events.push("verify"); },
      openApp(p) {
        expect(p).toBe(target);
        expect(existsSync(built)).toBe(false);
        expect(readFileSync(join(p, "Contents/MacOS/AMO Studio"), "utf8")).toBe(marker);
        events.push("open");
      },
    });
    expect(result).toBe(target);
    expect(readdirSync(to)).toEqual(["AMO Studio.app"]);
  }
  expect(events).toEqual(["build", "verify", "open", "build", "verify", "open"]);
});

it.each(["编译失败", "验签失败", "编译前正在运行", "编译中重新打开"])("%s 时保留旧应用，清除本轮临时目录", async (reason) => {
  const to = mkdtempSync(join(tmpdir(), "amo-install-mac-"));
  cleanups.push(to);
  const target = makeFakeBundle(to, "working");
  let built = false;
  await expect(installMacApp({ to, build: true, open: true }, {
    platform: "darwin", log: () => {},
    listProcesses: () => reason === "编译前正在运行" || (built && reason === "编译中重新打开") ? `  420 ${target}/Contents/MacOS/AMO Studio\n` : "",
    buildPackage(dir) {
      built = true;
      makeFakeBundle(dir, "new");
      if (reason === "编译失败") throw new Error(reason);
    },
    verifyBundle() { if (reason === "验签失败") throw new Error(reason); },
    openApp() { throw new Error("不应打开应用"); },
  })).rejects.toThrow(reason.endsWith("失败") ? reason : /正在运行/);
  expect(built).toBe(reason !== "编译前正在运行");
  expect(readdirSync(to)).toEqual(["AMO Studio.app"]);
  expect(readFileSync(join(target, "Contents/MacOS/AMO Studio"), "utf8")).toBe("working");
});

it("移动新版时失败会恢复旧版，不留下构建包或备份", async () => {
  const to = mkdtempSync(join(tmpdir(), "amo-install-mac-"));
  cleanups.push(to);
  const target = makeFakeBundle(to, "old");
  await expect(installMacApp({ to }, {
    platform: "darwin", log: () => {}, listProcesses: () => "",
    buildPackage: (dir) => makeFakeBundle(dir, "new"),
    // Simulate a disappeared source immediately before rename.
    verifyBundle: (stage) => rmSync(stage, { recursive: true }),
  })).rejects.toMatchObject({ code: "ENOENT" });
  expect(readdirSync(to)).toEqual(["AMO Studio.app"]);
  expect(readFileSync(join(target, "Contents/MacOS/AMO Studio"), "utf8")).toBe("old");
});

it("区分目标应用中的工作台/Host 进程与菜单栏便签进程", () => {
  const ps = [
    "  101 /Applications/AMO Studio.app/Contents/MacOS/AMO Studio",
    "  102 /Applications/AMO Studio.app/Contents/MacOS/AMO Studio /Applications/AMO Studio.app/Contents/Resources/app/packages/host/dist/bin.js",
    "  103 /Applications/AMO Studio.app/Contents/Helpers/AMO Notes.app/Contents/MacOS/AMO Notes --amo-app=notes --hidden",
    "  104 /Volumes/Data/studio/release/mac/AMO Studio.app/Contents/MacOS/AMO Studio",
  ].join("\n");
  expect(classifyTargetProcesses(ps, ["/Applications/AMO Studio.app"], 999)).toEqual({
    studioPids: [101, 102],
    notesPids: [103],
  });
});

it("目标工作台正在运行时拒绝覆盖，保留原应用不变", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-install-mac-"));
  cleanups.push(root);
  const srcDir = join(root, "src");
  const destDir = join(root, "Applications");
  const srcBundle = makeFakeBundle(srcDir, "new-version");
  const targetBundle = makeFakeBundle(destDir, "old-version");

  await expect(
    installMacApp(
      { from: srcBundle, to: destDir },
      {
        platform: "darwin",
        log: () => {},
        verifyBundle: () => {},
        copyBundle: (s, d) => cpSync(s, d, { recursive: true }),
        listProcesses: () => `  420 ${targetBundle}/Contents/MacOS/AMO Studio\n`,
      },
    ),
  ).rejects.toThrow(/正在运行.*⌘Q/s);

  expect(readFileSync(join(targetBundle, "Contents", "MacOS", "AMO Studio"), "utf8")).toBe("old-version");
});

it("仅后台便签在运行时自动退出、原子替换旧应用并重新拉起便签", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-install-mac-"));
  cleanups.push(root);
  const srcDir = join(root, "src");
  const destDir = join(root, "Applications");
  const srcBundle = makeFakeBundle(srcDir, "v2");
  const targetBundle = makeFakeBundle(destDir, "v1");

  let notesRunning = true;
  let stoppedExe = null;
  let startedApp = null;

  const installed = await installMacApp(
    { from: srcDir, to: destDir },
    {
      platform: "darwin",
      log: () => {},
      verifyBundle: () => {},
      copyBundle: (s, d) => cpSync(s, d, { recursive: true }),
      listProcesses: () =>
        notesRunning ? `  512 ${targetBundle}/Contents/Helpers/AMO Notes.app/Contents/MacOS/AMO Notes --amo-app=notes --hidden\n` : "",
      stopNotes: async (exe) => {
        stoppedExe = exe;
        notesRunning = false;
      },
      startNotes: (appPath) => {
        startedApp = appPath;
      },
    },
  );

  expect(installed).toBe(targetBundle);
  expect(existsSync(srcBundle)).toBe(true);
  expect(stoppedExe).toBe(join(targetBundle, "Contents", "Helpers", "AMO Notes.app", "Contents", "MacOS", "AMO Notes"));
  expect(startedApp).toBe(targetBundle);
  expect(readFileSync(join(targetBundle, "Contents", "MacOS", "AMO Studio"), "utf8")).toBe("v2");
});

it("拷贝后的临时包签名校验失败时不破坏已安装的旧版应用", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-install-mac-"));
  cleanups.push(root);
  const srcDir = join(root, "src");
  const destDir = join(root, "Applications");
  const srcBundle = makeFakeBundle(srcDir, "broken");
  const targetBundle = makeFakeBundle(destDir, "working");

  await expect(
    installMacApp(
      { from: srcBundle, to: destDir },
      {
        platform: "darwin",
        log: () => {},
        listProcesses: () => "",
        copyBundle: (s, d) => cpSync(s, d, { recursive: true }),
        verifyBundle: (bundle) => {
          if (bundle !== srcBundle) throw new Error("invalid signature");
        },
      },
    ),
  ).rejects.toThrow(/invalid signature/);

  expect(existsSync(targetBundle)).toBe(true);
  expect(readFileSync(join(targetBundle, "Contents", "MacOS", "AMO Studio"), "utf8")).toBe("working");
});
