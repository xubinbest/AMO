import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { withoutHostEnv } from "../runtime/agent-env.js";
import type { TerminalHandle, TerminalLaunch, TerminalLauncher } from "./launcher.js";

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const client = fileURLToPath(new URL("../../assets/mac-terminal.cjs", import.meta.url));

/** A .command file gives the CLI a real TTY without Apple Events permission. `open` exits
 * immediately, so the lifetime of a tracked handoff is the client's socket, not `open`'s.
 * Nothing from the session (not even its title or working directory) goes into the script. */
export class MacTerminalLauncher implements TerminalLauncher {
  constructor(private readonly open = (path: string) => {
    execFileSync("/usr/bin/open", ["-b", "com.apple.Terminal", path], { stdio: "ignore", timeout: 10_000 });
  }) {}

  launch(request: TerminalLaunch): TerminalHandle | undefined {
    if (!request.argv?.length) throw new Error("未指定终端程序");
    // macOS Unix-domain socket names are limited to 104 bytes. mkdtemp creates a 0700 directory.
    const dir = mkdtempSync("/tmp/amo-terminal-");
    const file = join(dir, "AMO Studio.command");
    const path = join(dir, "tty.sock");
    const listeners: Array<() => void> = [];
    let running = true;
    let active: Socket | undefined;
    const server = createServer((socket) => {
      if (active || !running) return socket.destroy();
      active = socket;
      clearTimeout(timeout);
      server.close();
      rmSync(file, { force: true });
      socket.on("error", () => socket.destroy());
      socket.once("close", finish);
      const env = request.envMode === "replace" ? request.env : { ...withoutHostEnv(process.env), ...request.env };
      socket.write(JSON.stringify({ argv: request.argv, cwd: request.cwd, env, title: request.title, track: request.track }) + "\n");
    });
    function finish() {
      if (!running) return;
      running = false;
      clearTimeout(timeout);
      if (server.listening) server.close();
      rmSync(dir, { recursive: true, force: true });
      for (const listener of listeners.splice(0)) listener();
    }
    const timeout = setTimeout(finish, 30_000);
    server.once("error", finish);
    try {
      writeFileSync(file, `#!/bin/zsh -f\nexport ELECTRON_RUN_AS_NODE=1\nexec ${quote(process.execPath)} ${quote(client)} ${quote(path)}\n`, { mode: 0o700 });
      server.listen(path);
      this.open(file);
    } catch {
      finish();
      throw new Error("打不开 macOS 终端，请检查 Terminal.app 是否可用。");
    }
    if (!request.track) return undefined;
    return {
      get running() { return running; },
      onExit(listener) { if (running) listeners.push(listener); else listener(); },
      kill() {
        if (!running) return;
        if (active) active.write("stop\n");
        else finish(); // cancelled before Terminal connected: a late client can never start the CLI
      },
    };
  }
}
