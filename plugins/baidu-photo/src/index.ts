/**
 * 一刻相册 (Baidu Photo, photo.baidu.com) driver. Cookie auth.
 *
 * Tree layout (as in OpenList): the root lists albums (as folders) and/or all photos, depending on
 * `showType`; albums contain their photos. Setting `albumId` mounts a single album.
 * Objects carry `{ kind, fsid, albumId, tid, uk }` in `extra`.
 *
 * - mkdir at the root creates an album; a name `join:<code>` joins a shared album by invite code.
 * - rename only works on albums; copy/move only between albums and the root (as upstream allows).
 * - Uploads: precreate needs the whole-file MD5, the first-256 KiB MD5 and every 4 MiB block MD5,
 *   so `put` must buffer the file in memory and is limited to MAX_PUT_SIZE.
 * - Downloads need Referer/User-Agent headers, so they are proxied.
 */
import { DriverError, defineDriver, errorFromStatus, md5Hex, mimeFromName, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  cookie: string;
  showType: "root" | "root_only_album" | "root_only_file";
  albumId: string;
  deleteOrigin: boolean;
  uploadThread: string;
}

const API_URL = "https://photo.baidu.com/youai";
const USER_API_URL = API_URL + "/user/v1";
const ALBUM_API_URL = API_URL + "/album/v1";
const FILE_API_URL_V1 = API_URL + "/file/v1";
const FILE_API_URL_V2 = API_URL + "/file/v2";
const DEFAULT_UA =
  "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";
const BLOCK = 4 * 1024 * 1024;
const SLICE = 256 * 1024;
const MAX_PUT_SIZE = 64 * 1024 * 1024;

type Kind = "root" | "album" | "file" | "albumfile";

interface Ext {
  kind: Kind;
  fsid?: number;
  albumId?: string;
  tid?: number;
  uk?: number;
}

interface BpFile {
  fsid: number;
  path: string;
  size: number;
  ctime: number;
  mtime: number;
  thumburl?: string[];
  md5?: string;
}

interface AlbumFile extends BpFile {
  album_id: string;
  tid: number;
  uk: number;
}

interface Album {
  album_id: string;
  tid: number;
  title: string;
  create_time: number;
  mtime: number;
}

interface UploadFile {
  fs_id: number;
  size: number;
  path: string;
  ctime: number;
  mtime: number;
}

const getTid = () => `3${Math.floor(Date.now() / 1000)}${Math.floor(9000000 * Math.random() + 1000000)}`;
const fsidsFormatNotUk = (...ids: number[]) => `[${ids.map((id) => `{"fsid":${id}}`).join(",")}]`;
const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const sec = (t?: number) => (t ? t * 1000 : undefined);

function isPublicIp(ip?: string): ip is string {
  if (!ip) return false;
  if (ip === "::1" || /^(127\.|10\.|192\.168\.|169\.254\.)/.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return false;
  if (/^(fc|fd|fe80)/i.test(ip)) return false;
  return true;
}

/** Read a stream into one buffer, at most `max` bytes (preallocated when the size is known). */
async function readAll(stream: ReadableStream<Uint8Array>, size: number, max: number): Promise<Uint8Array<ArrayBuffer>> {
  const tooBig = () => new DriverError("NOT_SUPPORTED", `files above ${max / 1048576} MiB cannot be uploaded (the file must be hashed in memory first)`);
  if (size > max) {
    await stream.cancel();
    throw tooBig();
  }
  let buf = new Uint8Array(size >= 0 ? size : 1 << 20);
  let n = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.length > buf.length) {
      if (size >= 0 || n + value.length > max) {
        await reader.cancel();
        throw size >= 0 ? new DriverError("UPSTREAM", "stream longer than declared size") : tooBig();
      }
      const next = new Uint8Array(Math.min(max, Math.max(buf.length * 2, n + value.length)));
      next.set(buf.subarray(0, n));
      buf = next;
    }
    buf.set(value, n);
    n += value.length;
  }
  if (size >= 0 && n !== size) throw new DriverError("UPSTREAM", `stream size mismatch: got ${n}, expected ${size}`);
  return buf.subarray(0, n);
}

