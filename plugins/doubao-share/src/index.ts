/**
 * 豆包分享 driver, ported from OpenList `doubao_share`. Read-only browser for one or more
 * Doubao share links.
 *
 * `shareIds` holds one share per line, either `<id or link>` (contents shown at the root) or
 * `<id or link>|<virtual/path>` (share mounted under that virtual folder).
 * Downloads need the browser User-Agent, so links are proxied.
 */
import { DriverError, defineDriver, errorFromStatus, mimeFromName, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  cookie: string;
  shareIds: string;
}

const BASE = "https://www.doubao.com";
const UA_NT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";
const DIRECTORY = 1, VIDEO = 6, AUDIO = 7;

interface DbFile {
  id: string;
  name: string;
  key: string;
  node_type: number;
  size: number;
  create_time: number;
  update_time: number;
}

/** extra of objects inside a share. */
interface ShareExtra {
  shareId: string;
  key: string;
  nodeType: number;
}

function extractShareId(input: string): string {
  const s = input.trim();
  if (s.startsWith("http")) return /\/drive\/s\/([a-zA-Z0-9]+)/.exec(s)?.[1] ?? "";
  return s;
}

/** Parse `shareIds` into root shares and virtual path → share id, rejecting conflicts like OpenList. */
function parseShares(text: string): { rootShares: string[]; paths: Map<string, string> } {
  const rootShares: string[] = [];
  const paths = new Map<string, string>();
  for (const raw of text.trim().split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split("|");
    const shareId = extractShareId(parts[0]!);
    if (!shareId) continue;
    const p = parts.length > 1 ? parts[1]!.replace(/^\/+|\/+$/g, "") : "";
    if (!p) {
      rootShares.push(shareId);
      continue;
    }
    const prev = paths.get(p);
    if (prev && prev !== shareId) throw new DriverError("INVALID_CONFIG", `路径冲突: 路径 '${p}' 被多个不同的分享ID使用: ${prev}, ${shareId}`);
    paths.set(p, shareId);
  }
  for (const [p1, id1] of paths)
    for (const [p2, id2] of paths)
      if (p1 !== p2 && id1 !== id2 && p2.startsWith(p1 + "/"))
        throw new DriverError("INVALID_CONFIG", `路径冲突: 路径 '${p1}' (ID: ${id1}) 与路径 '${p2}' (ID: ${id2}) 存在层次冲突`);
  if (!rootShares.length && !paths.size) throw new DriverError("INVALID_CONFIG", "no valid share_ids found");
  return { rootShares, paths };
}

