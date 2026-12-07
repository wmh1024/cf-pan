/**
 * Virtual file system: stitches mounts into one tree.
 *
 * Paths handled here are absolute "real" paths (already jailed to the user's base path).
 * Driver objects carry mount-relative `path` ("sub" paths); entries returned to callers
 * carry real paths.
 */
import {
  DriverError,
  basename,
  dirname,
  joinPath,
  mimeFromName,
  normalizePath,
  notSupported,
  type Capabilities,
  type FileStream,
  type Link,
  type LinkArgs,
  type Obj,
} from "@cf-pan/sdk";
import type { Env } from "../env";
import { getInstance, getMounts, resolveMount, type Instance, type Mount } from "./mounts";

export interface Entry extends Omit<Obj, "extra" | "id"> {
  path: string;
  mountPoint?: boolean;
}

const LIST_TTL = 30_000;
const listCache = new Map<string, { at: number; items: Obj[] }>();
const objCache = new Map<string, { at: number; obj: Obj }>();
const linkCache = new Map<string, { exp: number; link: Link }>();
const ck = (mountId: string, sub: string) => `${mountId}:${sub}`;

function invalidate(mountId: string, sub: string, subtree = false) {
  const key = ck(mountId, sub);
  for (const cache of [listCache, objCache, linkCache] as Map<string, unknown>[]) {
    cache.delete(key);
    if (subtree) for (const k of cache.keys()) if (k.startsWith(key + "/")) cache.delete(k);
  }
}

const notFound = (p: string) => new DriverError("NOT_FOUND", `${p} not found`);

export class VFS {
  constructor(private env: Env) {}

  // -------------------------------------------------------------------------
  // Resolution
  // -------------------------------------------------------------------------

  private async target(path: string) {
    const mounts = await getMounts(this.env);
    const r = resolveMount(mounts, path);
    return { mounts, r };
  }

  private async mounted(path: string): Promise<{ inst: Instance; sub: string }> {
    const { r } = await this.target(path);
    if (!r) throw new DriverError("NOT_FOUND", "no storage is mounted at this path");
    return { inst: await getInstance(this.env, r.mount), sub: r.sub };
  }

  /** Mount-relative path → driver object, walking `list()` when the driver has no `get()`. */
  private async resolve(inst: Instance, sub: string, fresh = false): Promise<Obj> {
    const key = ck(inst.mount.id, sub);
    const hit = objCache.get(key);
    if (!fresh && hit && Date.now() - hit.at < LIST_TTL) return hit.obj;

    let obj: Obj | null;
    if (sub === "/") {
      obj = (await inst.driver.root?.()) ?? {
        id: String(inst.ctx.config.rootId ?? ""),
        name: "",
        size: 0,
        isDir: true,
      };
    } else if (inst.driver.get) {
      obj = await inst.driver.get(sub);
    } else {
      const parent = await this.resolve(inst, dirname(sub), fresh);
      if (!parent.isDir) throw notFound(sub);
      const name = basename(sub);
      obj = (await this.children(inst, parent, fresh)).find((o) => o.name === name) ?? null;
    }
    if (!obj) throw notFound(sub);
    obj.path = sub;
    objCache.set(key, { at: Date.now(), obj });
    return obj;
  }

  private async children(inst: Instance, dir: Obj, fresh = false): Promise<Obj[]> {
    const key = ck(inst.mount.id, dir.path!);
    const hit = listCache.get(key);
    if (!fresh && hit && Date.now() - hit.at < LIST_TTL) return hit.items;
    const items = await inst.driver.list(dir);
    const now = Date.now();
    for (const o of items) {
      o.path = joinPath(dir.path!, o.name);
      objCache.set(ck(inst.mount.id, o.path), { at: now, obj: o });
    }
    listCache.set(key, { at: now, items });
    return items;
  }

  /** Folders that exist only because a mount lives below `path`. */
  private virtualChildren(mounts: Mount[], path: string): Entry[] {
    const prefix = path === "/" ? "/" : path + "/";
    const seen = new Map<string, Entry>();
    for (const m of mounts) {
      if (m.disabled || m.path === path || !m.path.startsWith(prefix)) continue;
      const name = m.path.slice(prefix.length).split("/")[0];
      const full = prefix + name;
      const prev = seen.get(name);
      seen.set(name, { name, path: full, size: 0, isDir: true, modified: prev?.modified ?? m.updatedAt, mountPoint: prev?.mountPoint || full === m.path || undefined });
    }
    return [...seen.values()];
  }

  private entry(mount: Mount, o: Obj): Entry {
    const path = mount.path === "/" ? o.path! : normalizePath(mount.path + o.path!);
    return {
      name: o.name,
      path,
      size: o.size,
      isDir: o.isDir,
      modified: o.modified,
      created: o.created,
      mime: o.isDir ? undefined : (o.mime ?? mimeFromName(o.name)),
      thumb: o.thumb,
      hash: o.hash,
      mountPoint: o.path === "/" && mount.path !== "/" ? true : undefined,
    };
  }

