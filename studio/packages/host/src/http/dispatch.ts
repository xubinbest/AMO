import { existsSync, statSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import type { HostErrorBody } from "@amo-studio/protocol";
import { HostError, type HostService } from "../service.js";
import { step, textSize } from "../core/stalls.js";
import type { Caller } from "./caller.js";
import { FileReply, JsonReply, type Route, type RouteContext } from "./route.js";

// What the Host answers to a request, apart from how the request came (plans/callers.md, step 1, 2026-12-08): plain
// values in, a description of the answer out, no socket. server.ts reads an HTTP request, tells who is calling
// (caller.ts) and writes the answer back; a tunnel can do the same without a port.

export interface HostRequest {
  method: string;
  /** The address's path as sent (still escaped), without the query. */
  path: string;
  query: URLSearchParams;
  /** HTTP Range, only used for files that support seeking. */
  range?: string;
  /** Already read: the JSON value, or a Buffer for a `rawBody` route; none for GET and DELETE. */
  body?: unknown;
}

/** The answer: its text, or a file on disk (`whole`: to be read into memory and sent, no file left open; see FileReply). */
export type HostReply = { status: number; headers: Record<string, string> } & ({ text: string } | { file: string; whole: boolean; range?: { start: number; end: number } });

export type RouteHandler = (ctx: RouteContext) => Promise<unknown | typeof NOT_MATCHED> | unknown | typeof NOT_MATCHED;
export const NOT_MATCHED = Symbol("not matched");

export interface DispatchOptions {
  service: HostService;
  routes: readonly Route[];
  uiDir?: string | undefined;
  extraRoutes?: readonly RouteHandler[] | undefined;
}

export interface Dispatcher {
  /** The route of an /api request, for what has to be known before its body is read (`queryToken`, `rawBody`). */
  find(method: string, path: string): FoundRoute | undefined;
  /** Answers /api/… for this caller (null: nobody known), and the UI's files for anyone. Never throws: whatever went wrong is an answer. */
  dispatch(request: HostRequest, caller: Caller | null): Promise<HostReply>;
}

export interface FoundRoute {
  route: Route;
  params: Record<string, string>;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
  ".woff2": "font/woff2",
};

const STATUS: Record<HostErrorBody["error"]["code"], number> = {
  bad_request: 400,
  not_found: 404,
  conflict: 409,
  read_only: 409,
  memory_gone: 409,
  runtime_error: 502,
  internal: 500,
};

const json = (status: number, payload: unknown, label = "a request"): HostReply => ({
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  // A handler that answers nothing: an empty body.
  text: step(`answer to ${label}`, () => JSON.stringify(payload) as string | undefined, (text) => textSize(text ?? "")) ?? "",
});

const refusal = (status: number, code: HostErrorBody["error"]["code"], message: string, detail?: string) =>
  json(status, { error: { code, message, ...(detail ? { detail } : {}) } } satisfies HostErrorBody);

/** The answer to a request that threw; an error with a `detail` (HostError, CredentialError) sends it along. */
export const failed = (err: unknown): HostReply => {
  const raw = (err as { detail?: unknown } | null)?.detail;
  const detail = typeof raw === "string" ? raw : undefined;
  return err instanceof HostError ? refusal(STATUS[err.code], err.code, err.message, detail) : refusal(500, "internal", (err as Error | null)?.message ?? String(err), detail);
};

export const unauthorized = (): HostReply => refusal(401, "bad_request", "missing or invalid host token");

/** Whether a path is the API's; /mcp is neither that nor the UI's (it streams: server.ts). */
export const isApi = (path: string): boolean => path.startsWith("/api/");

/** Whether this caller may call this /api route (undefined: there is none, which only a caller who may call them learns). */
export const mayCall = (caller: Caller | null, route: Route | undefined): boolean => caller?.kind === "local" || (!!route?.open && route.method === "GET");

/** Video players request one inclusive byte range at a time. Ignore unsupported units and multipart requests. */
function seekableFile(file: string, size: number, headers: Record<string, string>, range?: string): HostReply {
  headers["accept-ranges"] = "bytes";
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range?.trim() ?? "");
  if (!match || (!match[1] && !match[2])) {
    headers["content-length"] = String(size);
    return { status: 200, headers, file, whole: false };
  }
  // bytes=-N is the last N bytes. An omitted end or an end past EOF goes through the last byte.
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (start > end) {
    headers["content-range"] = `bytes */${size}`;
    return { status: 416, headers, text: "" };
  }
  headers["content-range"] = `bytes ${start}-${end}/${size}`;
  headers["content-length"] = String(end - start + 1);
  return { status: 206, headers, file, whole: false, range: { start, end } };
}

