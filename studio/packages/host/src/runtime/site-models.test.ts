import { afterEach, describe, expect, it, vi } from "vitest";
import { listSiteModels, type ModelSource } from "./site-models.js";

const source: ModelSource = { baseUrl: "https://relay.example/prefix/", key: "mock-only-secret", kind: "codex" };
afterEach(() => { vi.restoreAllMocks(); });

describe("channel model discovery", () => {
  it("keeps the prefix, falls back only on a missing endpoint, and never returns an echoed key", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(Response.json({ models: ["one", { name: "two" }, { id: "one" }, { slug: "vendor/model:fast" }, null, "bad id", source.key, `oops-${source.key}`, { id: "sk-invalid" }] }));
    expect(await listSiteModels(source)).toEqual(["one", "two", "vendor/model:fast"]);
    expect(fetch.mock.calls.map((args) => args[0])).toEqual(["https://relay.example/prefix/v1/models", "https://relay.example/prefix/models"]);
    expect(fetch.mock.calls[0]![1]).toMatchObject({ headers: { authorization: "Bearer mock-only-secret" }, redirect: "manual" });
  });

  it("uses Claude's selected auth mode and follows a same-route model cursor, not a returned link", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ data: [{ id: "a/b" }], last_id: "a/b", has_more: true, next: "https://other.example" })).mockResolvedValueOnce(Response.json({ data: [{ id: "b" }] }));
    expect(await listSiteModels({ ...source, kind: "claude" })).toEqual(["a/b", "b"]);
    expect(fetch.mock.calls[1]![0]).toBe("https://relay.example/prefix/v1/models?after_id=a%2Fb");
    expect(fetch.mock.calls[1]![1]!.headers).toEqual({ accept: "application/json", authorization: "Bearer mock-only-secret", "anthropic-version": "2023-06-01" });
  });

  it("bounds the actual response size even without a Content-Length", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(new Uint8Array(4 * 1024 * 1024 + 1)));
    await expect(listSiteModels(source)).rejects.toThrow(/列表过大/);
  });

  it("rejects unsafe addresses and redirects, and does not leak server or fetch errors", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.redirect("https://other.example")).mockResolvedValueOnce(new Response(source.key, { status: 401 })).mockRejectedValueOnce(new Error(source.key!));
    for (const baseUrl of ["http://remote.example", "https://user:secret@relay.example", "https://relay.example?x=1"]) await expect(listSiteModels({ ...source, baseUrl })).rejects.toThrow(/HTTPS|网址/);
    expect(fetch).not.toHaveBeenCalled();
    await expect(listSiteModels(source)).rejects.toThrow(/跳转/);
    await expect(listSiteModels(source)).rejects.toThrow(/401/);
    await expect(listSiteModels(source)).rejects.toThrow(/^连不上上游，请检查渠道网址和网络$/);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
