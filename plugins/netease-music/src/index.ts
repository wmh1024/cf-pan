/**
 * 网易云音乐 cloud disk (云盘) driver. A flat list of the user's uploaded songs; each song
 * `<name>.lrc` can additionally be opened by path to read its lyric.
 */
import { DriverError, defineDriver, errorFromStatus, md5Hex, mimeFromName, notFound, type Driver, type FileStream, type Obj } from "@cf-pan/sdk";
import { linuxapi, weapi } from "./crypto";
import { readTags } from "./tags";

interface Config {
  cookie: string;
  songLimit: number;
}

interface CloudSong {
  addTime: number;
  fileName: string;
  fileSize: number;
  songId: number;
  simpleSong?: { al?: { picUrl?: string } };
}

interface ReqOption {
  crypto?: "weapi" | "linuxapi";
  data?: Record<string, string>;
  cookies?: Record<string, string>;
  headers?: Record<string, string>;
  body?: BodyInit;
}

const UA = "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";
const LINUX_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/60.0.3112.90 Safari/537.36";
const API_RE = /\/\w*api\//g;
const NOS_BUCKET = "jd-musicrep-privatecloud-audio-public";

function getCookie(cookie: string, name: string): string {
  return new RegExp(name + "=([^(;|$)]+)").exec(cookie)?.[1] ?? "";
}

/** Lyric file name for a song, as OpenList derives it (text before the first dot). */
const lrcName = (fileName: string) => fileName.split(".")[0] + ".lrc";