export function createDispatcher({ service, routes, uiDir, extraRoutes = [] }: DispatchOptions): Dispatcher {
  const find = (method: string, path: string): FoundRoute | undefined => {
    for (const r of routes) {
      if (r.method !== method) continue;
      const m = r.pattern.exec(path);
      if (!m) continue;
      return { route: r, params: Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1]!)])) };
    }
    return undefined;
  };

  const fileReply = ({ path, mime, options }: FileReply, range?: string): HostReply => {
    if (!existsSync(path)) return refusal(404, "not_found", "file not found");
    const headers = { "content-type": mime, "cache-control": options.fresh ? "no-store" : "private, max-age=31536000, immutable", ...(options.cors ? { "access-control-allow-origin": "*" } : {}) };
    if (options.rangeSize !== undefined) return seekableFile(path, options.rangeSize, headers, range);
    return { status: 200, headers, file: path, whole: !!options.whole };
  };

  const uiFile = (method: string, path: string): HostReply | undefined => {
    // 设置 → 维护 → 开发界面目录 (2026-11-05): a UI build from a worktree instead of the installed one, while it is set.
    const dev = service.config.devUiDir();
    const dir = dev ?? uiDir;
    if (!dir || (method !== "GET" && method !== "HEAD")) return undefined;
    const root = resolve(dir);
    let decoded: string;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      return undefined; // malformed escape: answer 404 instead of throwing inside the request handler
    }
    let file = normalize(join(root, decoded));
    if (!file.startsWith(root + sep) && file !== root) return undefined;
    if (!existsSync(file) || statSync(file).isDirectory()) file = join(root, "index.html");
    if (!existsSync(file)) return undefined;
    // The person may name any folder there: only the kinds of file a UI build is made of are served from it.
    if (dev && !MIME[extname(file)]) return undefined;
    return { status: 200, headers: { "content-type": MIME[extname(file)] ?? "application/octet-stream" }, file, whole: false };
  };

  const answer = async ({ method, path, query, body, range }: HostRequest, caller: Caller | null): Promise<HostReply> => {
    if (!isApi(path)) return (path === "/mcp" ? undefined : uiFile(method, path)) ?? refusal(404, "not_found", "not found");
    const found = find(method, path);
    // Also asked by server.ts, before it reads the body; here for whoever else calls this.
    if (!mayCall(caller, found?.route)) return unauthorized();
    let out: unknown;
    let label: string | undefined;
    if (found) {
      const { route, params } = found;
      // A copy of a paired device's task (远程, step 2) takes only some of the API.
      service.remote.guardRoute(route, params);
      label = `${route.method} ${route.path}`;
      out = await step(label, () => route.handle({ method, path, params, query, body }));
    } else {
      out = NOT_MATCHED;
      for (const extra of extraRoutes) {
        out = await extra({ method, path, params: {}, query, body });
        if (out !== NOT_MATCHED) break;
      }
      if (out === NOT_MATCHED) return refusal(404, "not_found", `no route for ${method} ${path}`);
    }
    if (found && out instanceof FileReply) return fileReply(out, range);
    if (found && out instanceof JsonReply) return json(out.status, out.body, label);
    return json(200, out, label);
  };

  return { find, dispatch: (request, caller) => answer(request, caller).catch(failed) };
}
