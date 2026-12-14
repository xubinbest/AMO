// Executed by Terminal.app via the short-lived .command file. Spawn directly on the TTY;
// no shell ever parses the CLI arguments, environment or working directory.
const { spawn } = require("node:child_process");
const { createConnection } = require("node:net");
const { createInterface } = require("node:readline");
const socket = createConnection(process.argv[2]);
let child;
let stopping = false;
function stop() {
  if (stopping || !child) return;
  stopping = true;
  child.kill("SIGTERM");
  const force = setTimeout(() => child.kill("SIGKILL"), 2500);
  force.unref();
  child.once("exit", () => clearTimeout(force));
}
process.on("SIGHUP", stop);
process.on("SIGTERM", stop);
process.on("SIGINT", () => {}); // the foreground CLI gets the same Ctrl+C
socket.on("error", () => {
  if (!child) console.error("无法连接 AMO Studio，终端请求已取消或过期。");
});
const lines = createInterface({ input: socket });
lines.on("line", (line) => {
  if (child) return stop();
  const { argv, cwd, env, title, track } = JSON.parse(line);
  if (track) socket.once("close", stop);
  else socket.end();
  if (process.stdout.isTTY) process.stdout.write(`\x1b]0;${title.replace(/[\x00-\x1f\x7f-\x9f]/g, "")}\x07`);
  // Preserve the actual terminal's type, but no inherited provider keys or Electron flags.
  env.TERM = process.env.TERM || "xterm-256color";
  env.PWD = cwd;
  child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: "inherit" });
  child.once("error", () => console.error("无法启动命令行程序，请检查安装和项目目录。"));
  child.once("close", () => {
    stopping = true;
    socket.end();
    lines.close();
  });
});