export default defineDriver<Config>({
  manifest: {
    name: "doubao-share",
    displayName: "豆包分享",
    version: "1.0.0",
    sdk: 1,
    description: "Browse Doubao (豆包) share links.",
    openlist: ["DoubaoShare"],
    capabilities: { range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "cookie", label: "Cookie", type: "text", secret: true, help: "Optional `Cookie` header of a logged-in www.doubao.com session." },
      {
        key: "shareIds",
        label: "Share IDs",
        type: "text",
        required: true,
        help: "One per line: `share id or link` or `share id or link|virtual/path`. Links look like `https://www.doubao.com/drive/s/<id>`.",
      },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const { rootShares, paths } = parseShares(c.shareIds || "");

    async function request<T = any>(path: string, body: unknown): Promise<T> {
      const u = new URL(BASE + path);
      u.searchParams.set("version_code", "20800");
      u.searchParams.set("device_platform", "web");
      const res = await ctx.fetch(u.toString(), {
        method: "POST",
        headers: { ...(c.cookie ? { cookie: c.cookie } : {}), "user-agent": UA_NT, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let data: any;
      try {
        data = JSON.parse(text);
      } catch {
        throw errorFromStatus(res.ok ? 502 : res.status, text.slice(0, 300));
      }
      if (!res.ok) throw errorFromStatus(res.status, data?.message || data?.msg || text.slice(0, 300));
      const code = Number(data?.code ?? 0);
      if (code !== 0) {
        const msg = data?.error?.message || data?.message || data?.msg || "";
        throw new DriverError("UPSTREAM", `doubao API error (code: ${code}): ${msg}`);
      }
      return data as T;
    }

    /** Paginate a node listing endpoint (`overview` → node_list, `node_info` → children). */
    async function paginate(path: string, base: Record<string, unknown>, field: "node_list" | "children"): Promise<DbFile[]> {
      const out: DbFile[] = [];
      const seen = new Set<string>();
      let cursor = "";
      for (;;) {
        const body: Record<string, unknown> = { ...base };
        if (cursor) {
          body.cursor = cursor;
          body.size = 50;
        } else body.need_full_path = false;
        const r = await request<{ data?: Record<string, any> }>(path, body);
        out.push(...((r.data?.[field] as DbFile[] | undefined) ?? []));
        const next = String(r.data?.next_cursor ?? "-1");
        if (next === "-1" || next === "" || seen.has(next)) break;
        seen.add(next);
        cursor = next;
      }
      return out;
    }

    const toObj = (f: DbFile, shareId: string): Obj => {
      const isDir = f.node_type === DIRECTORY;
      return {
        id: f.id,
        name: f.name,
        size: f.size ?? 0,
        isDir,
        modified: f.update_time ? f.update_time * 1000 : undefined,
        created: f.create_time ? f.create_time * 1000 : undefined,
        mime: isDir ? undefined : mimeFromName(f.name),
        extra: { shareId, key: f.key, nodeType: f.node_type } satisfies ShareExtra,
      };
    };

    const shareRoot = async (shareId: string) =>
      (await paginate("/samantha/aispace/share/overview", { share_id: shareId }, "node_list")).map((f) => toObj(f, shareId));

    const virtualDir = (name: string, vpath: string): Obj => ({ name, size: 0, isDir: true, extra: { virtualPath: vpath } });

    /** Virtual folders directly below `vpath` ("" = root). */
    function virtualChildren(vpath: string): Obj[] {
      const prefix = vpath ? vpath + "/" : "";
      const names = new Set<string>();
      for (const p of paths.keys()) if (p.startsWith(prefix)) names.add(p.slice(prefix.length).split("/")[0]!);
      return [...names].map((n) => virtualDir(n, prefix + n));
    }

    const driver: Driver = {
      async root() {
        return { id: "", name: "", size: 0, isDir: true, extra: { virtualPath: "" } };
      },

      async list(dir) {
        const extra = (dir.extra ?? {}) as Partial<ShareExtra> & { virtualPath?: string };
        if (extra.shareId && dir.id) {
          return (await paginate("/samantha/aispace/share/node_info", { share_id: extra.shareId, node_id: dir.id }, "children")).map((f) =>
            toObj(f, extra.shareId!),
          );
        }
        const vpath = extra.virtualPath ?? "";
        const mounted = vpath ? paths.get(vpath) : undefined;
        if (mounted) return shareRoot(mounted);
        const out = virtualChildren(vpath);
        if (!vpath) {
          for (const id of rootShares) {
            try {
              out.push(...(await shareRoot(id)));
            } catch (e) {
              // One broken share must not hide the others (OpenList skips it too).
              ctx.log.warn(`doubao-share: failed to list share ${id}: ${e instanceof Error ? e.message : String(e)}`);
            }
          }
        }
        return out;
      },

      async link(file) {
        const extra = file.extra as ShareExtra | undefined;
        if (!extra?.shareId || !file.id) throw new DriverError("NOT_FOUND", "not a shared file");
        let url: string | undefined;
        if (extra.nodeType === VIDEO || extra.nodeType === AUDIO) {
          const r = await request<{ data: { original_media_info?: { main_url: string } } }>("/samantha/media/get_play_info", {
            key: extra.key,
            share_id: extra.shareId,
            node_id: file.id,
          });
          url = r.data?.original_media_info?.main_url;
        } else {
          const r = await request<{ data: { download_infos?: { main_url: string }[] } }>("/samantha/aispace/get_download_info", {
            requests: [{ node_id: file.id }],
          });
          url = r.data?.download_infos?.[0]?.main_url;
        }
        if (!url) throw new DriverError("UPSTREAM", "no download url returned");
        return { url, headers: { "user-agent": UA_NT }, expiresAt: Date.now() + 10 * 60 * 1000 };
      },
    };
    return driver;
  },
});
