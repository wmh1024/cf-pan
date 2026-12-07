/**
 * Alias: merge one or more cf-pan paths into one mount (port of OpenList's Alias driver).
 *
 * `paths` holds one path per line, optionally as `name:path`. Lines sharing a name are
 * merged into one folder ("same-name dirs"); with a single name the folder is the mount
 * root itself. Reads pick a backend per the read policy, writes fan out per the write/put
 * policies, exactly like OpenList's conflict policies.
 */
import { DriverError, basename, defineDriver, joinPath, normalizePath, type Driver, type Obj } from "@cf-pan/sdk";

type ReadPolicy = "first" | "random" | "all";
type WritePolicy = "disabled" | "first" | "deterministic" | "deterministic_or_all" | "all" | "all_strict";
type PutPolicy = WritePolicy | "random";

interface Config {
  paths: string;
  readConflictPolicy: ReadPolicy;
  writeConflictPolicy: WritePolicy;
  putConflictPolicy: PutPolicy;
  fileConsistencyCheck: boolean;
}

/** A backend path plus the configured root it came from (used to pair moves/copies). */
interface Target {
  path: string;
  root: string;
}

const permissionDenied = () => new DriverError("FORBIDDEN", "permission denied (the write/put conflict policy of this alias is \"disabled\")");
const pathConflict = () => new DriverError("FORBIDDEN", "path conflict");
const samePathLeak = () => new DriverError("FORBIDDEN", "leak some of same-name dirs");
const notEnoughSrc = () => new DriverError("FORBIDDEN", "cannot move fewer objs to more paths, please try copying");

