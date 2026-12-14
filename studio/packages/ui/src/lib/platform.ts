// Renderer copy only. Native behaviour is chosen by the shell and Host, never by this hint.
export const isMac = typeof navigator !== "undefined" && navigator.platform.startsWith("Mac");
export const vaultLabel = isMac ? "macOS 钥匙串" : "Windows 凭据管理器";
export const fileManager = isMac ? "Finder" : "资源管理器";
export const revealLabel = isMac ? "在 Finder 中显示" : "在资源管理器中显示";
export const primaryKey = isMac ? "⌘" : "Ctrl";
