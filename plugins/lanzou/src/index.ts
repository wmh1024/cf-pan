/**
 * 蓝奏云 (lanzou.com) driver, ported from OpenList drivers/lanzou.
 *
 * Three modes:
 *  - cookie / account: the web console API (pc.woozooo.com/doupload.php); full read/write.
 *  - url: read-only browsing of a public share link (root folder id = share id).
 * Downloads always go through the share page, which is scraped (no JS evaluation).
 */
import { DriverError, defineDriver, fileBody, mimeFromName, type Driver, type FileStream, type Obj } from "@cf-pan/sdk";
import {
  calcAcwScV2,
  expirationFromUrl,
  getJSFunctionByName,
  htmlJsonToMap,
  mustParseTime,
  parseFnPage,
  removeJSComment,
  removeNotes,
  sizeStrToNumber,
} from "./html";

interface Config {
  type: "account" | "cookie" | "url";
  account: string;
  password: string;
  cookie: string;
  rootFolderId: string;
  sharePassword: string;
  baseUrl: string;
  shareUrl: string;
  userAgent: string;
}

/** OpenList base.UserAgent, used by its non-API clients (login, redirect probe). */
const BASE_UA =
  "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";
const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.39 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.39";

interface ConsoleItem {
  name?: string;
  id?: string;
  name_all?: string;
  size?: string;
  time?: string;
  fol_id?: string;
}

interface ShareItem {
  id: string;
  name_all: string;
  size?: string;
  time?: string;
}

