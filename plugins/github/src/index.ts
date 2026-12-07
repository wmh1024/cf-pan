/**
 * GitHub repository driver (REST API).
 *
 * - Listing/reading uses the Contents API.
 * - Uploads and mkdir (a `.gitkeep` file) use the Contents API — one commit each.
 * - rename / move / copy / remove are done with the Git Data API in a single commit,
 *   so whole folders are handled atomically.
 *
 * Limits inherited from GitHub: files up to 100 MB (no LFS), directory listings are
 * capped at 1000 entries by the Contents API, and every write is a commit.
 */
import { DriverError, defineDriver, encodePath, fetchJson, mimeFromName, notFound, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  token: string;
  owner: string;
  repo: string;
  ref: string;
  rootPath: string;
  committerName: string;
  committerEmail: string;
}

interface Content {
  type: "file" | "dir" | "symlink" | "submodule";
  name: string;
  path: string;
  sha: string;
  size: number;
  download_url: string | null;
}

interface TreeEntry {
  path: string;
  mode: string;
  type: "blob" | "tree" | "commit";
  sha: string;
}

const API = "https://api.github.com";

export default defineDriver<Config>({
  manifest: {
    name: "github",
    displayName: "GitHub Repository",
    version: "1.0.0",
    sdk: 1,
    description: "Browse and edit the files of a GitHub repository. Every change becomes a commit.",
    openlist: ["GitHub API"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "owner", label: "Owner", type: "string", required: true, placeholder: "octocat" },
      { key: "repo", label: "Repository", type: "string", required: true, placeholder: "hello-world" },
      { key: "token", label: "Personal access token", type: "password", help: "Needed for private repos and for writing (`contents: write`). Without it the API limit is 60 req/h." },
      { key: "ref", label: "Branch", type: "string", default: "", help: "Leave empty for the default branch." },
      { key: "rootPath", label: "Root path", type: "string", default: "/", help: "Folder inside the repo to mount." },
      { key: "committerName", label: "Committer name", type: "string", default: "" },
      { key: "committerEmail", label: "Committer email", type: "string", default: "" },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    if (!c.owner || !c.repo) throw new DriverError("INVALID_CONFIG", "owner and repo are required");
    const repoUrl = `${API}/repos/${encodeURIComponent(c.owner)}/${encodeURIComponent(c.repo)}`;
    const root = (c.rootPath ?? "/").replace(/^\/+|\/+$/g, "");
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "cf-pan",
      ...(c.token ? { authorization: `Bearer ${c.token}` } : {}),
    };
    const committer = c.committerName && c.committerEmail ? { name: c.committerName, email: c.committerEmail } : undefined;

    /** Mount path → repo path (no leading slash, "" = repo root). */
    const repoPath = (path: string) => [root, path.replace(/^\/+|\/+$/g, "")].filter(Boolean).join("/");
    const p = (o: Obj) => o.path ?? "/";
    const gh = <T>(url: string, init: Parameters<typeof fetchJson>[2] = {}) =>
      fetchJson<T>(ctx.fetch, url, { ...init, headers: { ...headers, ...(init.headers as Record<string, string>) } });

    let branchCache: string | undefined = c.ref || undefined;
    async function branch(): Promise<string> {
      if (branchCache) return branchCache;
      const r = await gh<{ default_branch: string }>(repoUrl);
      return (branchCache = r.default_branch);
    }

    async function contents(path: string): Promise<Content | Content[]> {
      return gh(`${repoUrl}/contents/${encodePath(repoPath(path))}`, { query: { ref: await branch() } });
    }

    const toObj = (x: Content): Obj => ({
      id: x.sha,
      name: x.name,
      size: x.type === "dir" ? 0 : x.size,
      isDir: x.type === "dir",
      mime: x.type === "dir" ? undefined : mimeFromName(x.name),
      hash: x.type === "file" ? { gitsha1: x.sha } : undefined,
      extra: x.download_url ? { downloadUrl: x.download_url } : undefined,
    });

    /** Apply tree changes (`sha: null` deletes) as one commit on the branch. */
    async function commitTree(changes: { path: string; mode: string; type: string; sha: string | null }[], message: string) {
      if (!changes.length) return;
      const br = await branch();
      const ref = await gh<{ object: { sha: string } }>(`${repoUrl}/git/ref/heads/${encodePath(br)}`);
      const commit = await gh<{ tree: { sha: string } }>(`${repoUrl}/git/commits/${ref.object.sha}`);
      const tree = await gh<{ sha: string }>(`${repoUrl}/git/trees`, {
        method: "POST",
        json: { base_tree: commit.tree.sha, tree: changes },
      });
      const next = await gh<{ sha: string }>(`${repoUrl}/git/commits`, {
        method: "POST",
        json: { message, tree: tree.sha, parents: [ref.object.sha], ...(committer ? { author: committer, committer } : {}) },
      });
      await gh(`${repoUrl}/git/refs/heads/${encodePath(br)}`, { method: "PATCH", json: { sha: next.sha } });
    }

    /** All blobs at or under a repo path. */
    async function blobsUnder(path: string, isDir: boolean): Promise<TreeEntry[]> {
      const br = await branch();
      if (!isDir) {
        const x = (await contents(path)) as Content;
        return [{ path: x.path, mode: "100644", type: "blob", sha: x.sha }];
      }
      const t = await gh<{ tree: TreeEntry[]; truncated: boolean }>(`${repoUrl}/git/trees/${encodePath(br)}`, { query: { recursive: 1 } });
      if (t.truncated) throw new DriverError("NOT_SUPPORTED", "repository tree too large for folder operations");
      const prefix = repoPath(path) + "/";
      return t.tree.filter((e) => e.type !== "tree" && e.path.startsWith(prefix));
    }

    async function relocate(obj: Obj, dstPath: string, keepSource: boolean, verb: string) {
      const src = repoPath(p(obj));
      const dst = repoPath(dstPath);
      const blobs = await blobsUnder(p(obj), obj.isDir);
      if (!blobs.length) throw notFound(p(obj));
      const changes = blobs.flatMap((b) => {
        const moved = { path: dst + b.path.slice(src.length), mode: b.mode, type: b.type, sha: b.sha as string | null };
        return keepSource ? [moved] : [moved, { path: b.path, mode: b.mode, type: b.type, sha: null }];
      });
      await commitTree(changes, `${verb} ${src} -> ${dst}`);
    }

    async function putFile(path: string, data: Uint8Array, message: string) {
      const target = repoPath(path);
      let sha: string | undefined;
      try {
        const existing = await contents(path);
        if (!Array.isArray(existing)) sha = existing.sha;
      } catch (err) {
        if (!(err instanceof DriverError && err.code === "NOT_FOUND")) throw err;
      }
      await gh(`${repoUrl}/contents/${encodePath(target)}`, {
        method: "PUT",
        json: { message, content: toBase64(data), branch: await branch(), ...(sha ? { sha } : {}), ...(committer ? { committer } : {}) },
      });
    }

    const driver: Driver = {
      async list(dir) {
        const r = await contents(p(dir));
        if (!Array.isArray(r)) throw new DriverError("NOT_FOUND", `${p(dir)} is not a directory`);
        return r.map(toObj);
      },

      async get(path) {
        if (path === "/" && !root) return { name: "", size: 0, isDir: true };
        try {
          const r = await contents(path);
          const name = path.slice(path.lastIndexOf("/") + 1);
          return Array.isArray(r) ? { name, size: 0, isDir: true } : toObj(r);
        } catch (err) {
          if (err instanceof DriverError && err.code === "NOT_FOUND") return null;
          throw err;
        }
      },

      async link(file) {
        if (c.token) {
          // Works for private repos and files of any size up to 100 MB.
          const u = `${repoUrl}/contents/${encodePath(repoPath(p(file)))}?ref=${encodeURIComponent(await branch())}`;
          return { url: u, headers: { ...headers, accept: "application/vnd.github.raw" } };
        }
        let dl = file.extra?.downloadUrl as string | undefined;
        if (!dl) {
          const r = await contents(p(file));
          if (Array.isArray(r) || !r.download_url) throw notFound(p(file));
          dl = r.download_url;
        }
        return { url: dl };
      },

      async mkdir(parent, name) {
        const dir = joinRel(p(parent), name);
        await putFile(joinRel(dir, ".gitkeep"), new Uint8Array(0), `Create ${repoPath(dir)}`);
      },

      async rename(obj, newName) {
        const parent = p(obj).slice(0, p(obj).lastIndexOf("/"));
        await relocate(obj, joinRel(parent, newName), false, "Rename");
      },

      async move(obj, dst) {
        await relocate(obj, joinRel(p(dst), obj.name), false, "Move");
      },

      async copy(obj, dst) {
        await relocate(obj, joinRel(p(dst), obj.name), true, "Copy");
      },

      async remove(obj) {
        const blobs = await blobsUnder(p(obj), obj.isDir);
        if (!blobs.length) throw notFound(p(obj));
        await commitTree(
          blobs.map((b) => ({ path: b.path, mode: b.mode, type: b.type, sha: null })),
          `Delete ${repoPath(p(obj))}`,
        );
      },

      async put(dir, file) {
        if (file.size > 100 * 1024 * 1024) throw new DriverError("NOT_SUPPORTED", "GitHub does not accept files over 100 MB");
        const data = new Uint8Array(await new Response(file.stream).arrayBuffer());
        const path = joinRel(p(dir), file.name);
        await putFile(path, data, `Upload ${repoPath(path)}`);
      },
    };
    return driver;
  },
});

function joinRel(dir: string, name: string) {
  return (dir === "/" ? "" : dir) + "/" + name;
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(bin);
}