export default defineDriver<Config>({
  manifest: {
    name: "netease-music",
    displayName: "网易云音乐",
    version: "1.0.0",
    sdk: 1,
    description: "NetEase Cloud Music (网易云音乐) personal cloud disk (音乐云盘).",
    openlist: ["NeteaseMusic"],
    capabilities: { remove: true, upload: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      {
        key: "cookie",
        label: "Cookie",
        type: "text",
        secret: true,
        required: true,
        help: "Cookie of a logged-in music.163.com browser session; must contain `MUSIC_U` and `__csrf`.",
      },
      { key: "songLimit", label: "Song limit", type: "number", default: 200, help: "only get 200 songs by default" },
    ],
  },

  create(ctx) {
    const c = ctx.config;

    async function request(url: string, method: "GET" | "POST", opt: ReqOption = {}): Promise<any> {
      const headers: Record<string, string> = { "user-agent": UA, ...opt.headers };
      const cookies = [c.cookie, ...Object.entries(opt.cookies ?? {}).map(([k, v]) => `${k}=${v}`)].filter(Boolean);
      headers.cookie = cookies.join("; ");
      if (url.includes("music.163.com")) headers.referer = "https://music.163.com";

      let data = opt.data ?? {};
      if (opt.crypto === "weapi") {
        data = await weapi(data);
        url = url.replace(API_RE, "/weapi/");
      } else if (opt.crypto === "linuxapi") {
        data = await linuxapi({ url: url.replace(API_RE, "/api/"), method, params: data });
        headers["user-agent"] = LINUX_UA;
        url = "https://music.163.com/api/linux/forward";
      }

      let body: BodyInit | undefined;
      if (method === "POST") {
        if (opt.body !== undefined) body = opt.body;
        else {
          body = new URLSearchParams(data).toString();
          headers["content-type"] = "application/x-www-form-urlencoded";
        }
      }
      const res = await ctx.fetch(url, { method, headers, body });
      const text = await res.text();
      if (!res.ok) throw errorFromStatus(res.status, text.slice(0, 300) || res.statusText);
      let json: any;
      try {
        json = JSON.parse(text);
      } catch {
        throw new DriverError("UPSTREAM", `invalid response: ${text.slice(0, 200)}`);
      }
      if (typeof json?.code === "number" && json.code !== 200) {
        const msg = `${json.code}: ${json.message || json.msg || "request failed"}`;
        if (json.code === 301) throw new DriverError("UNAUTHORIZED", msg);
        if (json.code === 404) throw new DriverError("NOT_FOUND", msg);
        if (json.code === 405) throw new DriverError("RATE_LIMITED", msg);
        throw new DriverError("UPSTREAM", msg);
      }
      return json;
    }

    async function songs(): Promise<CloudSong[]> {
      const r = await request("https://music.163.com/weapi/v1/cloud/get", "POST", {
        crypto: "weapi",
        data: { limit: String(Math.trunc(Number(c.songLimit) || 200)), offset: "0" },
        cookies: { os: "pc" },
      });
      return (r.data ?? []) as CloudSong[];
    }

    const songObj = (f: CloudSong): Obj => ({
      id: String(f.songId),
      name: f.fileName,
      size: f.fileSize,
      isDir: false,
      modified: f.addTime,
      mime: mimeFromName(f.fileName),
      thumb: f.simpleSong?.al?.picUrl || undefined,
    });

    async function lyric(songId: string): Promise<string> {
      const r = await request("https://music.163.com/api/song/lyric?_nmclfl=1", "POST", {
        data: { id: songId, tv: "-1", lv: "-1", rv: "-1", kv: "-1" },
        cookies: { os: "ios" },
      });
      return String(r.lrc?.lyric ?? "");
    }

    async function allocToken(md5: string, filename: string, ext: string, bucket = "") {
      const r = await request("https://music.163.com/weapi/nos/token/alloc", "POST", {
        crypto: "weapi",
        data: { bucket, local: "false", type: "audio", nos_product: "3", filename, md5, ext },
      });
      return { resourceId: String(r.result?.resourceId ?? ""), objectKey: String(r.result?.objectKey ?? ""), token: String(r.result?.token ?? "") };
    }

    const driver: Driver = {
      async init() {
        if (!getCookie(c.cookie, "__csrf") || !getCookie(c.cookie, "MUSIC_U")) {
          throw new DriverError("INVALID_CONFIG", "cookie must contain __csrf and MUSIC_U");
        }
      },

      async root() {
        return { id: "", name: "", size: 0, isDir: true };
      },

      async list() {
        return (await songs()).map(songObj);
      },

      async get(path) {
        const fragments = path.split("/");
        if (fragments.length !== 2 || !fragments[1]) return null;
        const name = fragments[1];
        const list = await songs();
        if (name.endsWith(".lrc")) {
          const song = list.find((f) => lrcName(f.fileName) === name);
          if (!song) return null;
          const text = await lyric(String(song.songId));
          return {
            id: String(song.songId),
            name,
            size: new TextEncoder().encode(text).length,
            isDir: false,
            mime: "text/plain",
            extra: { lyric: text },
          };
        }
        const song = list.find((f) => f.fileName === name);
        return song ? songObj(song) : null;
      },

      async link(file) {
        if (!file.id) throw notFound("song");
        if (typeof file.extra?.lyric === "string") {
          const bytes = new TextEncoder().encode(file.extra.lyric);
          return { body: new Response(bytes).body!, size: bytes.length, contentType: "text/plain; charset=utf-8" };
        }
        const r = await request("https://music.163.com/api/song/enhance/player/url", "POST", {
          crypto: "linuxapi",
          data: { ids: `[${file.id}]`, br: "999000" },
          cookies: { os: "pc" },
        });
        const url = r.data?.[0]?.url as string | undefined;
        if (!url) throw notFound("song url");
        return { url };
      },

      async remove(obj) {
        await request("https://music.163.com/weapi/cloud/del", "POST", {
          crypto: "weapi",
          data: { songIds: `[${obj.id}]` },
        });
      },

      async put(_dir, file: FileStream) {
        // MD5 and tags are needed before the upload can be negotiated, so the file is buffered.
        const buf = new Uint8Array(await new Response(file.stream).arrayBuffer());
        const md5 = await md5Hex(buf);
        const size = String(buf.length);
        const filename = file.name;
        const ext = (file.mime || mimeFromName(file.name)).endsWith("flac") ? "flac" : "mp3";
        const tags = readTags(buf);
        const meta = {
          name: tags?.title || filename,
          artist: tags?.artist || "未知艺术家",
          album: tags?.album || "未知专辑",
        };

        const check = await request("https://interface.music.163.com/api/cloud/upload/check", "POST", {
          crypto: "weapi",
          data: { ext: "", songId: "0", version: "1", bitrate: "999000", length: size, md5 },
          cookies: { os: "pc", appver: "2.9.7" },
        });
        const songId = String(check.songId ?? "");
        const token = await allocToken(md5, filename, ext);

        if (check.needUpload) {
          const upToken = await allocToken(md5, filename, ext, NOS_BUCKET);
          const hosts = await request(`https://wanproxy.127.net/lbs?version=1.0&bucketname=${NOS_BUCKET}`, "GET");
          const host = (hosts.upload as string[] | undefined)?.[0];
          if (!host) throw new DriverError("UPSTREAM", "no NOS upload host");
          const objectKey = upToken.objectKey.replace(/\//g, "%2F");
          await request(`${host}/${NOS_BUCKET}/${objectKey}?offset=0&complete=true&version=1.0`, "POST", {
            body: buf,
            headers: { "x-nos-token": upToken.token, "content-type": "audio/mpeg", "content-md5": md5 },
          });
        }

        const info = await request("https://music.163.com/api/upload/cloud/info/v2", "POST", {
          crypto: "weapi",
          data: {
            md5,
            filename,
            song: meta.name,
            album: meta.album,
            artist: meta.artist,
            songid: songId,
            resourceId: token.resourceId,
            bitrate: "999000",
          },
        });
        await request("https://interface.music.163.com/api/cloud/pub/v2", "POST", {
          crypto: "weapi",
          data: { songid: String(info.songId ?? "") },
        });
      },
    };
    return driver;
  },
});
