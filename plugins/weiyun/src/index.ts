/**
 * 腾讯微云 (weiyun.com) driver. Id-based. Port of OpenList `weiyun` + weiyun-sdk-go.
 *
 * Auth is the browser login cookie (QQ or WeChat). Downloads need a per-file cookie, so they
 * are always proxied. Upload is not offered: the pre-upload call needs the SHA-1 of every
 * 1 MiB block plus the internal SHA-1 state near the end of the file before any byte is
 * sent, which would require reading (buffering) the whole file twice.
 */
import { DriverError, defineDriver, errorFromStatus, mimeFromName, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  rootFolderId: string;
  cookies: string;
  orderBy: "name" | "size" | "updated_at";
  orderDirection: "asc" | "desc";
}

const UA = "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";
const SORT: Record<string, number> = { name: 1, updated_at: 2, size: 3 };

type Json = Record<string, unknown>;

interface WyFile {
  file_id: string;
  filename: string;
  file_size: number | string;
  file_sha?: string;
  file_ctime?: number | string;
  file_mtime?: number | string;
  ext_info?: { thumb_url?: string };
}

interface WyFolder {
  dir_key: string;
  dir_name: string;
  dir_ctime?: number | string;
  dir_mtime?: number | string;
}

interface RespBody {
  rsp_header?: { retcode?: number; retmsg?: string; cmd?: number };
  rsp_body?: { RspMsg_body?: unknown };
}

const ms = (v: number | string | undefined) => (v === undefined || v === "" ? undefined : Number(v) || undefined);

function parseCookies(s: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const part of (s ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    // Drop empty values; later duplicates win (ClearCookie in the SDK).
    if (k && v) m.set(k, v);
    else if (k) m.delete(k);
  }
  return m;
}

const cookieString = (m: Map<string, string>) => [...m].map(([k, v]) => `${k}=${v}`).join(";");

function errFor(code: number, msg: string): DriverError {
  if (code === 1019 || code === 1020 || code === 1026 || code === 1119 || code === 1121) return new DriverError("NOT_FOUND", msg);
  if (code === 1051) return new DriverError("ALREADY_EXISTS", msg);
  if (code === 190050 || code === 190051 || code === 190065 || code === 1118 || code === 1915) return new DriverError("UNAUTHORIZED", msg);
  if (code === 190054 || code === 1905) return new DriverError("RATE_LIMITED", msg);
  return new DriverError("UPSTREAM", msg);
}