function shuffle<T>(a: T[]): T[] {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** OpenList's `getPair`: `name:path` unless the part before ":" contains "/". */
function getPair(line: string): [string, string] {
  const i = line.indexOf(":");
  if (i >= 0 && !line.slice(0, i).includes("/")) return [line.slice(0, i), line.slice(i + 1)];
  return [basename(line), line];
}

/** OpenList's `getWriteAndPutFilterFunc`: decides per backend whether to keep going. */
function filterFunc(policy: WritePolicy | "all"): (err: DriverError | null) => [boolean, DriverError | null] {
  if (policy === "all") return (err) => [true, err];
  let all = true;
  let l = 0;
  return (err) => {
    if (err) {
      if (policy === "all_strict") return [false, samePathLeak()];
      if (policy === "deterministic_or_all" && l >= 2) return [false, samePathLeak()];
      all = false;
    } else {
      if (policy === "first") return [false, null];
      if (policy === "deterministic" && l > 0) return [false, pathConflict()];
      if (policy === "deterministic_or_all" && l > 0 && !all) return [false, samePathLeak()];
      l++;
    }
    return [true, err];
  };
}

/** Run `fn` on every item, then throw the collected errors (like Go's errors.Join). */
async function joinAll<T>(items: T[], fn: (x: T) => Promise<unknown>): Promise<void> {
  const errs: DriverError[] = [];
  for (const x of items) {
    try {
      await fn(x);
    } catch (e) {
      errs.push(DriverError.from(e));
    }
  }
  if (errs.length === 1) throw errs[0];
  if (errs.length > 1) throw new DriverError(errs[0].code, errs.map((e) => e.detail).join("; "));
}

export default defineDriver<Config>({
  manifest: {
    name: "alias",
    displayName: "Alias",
    version: "1.0.0",
    sdk: 1,
    description: "Merge one or more cf-pan paths into a single mount.",
    openlist: ["Alias"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      {
        key: "paths",
        label: "Paths",
        type: "text",
        required: true,
        placeholder: "/r2/movies\nbackup:/onedrive/movies",
        help: "One absolute cf-pan path per line, optionally as `name:path`. Lines with the same name are merged into one folder (the first line wins for same-name files); with only one name, its paths become the mount root. Paths must not be inside this mount.",
      },
      { key: "readConflictPolicy", label: "Read conflict policy", type: "select", default: "first", options: [
        { label: "first", value: "first" },
        { label: "random", value: "random" },
        { label: "all", value: "all" },
      ], help: "Which backend serves a file that exists in several paths: the first one, a random one, or a random one among all copies that exist." },
      { key: "writeConflictPolicy", label: "Write conflict policy", type: "select", default: "disabled", options: [
        { label: "disabled", value: "disabled" },
        { label: "first", value: "first" },
        { label: "deterministic", value: "deterministic" },
        { label: "deterministic_or_all", value: "deterministic_or_all" },
        { label: "all", value: "all" },
        { label: "all_strict", value: "all_strict" },
      ], help: "How the driver handles identical backend paths when renaming, removing, or making directories. `first` = only the first backend that has it; `deterministic` = refuse if more than one has it; `all` = every backend that has it; `all_strict` = refuse unless all of them have it." },
      { key: "putConflictPolicy", label: "Put conflict policy", type: "select", default: "disabled", options: [
        { label: "disabled", value: "disabled" },
        { label: "first", value: "first" },
        { label: "deterministic", value: "deterministic" },
        { label: "deterministic_or_all", value: "deterministic_or_all" },
        { label: "all", value: "all" },
        { label: "all_strict", value: "all_strict" },
        { label: "random", value: "random" },
      ], help: "How the driver handles identical backend paths when uploading, copying, or moving. Same meanings as above; `random` = upload to one random backend folder." },
      { key: "fileConsistencyCheck", label: "File consistency check", type: "boolean", default: false, help: "Only treat same-name files on other backends as copies when size and hashes match." },
    ],
  },

  create(ctx) {
    const fs = ctx.fs;
    if (!fs) throw new DriverError("INVALID_CONFIG", "alias needs access to other mounts and cannot run as a remote plugin");
    const cfg = ctx.config;
    const own = normalizePath(ctx.mount.path);

    const rootOrder: string[] = [];
    const pathMap = new Map<string, string[]>();
    for (const raw of (cfg.paths ?? "").split("\n")) {
      const line = raw.trim();
      if (!line) continue;
      const [k, v] = getPair(line);
      const p = normalizePath(v.trim());
      if (own === "/" || p === own || p.startsWith(own + "/")) {
        throw new DriverError("INVALID_CONFIG", `path ${p} is inside this mount`);
      }
      if (!pathMap.has(k)) {
        rootOrder.push(k);
        pathMap.set(k, []);
      }
      pathMap.get(k)!.push(p);
    }
    if (!rootOrder.length) throw new DriverError("INVALID_CONFIG", "paths is required");
    const single = rootOrder.length === 1;
    const readPolicy: ReadPolicy = ["first", "random", "all"].includes(cfg.readConflictPolicy) ? cfg.readConflictPolicy : "first";
    const writePolicy = cfg.writeConflictPolicy || "disabled";
    const putPolicy = cfg.putConflictPolicy || "disabled";

    /** Mount path → every backend path it may live at, in configured order. */
    function targets(path: string): Target[] | null {
      const p = normalizePath(path);
      let roots: string[] | undefined;
      let sub: string;
      if (single) {
        roots = pathMap.get(rootOrder[0]);
        sub = p;
      } else {
        const rest = p.slice(1);
        const i = rest.indexOf("/");
        roots = pathMap.get(i < 0 ? rest : rest.slice(0, i));
        sub = i < 0 ? "/" : rest.slice(i);
      }
      return roots ? roots.map((root) => ({ path: joinPath(root, sub), root })) : null;
    }

    /** True for the virtual folders that represent each name in multi-name mode. */
    const isNameRoot = (path: string) => !single && normalizePath(path).split("/").filter(Boolean).length <= 1;

    async function tryStat(path: string): Promise<Obj | DriverError> {
      try {
        return await fs!.stat(path);
      } catch (e) {
        return DriverError.from(e);
      }
    }

    const consistent = (a: Obj, b: Obj) => {
      if (a.size !== b.size) return false;
      for (const [k, v] of Object.entries(a.hash ?? {})) {
        const h = b.hash?.[k];
        if (h && h !== v) return false;
      }
      return true;
    };

    /**
     * OpenList's Get + getAllObjs: the first backend that has `path`, then the later
     * candidates verified one by one and filtered by `filter`.
     */
    async function getAllObjs(path: string, filter: ReturnType<typeof filterFunc>): Promise<Target[]> {
      const cands = targets(path);
      if (!cands) throw new DriverError("NOT_FOUND", `${path} not found`);
      let idx = -1;
      let ref: Obj | undefined;
      for (let i = 0; i < cands.length; i++) {
        const r = await tryStat(cands[i].path);
        if (!(r instanceof DriverError)) {
          idx = i;
          ref = r;
          break;
        }
      }
      if (idx < 0 || !ref) throw new DriverError("NOT_FOUND", `${path} not found`);
      // [found, missing marker if earlier backends lacked it, unverified later backends]
      const entries: (Target & { verified: boolean } | null)[] = [
        { ...cands[idx], verified: true },
        ...(idx > 0 ? [null] : []),
        ...cands.slice(idx + 1).map((c) => ({ ...c, verified: false })),
      ];
      const out: Target[] = [];
      for (const e of entries) {
        let err: DriverError | null = null;
        if (!e) {
          err = new DriverError("NOT_FOUND", "object not found");
        } else if (!e.verified) {
          const o = await tryStat(e.path);
          if (o instanceof DriverError) err = o;
          else if (!ref.isDir && o.isDir) err = new DriverError("NOT_FOUND", "not a file");
          else if (!ref.isDir && cfg.fileConsistencyCheck && !consistent(ref, o)) err = new DriverError("NOT_FOUND", "object not found");
          else if (ref.isDir && !o.isDir) err = new DriverError("NOT_FOUND", "not a folder");
        }
        const [cont, e2] = filter(err);
        if (e2) {
          if (cont) continue;
          throw e2;
        }
        out.push({ path: e!.path, root: e!.root });
        if (!cont) break;
      }
      if (!out.length) throw new DriverError("NOT_FOUND", `${path} not found`);
      return out;
    }

    function writeObjs(path: string) {
      if (writePolicy === "disabled") throw permissionDenied();
      if (isNameRoot(path)) throw new DriverError("FORBIDDEN", "the alias folders themselves cannot be changed");
      return getAllObjs(path, filterFunc(writePolicy));
    }

    async function putObjs(path: string) {
      if (putPolicy === "disabled") throw permissionDenied();
      if (!single && normalizePath(path) === "/") throw new DriverError("FORBIDDEN", "cannot write to the alias root");
      const objs = await getAllObjs(path, filterFunc(putPolicy === "random" ? "all" : putPolicy));
      if (putPolicy === "random") {
        const i = Math.floor(Math.random() * objs.length);
        return objs.slice(i, i + 1);
      }
      return objs;
    }

    /** Pair sources with destinations on the same backend root where possible. */
    async function copyPairs(src: string, dstDir: string): Promise<[Target, Target][]> {
      const dsts = await putObjs(dstDir);
      const byRoot = new Map<string, Target[]>();
      for (const d of dsts) byRoot.set(d.root, [...(byRoot.get(d.root) ?? []), d]);
      const allocating = new Set(dsts);
      const srcs = await getAllObjs(src, filterFunc("all"));
      const pairs: [Target, Target][] = [];
      for (const s of srcs) {
        const list = byRoot.get(s.root);
        if (!list) continue;
        for (const d of list) {
          pairs.push([s, d]);
          allocating.delete(d);
        }
        byRoot.delete(s.root);
      }
      for (const d of allocating) {
        const s = readPolicy === "first" ? srcs[0] : srcs[Math.floor(Math.random() * srcs.length)];
        pairs.push([s, d]);
      }
      return pairs;
    }

    async function movePairs(src: string, dstDir: string): Promise<{ pairs: [Target, Target][]; rest: Target[] }> {
      const dsts = await putObjs(dstDir);
      const srcs = await getAllObjs(src, filterFunc("all"));
      if (srcs.length < dsts.length) throw notEnoughSrc();
      const byRoot = new Map<string, Target[]>();
      for (const d of dsts) byRoot.set(d.root, [...(byRoot.get(d.root) ?? []), d]);
      const allocating = new Set(dsts);
      const pairs: [Target, Target][] = [];
      const rest: Target[] = [];
      for (const s of srcs) {
        const list = byRoot.get(s.root);
        if (list?.length) {
          const d = list.shift()!;
          if (!list.length) byRoot.delete(s.root);
          pairs.push([s, d]);
          allocating.delete(d);
        } else {
          rest.push(s);
        }
      }
      // rest.length >= allocating.size
      for (const d of allocating) pairs.push([rest.shift()!, d]);
      return { pairs, rest };
    }

    const toObj = (name: string, o: Obj): Obj => ({
      name,
      size: o.size,
      isDir: o.isDir,
      modified: o.modified,
      created: o.created,
      hash: o.hash,
      thumb: o.thumb,
    });

    const driver: Driver = {
      async get(path) {
        const cands = targets(path);
        if (!cands) return null;
        for (const c of cands) {
          const r = await tryStat(c.path);
          if (!(r instanceof DriverError)) return toObj(basename(path), r);
        }
        return null;
      },

      async list(dir) {
        const path = dir.path ?? "/";
        if (!single && normalizePath(path) === "/") {
          return rootOrder.map((name) => ({ name, size: 0, isDir: true }));
        }
        const cands = targets(path);
        if (!cands) throw new DriverError("NOT_FOUND", `${path} not found`);
        const seen = new Map<string, Obj>();
        let firstErr: unknown;
        let ok = false;
        for (const c of cands) {
          let items: Obj[];
          try {
            items = await fs.list(c.path);
          } catch (e) {
            firstErr ??= e;
            continue;
          }
          ok = true;
          for (const o of items) if (!seen.has(o.name)) seen.set(o.name, toObj(o.name, o));
        }
        if (!ok) throw firstErr;
        return [...seen.values()];
      },

      async link(file, args) {
        const path = file.path ?? "/";
        let order: string[];
        if (readPolicy === "all") {
          // Every backend copy that really exists (and matches the first one's size).
          const all = await getAllObjs(path, filterFunc("all"));
          order = shuffle(all.map((t) => t.path));
        } else {
          const cands = (targets(path) ?? []).map((t) => t.path);
          order = readPolicy === "random" ? shuffle(cands) : cands;
        }
        let lastErr: unknown = new DriverError("NOT_FOUND", `${path} not found`);
        for (const p of order) {
          try {
            return await fs.link(p, args);
          } catch (e) {
            lastErr = e;
          }
        }
        throw lastErr;
      },

      async mkdir(parent, name) {
        const objs = await writeObjsForParent(parent.path ?? "/");
        await joinAll(objs, (o) => fs.mkdir(joinPath(o.path, name)));
      },

      async rename(obj, newName) {
        const objs = await writeObjs(obj.path ?? "/");
        await joinAll(objs, (o) => fs.rename(o.path, newName));
      },

      async remove(obj) {
        const objs = await writeObjs(obj.path ?? "/");
        await joinAll(objs, (o) => fs.remove(o.path));
      },

      async copy(obj, dstDir) {
        const pairs = await copyPairs(obj.path ?? "/", dstDir.path ?? "/");
        await joinAll(pairs, ([s, d]) => fs.copy(s.path, d.path));
      },

      async move(obj, dstDir) {
        if (isNameRoot(obj.path ?? "/")) throw new DriverError("FORBIDDEN", "the alias folders themselves cannot be moved");
        const { pairs, rest } = await movePairs(obj.path ?? "/", dstDir.path ?? "/");
        await joinAll([...pairs.map((p) => ({ p })), ...rest.map((r) => ({ r }))], async (x) => {
          if ("p" in x) await fs.move(x.p[0].path, x.p[1].path);
          else await fs.remove(x.r.path);
        });
      },

      async put(dir, file) {
        const objs = await putObjs(dir.path ?? "/");
        if (objs.length === 1) {
          await fs.put(joinPath(objs[0].path, file.name), { size: file.size, mime: file.mime, stream: file.stream });
          return;
        }
        // Several backends: fan the single stream out with tee(); a failed branch is
        // cancelled so the others don't buffer for it.
        const branches: ReadableStream<Uint8Array>[] = [];
        let rest = file.stream;
        for (let i = 0; i < objs.length - 1; i++) {
          const [a, b] = rest.tee();
          branches.push(a);
          rest = b;
        }
        branches.push(rest);
        const results = await Promise.allSettled(
          objs.map(async (o, i) => {
            try {
              await fs.put(joinPath(o.path, file.name), { size: file.size, mime: file.mime, stream: branches[i] });
            } catch (e) {
              await branches[i].cancel().catch(() => {});
              throw e;
            }
          }),
        );
        const errs = results.flatMap((r) => (r.status === "rejected" ? [DriverError.from(r.reason)] : []));
        if (errs.length) throw new DriverError(errs[0].code, errs.map((e) => e.detail).join("; "));
      },
    };

    /** mkdir targets the parent folder; the alias root of a multi-name alias is virtual. */
    function writeObjsForParent(path: string) {
      if (writePolicy === "disabled") throw permissionDenied();
      if (!single && normalizePath(path) === "/") throw new DriverError("FORBIDDEN", "cannot create folders in the alias root");
      return getAllObjs(path, filterFunc(writePolicy));
    }

    return driver;
  },
});
