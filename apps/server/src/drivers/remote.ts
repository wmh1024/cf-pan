/**
 * Host side of remote driver plugins (separate Workers reached via Service Binding RPC).
 * The plugin side lives in @cf-pan/sdk/remote.
 */
import { RpcTarget } from "cloudflare:workers";
import type { Driver, DriverContext, DriverManifest, DriverPlugin, MultipartUpload } from "@cf-pan/sdk";
import type { HostContext } from "../fs/mounts";
import type { RemoteCall, RemoteHost } from "@cf-pan/sdk/remote";

export interface RemoteService {
  manifest(): Promise<DriverManifest>;
  methods(call: Omit<RemoteCall, "method" | "args">, host: RemoteHost): Promise<string[]>;
  invoke(call: RemoteCall, host: RemoteHost): Promise<unknown>;
}

class Host extends RpcTarget implements RemoteHost {
  constructor(private ctx: DriverContext<any>) {
    super();
  }
  stateGet(key: string) {
    return this.ctx.state.get(key);
  }
  stateSet(key: string, value: unknown, ttl?: number) {
    return this.ctx.state.set(key, value, ttl);
  }
  stateDelete(key: string) {
    return this.ctx.state.delete(key);
  }
  saveConfig(patch: Record<string, unknown>) {
    return this.ctx.saveConfig(patch);
  }
  log(level: "debug" | "info" | "warn" | "error", message: string) {
    this.ctx.log[level](message);
  }
}

export async function remotePlugin(svc: RemoteService): Promise<DriverPlugin> {
  const manifest = await svc.manifest();
  return {
    manifest,
    async create(ctx) {
      const host = new Host(ctx);
      const hctx = ctx as HostContext;
      const base = () => ({ mount: ctx.mount, configVersion: hctx.configVersion, config: ctx.config as Record<string, unknown> });
      const call = (method: string) => (...args: unknown[]) => svc.invoke({ ...base(), method, args }, host) as Promise<any>;
      const methods = new Set(await svc.methods(base(), host));

      const driver: Driver = { list: call("list"), link: call("link") };
      // "init" is not forwarded: the plugin side initialises an instance when it creates it.
      for (const m of ["root", "get", "mkdir", "rename", "move", "copy", "remove", "put"] as const) {
        if (methods.has(m)) (driver as any)[m] = call(m);
      }
      if (methods.has("multipart.init")) {
        const mp: Partial<MultipartUpload> = {};
        for (const m of ["init", "part", "complete", "abort"] as const) {
          if (methods.has(`multipart.${m}`)) (mp as any)[m] = call(`multipart.${m}`);
        }
        driver.multipart = mp as MultipartUpload;
      }
      return driver;
    },
  };
}
