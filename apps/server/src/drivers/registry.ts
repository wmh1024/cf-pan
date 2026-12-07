import { SDK_VERSION, type DriverManifest, type DriverPlugin } from "@cf-pan/sdk";
import type { Env } from "../env";
import { bundledPlugins } from "../plugins";
import { remotePlugin, type RemoteService } from "./remote";

export interface RegisteredDriver {
  plugin: DriverPlugin;
  remote: boolean;
}

const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

let registry: Promise<Map<string, RegisteredDriver>> | null = null;

function validate(m: DriverManifest, source: string) {
  if (!NAME_RE.test(m.name)) throw new Error(`plugin ${source}: invalid name "${m.name}"`);
  if (m.sdk !== SDK_VERSION) throw new Error(`plugin ${m.name}: built for SDK ${m.sdk}, host speaks ${SDK_VERSION}`);
}

async function build(env: Env): Promise<Map<string, RegisteredDriver>> {
  const map = new Map<string, RegisteredDriver>();
  for (const p of bundledPlugins) {
    validate(p.manifest, "bundled");
    if (map.has(p.manifest.name)) throw new Error(`duplicate driver "${p.manifest.name}"`);
    map.set(p.manifest.name, { plugin: p, remote: false });
  }
  const names = (env.REMOTE_DRIVERS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  await Promise.all(
    names.map(async (binding) => {
      const svc = env[binding] as RemoteService | undefined;
      if (!svc) return console.error(`REMOTE_DRIVERS: binding "${binding}" not found`);
      try {
        const plugin = await remotePlugin(svc);
        validate(plugin.manifest, binding);
        if (map.has(plugin.manifest.name)) return console.error(`remote driver "${plugin.manifest.name}" shadows an existing driver; skipped`);
        map.set(plugin.manifest.name, { plugin, remote: true });
      } catch (err) {
        console.error(`remote driver ${binding} failed to load:`, err);
      }
    }),
  );
  return map;
}

export function getRegistry(env: Env): Promise<Map<string, RegisteredDriver>> {
  registry ??= build(env).catch((err) => {
    registry = null;
    throw err;
  });
  return registry;
}

export async function listManifests(env: Env): Promise<(DriverManifest & { remote: boolean })[]> {
  const reg = await getRegistry(env);
  return [...reg.values()].map((r) => ({ ...r.plugin.manifest, remote: r.remote }));
}
