import { createHmac, randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { parse } from "smol-toml";
import { AMO_MCP_SERVER_NAME, MCP_LIMITS, type McpDiscovery, type McpServerSpec } from "@amo-studio/protocol";
import { parseSpec } from "./local.js";

type Preview = McpDiscovery["servers"][number];
const key = randomBytes(32);
const table = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

// The preview is separate from the runtime candidates: opening settings never enables a terminal server.
// Re-read on import and match the exact entry, including secrets, without storing or returning a reversible token.
export function discoverMcp(home: string, importId?: string): { preview: McpDiscovery; selected?: { name: string; spec: McpServerSpec; source: Preview["source"] } } {
  const preview: McpDiscovery = { servers: [], warnings: [] };
  let selected;
  for (const source of ["Claude Code", "Codex"] as const) {
    const codex = source === "Codex";
    const path = join(home, codex ? ".codex/config.toml" : ".claude.json");
    try {
      const file = statSync(path, { throwIfNoEntry: false });
      if (!file) continue;
      if (!file.isFile() || file.size > 8 * 1024 * 1024) throw new Error();
      const text = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
      const servers: unknown = codex ? parse(text).mcp_servers : JSON.parse(text).mcpServers;
      if (servers === undefined) continue;
      if (!table(servers)) throw new Error();
      for (const [name, raw] of Object.entries(servers)) {
        if (name === AMO_MCP_SERVER_NAME) continue;
        const entry = table(raw) ? raw : {};
        const spec = parseSpec(codex ? { ...entry, headers: entry.http_headers } : entry);
        const id = createHmac("sha256", key).update(JSON.stringify([source, name, raw], (_, v) => typeof v === "bigint" ? String(v) : v)).digest("hex");
        const row: Preview = { id, name, source, disabled: entry.enabled === false || entry.disabled === true, summary: "" };
        if (spec?.command) row.summary = "stdio · " + basename(spec.command);
        if (spec?.url) {
          const url = URL.parse(spec.url);
          if (url && ["https:", "http:"].includes(url.protocol)) row.summary = spec.type + " · " + url.origin;
          if (!row.summary || url?.username || url?.password || url?.search || url?.hash) row.blocked = "请手动检查地址，把凭据放入请求头后添加";
        }
        if (!spec) row.blocked = "无法识别这份配置";
        else if (!/^[\w-]+$/.test(name) || name.length > MCP_LIMITS.name || Object.hasOwn(Object.prototype, name)) row.blocked = "请改名后手动添加";
        else if (name === "node_repl" && /cua_node|OpenAI[\\/]+Codex/i.test(spec.command ?? "")) row.blocked = "依赖桌面应用，Studio 无法单独启动";
        else if (["env_vars", "env_http_headers", "bearer_token_env_var", "cwd", "enabled_tools", "disabled_tools", "oauth", "scopes", "required_resource_uri"].some((k) => entry[k] != null)) row.blocked = "包含环境引用、工作目录或权限等专用设置，请手动配置";
        else if (/\$\{/.test(JSON.stringify(spec)) || spec.args?.some((a) => /token|secret|password|api[-_]?key|authorization/i.test(a))) row.blocked = "包含变量引用或敏感参数，请手动检查后添加";
        preview.servers.push(row);
        if (id === importId && spec && !row.blocked) selected = { name, spec, source };
      }
    } catch {
      // Parser diagnostics can include the original line, even a credential.
      preview.warnings.push(source + " 配置读取失败，请检查格式、文件大小和读取权限。");
    }
  }
  return { preview, selected };
}
