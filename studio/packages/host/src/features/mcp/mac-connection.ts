import { randomUUID } from "node:crypto";
import { Socket } from "node:net";
import { Agent, buildConnector } from "undici";

const pending = new Map<string, (socket?: Socket, code?: string) => void>();
function receive(message: unknown, handle: unknown) {
  const reply = message as { type?: string; request?: string; code?: string } | null;
  if (reply?.type !== "amo:mcp-socket" || typeof reply.request !== "string") return;
  const resolve = pending.get(reply.request);
  if (resolve) resolve(handle instanceof Socket ? handle : undefined, reply.code);
  else if (handle instanceof Socket) handle.destroy();
}

// This IPC channel exists only when the Mac application launched this Host. A standalone
// or orphaned Host uses its own network access and reports its own failures.
function appSocket(origin: string) {
  return new Promise<Socket>((resolve, reject) => {
    if (!process.send || !process.connected) return reject(new Error("工作台已断开"));
    if (!process.listeners("message").includes(receive)) process.on("message", receive);
    const request = randomUUID();
    const finish = (socket?: Socket, code = "ETIMEDOUT") => {
      clearTimeout(timer);
      pending.delete(request);
      if (socket) resolve(socket);
      else reject(Object.assign(new Error("工作台无法连接"), { code }));
    };
    const timer = setTimeout(finish, 6000);
    pending.set(request, finish);
    process.send({ type: "amo:mcp-connect", origin, request }, (err: Error | null) => { if (err) finish(); });
  });
}

const connect = buildConnector({ timeout: 8000 });
const app = new Agent({
  connect(options, done) {
    const origin = new URL(options.protocol + "//" + options.host).origin;
    void appSocket(origin).then((socket) => {
      if (options.protocol === "https:") connect({ ...options, httpSocket: socket }, done);
      else done(null, socket);
    }).catch((error) => done(error, null));
  },
});

// Select a single transport before sending any request. No automatic replay of a tool call.
// The app opens TCP for saved Studio MCPs, the Host retains TLS validation, OAuth and the actual MCP session.
export function appFetch(input: string | URL, init: RequestInit) {
  const options = { ...init, dispatcher: app };
  return fetch(input, options);
}
