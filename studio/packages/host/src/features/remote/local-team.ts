import { randomBytes } from "node:crypto";
import { networkInterfaces } from "node:os";
import { Worker } from "node:worker_threads";
import { login, logout, normalizeServer, register, serverInfo, type AccountOptions } from "@amo-studio/account";
import { RELAY_DEFAULT_PORT } from "@amo-studio/relay/light";
import type { LocalRelayState } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import type { TeamLink } from "../../core/teamlink.js";
import { obj, str } from "../../http/route.js";

export interface EmbeddedRelay {
  dataDir: string;
  /** Tests bind only loopback, on a port reserved from the Studio test range. */
  testPort?: number;
}

function address(value: unknown): string {
  const input = str(value, "server").trim();
  try {
    const u = new URL(normalizeServer(input));
    if (["http:", "https:"].includes(u.protocol) && u.hostname && !u.username && !u.password && !u.search && !u.hash && u.pathname === "/" && !input.includes("\\")) return u.origin;
  } catch { /* invalid address */ }
  throw new HostError("bad_request", "请填团队服务器地址和端口，例如 192.168.1.10:47120。");
}

/** The macOS standalone build hosts the platform's login and, on explicit request,
 * a separate Relay. Neither starting nor joining one enables remote control. */
export class LocalTeam {
  private worker: Worker | null = null;
  private passphrase: string | null = null;
  private failure?: string;
  private busy = false;
  private signingIn = false;
  private readonly port: number;
  private readonly local: string;
  private readonly options: AccountOptions;

  constructor(private readonly config: EmbeddedRelay, private readonly team: TeamLink, private readonly changed: () => void = () => {}) {
    this.port = config.testPort ?? RELAY_DEFAULT_PORT;
    this.local = `http://127.0.0.1:${this.port}`;
    this.options = { ...team.accountOptions(), fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) };
  }

  summary() {
    return { running: !!this.worker && !this.busy, local: this.local };
  }

  state(): LocalRelayState {
    const { running } = this.summary();
    const addresses = running && !this.config.testPort ? Object.values(networkInterfaces()).flatMap((list) =>
      (list ?? []).filter((i) => i.family === "IPv4" && !i.internal && !i.address.startsWith("169.254."))
        .map((i) => `http://${i.address}:${this.port}`)) : [];
    return { running, local: this.local, port: this.port, addresses: [...new Set(addresses)], error: this.failure };
  }

  invite(): string {
    if (!this.summary().running) throw new HostError("bad_request", "请先启动本机服务器。");
    if (!this.passphrase) throw new HostError("bad_request", "这台服务器已有自定义口令，请使用管理页设置的口令。");
    return this.passphrase;
  }

  async toggle(running: unknown): Promise<LocalRelayState> {
    if (typeof running !== "boolean") throw new HostError("bad_request", "请选择启动或停止。");
    if (this.busy) throw new HostError("conflict", "正在切换服务状态，请稍候。");
    this.busy = true;
    this.failure = undefined;
    try {
      if (!running) await this.close();
      else if (!this.worker) await this.start();
    } finally {
      this.busy = false;
      this.changed();
    }
    return this.state();
  }

  private async start(): Promise<void> {
    const passphrase = randomBytes(12).toString("base64url");
    const worker = new Worker(new URL("./relay-worker.js", import.meta.url), {
      execArgv: [], env: {},
      workerData: { dataDir: this.config.dataDir, host: this.config.testPort ? "127.0.0.1" : "0.0.0.0", port: this.port, passphrase },
    });
    this.worker = worker;
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("启动超时")), 15_000);
        worker.once("message", ({ customInvite }) => {
          clearTimeout(timeout);
          this.passphrase = customInvite ? null : passphrase;
          resolve();
        });
        worker.once("error", (err) => {
          clearTimeout(timeout);
          reject(err);
        });
        worker.once("exit", () => {
          clearTimeout(timeout);
          if (this.worker === worker) {
            this.worker = null;
            this.passphrase = null;
            this.failure = "本机服务器意外停止，请重新启动。";
            if (!this.busy) this.changed();
          }
          reject(new Error("后台进程已退出"));
        });
      });
    } catch (err) {
      await worker.terminate();
      this.failure = (err as NodeJS.ErrnoException).code === "EADDRINUSE"
        ? `端口 ${this.port} 已被占用。若已有 AMO 服务器，可直接登录。`
        : `无法启动团队服务器：${err instanceof Error ? err.message : String(err)}`;
      throw new HostError("runtime_error", this.failure);
    }
  }

  async close(): Promise<void> {
    const worker = this.worker;
    if (!worker) return;
    this.worker = null;
    this.passphrase = null;
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(() => void worker.terminate(), 3000);
      worker.once("exit", () => { clearTimeout(timeout); resolve(); });
      worker.postMessage("stop");
    });
  }

  async check(value: unknown) {
    const server = address(value);
    const info = await serverInfo(server, this.options);
    return { ok: true as const, ...info, local: server === this.local && !!this.passphrase };
  }

  async authenticate(input: unknown) {
    if (this.signingIn) throw new HostError("conflict", "正在处理团队账号，请稍候。");
    this.signingIn = true;
    try {
      await this.team.settled();
      if (input === null) {
        await logout(this.options);
      } else {
        if (this.team.account) throw new HostError("conflict", "已有团队账号，请先退出登录。");
        const b = obj(input);
        const server = address(b.server);
        const info = await this.check(server);
        const data = { server, name: str(b.name, "name"), password: str(b.password, "password") };
        if (b.register === true) {
          const passphrase = info.local ? this.invite() : str(b.passphrase ?? "", "passphrase");
          await register({ ...data, role: str(b.role ?? "", "role"), passphrase }, this.options);
        } else if (b.register === false) await login(data, this.options);
        else throw new HostError("bad_request", "请选择登录或注册。");
      }
      await this.team.reload();
      if (input && !this.team.account) throw new HostError("runtime_error", "未能从钥匙串读取团队凭据，请检查授权后重新登录。");
      return { ok: true as const };
    } finally {
      this.signingIn = false;
    }
  }
}
