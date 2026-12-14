// 设置 → 系统权限. Only the local workbench has this bridge. No equivalent Host or agent endpoint.
export type MacAccessKind = "network" | "folder";
export type MacAccessTarget = { id: string; name: string; address: string };
export type MacAccessResult = { status: "ok" | "warning" | "error"; title: string; detail: string };
export interface MacAccessInfo {
  bundle: string;
  signing?: "adhoc" | "certificate" | "unknown";
  copies: string[] | null;
  screen: "not-determined" | "granted" | "denied" | "restricted" | "unknown";
  servers: MacAccessTarget[] | null;
}
export interface MacAccess {
  info(): Promise<MacAccessInfo>;
  check(kind: MacAccessKind, id: string, address: string): Promise<MacAccessResult>;
  open(section: MacAccessKind | "screen"): Promise<void>;
}