export default defineDriver<Config>({
  manifest: {
    name: "baidu-photo",
    displayName: "一刻相册",
    version: "1.0.0",
    sdk: 1,
    description: "Baidu Photo (一刻相册) via the web API and a browser cookie.",
    openlist: ["BaiduPhoto"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      {
        key: "cookie",
        label: "Cookie",
        type: "password",
        required: true,
        help: "Log in at photo.baidu.com in a browser and copy the whole `Cookie` request header (needs BDUSS/STOKEN).",
      },
      {
        key: "showType",
        label: "Show type",
        type: "select",
        default: "root",
        options: ["root", "root_only_album", "root_only_file"].map((v) => ({ label: v, value: v })),
      },
      { key: "albumId", label: "Album ID", type: "string", help: "Mount a single album as the root. Leave empty for everything." },
      { key: "deleteOrigin", label: "Delete origin", type: "boolean", default: false, help: "Also delete the original photo when removing it from an album." },
      { key: "uploadThread", label: "Upload threads", type: "string", default: "3", help: "1<=thread<=32" },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const threads = (() => {
      const n = parseInt(c.uploadThread, 10);
      return n >= 1 && n <= 32 ? n : 3;
    })();

    type Body = { form?: Record<string, string>; multipart?: { name: string; data: Uint8Array<ArrayBuffer> } };

    async function request(url: string, method: "GET" | "POST", query: Record<string, string> = {}, body?: Body, extraHeaders: Record<string, string> = {}): Promise<any> {
      const u = new URL(url);
      for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
      const headers: Record<string, string> = { cookie: c.cookie, ...extraHeaders };
      let reqBody: BodyInit | undefined;
      if (body?.form) {
        headers["content-type"] = "application/x-www-form-urlencoded";
        reqBody = new URLSearchParams(body.form).toString();
      } else if (body?.multipart) {
        const fd = new FormData();
        fd.append("file", new Blob([body.multipart.data]), body.multipart.name);
        reqBody = fd;
      }
      const res = await ctx.fetch(u.toString(), { method, headers, body: reqBody });
      const text = await res.text();
      let data: any;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        throw errorFromStatus(res.ok ? 502 : res.status, text.slice(0, 200));
      }
      const errno = Number(data?.errno ?? 0);
      switch (errno) {
        case 0:
          break;
        case 50805:
          throw new DriverError("ALREADY_EXISTS", "you have joined album");
        case 50820:
          throw new DriverError("NOT_FOUND", "no shared albums found");
        case 50100:
          throw new DriverError("UPSTREAM", "illegal title, only supports 50 characters");
        case -6:
          throw new DriverError("UNAUTHORIZED", "errno: -6, cookie invalid or expired");
        default:
          throw new DriverError("UPSTREAM", `errno: ${errno}, refer to https://photo.baidu.com/union/doc`);
      }
      if (!res.ok) throw errorFromStatus(res.status, `HTTP ${res.status}`);
      return data;
    }

    const get = (url: string, query?: Record<string, string>, headers?: Record<string, string>) => request(url, "GET", query, undefined, headers);
    const post = (url: string, query?: Record<string, string>, body?: Body) => request(url, "POST", query, body);

    async function session(): Promise<{ uk: number; bdstoken: string }> {
      const cached = await ctx.state.get<{ uk: number; bdstoken: string }>("session");
      if (cached) return cached;
      const info = await get(USER_API_URL + "/getuinfo");
      const t = await get('https://pan.baidu.com/api/gettemplatevariable?fields=[%22bdstoken%22,%22token%22,%22uk%22]');
      const s = { uk: Number(info?.youa_id ?? 0), bdstoken: String(t?.result?.bdstoken ?? "") };
      await ctx.state.set("session", s, 6 * 3600);
      return s;
    }

    // --- object mapping -------------------------------------------------------

    const albumObj = (a: Album): Obj => ({
      id: a.album_id,
      name: a.title,
      size: 0,
      isDir: true,
      created: sec(a.create_time),
      modified: sec(a.mtime),
      extra: { kind: "album", albumId: a.album_id, tid: a.tid } satisfies Ext,
    });

    const fileObj = (f: BpFile, album?: { album_id: string; tid: number; uk: number }): Obj => {
      const name = fileName(f.path);
      return {
        id: String(f.fsid),
        name,
        size: f.size ?? 0,
        isDir: false,
        created: sec(f.ctime),
        modified: sec(f.mtime),
        mime: mimeFromName(name),
        thumb: f.thumburl?.[0] || undefined,
        extra: album
          ? ({ kind: "albumfile", fsid: f.fsid, albumId: album.album_id, tid: album.tid, uk: album.uk } satisfies Ext)
          : ({ kind: "file", fsid: f.fsid } satisfies Ext),
      };
    };

    const ext = (o: Obj): Ext => {
      const e = o.extra as Ext | undefined;
      if (!e?.kind) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no metadata`);
      return e;
    };

    // --- API helpers ------------------------------------------------------------

    async function paged<T>(url: string, query: Record<string, string>): Promise<T[]> {
      const out: T[] = [];
      let cursor = "";
      for (;;) {
        const r = await get(url, { ...query, cursor });
        out.push(...((r?.list ?? []) as T[]));
        if (r?.has_more !== 1) return out;
        cursor = String(r.cursor ?? "");
      }
    }

    const getAllFile = () => paged<BpFile>(FILE_API_URL_V1 + "/list", { need_thumbnail: "1", need_filter_hidden: "0" });
    const getAllAlbum = () => paged<Album>(ALBUM_API_URL + "/list", { need_amount: "1", limit: "100" });
    const getAllAlbumFile = (albumId: string) =>
      paged<AlbumFile>(ALBUM_API_URL + "/listfile", { album_id: albumId, need_amount: "1", limit: "1000", passwd: "" });

    const getAlbumDetail = async (albumId: string): Promise<Album> => (await get(ALBUM_API_URL + "/detail", { album_id: albumId })) as Album;

    async function addAlbumFile(albumExt: Ext, fsid: number) {
      await get(ALBUM_API_URL + "/addfile", { album_id: String(albumExt.albumId), tid: String(albumExt.tid), list: fsidsFormatNotUk(fsid) });
    }

    /** Save an album file into the user's own library; returns the new root file. */
    async function copyAlbumFile(e: Ext, src: Obj): Promise<BpFile> {
      const r = await post(ALBUM_API_URL + "/copyfile", {}, {
        form: { album_id: String(e.albumId), tid: String(e.tid), uk: String(e.uk), list: fsidsFormatNotUk(e.fsid!) },
      });
      const cf = r?.list?.[0] as { fsid: number; path: string; ctime: number } | undefined;
      if (!cf) throw new DriverError("UPSTREAM", "copyfile returned no file");
      return { fsid: cf.fsid, path: cf.path, ctime: cf.ctime, mtime: cf.ctime, size: src.size };
    }

    async function deleteAlbumFile(e: Ext) {
      await post(ALBUM_API_URL + "/delfile", {}, {
        form: {
          album_id: String(e.albumId),
          tid: String(e.tid),
          list: `[{"fsid":${e.fsid},"uk":${e.uk}}]`,
          del_origin: c.deleteOrigin ? "1" : "0",
        },
      });
    }

    async function linkFile(fsid: number, args: { ip?: string; userAgent?: string }) {
      const headers: Record<string, string> = { "user-agent": args.userAgent || DEFAULT_UA };
      if (isPublicIp(args.ip)) headers["x-forwarded-for"] = args.ip;
      const r = await get(FILE_API_URL_V2 + "/download", { fsid: String(fsid) }, headers);
      if (!r?.dlink) throw new DriverError("UPSTREAM", "no dlink returned");
      return {
        url: String(r.dlink),
        headers: { "user-agent": headers["user-agent"], referer: "https://photo.baidu.com/" },
        expiresAt: Date.now() + 3600 * 1000,
      };
    }

    const driver: Driver = {
      async init() {
        await ctx.state.delete("session");
        await session();
      },

      async root() {
        const albumId = (c.albumId ?? "").split("|")[0].trim();
        if (albumId) return albumObj(await getAlbumDetail(albumId));
        return { id: "", name: "root", size: 0, isDir: true, extra: { kind: "root" } satisfies Ext };
      },

      async list(dir) {
        const e = ext(dir);
        if (e.kind === "album") {
          return (await getAllAlbumFile(e.albumId!)).map((f) => fileObj(f, f));
        }
        if (e.kind !== "root") return [];
        const albums = c.showType !== "root_only_file" ? await getAllAlbum() : [];
        const files = c.showType !== "root_only_album" ? await getAllFile() : [];
        return [...albums.map(albumObj), ...files.map((f) => fileObj(f))];
      },

      async link(file, args) {
        const e = ext(file);
        if (e.kind === "file") return linkFile(e.fsid!, args);
        if (e.kind === "albumfile") {
          // Shared album photos from other users must be saved to the own library first.
          if ((await session()).uk !== e.uk) return linkFile((await copyAlbumFile(e, file)).fsid, args);
          return linkFile(e.fsid!, args);
        }
        throw new DriverError("NOT_SUPPORTED", "not a file");
      },

      async mkdir(parent, name) {
        if (ext(parent).kind !== "root") throw new DriverError("NOT_SUPPORTED", "albums can only be created at the root");
        const code = /join:(\S*)/i.exec(name);
        let albumId: string;
        if (code) {
          const inv = await get(ALBUM_API_URL + "/querypcode", { pcode: code[1], web: "1" });
          const j = await get(ALBUM_API_URL + "/join", { invite_code: String(inv?.pdata?.invite_code ?? "") });
          albumId = j?.album_id;
        } else {
          const r = await post(ALBUM_API_URL + "/create", { title: name, tid: getTid(), source: "0" });
          albumId = r?.album_id;
        }
        return albumObj(await getAlbumDetail(albumId));
      },

      async rename(obj, newName) {
        const e = ext(obj);
        if (e.kind !== "album") throw new DriverError("NOT_SUPPORTED", "only albums can be renamed");
        await post(ALBUM_API_URL + "/settitle", {}, { form: { title: newName, album_id: e.albumId!, tid: String(e.tid) } });
      },

      async copy(obj, dst) {
        const e = ext(obj);
        const d = ext(dst);
        if (e.kind === "file" && d.kind === "album") return void (await addAlbumFile(d, e.fsid!));
        if (e.kind === "albumfile" && (d.kind === "root" || d.kind === "album")) {
          const f = await copyAlbumFile(e, obj);
          if (d.kind === "album") await addAlbumFile(d, f.fsid);
          return;
        }
        throw new DriverError("NOT_SUPPORTED", "copy is only supported between albums and the root");
      },

      async move(obj, dst) {
        const e = ext(obj);
        const d = ext(dst);
        if (e.kind !== "albumfile" || (d.kind !== "root" && d.kind !== "album")) {
          throw new DriverError("NOT_SUPPORTED", "only album photos can be moved");
        }
        await driver.copy!(obj, dst);
        await deleteAlbumFile(e).catch(() => {});
      },

      async remove(obj) {
        const e = ext(obj);
        if (e.kind === "file") return void (await get(FILE_API_URL_V1 + "/delete", { fsid_list: `[${e.fsid}]` }));
        if (e.kind === "albumfile") return deleteAlbumFile(e);
        if (e.kind === "album") {
          await post(ALBUM_API_URL + "/delete", {}, {
            form: { album_id: e.albumId!, tid: String(e.tid), delete_origin_image: c.deleteOrigin ? "1" : "0" },
          });
          return;
        }
        throw new DriverError("NOT_SUPPORTED", "cannot remove this object");
      },

      async put(dir, file) {
        const d = ext(dir);
        if (d.kind !== "root" && d.kind !== "album") throw new DriverError("NOT_SUPPORTED", "upload target must be the root or an album");
        if (file.size === 0) {
          await file.stream.cancel();
          throw new DriverError("NOT_SUPPORTED", "file size cannot be zero");
        }
        const data = await readAll(file.stream, file.size, MAX_PUT_SIZE);
        const size = data.length;
        if (size === 0) throw new DriverError("NOT_SUPPORTED", "file size cannot be zero");

        const count = Math.max(1, Math.ceil(size / BLOCK));
        const blockMd5s: string[] = [];
        for (let i = 0; i < count; i++) blockMd5s.push(await md5Hex(data.subarray(i * BLOCK, Math.min(size, (i + 1) * BLOCK))));
        const contentMd5 = await md5Hex(data);
        const sliceMd5 = await md5Hex(data.subarray(0, Math.min(size, SLICE)));

        const { bdstoken } = await session();
        const params: Record<string, string> = {
          autoinit: "1",
          isdir: "0",
          rtype: "1",
          ctype: "11",
          path: `/${file.name}`,
          size: String(size),
          "slice-md5": sliceMd5,
          "content-md5": contentMd5,
          block_list: JSON.stringify(blockMd5s),
        };
        const pre = await post(FILE_API_URL_V1 + "/precreate", { bdstoken }, { form: params });
        const returnType = Number(pre?.return_type);
        let uploaded: UploadFile | undefined;
        if (returnType === 1 || returnType === 2) {
          if (returnType === 1) {
            const queue = [...((pre.block_list ?? []) as number[])];
            const worker = async () => {
              for (let seq = queue.shift(); seq !== undefined; seq = queue.shift()) {
                const part = data.subarray(seq * BLOCK, Math.min(size, (seq + 1) * BLOCK));
                for (let attempt = 0; ; attempt++) {
                  try {
                    await post(
                      "https://c3.pcs.baidu.com/rest/2.0/pcs/superfile2",
                      { method: "upload", path: params.path, partseq: String(seq), uploadid: String(pre.uploadid), app_id: "16051585" },
                      { multipart: { name: file.name, data: part } },
                    );
                    break;
                  } catch (err) {
                    if (attempt >= 2) throw err;
                    await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
                  }
                }
              }
            };
            await Promise.all(Array.from({ length: Math.min(threads, Math.max(1, queue.length)) }, worker));
          }
          const cr = await post(FILE_API_URL_V1 + "/create", { bdstoken }, { form: { ...params, uploadid: String(pre.uploadid ?? "") } });
          uploaded = cr?.data;
        } else if (returnType === 3) {
          uploaded = pre?.data;
        } else {
          throw new DriverError("UPSTREAM", `unexpected precreate return_type ${pre?.return_type}`);
        }
        if (!uploaded?.fs_id) throw new DriverError("UPSTREAM", "upload returned no file");
        const rootFile: BpFile = { fsid: uploaded.fs_id, path: uploaded.path, size: uploaded.size, ctime: uploaded.ctime, mtime: uploaded.mtime };
        if (d.kind === "album") await addAlbumFile(d, rootFile.fsid);
        return fileObj(rootFile);
      },
    };
    return driver;
  },
});
