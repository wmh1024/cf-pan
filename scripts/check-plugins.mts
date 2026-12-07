/**
 * Static consistency check for every driver in plugins/:
 *   - manifest shape (name format, sdk version, unique names, config keys)
 *   - capabilities ⇔ implemented methods (instantiated with a stub context)
 *
 * Usage: pnpm check:plugins
 * Drivers whose create() needs real config may throw; they are then checked on the manifest only.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = join(import.meta.dirname, "..");
const CAP_METHODS: Record<string, (d: any) => boolean> = {
  mkdir: (d) => typeof d.mkdir === "function",
  rename: (d) => typeof d.rename === "function",
  move: (d) => typeof d.move === "function",
  copy: (d) => typeof d.copy === "function",
  remove: (d) => typeof d.remove === "function",
  upload: (d) => typeof d.put === "function",
  multipart: (d) => typeof d.multipart?.init === "function" && typeof d.multipart?.part === "function" && typeof d.multipart?.complete === "function",
};

const stubCtx = (config: Record<string, unknown>) => ({
  config,
  mount: { id: "check", path: "/check" },
  state: { get: async () => null, set: async () => {}, delete: async () => {} },
  saveConfig: async () => {},
  fetch: () => Promise.reject(new Error("no network in check")),
  binding: () => ({}),
  log: { debug() {}, info() {}, warn() {}, error() {} },
  waitUntil() {},
  fs: new Proxy({}, { get: () => async () => [] }),
});

let failures = 0;
const fail = (name: string, msg: string) => {
  failures++;
  console.log(`✗ ${name}: ${msg}`);
};
const names = new Map<string, string>();
let checked = 0;
let instantiated = 0;

for (const dir of readdirSync(join(root, "plugins")).sort()) {
  if (!existsSync(join(root, "plugins", dir, "src/index.ts"))) continue;
  let mod: any;
  try {
    mod = await import(pathToFileURL(join(root, "plugins", dir, "src/index.ts")).href);
  } catch (err) {
    // Workers-only modules (cloudflare:sockets…) can't load in Node.
    if (String(err).includes("cloudflare:")) {
      console.log(`- ${dir}: skipped (imports a Workers-only module)`);
      continue;
    }
    fail(dir, `import failed: ${err}`);
    continue;
  }
  const p = mod.default;
  const m = p?.manifest;
  if (!m || typeof p.create !== "function") {
    fail(dir, "default export is not a DriverPlugin");
    continue;
  }
  checked++;
  if (m.name !== dir) fail(dir, `manifest.name "${m.name}" ≠ directory name`);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(m.name)) fail(dir, "invalid name");
  if (m.sdk !== 1) fail(dir, `sdk ${m.sdk}`);
  if (names.has(m.name)) fail(dir, `duplicate name with ${names.get(m.name)}`);
  names.set(m.name, dir);
  const keys = new Set<string>();
  for (const f of m.config ?? []) {
    if (keys.has(f.key)) fail(dir, `duplicate config key ${f.key}`);
    keys.add(f.key);
    if (f.type === "select" && !f.options?.length) fail(dir, `select ${f.key} has no options`);
    // `secret: false` is an explicit opt-out (e.g. short-lived login state the admin must be able to clear).
    if (/token|cookie|secret|password|passwd/i.test(f.key) && !/(url|path|type|mode|expire[sd]?|interval)$/i.test(f.key) && ["string", "text"].includes(f.type) && f.secret === undefined) {
      fail(dir, `config "${f.key}" looks secret but isn't marked password/secret`);
    }
  }

  // Instantiate with defaults + dummy values for required fields.
  const config: Record<string, unknown> = {};
  for (const f of m.config ?? []) {
    config[f.key] = f.default ?? (f.type === "number" ? 1 : f.type === "boolean" ? false : f.type === "select" ? f.options?.[0]?.value : f.type === "url" ? "https://example.com" : "x");
  }
  let driver: any;
  try {
    driver = await p.create(stubCtx(config));
  } catch {
    continue; // config-dependent constructor; manifest-only check
  }
  instantiated++;
  for (const req of ["list", "link"]) if (typeof driver[req] !== "function") fail(dir, `missing required method ${req}`);
  for (const [cap, has] of Object.entries(CAP_METHODS)) {
    const declared = !!m.capabilities?.[cap];
    if (declared !== has(driver)) fail(dir, `capability ${cap}=${declared} but method ${has(driver) ? "exists" : "missing"}`);
  }
}

console.log(`\n${checked} drivers checked (${instantiated} instantiated), ${failures} problem(s).`);
process.exit(failures ? 1 : 0);