  // -------------------------------------------------------------------------
  // Read
  // -------------------------------------------------------------------------

  async list(path: string, fresh = false): Promise<{ items: Entry[]; capabilities: Capabilities }> {
    const { mounts, r } = await this.target(path);
    const virtual = this.virtualChildren(mounts, path);
    let items: Entry[] = [];
    let capabilities: Capabilities = {};
    if (r) {
      try {
        const inst = await getInstance(this.env, r.mount);
        const dir = await this.resolve(inst, r.sub, fresh);
        if (!dir.isDir) throw new DriverError("NOT_FOUND", `${path} is not a directory`);
        items = (await this.children(inst, dir, fresh)).map((o) => this.entry(r.mount, o));
        capabilities = inst.manifest.capabilities;
      } catch (err) {
        // A folder that only exists as a path to deeper mounts is fine.
        if (!virtual.length || DriverError.from(err).code !== "NOT_FOUND") throw err;
      }
    } else if (!virtual.length && path !== "/") {
      throw notFound(path);
    }
    const names = new Set(virtual.map((v) => v.name));
    items = [...virtual, ...items.filter((i) => !names.has(i.name))];
    items.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name, undefined, { numeric: true }));
    return { items, capabilities };
  }

  async stat(path: string): Promise<Entry> {
    const { mounts, r } = await this.target(path);
    const virtualDir = (): Entry => ({
      name: basename(path),
      path,
      size: 0,
      isDir: true,
      mountPoint: mounts.some((m) => m.path === path && !m.disabled) || undefined,
    });
    if (!r) {
      if (path === "/" || this.virtualChildren(mounts, path).length) return virtualDir();
      throw notFound(path);
    }
    try {
      const inst = await getInstance(this.env, r.mount);
      return this.entry(r.mount, await this.resolve(inst, r.sub));
    } catch (err) {
      if (DriverError.from(err).code === "NOT_FOUND" && this.virtualChildren(mounts, path).length) return virtualDir();
      throw err;
    }
  }

  async link(path: string, args: LinkArgs): Promise<{ link: Link; entry: Entry; mode: "redirect" | "proxy" }> {
    const { inst, sub } = await this.mounted(path);
    const obj = await this.resolve(inst, sub);
    if (obj.isDir) throw new DriverError("NOT_FOUND", `${path} is a directory`);
    const mode = inst.mount.downloadMode ?? inst.manifest.defaultDownloadMode ?? "proxy";
    const key = ck(inst.mount.id, sub);
    const cached = linkCache.get(key);
    let link: Link;
    if (cached && cached.exp > Date.now()) {
      link = cached.link;
    } else {
      link = await inst.driver.link(obj, args);
      if ("url" in link && link.expiresAt) linkCache.set(key, { exp: link.expiresAt - 60_000, link });
    }
    return { link, entry: this.entry(inst.mount, obj), mode };
  }

  // -------------------------------------------------------------------------
  // Write
  // -------------------------------------------------------------------------

  private need<K extends keyof Instance["driver"]>(inst: Instance, op: K): NonNullable<Instance["driver"][K]> {
    const fn = inst.driver[op];
    if (!fn) throw notSupported(String(op));
    return fn as NonNullable<Instance["driver"][K]>;
  }

  async mkdir(path: string) {
    const { inst, sub } = await this.mounted(path);
    if (sub === "/") throw new DriverError("ALREADY_EXISTS", `${path} already exists`);
    const mkdir = this.need(inst, "mkdir");
    const parent = await this.resolve(inst, dirname(sub));
    const exists = (await this.children(inst, parent, true)).some((o) => o.name === basename(sub));
    if (exists) throw new DriverError("ALREADY_EXISTS", `${path} already exists`);
    await mkdir.call(inst.driver, parent, basename(sub));
    invalidate(inst.mount.id, dirname(sub));
  }

  async rename(path: string, name: string) {
    if (!name || name.includes("/") || name === "." || name === "..") throw new DriverError("INVALID_CONFIG", "invalid name");
    const { inst, sub } = await this.mounted(path);
    if (sub === "/") throw new DriverError("FORBIDDEN", "a mount root cannot be renamed here; edit the mount instead");
    const rename = this.need(inst, "rename");
    const obj = await this.resolve(inst, sub);
    await rename.call(inst.driver, obj, name);
    invalidate(inst.mount.id, sub, true);
    invalidate(inst.mount.id, dirname(sub));
  }

  async remove(path: string) {
    const { inst, sub } = await this.mounted(path);
    if (sub === "/") throw new DriverError("FORBIDDEN", "a mount root cannot be deleted; remove the mount instead");
    const remove = this.need(inst, "remove");
    const obj = await this.resolve(inst, sub);
    await remove.call(inst.driver, obj);
    invalidate(inst.mount.id, sub, true);
    invalidate(inst.mount.id, dirname(sub));
  }

  async move(src: string, dstDir: string) {
    return this.transfer(src, dstDir, true);
  }

  async copy(src: string, dstDir: string) {
    return this.transfer(src, dstDir, false);
  }

  private async transfer(src: string, dstDir: string, isMove: boolean) {
    if (dstDir === src || dstDir.startsWith(src === "/" ? "/" : src + "/")) {
      throw new DriverError("FORBIDDEN", "cannot move or copy a folder into itself");
    }
    if (dirname(src) === dstDir) {
      if (isMove) return; // no-op
      throw new DriverError("ALREADY_EXISTS", "destination is the same folder");
    }
    const s = await this.mounted(src);
    const d = await this.mounted(dstDir);
    if (s.sub === "/") throw new DriverError("FORBIDDEN", "a mount root cannot be moved or copied");
    const obj = await this.resolve(s.inst, s.sub);
    const dst = await this.resolve(d.inst, d.sub);
    if (!dst.isDir) throw new DriverError("NOT_FOUND", `${dstDir} is not a directory`);

    if (s.inst.mount.id === d.inst.mount.id) {
      const fn = isMove ? s.inst.driver.move : s.inst.driver.copy;
      if (!fn) throw notSupported(isMove ? "move" : "copy");
      await fn.call(s.inst.driver, obj, dst);
    } else {
      // Across storages: stream through the Worker.
      await this.crossCopy(s.inst, obj, d.inst, dst);
      if (isMove) await this.need(s.inst, "remove").call(s.inst.driver, obj);
    }
    if (isMove) {
      invalidate(s.inst.mount.id, s.sub, true);
      invalidate(s.inst.mount.id, dirname(s.sub));
    }
    invalidate(d.inst.mount.id, d.sub);
  }

  private async crossCopy(src: Instance, obj: Obj, dst: Instance, dstDir: Obj): Promise<void> {
    if (obj.isDir) {
      const mkdir = this.need(dst, "mkdir");
      await mkdir.call(dst.driver, dstDir, obj.name);
      invalidate(dst.mount.id, dstDir.path!);
      const newDir = await this.resolve(dst, joinPath(dstDir.path!, obj.name), true);
      for (const child of await this.children(src, obj, true)) await this.crossCopy(src, child, dst, newDir);
      return;
    }
    const put = this.need(dst, "put");
    const stream = await openStream(await src.driver.link(obj, {}));
    await put.call(dst.driver, dstDir, { name: obj.name, size: obj.size, mime: obj.mime ?? mimeFromName(obj.name), stream });
  }

  /** Copy a file to an exact destination path (any mount, any name) by streaming it. */
  async copyFileAs(src: string, dstPath: string) {
    const { link, entry } = await this.link(src, {});
    await this.put(dstPath, { size: entry.size, mime: entry.mime, stream: await openStream(link) });
  }

  async put(path: string, file: Omit<FileStream, "name">) {
    const { inst, sub } = await this.mounted(path);
    const put = this.need(inst, "put");
    const dir = await this.resolve(inst, dirname(sub));
    await put.call(inst.driver, dir, { ...file, name: basename(sub) });
    invalidate(inst.mount.id, dirname(sub));
    invalidate(inst.mount.id, sub);
  }

  // -------------------------------------------------------------------------
  // Multipart
  // -------------------------------------------------------------------------

  private async multipartTarget(path: string) {
    const { inst, sub } = await this.mounted(path);
    const mp = inst.driver.multipart;
    if (!mp) throw notSupported("multipart upload");
    const dir = await this.resolve(inst, dirname(sub));
    return { inst, sub, mp, dir, name: basename(sub) };
  }

  /** Driver name of the mount serving `path` and whether it implements multipart uploads. */
  async driverInfo(path: string): Promise<{ driver: string; multipart: boolean }> {
    const { inst } = await this.mounted(path);
    return { driver: inst.mount.driver, multipart: !!inst.driver.multipart };
  }

  async multipartInit(path: string, size: number, mime?: string) {
    const t = await this.multipartTarget(path);
    const r = await t.mp.init(t.dir, t.name, size, mime);
    return { uploadId: r.uploadId, partSize: r.partSize ?? 20 * 1024 * 1024 };
  }

  async multipartPart(path: string, uploadId: string, part: number, body: ReadableStream<Uint8Array>, size: number) {
    const t = await this.multipartTarget(path);
    return t.mp.part(t.dir, t.name, uploadId, part, body, size);
  }

  async multipartComplete(path: string, uploadId: string, parts: { partNumber: number; etag: string }[]) {
    const t = await this.multipartTarget(path);
    await t.mp.complete(t.dir, t.name, uploadId, parts);
    invalidate(t.inst.mount.id, dirname(t.sub));
    invalidate(t.inst.mount.id, t.sub);
  }

  async multipartAbort(path: string, uploadId: string) {
    const t = await this.multipartTarget(path);
    await t.mp.abort?.(t.dir, t.name, uploadId);
  }
}

async function openStream(link: Link): Promise<ReadableStream<Uint8Array>> {
  if ("body" in link) return link.body;
  const res = await fetch(link.url, { headers: link.headers });
  if (!res.ok || !res.body) throw new DriverError("UPSTREAM", `fetching source failed: HTTP ${res.status}`);
  return res.body;
}
