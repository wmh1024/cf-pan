/**
 * Remote driver plugins: ship a driver as its own Worker and attach it to cf-pan
 * through a Service Binding, without rebuilding cf-pan.
 *
 *   // plugin worker
 *   import { createRemoteDriver } from "@cf-pan/sdk/remote";
 *   import plugin from "./driver";
 *   export const Driver = createRemoteDriver(plugin);
 *   export default { fetch: () => new Response("cf-pan driver") };
 *
 * See docs/PLUGIN_SPEC.md §7.
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import type { Driver, DriverContext, DriverPlugin } from "./types";

/** Interface the host passes over RPC on every call (an RpcTarget on the host side). */
export interface RemoteHost {
  stateGet(key: string): Promise<unknown>;
  stateSet(key: string, value: unknown, ttl?: number): Promise<void>;
  stateDelete(key: string): Promise<void>;
  saveConfig(patch: Record<string, unknown>): Promise<void>;
  log(level: "debug" | "info" | "warn" | "error", message: string): void;
}

export interface RemoteCall {
  mount: { id: string; path: string };
  /** Changes whenever the mount config changes; used to invalidate cached instances. */
  configVersion: string;
  config: Record<string, unknown>;
  /** `list`, `link`, `multipart.init`, … */
  method: string;
  args: unknown[];
}

export const REMOTE_METHODS = [
  "init", "root", "list", "get", "link", "mkdir", "rename", "move", "copy", "remove", "put",
  "multipart.init", "multipart.part", "multipart.complete", "multipart.abort",
] as const;

export function createRemoteDriver(plugin: DriverPlugin) {
  type Entry = { version: string; driver: Driver; hostRef: { host: RemoteHost }; ready: Promise<void> };
  const instances = new Map<string, Entry>();

  return class RemoteDriverEntrypoint extends WorkerEntrypoint {
    manifest() {
      return plugin.manifest;
    }

    /** Which optional methods the driver implements. */
    async methods(call: Omit<RemoteCall, "method" | "args">, host: RemoteHost): Promise<string[]> {
      const { driver } = await this.instance(call, host);
      return REMOTE_METHODS.filter((m) => {
        const [a, b] = m.split(".");
        const v = (driver as any)[a];
        return b ? typeof v?.[b] === "function" : typeof v === "function";
      });
    }

    async invoke(call: RemoteCall, host: RemoteHost): Promise<unknown> {
      const { driver } = await this.instance(call, host);
      const [a, b] = call.method.split(".");
      const target = b ? (driver as any)[a] : driver;
      const fn = target?.[b ?? a];
      if (typeof fn !== "function") throw new Error(`NOT_SUPPORTED: ${call.method}`);
      return fn.apply(target, call.args);
    }

    private async instance(call: Omit<RemoteCall, "method" | "args">, host: RemoteHost): Promise<Entry> {
      let e = instances.get(call.mount.id);
      if (e && e.version === call.configVersion) {
        e.hostRef.host = host; // RPC stubs are per-call; always use the freshest one
        await e.ready;
        return e;
      }
      const hostRef = { host };
      const config = { ...call.config };
      const ctx: DriverContext<any> = {
        config,
        mount: call.mount,
        state: {
          get: (k) => hostRef.host.stateGet(k) as Promise<any>,
          set: (k, v, ttl) => hostRef.host.stateSet(k, v, ttl),
          delete: (k) => hostRef.host.stateDelete(k),
        },
        async saveConfig(patch) {
          Object.assign(config, patch);
          await hostRef.host.saveConfig(patch as Record<string, unknown>);
        },
        fetch: (...a) => fetch(...a),
        binding: (name) => (this.env as any)?.[name],
        log: {
          debug: (...a) => hostRef.host.log("debug", a.map(String).join(" ")),
          info: (...a) => hostRef.host.log("info", a.map(String).join(" ")),
          warn: (...a) => hostRef.host.log("warn", a.map(String).join(" ")),
          error: (...a) => hostRef.host.log("error", a.map(String).join(" ")),
        },
        waitUntil: (p) => this.ctx.waitUntil(p),
      };
      const driver = await plugin.create(ctx);
      const entry: Entry = { version: call.configVersion, driver, hostRef, ready: Promise.resolve(driver.init?.()) };
      instances.set(call.mount.id, entry);
      try {
        await entry.ready;
      } catch (err) {
        instances.delete(call.mount.id);
        throw err;
      }
      return entry;
    }
  };
}