interface UrlResp {
  zt?: number;
  dom?: string;
  url?: string;
  inf?: string | number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class CookieExpired extends DriverError {
  constructor() {
    super("UNAUTHORIZED", "lanzou cookie expired");
  }
}

type Form = Record<string, string>;

interface ReqOpts {
  method?: "GET" | "POST";
  query?: Record<string, string>;
  form?: Form;
  /** Overrides the computed Cookie header (the acw cookie is still appended). */
  cookie?: string;
}

export default defineDriver<Config>({
  manifest: {
    name: "lanzou",
    displayName: "蓝奏云",
    version: "1.0.0",
    sdk: 1,
    description: "Lanzou cloud (蓝奏云): web console with cookie/account, or a public share link.",
    openlist: ["Lanzou"],
    capabilities: { mkdir: true, rename: true, move: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      {
        key: "type",
        label: "Type",
        type: "select",
        default: "cookie",
        options: [
          { label: "account", value: "account" },
          { label: "cookie", value: "cookie" },
          { label: "url", value: "url" },
        ],
        help: "account/cookie: your own drive (read/write). url: browse a share link (read only).",
      },
      { key: "account", label: "Account", type: "string" },
      { key: "password", label: "Password", type: "password" },
      {
        key: "cookie",
        label: "Cookie",
        type: "password",
        help: "about 15 days valid, ignore if shareUrl is used. Copy the Cookie header of pc.woozooo.com after logging in.",
      },
      {
        key: "rootFolderId",
        label: "Root folder id",
        type: "string",
        default: "-1",
        help: "cookie/account: folder id (-1 = root). url: the share id, e.g. `iXXXXXX` from https://xxx.lanzoui.com/iXXXXXX",
      },
      { key: "sharePassword", label: "Share password", type: "password" },
      { key: "baseUrl", label: "Base URL", type: "url", required: true, default: "https://pc.woozooo.com", help: "basic URL for file operation" },
      { key: "shareUrl", label: "Share URL", type: "url", required: true, default: "https://pan.lanzoui.com", help: "used to get the sharing page" },
      { key: "userAgent", label: "User agent", type: "string", required: true, default: DEFAULT_UA },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const ua = () => c.userAgent || DEFAULT_UA;
    const isConsole = () => c.type === "cookie" || c.type === "account";
    let uid = "";
    let vei = "";

    async function cookie(): Promise<string> {
      if (c.type === "account") return (await ctx.state.get<string>("cookie")) ?? "";
      return c.cookie ?? "";
    }

    /** Low-level request with automatic acw_sc__v2 challenge solving (up to 3 tries). */
    async function request(url: string, o: ReqOpts = {}): Promise<string> {
      let vs = "";
      const base = o.cookie ?? (await cookie());
      for (let retry = 0; retry < 3; retry++) {
        let ck: string;
        if (o.cookie === undefined && url.includes("/file/")) ck = (base ? base + "; " : "") + "down_ip=1";
        else ck = base;
        if (vs) ck = (ck ? ck + "; " : "") + "acw_sc__v2=" + vs;
        const headers: Record<string, string> = { referer: "https://pc.woozooo.com", "user-agent": ua() };
        if (ck) headers.cookie = ck;
        const u = new URL(url);
        for (const [k, v] of Object.entries(o.query ?? {})) u.searchParams.set(k, v);
        let body: string | undefined;
        if (o.form) {
          headers["content-type"] = "application/x-www-form-urlencoded";
          body = new URLSearchParams(o.form).toString();
        }
        const res = await ctx.fetch(u.toString(), { method: o.method ?? "GET", headers, body });
        const text = await res.text();
        if (text.includes("acw_sc__v2")) {
          vs = acw(text);
          continue;
        }
        if (!res.ok) throw new DriverError(res.status === 404 ? "NOT_FOUND" : "UPSTREAM", `lanzou: HTTP ${res.status}`);
        return text;
      }
      throw new DriverError("UPSTREAM", "acw_sc__v2 validation error");
    }

    function acw(text: string): string {
      try {
        return calcAcwScV2(text);
      } catch (e) {
        throw new DriverError("UPSTREAM", (e as Error).message);
      }
    }

    function parseJson(text: string): any {
      try {
        return JSON.parse(text);
      } catch {
        throw new DriverError("UPSTREAM", `lanzou: unexpected response ${text.slice(0, 200)}`);
      }
    }

    /** POST expecting a `{ zt, … }` JSON envelope (zt 4 = busy, retried; 9 = login expired). */
    async function rawPost(url: string, o: ReqOpts): Promise<any> {
      let data: any;
      for (let i = 0; i <= 3; i++) {
        data = parseJson(await request(url, { ...o, method: "POST" }));
        if (Number(data?.zt) !== 4 || i === 3) break;
        await sleep(1000);
      }
      switch (Number(data?.zt)) {
        case 1:
        case 2:
        case 4:
          return data;
        case 9:
          throw new CookieExpired();
        default: {
          const info = String(data?.inf || data?.info || "unknown error");
          if (info.includes("不存在")) throw new DriverError("NOT_FOUND", info);
          throw new DriverError("UPSTREAM", info);
        }
      }
    }

    async function post(url: string, o: ReqOpts): Promise<any> {
      try {
        return await rawPost(url, o);
      } catch (e) {
        if (!(e instanceof CookieExpired) || c.type !== "account") throw e;
        await login();
        return rawPost(url, o);
      }
    }

    const doupload = (form: Form) => post(c.baseUrl + "/doupload.php", { query: { uid, vei }, form });

    async function login(): Promise<void> {
      if (!c.account || !c.password) throw new DriverError("INVALID_CONFIG", "account and password are required");
      let vs = "";
      for (let retry = 0; retry < 3; retry++) {
        const headers: Record<string, string> = { "user-agent": BASE_UA, "content-type": "application/x-www-form-urlencoded" };
        if (vs) headers.cookie = "acw_sc__v2=" + vs;
        const res = await ctx.fetch("https://up.woozooo.com/mlogin.php", {
          method: "POST",
          redirect: "manual",
          headers,
          body: new URLSearchParams({
            task: "3",
            uid: c.account,
            pwd: c.password,
            setSessionId: "",
            setSig: "",
            setScene: "",
            setTocen: "",
            formhash: "",
          }).toString(),
        });
        const text = await res.text();
        if (text.includes("acw_sc__v2")) {
          vs = acw(text);
          continue;
        }
        let zt = 0;
        let info = "";
        try {
          const j = JSON.parse(text);
          zt = Number(j.zt);
          info = String(j.info ?? j.inf ?? "");
        } catch {}
        if (zt !== 1) throw new DriverError("UNAUTHORIZED", `lanzou login failed${info ? ": " + info : ""}`);
        const ck = res.headers
          .getSetCookie()
          .map((s) => s.split(";")[0].trim())
          .filter(Boolean)
          .join(";");
        await ctx.state.set("cookie", ck, 14 * 86400);
        return;
      }
      throw new DriverError("UPSTREAM", "acw_sc__v2 validation error");
    }

    async function loadVeiAndUid(): Promise<void> {
      const html = await request("https://pc.woozooo.com/mydisk.php", { query: { item: "files", action: "index" } });
      const m = /uid=([^'"&;]+)/.exec(html);
      if (!m) throw new DriverError("UNAUTHORIZED", "lanzou: uid not found (cookie invalid or expired?)");
      uid = m[1];
      try {
        vei = htmlJsonToMap(removeNotes(html)).vei ?? "";
      } catch {
        throw new DriverError("UPSTREAM", "lanzou: vei not found");
      }
    }

    // ---- console (cookie/account) ----

    const consoleObj = (f: ConsoleItem): Obj => {
      const isDir = !!f.fol_id;
      const name = (isDir ? f.name : f.name_all) ?? "";
      const t = mustParseTime(f.time ?? "");
      return {
        id: isDir ? f.fol_id : f.id,
        name,
        size: isDir ? 0 : sizeStrToNumber(f.size),
        isDir,
        modified: t,
        created: t,
        mime: isDir ? undefined : mimeFromName(name),
      };
    };

    const textArray = <T>(r: any): T[] => (Array.isArray(r?.text) ? r.text : []);

    async function listConsole(folderId: string): Promise<Obj[]> {
      const folders = textArray<ConsoleItem>(await doupload({ task: "47", folder_id: folderId }));
      const files: ConsoleItem[] = [];
      for (let pg = 1; ; pg++) {
        const page = textArray<ConsoleItem>(await doupload({ task: "5", folder_id: folderId, pg: String(pg) }));
        if (!page.length) break;
        files.push(...page);
      }
      return [...folders, ...files].map(consoleObj);
    }

    // ---- share pages ----

    async function getShareHtml(shareId: string): Promise<string> {
      const page = removeNotes(await request(`${c.shareUrl}/${shareId}`));
      if (page.includes("取消分享")) throw new DriverError("NOT_FOUND", "file sharing cancellation");
      if (page.includes("文件不存在")) throw new DriverError("NOT_FOUND", "file does not exist");
      return page;
    }

    const isFileReg = /class="fileinfo"|id="file"|文件描述/;
    const nameFindReg =
      /<title>(.+?) - 蓝奏云<\/title>|id="filenajax">(.+?)<\/div>|var filename = '(.+?)';|<div style="font-size.+?>([^<>].+?)<\/div>|<div class="filethetext".+?>([^<>]+?)<\/div>/;
    const sizeFindReg = /大小\W*([0-9.]+\s*[bkm]+)/i;
    const timeFindReg = /\d+\s*[秒天分小][钟时]?前|[昨前]天|\d{4}-\d{2}-\d{2}/;
    const findFileIDReg = /'\/ajax(?:file|m)\.php\?file=(\d+)'/;

    const wrap = <T>(f: () => T): T => {
      try {
        return f();
      } catch (e) {
        if (e instanceof DriverError) throw e;
        throw new DriverError("UPSTREAM", `lanzou page parse failed: ${(e as Error).message}`);
      }
    };

    interface ShareFile {
      id: string;
      name: string;
      size: string;
      time: string;
      pwd: string;
      url: string;
    }

    /** Resolve a file share page to its metadata and final direct link. */
    async function fileByShare(shareId: string, pwd: string, page?: string): Promise<ShareFile> {
      const data = removeJSComment(removeNotes(page ?? (await getShareHtml(shareId))));
      const file: ShareFile = { id: shareId, name: "", size: "", time: "", pwd: "", url: "" };
      let resp: UrlResp;

      if (data.includes("pwdload") || data.includes("passwddiv")) {
        const fn = wrap(() => getJSFunctionByName(data, "down_p"));
        const param = wrap(() => htmlJsonToMap(fn));
        param.p = pwd;
        const m = findFileIDReg.exec(fn);
        if (!m) throw new DriverError("UPSTREAM", "lanzou: file id not found");
        resp = await post(c.shareUrl + m[0].slice(1, -1), { form: param });
        file.name = String(resp.inf ?? "");
        file.pwd = pwd;
      } else {
        const iframe = /<iframe.*?src="(.+?)"/.exec(data);
        if (!iframe) throw new DriverError("UPSTREAM", "lanzou: file page param not found");
        const next = removeNotes(await request(c.shareUrl + iframe[1]));
        const m = findFileIDReg.exec(next);
        if (m) {
          const param = wrap(() => htmlJsonToMap(next));
          resp = await post(c.shareUrl + m[0].slice(1, -1), { form: param });
        } else {
          const fnp = parseFnPage(next);
          if (!fnp) throw new DriverError("UPSTREAM", "lanzou: file id not found");
          if (!/^https?:\/\//.test(fnp.url)) fnp.url = new URL(fnp.url, c.shareUrl).toString();
          resp = await post(fnp.url, { form: fnp.form });
        }
        const names = nameFindReg.exec(data);
        if (names) file.name = names.slice(1).find((n) => n) ?? "";
      }
      const baseUrl = `${resp.dom}/file`;
      const downloadUrl = `${baseUrl}/${resp.url}`;

      const sizes = sizeFindReg.exec(data);
      if (sizes) file.size = sizes[1];
      file.time = timeFindReg.exec(data)?.[0] ?? "";

      // Follow the redirect manually to obtain the real link.
      let vs = "";
      let res: Response | undefined;
      let body = "";
      for (let i = 0; i < 3; i++) {
        res = await ctx.fetch(downloadUrl, {
          redirect: "manual",
          headers: {
            "accept-language": "zh-CN,zh;q=0.9,en;q=0.8,en-GB;q=0.7,en-US;q=0.6",
            referer: baseUrl,
            "user-agent": BASE_UA,
            cookie: "down_ip=1" + (vs ? "; acw_sc__v2=" + vs : ""),
          },
        });
        if (res.status === 302) {
          await res.body?.cancel();
          break;
        }
        body = await res.text();
        if (body.includes("acw_sc__v2")) {
          vs = acw(body);
          continue;
        }
        break;
      }
      file.url = res?.headers.get("location") ?? "";

      // Second verification page.
      if (res?.status !== 302) {
        const param = wrap(() => htmlJsonToMap(body));
        param.el = "2";
        await sleep(2000);
        let r: any;
        for (let i = 0; i < 3; i++) {
          const text = await request(`${baseUrl}/ajax.php`, {
            method: "POST",
            form: param,
            cookie: "down_ip=1" + (vs ? "; acw_sc__v2=" + vs : ""),
          });
          if (text.includes("acw_sc__v2")) {
            vs = acw(text);
            await sleep(2000);
            continue;
          }
          r = parseJson(text);
          break;
        }
        file.url = String(r?.url ?? "");
      }
      if (!file.url) throw new DriverError("UPSTREAM", "lanzou: no download url");
      return file;
    }

    const shareFileObj = (f: { id: string; name: string; size?: string; time?: string; pwd: string }): Obj => {
      const t = mustParseTime(f.time ?? "");
      return {
        id: f.id,
        name: f.name,
        size: sizeStrToNumber(f.size),
        isDir: false,
        modified: t,
        created: t,
        mime: mimeFromName(f.name),
        extra: { pwd: f.pwd },
      };
    };

    async function folderByShare(pwd: string, page: string): Promise<Obj[]> {
      const form = wrap(() => htmlJsonToMap(page));
      const out: Obj[] = [];
      for (const m of page.matchAll(/(?:folderlink|mbxfolder).+href="\/(.+?)"(?:.+filename")?>(.+?)</gi)) {
        out.push({ id: m[1], name: m[2], size: 0, isDir: true, extra: { pwd: "" } });
      }
      form.pwd = pwd;
      for (let pg = 1; ; pg++) {
        form.pg = String(pg);
        const items = textArray<ShareItem>(await post(c.shareUrl + "/filemoreajax.php", { form }));
        if (!items.length) break;
        for (const f of items) out.push(shareFileObj({ id: f.id, name: f.name_all, size: f.size, time: f.time, pwd }));
        await sleep(1000);
      }
      return out;
    }

    async function listShare(shareId: string, pwd: string): Promise<Obj[]> {
      const page = await getShareHtml(shareId);
      if (!isFileReg.test(page)) return folderByShare(pwd, page);
      const f = await fileByShare(shareId, pwd, page);
      return [shareFileObj(f)];
    }

    function consoleOnly(op: string) {
      if (!isConsole()) throw new DriverError("NOT_SUPPORTED", `${op} is not supported in share-link mode`);
    }

    const id = (o: Obj) => {
      if (!o.id) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };

    /** Stream a multipart/form-data body without buffering the file. */
    async function multipartBody(fields: Form, fileField: string, file: FileStream) {
      const boundary = "----cfpan" + crypto.randomUUID().replace(/-/g, "");
      const enc = new TextEncoder();
      const q = (s: string) => s.replace(/["\r\n]/g, (ch) => encodeURIComponent(ch));
      let head = "";
      for (const [k, v] of Object.entries(fields)) head += `--${boundary}\r\nContent-Disposition: form-data; name="${q(k)}"\r\n\r\n${v}\r\n`;
      head += `--${boundary}\r\nContent-Disposition: form-data; name="${fileField}"; filename="${q(file.name)}"\r\nContent-Type: ${file.mime || "application/octet-stream"}\r\n\r\n`;
      const pre = enc.encode(head);
      const post = enc.encode(`\r\n--${boundary}--\r\n`);
      const { body, size } = await fileBody(file);
      const total = pre.length + size + post.length;
      const fl = new FixedLengthStream(total);
      (async () => {
        const w = fl.writable.getWriter();
        await w.write(pre);
        if (body instanceof ArrayBuffer) await w.write(new Uint8Array(body));
        else {
          const r = body.getReader();
          for (;;) {
            const { done, value } = await r.read();
            if (done) break;
            await w.write(value);
          }
        }
        await w.write(post);
        await w.close();
      })().catch((e) => fl.writable.abort(e).catch(() => {}));
      return { body: fl.readable, contentType: `multipart/form-data; boundary=${boundary}`, length: total };
    }

    const driver: Driver = {
      async init() {
        if (!isConsole()) return;
        if (c.type === "account" && !(await ctx.state.get<string>("cookie"))) await login();
        try {
          await loadVeiAndUid();
        } catch (e) {
          if (c.type !== "account") throw e;
          await login();
          await loadVeiAndUid();
        }
      },

      async root() {
        return { id: c.rootFolderId || (isConsole() ? "-1" : ""), name: "", size: 0, isDir: true };
      },

      async list(dir) {
        if (isConsole()) return listConsole(id(dir));
        return listShare(id(dir), c.sharePassword ?? "");
      },

      async link(file) {
        let shareId: string;
        let pwd: string;
        if (isConsole()) {
          const r = await doupload({ task: "22", file_id: id(file) });
          shareId = String(r?.info?.f_id ?? "");
          pwd = String(r?.info?.pwd ?? "");
          if (!shareId) throw new DriverError("UPSTREAM", "lanzou: share id not found");
        } else {
          shareId = id(file);
          pwd = String(file.extra?.pwd ?? "");
        }
        const f = await fileByShare(shareId, pwd);
        return { url: f.url, headers: { "user-agent": ua() }, expiresAt: expirationFromUrl(f.url) };
      },

      async mkdir(parent, name) {
        consoleOnly("mkdir");
        const r = await doupload({ task: "2", parent_id: id(parent), folder_name: name, folder_description: "" });
        return { id: String(r.text ?? ""), name, size: 0, isDir: true };
      },

      async move(obj, dst) {
        consoleOnly("move");
        if (obj.isDir) throw new DriverError("NOT_SUPPORTED", "lanzou cannot move folders");
        await doupload({ task: "20", folder_id: id(dst), file_id: id(obj) });
      },

      async rename(obj, newName) {
        consoleOnly("rename");
        if (obj.isDir) throw new DriverError("NOT_SUPPORTED", "lanzou cannot rename folders");
        await doupload({ task: "46", file_id: id(obj), file_name: newName, type: "2" });
      },

      async remove(obj) {
        consoleOnly("remove");
        await doupload(obj.isDir ? { task: "3", folder_id: id(obj) } : { task: "6", file_id: id(obj) });
      },

      async put(dir, file) {
        consoleOnly("upload");
        const mp = await multipartBody(
          { task: "1", vie: "2", ve: "2", id: "WU_FILE_0", name: file.name, folder_id_bb_n: id(dir) },
          "upload_file",
          file,
        );
        const ck = await cookie();
        const headers: Record<string, string> = {
          referer: "https://pc.woozooo.com",
          "user-agent": ua(),
          "content-type": mp.contentType,
          "content-length": String(mp.length),
        };
        if (ck) headers.cookie = ck;
        // Single attempt: the stream cannot be replayed.
        const res = await ctx.fetch(c.baseUrl + "/html5up.php", { method: "POST", headers, body: mp.body });
        const text = await res.text();
        if (text.includes("acw_sc__v2")) throw new DriverError("RATE_LIMITED", "lanzou anti-bot challenge during upload, retry later");
        const data = parseJson(text);
        const zt = Number(data?.zt);
        if (zt === 9) throw new CookieExpired();
        if (zt !== 1 && zt !== 2 && zt !== 4) throw new DriverError("UPSTREAM", String(data?.inf || data?.info || "upload failed"));
        const item = textArray<ConsoleItem>(data)[0];
        return item ? consoleObj(item) : undefined;
      },
    };
    return driver;
  },
});
