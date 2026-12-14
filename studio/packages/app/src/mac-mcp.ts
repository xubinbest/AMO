import type { ChildProcess } from "node:child_process";
import { createConnection } from "node:net";

// macOS may attribute the detached Host and Studio to different responsible processes.
// Only our own Host can ask on its private IPC channel. Pass the connected TCP socket back
// before TLS or HTTP starts. No listening socket, request headers, keys or URL paths here.
export function connectForHost(child: ChildProcess, message: unknown) {
  const msg = message as { type?: string; origin?: string; request?: string } | null;
  if (msg?.type !== "amo:mcp-connect" || !child.connected || typeof msg.request !== "string" || typeof msg.origin !== "string" || !URL.canParse(msg.origin)) return;
  const url = new URL(msg.origin);
  if (url.origin !== msg.origin || !["https:", "http:"].includes(url.protocol) || url.port === "0") return;
  const reply = { type: "amo:mcp-socket", request: msg.request };
  const socket = createConnection({ host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || (url.protocol === "https:" ? 443 : 80)) });
  const fail = (error?: NodeJS.ErrnoException) => {
    socket.destroy();
    if (child.connected) child.send({ ...reply, code: error?.code ?? "ETIMEDOUT" }, () => {});
  };
  socket.setTimeout(5000, () => fail());
  socket.once("error", fail);
  socket.once("connect", () => {
    socket.setTimeout(0);
    if (!child.connected) return socket.destroy();
    child.send(reply, socket, (err) => { if (err) socket.destroy(); });
  });
}
