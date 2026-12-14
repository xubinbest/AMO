import type { ChannelKind } from "@amo-studio/protocol";
import { ChannelError, validateModelUrl } from "./channels.js";

export interface ModelSource {
  baseUrl: string;
  key: string | null;
  kind: ChannelKind;
  claudeAuth?: "bearer" | "x-api-key";
}

/** Only return model IDs, not arbitrary upstream messages, descriptions, URLs or response headers. */
function modelName(item: unknown, key: string): string | null {
  const row = item as { id?: unknown; name?: unknown; slug?: unknown } | null;
  const id = typeof item === "string" ? item : row?.id ?? row?.slug ?? row?.name;
  if (typeof id !== "string" || !id || id.length > 100 || /[\s\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]|^sk-|:\/\//i.test(id)) return null;
  return id === key || (key.length >= 6 && id.includes(key)) ? null : id;
}

type ModelPage = { data?: unknown; models?: unknown; has_more?: unknown; last_id?: unknown };

/** The response can be compressed or chunked. Bound the decoded size before parsing JSON in the Host. */
async function readPage(res: Response): Promise<ModelPage | null> {
  const reader = res.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 4 * 1024 * 1024) {
        void reader.cancel().catch(() => {});
        throw new ChannelError("bad_request", "上游返回的模型列表过大，请手动添加型号");
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (err) {
    if (err instanceof ChannelError) throw err;
    return null;
  } finally {
    reader.releaseLock();
  }
}

/** Explicit discovery only. Do not follow redirects, even to another route with the same hostname. */
export async function listSiteModels({ baseUrl, key, kind, claudeAuth }: ModelSource, timeoutMs = 10_000): Promise<string[]> {
  if (!key) throw new ChannelError("bad_request", "先填 API Key");
  const base = baseUrl.trim().replace(/\/+$/, "");
  validateModelUrl(base, kind);
  const headers: Record<string, string> = { accept: "application/json" };
  if (kind !== "claude" || claudeAuth !== "x-api-key") headers.authorization = `Bearer ${key}`;
  if (kind === "dsh" || (kind === "claude" && claudeAuth === "x-api-key")) headers["x-api-key"] = key;
  if (kind !== "codex") headers["anthropic-version"] = "2023-06-01";
  const urls = /\/v1$/i.test(base) ? [`${base}/models`] : [`${base}/v1/models`, `${base}/models`];
  const signal = AbortSignal.timeout(timeoutMs);
  let last = "上游没有返回模型列表";
  for (const url of urls) {
    const names = new Set<string>();
    let after = "";
    for (let page = 0; page < 20; page++) {
      let res: Response;
      try {
        res = await fetch(after ? `${url}?after_id=${encodeURIComponent(after)}` : url, { headers, redirect: "manual", signal });
      } catch {
        throw new ChannelError("bad_request", signal.aborted ? "获取模型超时，请重试" : "连不上上游，请检查渠道网址和网络");
      }
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        if (res.status >= 300 && res.status < 400) throw new ChannelError("bad_request", "上游要求跳转，已停止请求。请核对渠道网址");
        if ([401, 403].includes(res.status)) throw new ChannelError("bad_request", `上游拒绝访问（${res.status}），请检查 Key 和权限`);
        if (!page && [404, 405].includes(res.status)) {
          last = `上游没有模型列表接口（${res.status}），可以手动添加型号`;
          break;
        }
        throw new ChannelError("bad_request", `获取模型失败（HTTP ${res.status}）`);
      }
      const body = await readPage(res);
      const list = Array.isArray(body) ? body : body?.data ?? body?.models;
      if (!Array.isArray(list)) {
        if (signal.aborted) throw new ChannelError("bad_request", "获取模型超时，请重试");
        if (page) throw new ChannelError("bad_request", "上游返回的模型列表不完整，请重试");
        last = "上游没有返回有效的模型列表，可以手动添加型号";
        break;
      }
      for (const item of list) {
        const id = modelName(item, key);
        if (id) names.add(id);
        if (names.size > 5000) throw new ChannelError("bad_request", "上游返回的模型数量过多，请手动添加型号");
      }
      if (!body?.has_more) return [...names];
      const cursor = modelName(body.last_id, key);
      if (!cursor || cursor === after || page === 19) throw new ChannelError("bad_request", "无法继续读取上游的模型列表，可以手动添加型号");
      after = cursor;
    }
  }
  throw new ChannelError("bad_request", last);
}
