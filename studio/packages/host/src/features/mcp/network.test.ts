import { expect, it } from "vitest";
import type { McpServerSpec, StudioMcpServer } from "@amo-studio/protocol";
import { networkTargets } from "./network.js";

it("只向检测页提供已配置的 HTTP(S) 来源，不带认证信息和路径", () => {
  const server = (spec: McpServerSpec): StudioMcpServer => ({ id: "1", name: "demo", spec, by: "person", on: true, note: "", createdAt: "", updatedAt: "" });
  const servers = [
    server({ type: "stdio", command: "tool", url: "http://ignore.invalid" }),
    server({ type: "http", url: "not a URL" }),
    server({ type: "sse", url: "file:///private" }),
    server({ type: "http", url: "https://user:pass@design.example/private?key=secret", headers: { Authorization: "private" } }),
  ];
  expect(networkTargets(servers)).toEqual([{ id: "1", name: "demo", address: "https://design.example" }]);
});
