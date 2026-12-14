import { createConnection } from "node:net";
import type { MacAccessResult, MacAccessTarget, McpServerSpec } from "@amo-studio/protocol";

// The permissions page needs only the origin. Never read the vault, local CLI configs or the path/query.
export function networkTargets(servers: Array<{ id: string; name: string; spec: McpServerSpec }>): MacAccessTarget[] {
  return servers.flatMap(({ id, name, spec }) => {
    if (spec.type === "stdio" || !spec.url || !URL.canParse(spec.url)) return [];
    const url = new URL(spec.url);
    if (!["http:", "https:"].includes(url.protocol) || url.port === "0") return [];
    return [{ id, name, address: url.origin }];
  });
}

export async function mcpFetch(input: string | URL, init: RequestInit) {
  if (process.platform === "darwin" && process.env.AMO_STUDIO_MCP_APP === "1" && process.connected)
    return (await import("./mac-connection.js")).appFetch(input, init);
  return fetch(input, init);
}

// Test the actual Host process. The desktop's native helper can have different local-network permission.
export async function hostNetwork(address: URL): Promise<MacAccessResult> {
  const port = Number(address.port || (address.protocol === "https:" ? 443 : 80));
  return new Promise((resolve) => {
    const socket = createConnection({ host: address.hostname.replace(/^\[|\]$/g, ""), port });
    const finish = (status: MacAccessResult["status"], detail: string) => {
      clearTimeout(timer);
      socket.destroy();
      resolve({ status, title: status === "ok" ? "后台端口可连接" : "后台连接失败", detail });
    };
    const timer = setTimeout(() => finish("warning", "后台连接超时，请检查内网和 VPN。"), 5000);
    socket.once("connect", () => finish("ok", "后台已连接 " + socket.remoteAddress + " 端口 " + port + "。"));
    socket.once("error", (err: NodeJS.ErrnoException) => {
      const why = err.code === "ECONNREFUSED" ? "服务拒绝连接，请检查端口。" : "请检查本地网络权限、内网和 VPN。";
      finish("error", "后台访问失败（" + (err.code ?? "网络错误") + "）。" + why);
    });
  });
}