export default defineDriver<Config>({
  manifest: {
    name: "weiyun",
    displayName: "腾讯微云",
    version: "1.0.0",
    sdk: 1,
    description: "Tencent WeiYun (weiyun.com) via its web API.",
    openlist: ["WeiYun"],
    capabilities: { mkdir: true, rename: true, move: true, remove: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "rootFolderId", label: "Root folder id", type: "string", help: "dir_key of the root folder; empty = the main directory" },
      {
        key: "cookies",
        label: "Cookies",
        type: "password",
        required: true,
        help: "The full Cookie header of www.weiyun.com after logging in with QQ or WeChat in a browser (QR login cannot run here).",
      },
      { key: "orderBy", label: "Order by", type: "select", default: "name", options: ["name", "size", "updated_at"].map((v) => ({ label: v, value: v })) },
      { key: "orderDirection", label: "Order direction", type: "select", default: "asc", options: ["asc", "desc"].map((v) => ({ label: v, value: v })) },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    let rootObj: Obj | null = null;
    let refreshing: Promise<void> | null = null;

    // Cookie jar: the configured cookie string plus Set-Cookie updates, kept in ctx.state
    // and discarded when the admin changes the configured cookie.
    async function jar(): Promise<Map<string, string>> {
      const s = await ctx.state.get<{ base: string; cookies: string }>("cookies");
      return parseCookies(s && s.base === c.cookies ? s.cookies : c.cookies);
    }

    async function absorb(res: Response) {
      const set = res.headers.getSetCookie();
      if (!set.length) return;
      const m = await jar();
      for (const line of set) {
        const first = line.split(";")[0];
        const i = first.indexOf("=");
        if (i <= 0) continue;
        const k = first.slice(0, i).trim();
        const v = first.slice(i + 1).trim();
        if (v && !/max-age=0|expires=thu, 01 jan 1970/i.test(line)) m.set(k, v);
        else m.delete(k);
      }
      await ctx.state.set("cookies", { base: c.cookies, cookies: cookieString(m) });
    }

    function loginType(m: Map<string, string>): string {
      const wyUf = m.get("wy_uf") ?? "";
      if (wyUf === "2" && m.get("weiyun_wx_openid")) return "weixin_openid";
      if (wyUf === "2" && m.get("weiyun_qq_openid")) return "qq_openid";
      if (wyUf === "1") return "weixin";
      if (wyUf === "0" || wyUf === "") return "qq";
      return "unknown";
    }

    function tokenInfo(m: Map<string, string>): Json {
      switch (loginType(m)) {
        case "weixin":
          return {
            token_type: 1,
            openid: m.get("openid") ?? "",
            open_appid: m.get("wy_appid") ?? "",
            access_token: m.get("access_token") ?? "",
            login_key_type: 192,
            login_key_value: m.get("access_token") ?? "",
          };
        case "qq":
          return { token_type: 0, login_key_type: 27, login_key_value: m.get("p_skey") ?? "", openid: "" };
        case "weixin_openid":
        case "qq_openid":
          return { token_type: 3, login_key_type: 1540 };
        default:
          return {};
      }
    }

    /** GET /disk; a redirect means the login cookie has expired. */
    async function refreshCtoken(): Promise<boolean> {
      const res = await ctx.fetch("https://www.weiyun.com/disk", {
        redirect: "manual",
        headers: { "user-agent": UA, cookie: cookieString(await jar()) },
      });
      await absorb(res);
      await res.body?.cancel();
      return !(res.status >= 300 && res.status < 400);
    }

    async function weixinRefresh() {
      const m = await jar();
      const u = new URL("https://api.weixin.qq.com/sns/oauth2/refresh_token");
      u.searchParams.set("grant_type", "refresh_token");
      u.searchParams.set("appid", m.get("wy_appid") ?? "");
      u.searchParams.set("refresh_token", m.get("refresh_token") ?? "");
      const res = await ctx.fetch(u.toString(), { headers: { "user-agent": UA } });
      const d = (await res.json().catch(() => ({}))) as { errcode?: number; errmsg?: string; openid?: string; access_token?: string; refresh_token?: string };
      if (d.errcode) throw new DriverError("UNAUTHORIZED", `weixin refresh token: ${d.errcode} ${d.errmsg ?? ""}`);
      // SetCookieValue only updates cookies that already exist.
      for (const [k, v] of [["openid", d.openid], ["access_token", d.access_token], ["refresh_token", d.refresh_token]] as const)
        if (m.has(k)) m.set(k, v ?? "");
      const merged = cookieString(parseCookies(cookieString(m)));
      await ctx.saveConfig({ cookies: merged });
      await ctx.state.set("cookies", { base: merged, cookies: merged });
    }

    function relogin(): Promise<void> {
      refreshing ??= (async () => {
        if (await refreshCtoken()) return;
        const t = loginType(await jar());
        if (t === "weixin" || t === "weixin_openid") {
          await weixinRefresh();
          if (await refreshCtoken()) return;
        }
        throw new DriverError("UNAUTHORIZED", "the login cookie is invalid, please login in again");
      })().finally(() => (refreshing = null));
      return refreshing;
    }

    async function call<T = any>(protocol: string, name: string, cmd: number, data: Json, retry = true): Promise<T> {
      const m = await jar();
      const ti = tokenInfo(m);
      let wxOpenid = ti.openid;
      if (wxOpenid === "" || wxOpenid === undefined) wxOpenid = ti.minico_openid;
      const header = {
        seq: Math.floor(Date.now() / 1000),
        cmd,
        wx_openid: wxOpenid ?? null,
        qq_openid: ti.qq_openid ?? null,
        user_flag: ti.token_type ?? null,
        env_id: ti.env_id ?? null,
        type: 1,
        appid: 30013,
        version: 3,
        major_version: 3,
        minor_version: 3,
        fix_version: 3,
      };
      const body = {
        ReqMsg_body: {
          ext_req_head: { token_info: ti, language_info: { language_type: 2052 } },
          [`.weiyun.${name}MsgReq_body`]: data,
        },
      };
      const u = new URL(`https://www.weiyun.com/webapp/json/${protocol}/${name}`);
      u.searchParams.set("g_tk", m.get("wyctoken") ?? "");
      u.searchParams.set("cmd", String(cmd));
      const res = await ctx.fetch(u.toString(), {
        method: "POST",
        headers: { "user-agent": UA, "content-type": "application/json", accept: "application/json", cookie: cookieString(m) },
        body: JSON.stringify({ req_header: JSON.stringify(header), req_body: JSON.stringify(body) }),
      });
      await absorb(res);
      const text = await res.text();
      if (res.status === 403 && retry) {
        await relogin();
        return call<T>(protocol, name, cmd, data, false);
      }
      if (res.status !== 200) throw errorFromStatus(res.status === 403 ? 401 : res.status, `${name}: ${text.slice(0, 200)}`);
      let r: { ret?: number; msg?: string; data?: RespBody };
      try {
        r = JSON.parse(text);
      } catch {
        throw new DriverError("UPSTREAM", `${name}: invalid response`);
      }
      const h = r.data?.rsp_header;
      if (h && h.retcode) throw errFor(h.retcode, `${name}: errcode ${h.retcode}, ${h.retmsg ?? ""}`);
      if (r.ret) throw errFor(r.ret, `${name}: errcode ${r.ret}, ${r.msg ?? ""}`);
      return (r.data?.rsp_body?.RspMsg_body ?? {}) as T;
    }

    const qdiskClient = <T = any>(name: string, cmd: number, data: Json) => call<T>("weiyunQdiskClient", name, cmd, data);

    const id = (o: Obj) => {
      if (!o.id) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };
    /** Parent dir key of `o` (GetPKey). */
    const pkey = (o: Obj) => (o.extra?.pdirKey as string | undefined) ?? "";
    /** Grandparent dir key of `o` (PFolder.GetPKey). */
    const ppkey = (o: Obj) => (o.extra?.ppdirKey as string | undefined) ?? "";

    const folderObj = (f: WyFolder, parent: Obj): Obj => ({
      id: f.dir_key,
      name: f.dir_name,
      size: 0,
      isDir: true,
      modified: ms(f.dir_mtime),
      created: ms(f.dir_ctime),
      extra: { pdirKey: id(parent), ppdirKey: pkey(parent) },
    });

    const fileObj = (f: WyFile, parent: Obj): Obj => ({
      id: f.file_id,
      name: f.filename,
      size: Number(f.file_size) || 0,
      isDir: false,
      modified: ms(f.file_mtime),
      created: ms(f.file_ctime),
      mime: mimeFromName(f.filename),
      thumb: f.ext_info?.thumb_url || undefined,
      hash: f.file_sha ? { sha1: f.file_sha.toLowerCase() } : undefined,
      extra: { pdirKey: id(parent), ppdirKey: pkey(parent) },
    });

    const strip = (o: Record<string, string>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== ""));
    const fileParam = (o: Obj) => strip({ ppdir_key: ppkey(o), pdir_key: pkey(o), file_id: id(o), filename: o.name });
    const folderParam = (o: Obj) => strip({ ppdir_key: ppkey(o), pdir_key: pkey(o), dir_key: id(o), dir_name: o.name });

    const driver: Driver = {
      async init() {
        await relogin();
        let rootId = c.rootFolderId;
        if (!rootId) rootId = (await qdiskClient<{ main_dir_key: string }>("DiskUserInfoGet", 2201, {
          is_get_upload_flow_flag: false,
          is_get_high_speed_flow_info: false,
          is_get_weiyun_flag: false,
          is_get_space_clean_info: false,
          is_get_user_reward_info: false,
        })).main_dir_key;
        const r = await call<{ items?: (WyFolder & { pdir_key: string })[] }>("weiyunFileLibClient", "LibDirPathGet", 26150, { dir_key: rootId });
        const items = r.items ?? [];
        if (!items.length) throw new DriverError("INVALID_CONFIG", "invalid directory ID");
        const f = items[items.length - 1];
        rootObj = {
          id: f.dir_key,
          name: "",
          size: 0,
          isDir: true,
          modified: ms(f.dir_mtime),
          created: ms(f.dir_ctime),
          extra: { pdirKey: f.pdir_key, ppdirKey: "" },
        };
      },

      async root() {
        if (!rootObj) throw new DriverError("INTERNAL", "driver not initialised");
        return rootObj;
      },

      async list(dir) {
        const out: Obj[] = [];
        for (;;) {
          const d = await call<{ dir_list?: WyFolder[]; file_list?: WyFile[]; finish_flag?: boolean }>("weiyunQdisk", "DiskDirList", 2208, {
            dir_key: id(dir),
            start: out.length,
            count: 500,
            sort_field: SORT[c.orderBy] ?? 1,
            reverse_order: c.orderDirection === "desc",
            get_type: 0,
            get_abstract_url: false,
            get_dir_detail_info: false,
          });
          const dirs = d.dir_list ?? [];
          const files = d.file_list ?? [];
          for (const f of dirs) out.push(folderObj(f, dir));
          for (const f of files) out.push(fileObj(f, dir));
          if (d.finish_flag || dirs.length + files.length === 0) return out;
        }
      },

      async link(file) {
        const r = await qdiskClient<{ file_list?: { retcode?: number; retmsg?: string; cookie_name: string; cookie_value: string; download_url: string }[] }>(
          "DiskFileBatchDownload",
          2402,
          { file_list: [strip({ pdir_key: pkey(file), file_id: id(file) })], download_type: 0 },
        );
        const d = r.file_list?.[0];
        if (!d?.download_url) throw errFor(d?.retcode ?? 0, `download: ${d?.retcode ?? ""} ${d?.retmsg ?? "no download url"}`);
        return { url: d.download_url, headers: { cookie: `${d.cookie_name}=${d.cookie_value}` } };
      },

      async mkdir(parent, name) {
        const f = await qdiskClient<WyFolder>("DiskDirCreate", 2614, {
          ppdir_key: pkey(parent),
          pdir_key: id(parent),
          dir_name: name,
          file_exist_option: 2,
          create_type: 1,
        });
        return folderObj({ ...f, dir_name: f.dir_name || name }, parent);
      },

      async rename(obj, newName) {
        if (obj.isDir)
          await qdiskClient("DiskDirAttrModify", 2615, {
            ppdir_key: ppkey(obj),
            pdir_key: pkey(obj),
            dir_key: id(obj),
            src_dir_name: obj.name,
            dst_dir_name: newName,
          });
        else
          await qdiskClient("DiskFileRename", 2605, {
            ppdir_key: ppkey(obj),
            pdir_key: pkey(obj),
            file_id: id(obj),
            src_filename: obj.name,
            filename: newName,
          });
      },

      async move(obj, dst) {
        await qdiskClient("DiskDirFileBatchMove", 2618, {
          src_ppdir_key: ppkey(obj),
          src_pdir_key: pkey(obj),
          ...(obj.isDir ? { dir_list: [folderParam(obj)] } : { file_list: [fileParam(obj)] }),
          dst_ppdir_key: pkey(dst),
          dst_pdir_key: id(dst),
        });
      },

      async remove(obj) {
        await qdiskClient("DiskDirFileBatchDeleteEx", 2509, obj.isDir ? { dir_list: [folderParam(obj)] } : { file_list: [fileParam(obj)] });
      },
    };
    return driver;
  },
});
