/**
 * 中国移动云盘 (139Yun) driver, ported from OpenList drivers/139. Id-based.
 *
 * Types: personal_new (new personal API), personal (legacy personal API), family (家庭云),
 * group (共享群) and share (read-only share links).
 *
 * Uploads:
 * - The "new" upload API (personal_new; family/group unless "old stream upload" is enabled) needs the
 *   whole file's SHA-256 before the upload is created, so `put` buffers the file (capped at 64 MiB).
 * - Multipart uploads use the legacy range-upload API (personal/family/group), which needs no hash.
 *   personal_new has no such API, so it cannot do multipart.
 */
import {
  DriverError,
  chunkStream,
  defineDriver,
  errorFromStatus,
  fileBody,
  fromBase64,
  mimeFromName,
  sha256Hex,
  sizedBody,
  toBase64,
  type Driver,
  type Obj,
} from "@cf-pan/sdk";
import { b64, calSign, cnNow, cnTime, fromUtf8, pathBase, pathJoin, quoteToAscii, randomString, utf8 } from "./crypto";
import { KEY_HEX_1, encryptedRequest, hasCookiePair, mailLogin } from "./login";

type YunType = "personal_new" | "family" | "group" | "personal" | "share";

interface Config {
  authorization: string;
  username: string;
  password: string;
  smsCode: string;
  mailCookies: string;
  rootFolderId: string;
  type: YunType;
  linkId: string;
  cloudId: string;
  userDomainId: string;
  customUploadPartSize: number;
  reportRealSize: boolean;
  useLargeThumbnail: boolean;
  useOldStreamUpload: boolean;
  clientType: "web" | "pc";
}

const MB = 1024 * 1024;
const GB = 1024 * MB;
const MAX_PART = 90 * MB;
const MAX_BUFFER = 64 * MB;
const SHARE_KEY_HEX = toHexStr("PVGDwmcvfs1uV3d1");
const DEFAULT_LINK_TTL = 14 * 60_000;

function toHexStr(s: string): string {
  return Array.from(utf8(s), (x) => x.toString(16).padStart(2, "0")).join("");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Download URL lifetime: honour X-Amz-Date/X-Amz-Expires presign params (minus 1 min), else 14 min. */
function linkExpiresAt(u: string): number {
  try {
    const q = new URL(u).searchParams;
    const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(q.get("X-Amz-Date") ?? "");
    const secs = Number(q.get("X-Amz-Expires"));
    if (m && Number.isInteger(secs) && secs > 0) return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) + secs * 1000 - 60_000;
  } catch {}
  return Date.now() + DEFAULT_LINK_TTL;
}

interface ShareRef {
  LinkID: string;
  Password: string;
  NodeID: string;
}

const SHARES_PREFIX = "shares:";
const encodeShareRef = (r: ShareRef) => [r.LinkID, r.Password, r.NodeID].map(encodeURIComponent).join("|");

function decodeShareRefs(id: string): ShareRef[] | null {
  if (id.startsWith(SHARES_PREFIX)) {
    try {
      const refs = JSON.parse(fromUtf8(fromBase64(id.slice(SHARES_PREFIX.length)))) as ShareRef[];
      return Array.isArray(refs) && refs.length ? refs : null;
    } catch {
      return null;
    }
  }
  const parts = id.split("|");
  if (parts.length < 3) return null;
  try {
    const [LinkID, Password] = parts.slice(0, 2).map(decodeURIComponent);
    const NodeID = decodeURIComponent(parts.slice(2).join("|"));
    return LinkID ? [{ LinkID, Password, NodeID }] : null;
  } catch {
    return null;
  }
}

const encodeShareRefs = (refs: ShareRef[]) =>
  refs.length === 1 ? encodeShareRef(refs[0]) : SHARES_PREFIX + toBase64(utf8(JSON.stringify(refs)), true);

interface PartInfo {
  partNumber: number;
  partSize: number;
  parallelHashCtx: { partOffset: number };
}
interface UploadUrl {
  partNumber: number;
  uploadUrl: string;
}

/** State of a legacy (range) upload, kept in the multipart uploadId. */
interface LegacyUpload {
  url: string;
  task: string;
  size: number;
  partSize: number;
}

export default defineDriver<Config>({
  manifest: {
    name: "139",
    displayName: "中国移动云盘",
    version: "1.0.0",
    sdk: 1,
    description: "China Mobile 139 Cloud (personal, family, group and share links).",
    openlist: ["139Yun"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      {
        key: "authorization",
        label: "Authorization",
        type: "text",
        secret: true,
        help: "Authorization header value from yun.139.com (without the `Basic ` prefix); can be used alone. If empty, username + password is used; mail cookies are optional.",
      },
      { key: "username", label: "Username", type: "string", help: "139 Mail account (phone number). Used with the password when Authorization is empty." },
      { key: "password", label: "Password", type: "password", help: "139 Mail password. Used with the username when Authorization is empty." },
      {
        key: "smsCode",
        label: "SMS code",
        type: "password",
        help: "Fill this only after the mount reports that a 139 Mail SMS verification code was sent, then save again.",
      },
      {
        key: "mailCookies",
        label: "Mail cookies",
        type: "text",
        secret: true,
        help: "Optional cookies from mail.10086.cn. Created/updated automatically by password/SMS login; cookies containing Os_SSo_Sid and RMKEY can also be used alone for fast login.",
      },
      { key: "rootFolderId", label: "Root folder ID", type: "string", help: "Leave empty for the default root of the selected type." },
      {
        key: "type",
        label: "Type",
        type: "select",
        default: "personal_new",
        options: ["personal_new", "family", "group", "personal", "share"].map((v) => ({ label: v, value: v })),
      },
      { key: "linkId", label: "Link ID", type: "text", help: "Share mode: multiple shares separated by commas or new lines. Use link_id#password for password-protected shares." },
      { key: "cloudId", label: "Cloud ID", type: "string", help: "Family / group cloud id." },
      { key: "userDomainId", label: "User domain ID", type: "string", help: "ud_id in Cookie (needed for family/group copy; filled automatically by password login)." },
      { key: "customUploadPartSize", label: "Upload part size", type: "number", default: 0, help: "Bytes, 0 for auto" },
      { key: "reportRealSize", label: "Report real size", type: "boolean", default: true, help: "Report the real file size during (legacy) upload" },
      { key: "useLargeThumbnail", label: "Use large thumbnail", type: "boolean", default: false, help: "Use large thumbnails for images" },
      {
        key: "useOldStreamUpload",
        label: "Use old stream upload",
        type: "boolean",
        default: false,
        help: "Family/group: use the legacy stream upload (no rapid upload, no buffering).",
      },
      {
        key: "clientType",
        label: "Client type",
        type: "select",
        default: "web",
        options: [
          { label: "web", value: "web" },
          { label: "pc", value: "pc" },
        ],
        help: "Client type reported to the personal cloud API. web (9) allows files up to 50 GB; pc (13) up to 500 GB.",
      },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const T: YunType = c.type || "personal_new";
    const isFamily = T === "family";
    const isGroup = T === "group";
    const isShare = T === "share";
    const hosts = { personal: "", group: "", family: "" };
    let providerRoot = "";
    let rootId = "";
    let lastAuthCheck = 0;

    const auth = () => (c.authorization || "").trim();
    const account = (): string => {
      try {
        return fromUtf8(fromBase64(auth())).split(":")[1] ?? "";
      } catch {
        return "";
      }
    };
    const accountInfo = () => ({ account: account(), accountType: 1 });
    const login = () => mailLogin(ctx);

    // ------------------------------------------------------------------ auth

    async function loginAfterFailure(cause: string): Promise<void> {
      try {
        await login().loginWithPassword();
      } catch (e) {
        throw new DriverError("UNAUTHORIZED", `${cause}; password login failed: ${DriverError.from(e).detail}`);
      }
    }

    /** Port of refreshToken(): refresh via authTokenRefresh.do when < 15 days remain; password login on failure. */
    async function refreshToken(): Promise<void> {
      lastAuthCheck = Date.now();
      let decoded: string;
      try {
        decoded = fromUtf8(fromBase64(auth()));
      } catch {
        return loginAfterFailure("authorization decode failed");
      }
      const splits = decoded.split(":");
      if (splits.length < 3) return loginAfterFailure("authorization is invalid, splits < 3");
      const strs = splits[2].split("|");
      if (strs.length < 4) return loginAfterFailure("authorization is invalid, strs < 4");
      if (!/^-?\d+$/.test(strs[3])) return loginAfterFailure("authorization expiration is invalid");
      const left = Number(strs[3]) - Date.now();
      if (left > 15 * 24 * 3600_000) return;
      if (left < 0) return loginAfterFailure("authorization has expired");
      const res = await ctx.fetch("https://aas.caiyun.feixin.10086.cn:443/tellin/authTokenRefresh.do", {
        method: "POST",
        headers: { "content-type": "text/plain; charset=utf-8" },
        body: `<root><token>${splits[2]}</token><account>${splits[1]}</account><clienttype>656</clienttype></root>`,
      });
      const xml = await res.text();
      const tag = (t: string) => new RegExp(`<${t}>([\\s\\S]*?)</${t}>`).exec(xml)?.[1] ?? "";
      if (!res.ok || tag("return") !== "0") return loginAfterFailure(`token refresh failed, desc: ${tag("desc")}`);
      await ctx.saveConfig({ authorization: b64(`${splits[0]}:${splits[1]}:${tag("token")}`) });
    }

    /** The OpenList cron refreshes every 12h; here the check runs lazily before API calls. */
    async function ensureAuth() {
      if (auth() && Date.now() - lastAuthCheck > 12 * 3600_000) await refreshToken();
    }

    async function validateAndInitCredentials() {
      const a = auth();
      if (a) {
        if (a.toLowerCase().startsWith("basic ")) throw new DriverError("INVALID_CONFIG", "authorization should not include the Basic prefix");
        return;
      }
      const cookies = (c.mailCookies || "").trim();
      if (cookies && !hasCookiePair(cookies)) throw new DriverError("INVALID_CONFIG", "mail cookies format is invalid");
      const hasUser = !!(c.username || "").trim();
      const hasPass = !!(c.password || "").trim();
      if (hasUser !== hasPass) throw new DriverError("INVALID_CONFIG", "username and password must be provided together");
      if (!hasUser && !cookies) throw new DriverError("INVALID_CONFIG", "authorization is empty and credentials are not provided");
      const l = login();
      if (cookies && (await l.tryFastLogin())) return;
      if (!hasUser) throw new DriverError("UNAUTHORIZED", "fast login with cookies failed, and cannot fall back to password login (missing username/password)");
      await l.loginWithPassword();
    }

    // ------------------------------------------------------------------ requests

    const baseHeaders = async (body: string) => {
      const rand = randomString(16);
      const ts = cnNow();
      const sign = await calSign(body, ts, rand);
      return { rand, ts, sign };
    };

    function checkBase(res: Response, text: string, url: string, okIfResultCode0 = false): any {
      if (!res.ok) throw errorFromStatus(res.status, text.slice(0, 300));
      let j: any;
      try {
        j = JSON.parse(text);
      } catch {
        throw new DriverError("UPSTREAM", `invalid response from ${new URL(url).pathname}: ${text.slice(0, 200)}`);
      }
      if (!j?.success) {
        if (okIfResultCode0 && j?.result?.resultCode === "0") return j;
        throw new DriverError("UPSTREAM", `${new URL(url).pathname}: ${j?.message || j?.code || "request failed"}`);
      }
      return j;
    }

    /** request(): yun.139.com orchestration style API. */
    async function request<T = any>(url: string, data: unknown, okIfResultCode0 = false): Promise<T> {
      await ensureAuth();
      const body = JSON.stringify(data);
      const { rand, ts, sign } = await baseHeaders(body);
      const res = await ctx.fetch(url, {
        method: "POST",
        headers: {
          Accept: "application/json, text/plain, */*",
          "Content-Type": "application/json",
          "CMS-DEVICE": "default",
          Authorization: "Basic " + auth(),
          "mcloud-channel": "1000101",
          "mcloud-client": "10701",
          "mcloud-sign": `${ts},${rand},${sign}`,
          "mcloud-version": "7.14.0",
          Origin: "https://yun.139.com",
          Referer: "https://yun.139.com/w/",
          "x-DeviceInfo": "||9|7.14.0|chrome|120.0.0.0|||windows 10||zh-CN|||",
          "x-huawei-channelSrc": "10000034",
          "x-inner-ntwk": "2",
          "x-m4c-caller": "PC",
          "x-m4c-src": "10002",
          "x-SvcType": isFamily ? "2" : "1",
          "Inner-Hcy-Router-Https": "1",
        },
        body,
      });
      return checkBase(res, await res.text(), url, okIfResultCode0);
    }

    const post = <T = any>(pathname: string, data: unknown) => request<T>("https://yun.139.com" + pathname, data);
    const isboPost = <T = any>(pathname: string, data: unknown) => request<T>("https://group.yun.139.com/hcy/mutual/adapter" + pathname, data, true);

    /** newRequest(): personal/dynamic file API on the routed hosts. */
    async function newRequest<T = any>(url: string, data: unknown): Promise<T> {
      await ensureAuth();
      const body = JSON.stringify(data);
      const { rand, ts, sign } = await baseHeaders(body);
      const res = await ctx.fetch(url, {
        method: "POST",
        headers: {
          Accept: "application/json, text/plain, */*",
          "Content-Type": "application/json",
          Authorization: "Basic " + auth(),
          Caller: "web",
          "Cms-Device": "default",
          "Mcloud-Channel": "1000101",
          "Mcloud-Client": "10701",
          "Mcloud-Route": "001",
          "Mcloud-Sign": `${ts},${rand},${sign}`,
          "Mcloud-Version": "7.14.0",
          "x-DeviceInfo": "||9|7.14.0|chrome|120.0.0.0|||windows 10||zh-CN|||",
          "x-huawei-channelSrc": "10000034",
          "x-inner-ntwk": "2",
          "x-m4c-caller": "PC",
          "x-m4c-src": "10002",
          "x-SvcType": isFamily ? "2" : "1",
          "X-Yun-Api-Version": "v1",
          "X-Yun-App-Channel": "10000034",
          "X-Yun-Channel-Source": "10000034",
          "X-Yun-Client-Info": `||${c.clientType === "pc" ? "13" : "9"}|7.14.0|chrome|120.0.0.0|||windows 10||zh-CN|||dW5kZWZpbmVk||`,
          "X-Yun-Module-Type": "100",
          "X-Yun-Svc-Type": "1",
        },
        body,
      });
      return checkBase(res, await res.text(), url);
    }

    const personalPost = <T = any>(pathname: string, data: unknown) => newRequest<T>(hosts.personal + pathname, data);
    const newPost = <T = any>(pathname: string, data: unknown) => newRequest<T>((isFamily || isGroup ? hosts.group : hosts.personal) + pathname, data);

    async function andAlbumRequest(pathname: string, body: unknown): Promise<any> {
      await ensureAuth();
      const text = await encryptedRequest(
        ctx.fetch,
        hosts.family + "/andAlbum/openApi" + pathname,
        body,
        {
          authorization: "Basic " + auth(),
          "x-svctype": "2",
          "hcy-cool-flag": "1",
          "api-version": "v2",
          "x-huawei-channelsrc": "10246600",
          "x-sdk-channelsrc": "",
          "x-mm-source": "0",
          "x-deviceinfo": "1|127.0.0.1|1|12.3.2|Xiaomi|23116PN5BC||02-00-00-00-00-00|android 15|1440x3200|android|zh||||032|0|",
          "content-type": "application/json; charset=utf-8",
          "user-agent": "okhttp/4.11.0",
        },
        KEY_HEX_1,
      );
      let j: any;
      try {
        j = JSON.parse(text);
      } catch {
        throw new DriverError("UPSTREAM", `andAlbum ${pathname}: invalid response`);
      }
      const rc = j?.result?.resultCode;
      if (rc !== undefined && rc !== "0") throw new DriverError("UPSTREAM", `andAlbum ${pathname} failed: ${j?.result?.resultDesc ?? rc}`);
      return j;
    }

    async function sharePost(pathname: string, data: unknown): Promise<any> {
      const a = auth();
      const headers: Record<string, string> = {
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0",
        Accept: "application/json, text/plain, */*",
        "Content-Type": "application/json;charset=UTF-8",
        "X-Deviceinfo": "||9|12.27.0|firefox|140.0|||linux unknown|1920X526|zh-CN|||",
        "hcy-cool-flag": "1",
        "CMS-DEVICE": "default",
        "x-m4c-caller": "PC",
        "X-Yun-Api-Version": "v1",
        Origin: "https://yun.139.com",
        Referer: "https://yun.139.com/",
      };
      if (a) headers.Authorization = a.toLowerCase().startsWith("basic ") ? a : "Basic " + a;
      const text = await encryptedRequest(ctx.fetch, "https://share-kd-njs.yun.139.com/yun-share" + pathname, data, headers, SHARE_KEY_HEX);
      let j: any;
      try {
        j = JSON.parse(text);
      } catch {
        throw new DriverError("UPSTREAM", `share ${pathname}: invalid response`);
      }
      if (j?.success === false) throw new DriverError("UPSTREAM", `share: ${j.message || j.code || "request failed"}`);
      return j;
    }

    // ------------------------------------------------------------------ objects

    const apiPath = (o: Obj) => (o.extra?.apiPath as string | undefined) ?? "";
    const id = (o: Obj) => {
      if (o.id === undefined) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };
    /** OpenList dirPath(): API path of a directory (family root → "root:/<id>"). */
    const dirPath = (o: Obj) => {
      const p = apiPath(o);
      if (!p) return isFamily ? "root:/" + id(o) : id(o);
      return pathJoin(p, id(o));
    };

    const folder = (fid: string, name: string, modified?: number, created?: number, path?: string): Obj => ({
      id: fid,
      name,
      size: 0,
      isDir: true,
      modified,
      created,
      extra: path !== undefined ? { apiPath: path } : undefined,
    });
    const file = (fid: string, name: string, size: number, o: { modified?: number; created?: number; thumb?: string; md5?: string; path?: string }): Obj => ({
      id: fid,
      name,
      size,
      isDir: false,
      modified: o.modified,
      created: o.created,
      mime: mimeFromName(name),
      thumb: o.thumb || undefined,
      hash: o.md5 ? { md5: o.md5.toLowerCase() } : undefined,
      extra: o.path !== undefined ? { apiPath: o.path } : undefined,
    });
    const iso = (t?: string) => {
      const v = t ? Date.parse(t) : NaN;
      return Number.isNaN(v) ? undefined : v;
    };

    async function personalNewList(fileId: string): Promise<Obj[]> {
      const out: Obj[] = [];
      let cursor = "";
      do {
        const r = await personalPost("/file/list", {
          imageThumbnailStyleList: ["Small", "Large"],
          orderBy: "updated_at",
          orderDirection: "DESC",
          pageInfo: { pageCursor: cursor, pageSize: 100 },
          parentFileId: fileId,
        });
        cursor = r.data?.nextPageCursor ?? "";
        for (const it of (r.data?.items ?? []) as any[]) {
          if (it.type === "folder") {
            out.push(folder(it.fileId, it.name, iso(it.updatedAt), iso(it.createdAt)));
            continue;
          }
          const thumbs = (it.thumbnailUrls ?? []) as { style: string; url: string }[];
          let thumb = c.useLargeThumbnail ? (thumbs.find((t) => t.style?.includes("Large"))?.url ?? "") : "";
          if (!thumb && thumbs.length) thumb = thumbs[thumbs.length - 1].url;
          out.push(file(it.fileId, it.name, Number(it.size ?? 0), { modified: iso(it.updatedAt), created: iso(it.createdAt), thumb }));
        }
      } while (cursor);
      return out;
    }

    async function personalList(catalogID: string): Promise<Obj[]> {
      const out: Obj[] = [];
      const limit = 100;
      for (let start = 0; ; start += limit) {
        const r = await post("/orchestration/personalCloud/catalog/v1.0/getDisk", {
          catalogID,
          sortDirection: 1,
          startNumber: start + 1,
          endNumber: start + limit,
          filterType: 0,
          catalogSortType: 0,
          contentSortType: 0,
          commonAccountInfo: accountInfo(),
        });
        const g = r.data?.getDiskResult ?? {};
        for (const ca of g.catalogList ?? []) out.push(folder(ca.catalogID, ca.catalogName, cnTime(ca.updateTime), cnTime(ca.createTime)));
        for (const co of g.contentList ?? [])
          out.push(file(co.contentID, co.contentName, Number(co.contentSize ?? 0), { modified: cnTime(co.updateTime), thumb: co.thumbnailURL, md5: co.digest }));
        if (start + limit >= Number(g.nodeCount ?? 0)) break;
      }
      return out;
    }

    const newJson = (data: Record<string, unknown>) => ({
      ...data,
      catalogType: 3,
      cloudID: c.cloudId,
      cloudType: 1,
      commonAccountInfo: accountInfo(),
    });

    async function familyList(catalogID: string): Promise<Obj[]> {
      const out: Obj[] = [];
      for (let pageNum = 1; ; pageNum++) {
        const r = await post(
          "/orchestration/familyCloud-rebuild/content/v1.2/queryContentList",
          newJson({
            // The family root is queried with an empty catalogID.
            catalogID: catalogID === providerRoot ? "" : catalogID,
            contentSortType: 0,
            pageInfo: { pageNum, pageSize: 100 },
            sortDirection: 1,
          }),
        );
        const d = r.data ?? {};
        const path: string = d.path ?? "";
        const cats = (d.cloudCatalogList ?? []) as any[];
        const cons = (d.cloudContentList ?? []) as any[];
        for (const ca of cats) out.push(folder(ca.catalogID, ca.catalogName, cnTime(ca.lastUpdateTime), cnTime(ca.createTime), path));
        for (const co of cons)
          out.push(
            file(co.contentID, co.contentName, Number(co.contentSize ?? 0), {
              modified: cnTime(co.lastUpdateTime),
              created: cnTime(co.createTime),
              thumb: co.thumbnailURL,
              path,
            }),
          );
        if (!Number(d.totalCount ?? 0) || (!cats.length && !cons.length)) break;
      }
      return out;
    }

    async function groupList(catalogID: string): Promise<Obj[]> {
      const out: Obj[] = [];
      for (let pageNum = 1; ; pageNum += 100) {
        const r = await post(
          "/orchestration/group-rebuild/content/v1.0/queryGroupContentList",
          newJson({
            groupID: c.cloudId,
            catalogID: pathBase(catalogID),
            contentSortType: 0,
            sortDirection: 1,
            startNumber: pageNum,
            endNumber: pageNum + 99,
            path: pathJoin(rootId, catalogID),
          }),
        );
        const g = r.data?.getGroupContentResult ?? {};
        const parent: string = g.parentCatalogID ?? "";
        for (const ca of g.catalogList ?? []) out.push(folder(ca.catalogID, ca.catalogName, cnTime(ca.updateTime), cnTime(ca.createTime), ca.path ?? ""));
        for (const co of g.contentList ?? [])
          out.push(
            file(co.contentID, co.contentName, Number(co.contentSize ?? 0), {
              modified: cnTime(co.updateTime),
              created: cnTime(co.createTime),
              thumb: co.thumbnailURL,
              path: parent,
            }),
          );
        if (pageNum + 99 > Number(g.nodeCount ?? 0)) break;
      }
      return out;
    }

    // ---- share

    function shareEntries(): { LinkID: string; Password: string }[] {
      return (c.linkId || "")
        .split(/[\n\r,;]/)
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => {
          const i = p.indexOf("#");
          return i >= 0 ? { LinkID: p.slice(0, i).trim(), Password: p.slice(i + 1).trim() } : { LinkID: p, Password: "" };
        })
        .filter((e) => e.LinkID);
    }
    const shareRootRefs = (): ShareRef[] => shareEntries().map((e) => ({ ...e, NodeID: "root" }));

    async function shareListRef(ref: ShareRef, pCaID: string): Promise<Obj[]> {
      const node = ref.NodeID || "root";
      const r = await sharePost("/richlifeApp/devapp/IOutLink/getOutLinkInfoV6", {
        getOutLinkInfoReq: { account: account(), linkID: ref.LinkID, passwd: ref.Password, pCaID: pCaID || node },
      });
      const out: Obj[] = [];
      for (const ca of r.data?.caLst ?? [])
        out.push(folder(encodeShareRef({ LinkID: ref.LinkID, Password: ref.Password, NodeID: ca.caId }), ca.caName, cnTime(ca.udTime)));
      for (const co of r.data?.coLst ?? [])
        out.push(file(encodeShareRef({ LinkID: ref.LinkID, Password: ref.Password, NodeID: co.coId }), co.coName, Number(co.coSize ?? 0), { modified: cnTime(co.udTime) }));
      return out;
    }

    /** Lists several shares and merges same-named folders into one multi-ref folder. */
    async function shareMerged(refs: ShareRef[]): Promise<Obj[]> {
      const files: Obj[] = [];
      const idx = new Map<string, number>();
      let firstErr: unknown;
      for (const ref of refs) {
        let items: Obj[];
        try {
          items = await shareListRef(ref, ref.NodeID);
        } catch (e) {
          firstErr ??= e;
          continue;
        }
        for (const it of items) {
          const i = idx.get(it.name);
          if (i === undefined) {
            idx.set(it.name, files.length);
            files.push(it);
            continue;
          }
          if (!files[i].isDir || !it.isDir) continue;
          const a = decodeShareRefs(id(files[i]));
          const b = decodeShareRefs(id(it));
          if (!a || !b) continue;
          files[i] = folder(encodeShareRefs([...a, ...b]), it.name, it.modified);
        }
      }
      if (!files.length && firstErr) throw firstErr;
      return files;
    }

    async function shareLink(ref: ShareRef, coID: string): Promise<string> {
      const info = await sharePost("/richlifeApp/devapp/IOutLink/getContentInfoFromOutLink", {
        getContentInfoFromOutLinkReq: { contentId: coID, linkID: ref.LinkID, passwd: ref.Password, account: account() },
      });
      const present: string = info.data?.contentInfo?.presentURL ?? "";
      if (!account()) {
        if (present) return present;
        throw new DriverError("UNAUTHORIZED", "139 share download requires account authentication");
      }
      const dl = await sharePost("/richlifeApp/devapp/IOutLink/dlFromOutLinkV3", {
        dlFromOutLinkReqV3: { account: account(), linkID: ref.LinkID, passwd: ref.Password, coIDLst: { item: [coID] } },
      });
      const u = dl.data?.extInfo?.cdnDownloadUrl || dl.data?.redrUrl || dl.data?.downloadURL;
      if (!u) throw new DriverError("UPSTREAM", "failed to get share link");
      return u;
    }

    // ------------------------------------------------------------------ write helpers

    async function listDir(dir: Obj): Promise<Obj[]> {
      switch (T) {
        case "personal_new":
          return personalNewList(id(dir));
        case "personal":
          return personalList(id(dir));
        case "family":
          return familyList(id(dir));
        case "group":
          return groupList(id(dir));
        case "share": {
          const did = id(dir);
          if (did === "root") return shareMerged(shareRootRefs());
          const refs = decodeShareRefs(did);
          if (refs) return shareMerged(refs);
          return shareListRef({ LinkID: c.linkId, Password: "", NodeID: did }, did);
        }
      }
    }

    function noShare(op: string) {
      if (isShare) throw new DriverError("NOT_SUPPORTED", `${op} is not supported for share links`);
    }

    async function rename(obj: Obj, newName: string): Promise<void> {
      noShare("rename");
      const oid = id(obj);
      switch (T) {
        case "personal_new":
          await personalPost("/file/update", { fileId: oid, name: newName, description: "" });
          return;
        case "personal":
          if (obj.isDir)
            await post("/orchestration/personalCloud/catalog/v1.0/updateCatalogInfo", { catalogID: oid, catalogName: newName, commonAccountInfo: accountInfo() });
          else await post("/orchestration/personalCloud/content/v1.0/updateContentInfo", { contentID: oid, contentName: newName, commonAccountInfo: accountInfo() });
          return;
        case "group":
          if (obj.isDir)
            await post("/orchestration/group-rebuild/catalog/v1.0/modifyGroupCatalog", {
              groupID: c.cloudId,
              modifyCatalogID: oid,
              modifyCatalogName: newName,
              path: apiPath(obj),
              commonAccountInfo: accountInfo(),
            });
          else
            await post("/orchestration/group-rebuild/content/v1.0/modifyGroupContent", {
              groupID: c.cloudId,
              contentID: oid,
              contentName: newName,
              path: apiPath(obj),
              commonAccountInfo: accountInfo(),
            });
          return;
        case "family":
          if (obj.isDir)
            await andAlbumRequest("/modifyCloudDocV2", {
              catalogType: 3,
              cloudID: c.cloudId,
              commonAccountInfo: { account: account(), accountType: "1" },
              docLibName: newName,
              docLibraryID: oid,
              path: dirPath(obj),
            });
          else
            await post("/orchestration/familyCloud-rebuild/photoContent/v1.0/modifyContentInfo", {
              contentID: oid,
              contentName: newName,
              commonAccountInfo: accountInfo(),
              path: apiPath(obj),
            });
          return;
      }
    }

    async function remove(obj: Obj): Promise<void> {
      noShare("remove");
      const oid = id(obj);
      switch (T) {
        case "personal_new":
          await personalPost("/recyclebin/batchTrash", { fileIds: [oid] });
          return;
        case "group":
          await post("/orchestration/group-rebuild/task/v1.0/createBatchOprTask", {
            taskType: 2,
            srcGroupID: c.cloudId,
            // Group deletes must use full paths.
            contentList: obj.isDir ? [] : [pathJoin(apiPath(obj), oid)],
            catalogList: obj.isDir ? [apiPath(obj)] : [],
            commonAccountInfo: accountInfo(),
          });
          return;
        case "personal":
        case "family": {
          const catalogs = obj.isDir ? [oid] : [];
          const contents = obj.isDir ? [] : [oid];
          if (isFamily)
            await post("/orchestration/familyCloud-rebuild/batchOprTask/v1.0/createBatchOprTask", {
              catalogList: catalogs,
              contentList: contents,
              commonAccountInfo: accountInfo(),
              sourceCloudID: c.cloudId,
              sourceCatalogType: 1002,
              taskType: 2,
              path: apiPath(obj),
            });
          else
            await post("/orchestration/personalCloud/batchOprTask/v1.0/createBatchOprTask", {
              createBatchOprTaskReq: {
                taskType: 2,
                actionType: 201,
                taskInfo: { newCatalogID: "", contentInfoList: contents, catalogInfoList: catalogs },
                commonAccountInfo: accountInfo(),
              },
            });
          return;
        }
      }
    }

    /** Rename an existing same-named file out of the way, then delete it (OpenList conflict handling). */
    async function removeSameName(files: Obj[], name: string) {
      const old = files.find((f) => f.name === name);
      if (!old) return;
      await rename(old, name + randomString(4));
      await remove(old);
    }

    // ---- uploads

    function partSizeFor(size: number): number {
      if (c.customUploadPartSize > 0) return c.customUploadPartSize;
      // The cloud limits the number of parts.
      return size / GB > 30 ? 512 * MB : 100 * MB;
    }

    const usesNewUpload = () => T === "personal_new" || ((isGroup || isFamily) && !c.useOldStreamUpload);

    async function putPart(url: string, body: Uint8Array<ArrayBuffer>): Promise<"ok" | "expired"> {
      const res = await ctx.fetch(url, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream", Origin: "https://yun.139.com", Referer: "https://yun.139.com/" },
        body,
      });
      const raw = await res.text();
      if (res.status === 200) return "ok";
      if (res.status === 403) {
        const code = /<Code>([^<]*)<\/Code>/.exec(raw)?.[1];
        const msg = /<Message>([^<]*)<\/Message>/.exec(raw)?.[1];
        if (code === "RequestExpired" || (code === "AccessDenied" && msg === "Request has expired")) return "expired";
      }
      throw new DriverError("UPSTREAM", `part upload failed: HTTP ${res.status} ${raw.slice(0, 200)}`);
    }

    /** New upload API: create (with full SHA-256) → PUT parts → complete. Buffers the file. */
    async function putNew(dir: Obj, f: { name: string; size: number; stream: ReadableStream<Uint8Array> }): Promise<void> {
      // Buffering is bounded to stay well inside the 128 MB isolate memory limit.
      if (f.size > MAX_BUFFER) throw new DriverError("NOT_SUPPORTED", `this upload API needs the whole file in memory; files over ${MAX_BUFFER / MB} MiB are not supported`);
      const buf = new Uint8Array(await new Response(f.stream).arrayBuffer());
      const size = buf.byteLength;
      if (size > MAX_BUFFER) throw new DriverError("NOT_SUPPORTED", `files over ${MAX_BUFFER / MB} MiB are not supported by this upload API`);
      const hash = await sha256Hex(buf);
      const partSize = partSizeFor(size);
      const count = size > partSize ? Math.ceil(size / partSize) : 1;
      const parts: PartInfo[] = Array.from({ length: count }, (_, i) => ({
        partNumber: i + 1,
        partSize: Math.min(size - i * partSize, partSize),
        parallelHashCtx: { partOffset: i * partSize },
      }));
      const first = parts.slice(0, 100);
      const grouped = isGroup || isFamily;
      const prefix = grouped ? "/dynamic/file" : "/file";
      const data: Record<string, unknown> = {
        contentHash: hash,
        contentHashAlgorithm: "SHA256",
        contentType: "application/octet-stream",
        parallelUpload: false,
        partInfos: first,
        size,
        parentFileId: id(dir),
        name: f.name,
        type: "file",
        fileRenameMode: "auto_rename",
      };
      if (grouped) {
        if (!c.cloudId) throw new DriverError("INVALID_CONFIG", "cloud id is required for group/family upload");
        Object.assign(data, { groupId: c.cloudId, groupType: isGroup ? 2 : 1, catalogType: 3, seqNo: randomString(32) });
      }
      const resp = await newPost(`${prefix}/create`, data);
      const d = resp.data ?? {};
      // Same name and same content: nothing to do.
      if (d.exist) return;

      if (d.partInfos) {
        const fetchUrls = async (batch: PartInfo[]): Promise<UploadUrl[]> => {
          const r = await newPost(`${prefix}/getUploadUrl`, {
            fileId: d.fileId,
            uploadId: d.uploadId,
            partInfos: batch,
            commonAccountInfo: accountInfo(),
          });
          return r.data?.partInfos ?? [];
        };
        const match = (batch: PartInfo[], urls: UploadUrl[]) => {
          if (urls.length !== batch.length) throw new DriverError("UPSTREAM", `139 returned ${urls.length} upload URLs for ${batch.length} parts`);
          urls.sort((a, b) => a.partNumber - b.partNumber);
          batch.forEach((p, i) => {
            if (urls[i].partNumber !== p.partNumber || !urls[i].uploadUrl)
              throw new DriverError("UPSTREAM", `139 did not return a valid upload URL for part ${p.partNumber}`);
          });
          return urls;
        };
        const uploadBatch = async (batch: PartInfo[], urls: UploadUrl[]) => {
          urls = match(batch, urls);
          for (let i = 0; i < batch.length; i++) {
            const p = batch[i];
            const chunk = buf.subarray(p.parallelHashCtx.partOffset, p.parallelHashCtx.partOffset + p.partSize);
            let renewed = false;
            for (let attempt = 1; ; attempt++) {
              try {
                if ((await putPart(urls[i].uploadUrl, chunk)) === "ok") break;
                if (renewed) throw new DriverError("UPSTREAM", `upload URL for part ${p.partNumber} expired again`);
                // Renew this part and the rest of the batch under the same upload id.
                const fresh = match(batch.slice(i), await fetchUrls(batch.slice(i)));
                urls.splice(i, fresh.length, ...fresh);
                renewed = true;
              } catch (e) {
                if (attempt >= 3) throw e;
                await sleep(1000 * 2 ** (attempt - 1));
              }
            }
          }
        };
        await uploadBatch(first, d.partInfos);
        for (let i = first.length; i < parts.length; i += 100) {
          const batch = parts.slice(i, i + 100);
          await uploadBatch(batch, await fetchUrls(batch));
        }
        const done: Record<string, unknown> = { contentHash: hash, contentHashAlgorithm: "SHA256", fileId: d.fileId, uploadId: d.uploadId };
        if (grouped) done.groupId = c.cloudId;
        await newPost(`${prefix}/complete`, done);
      }

      // auto_rename produced a different name: replace the old file and rename the new one.
      if (d.fileName && d.fileName !== f.name) {
        await sleep(500);
        const files = await listDir(dir);
        await removeSameName(files, f.name);
        const created = files.find((x) => x.name === d.fileName);
        if (created) await rename(created, f.name);
      }
    }

    /** Legacy upload: get a redirection URL + task id for range uploads. Removes a same-named file first. */
    async function legacyInit(dir: Obj, name: string, size: number): Promise<LegacyUpload> {
      await removeSameName(await listDir(dir), name);
      const reportSize = c.reportRealSize !== false ? size : 0;
      let pathname = "/orchestration/personalCloud/uploadAndDownload/v1.0/pcUploadFileRequest";
      let data: Record<string, unknown> = {
        manualRename: 2,
        operation: 0,
        fileCount: 1,
        totalSize: reportSize,
        uploadContentList: [{ contentName: name, contentSize: reportSize }],
        parentCatalogID: id(dir),
        newCatalogName: "",
        commonAccountInfo: accountInfo(),
      };
      if (isFamily || isGroup) {
        // Group root uploads use path "0".
        const uploadPath = isGroup && id(dir) === rootId ? "0" : dirPath(dir);
        data = newJson({
          fileCount: 1,
          manualRename: 2,
          operation: 0,
          path: uploadPath,
          seqNo: randomString(32),
          totalSize: reportSize,
          uploadContentList: [{ contentName: name, contentSize: reportSize }],
        });
        pathname = "/orchestration/familyCloud-rebuild/content/v1.0/getFileUploadURL";
      }
      const r = await post(pathname, data);
      const res = r.data?.result ?? {};
      if (res.resultCode !== "0")
        throw new DriverError("UPSTREAM", `get file upload url failed with result code: ${res.resultCode}, message: ${res.resultDesc ?? ""}`);
      const up = r.data?.uploadResult ?? {};
      if (!up.redirectionUrl) throw new DriverError("UPSTREAM", "no upload url returned");
      return { url: up.redirectionUrl, task: up.uploadTaskID, size, partSize: partSizeFor(size) };
    }

    async function legacyPart(u: LegacyUpload, name: string, start: number, body: BodyInit, len: number) {
      const res = await ctx.fetch(u.url, {
        method: "POST",
        headers: {
          "Content-Type": "text/plain;name=" + quoteToAscii(name),
          contentSize: String(u.size),
          range: `bytes=${start}-${start + len - 1}`,
          uploadtaskID: u.task,
          rangeType: "0",
        },
        body,
      });
      const text = await res.text();
      if (res.status !== 200) throw new DriverError("UPSTREAM", `unexpected status code: ${res.status}, body: ${text.slice(0, 200)}`);
      const code = /<resultCode>\s*(-?\d+)\s*<\/resultCode>/.exec(text)?.[1];
      if (code === undefined) throw new DriverError("UPSTREAM", `error parsing upload response: ${text.slice(0, 200)}`);
      if (code !== "0") throw new DriverError("UPSTREAM", `upload failed with result code: ${code}, message: ${/<msg>([^<]*)<\/msg>/.exec(text)?.[1] ?? ""}`);
    }

    const encodeLegacy = (u: LegacyUpload) => toBase64(utf8(JSON.stringify(u)), true);
    const decodeLegacy = (s: string): LegacyUpload => {
      try {
        return JSON.parse(fromUtf8(fromBase64(s)));
      } catch {
        throw new DriverError("INVALID_CONFIG", "invalid upload id");
      }
    };

    // ------------------------------------------------------------------ driver

    const driver: Driver = {
      async init() {
        if (!isShare) await validateAndInitCredentials();
        if (auth()) {
          await refreshToken();
          const body = { userInfo: { userType: 1, accountType: 1, accountName: account() }, modAddrType: 1 };
          const r = await request("https://user-njs.yun.139.com/user/route/qryRoutePolicy", body);
          for (const p of (r.data?.routePolicyList ?? []) as { modName: string; httpsUrl: string }[]) {
            if (p.modName === "personal") hosts.personal = p.httpsUrl;
            else if (p.modName === "group") hosts.group = p.httpsUrl;
            else if (p.modName === "family") hosts.family = p.httpsUrl;
          }
          if (!hosts.personal) throw new DriverError("UPSTREAM", "PersonalCloudHost is empty");
          if ((isGroup || isFamily) && (!hosts.group || !hosts.family)) throw new DriverError("UPSTREAM", "GroupCloudHost/FamilyCloudHost is empty");
        }
        switch (T) {
          case "personal_new":
            rootId = c.rootFolderId || "/";
            break;
          case "personal":
            rootId = c.rootFolderId || "root";
            break;
          case "group":
            rootId = c.rootFolderId || c.cloudId;
            await groupList(rootId);
            break;
          case "share":
            rootId = c.rootFolderId || "root";
            if (!shareEntries().length) throw new DriverError("INVALID_CONFIG", "link_id is empty");
            break;
          case "family": {
            // data.path of the family root, without the "root:/" prefix.
            const r = await post("/orchestration/familyCloud-rebuild/content/v1.2/queryContentList", {
              catalogID: "",
              catalogType: 3,
              cloudID: c.cloudId,
              cloudType: 1,
              commonAccountInfo: accountInfo(),
              contentSortType: 0,
              pageInfo: { pageNum: 1, pageSize: 1 },
              sortDirection: 1,
            });
            const strip = (s: string) => s.trim().replace(/^root:\//, "").replace(/^root:/, "");
            const p: string = r.data?.path || r.data?.cloudCatalogList?.[0]?.path || "";
            providerRoot = p ? strip(p) : "";
            if (!providerRoot) throw new DriverError("UPSTREAM", "failed to get family root path");
            rootId = c.rootFolderId || providerRoot;
            if (!c.rootFolderId) await ctx.saveConfig({ rootFolderId: providerRoot });
            break;
          }
          default:
            throw new DriverError("INVALID_CONFIG", `unknown type ${T}`);
        }
      },

      async root() {
        return { id: rootId, name: "", size: 0, isDir: true, extra: { apiPath: "" } };
      },

      list: listDir,

      async link(f) {
        if (f.isDir) throw new DriverError("NOT_FOUND", "not a file");
        const fid = id(f);
        let url = "";
        switch (T) {
          case "personal_new": {
            const r = await personalPost("/file/getDownloadUrl", { fileId: fid });
            url = r.data?.cdnUrl && r.data?.cdnSwitch === true ? r.data.cdnUrl : (r.data?.url ?? "");
            break;
          }
          case "personal": {
            const r = await post("/orchestration/personalCloud/uploadAndDownload/v1.0/downloadRequest", {
              appName: "",
              contentID: fid,
              commonAccountInfo: accountInfo(),
            });
            url = r.data?.downloadURL ?? "";
            break;
          }
          case "family": {
            const r = await post("/orchestration/familyCloud-rebuild/content/v1.0/getFileDownLoadURL", newJson({ contentID: fid, path: apiPath(f) }));
            url = r.data?.downloadURL ?? "";
            break;
          }
          case "group": {
            const r = await post(
              "/orchestration/group-rebuild/groupManage/v1.0/getGroupFileDownLoadURL",
              newJson({ contentID: fid, groupID: c.cloudId, path: apiPath(f) }),
            );
            url = r.data?.downloadURL ?? "";
            break;
          }
          case "share": {
            const refs = decodeShareRefs(fid);
            if (refs?.length) url = await shareLink(refs[0], refs[0].NodeID);
            else {
              const e = shareEntries()[0];
              url = await shareLink({ LinkID: e?.LinkID ?? c.linkId, Password: e?.Password ?? "", NodeID: "root" }, fid);
            }
            break;
          }
        }
        if (!url) throw new DriverError("UPSTREAM", "no download url returned");
        return { url, expiresAt: linkExpiresAt(url) };
      },

      async mkdir(parent, name) {
        noShare("mkdir");
        switch (T) {
          case "personal_new":
            await personalPost("/file/create", { parentFileId: id(parent), name, description: "", type: "folder", fileRenameMode: "force_rename" });
            return;
          case "personal":
            await post("/orchestration/personalCloud/catalog/v1.0/createCatalogExt", {
              createCatalogExtReq: { parentCatalogID: id(parent), newCatalogName: name, commonAccountInfo: accountInfo() },
            });
            return;
          case "family":
            await post("/orchestration/familyCloud-rebuild/cloudCatalog/v1.0/createCloudDoc", {
              cloudID: c.cloudId,
              commonAccountInfo: accountInfo(),
              docLibName: name,
              path: dirPath(parent),
            });
            return;
          case "group":
            await post("/orchestration/group-rebuild/catalog/v1.0/createGroupCatalog", {
              catalogName: name,
              commonAccountInfo: accountInfo(),
              groupID: c.cloudId,
              parentFileId: id(parent),
              path: dirPath(parent),
            });
            return;
        }
      },

      rename,

      async move(obj, dst) {
        noShare("move");
        const oid = id(obj);
        switch (T) {
          case "personal_new":
            await personalPost("/file/batchMove", { fileIds: [oid], toParentFileId: id(dst) });
            return;
          case "group":
            await post("/orchestration/group-rebuild/task/v1.0/createBatchOprTask", {
              taskType: 3,
              srcType: 2,
              srcGroupID: c.cloudId,
              destType: 2,
              destGroupID: c.cloudId,
              destPath: apiPath(dst),
              contentList: obj.isDir ? [] : [oid],
              catalogList: obj.isDir ? [oid] : [],
              commonAccountInfo: accountInfo(),
            });
            return;
          case "personal":
            await post("/orchestration/personalCloud/batchOprTask/v1.0/createBatchOprTask", {
              createBatchOprTaskReq: {
                taskType: 3,
                actionType: "304",
                taskInfo: { contentInfoList: obj.isDir ? [] : [oid], catalogInfoList: obj.isDir ? [oid] : [], newCatalogID: id(dst) },
                commonAccountInfo: accountInfo(),
              },
            });
            return;
          case "family": {
            const r = await isboPost("/isbo/openApi/createBatchOprTask", {
              catalogList: obj.isDir ? [dirPath(obj)] : [],
              accountInfo: { accountName: account(), accountType: "1" },
              contentList: obj.isDir ? [] : [dirPath(obj)],
              destCatalogID: id(dst),
              destGroupID: c.cloudId,
              destPath: dirPath(dst),
              destType: 0,
              srcGroupID: c.cloudId,
              srcType: 0,
              taskType: 3,
            });
            if (r?.result?.resultCode !== "0") throw new DriverError("UPSTREAM", `failed to move in family cloud: ${r?.result?.resultDesc ?? ""}`);
            return;
          }
        }
      },

      async copy(obj, dst) {
        noShare("copy");
        const oid = id(obj);
        switch (T) {
          case "personal_new":
            await personalPost("/file/batchCopy", { fileIds: [oid], toParentFileId: id(dst) });
            return;
          case "personal":
            await post("/orchestration/personalCloud/batchOprTask/v1.0/createBatchOprTask", {
              createBatchOprTaskReq: {
                taskType: 3,
                actionType: 309,
                taskInfo: { contentInfoList: obj.isDir ? [] : [oid], catalogInfoList: obj.isDir ? [oid] : [], newCatalogID: id(dst) },
                commonAccountInfo: accountInfo(),
              },
            });
            return;
          case "group": {
            const src = pathJoin("root:/", apiPath(obj), oid);
            await andAlbumRequest("/copyContentCatalog", {
              commonAccountInfo: { accountType: "1", accountUserId: c.userDomainId },
              destCatalogID: pathJoin("root:/", apiPath(dst), id(dst)),
              destCloudID: c.cloudId,
              sourceCatalogIDs: obj.isDir ? [src] : [],
              sourceCloudID: c.cloudId,
              sourceContentIDs: obj.isDir ? [] : [src],
            });
            return;
          }
          case "family":
            await andAlbumRequest("/copyContentCatalog", {
              commonAccountInfo: { accountType: "1", accountUserId: c.userDomainId },
              destCatalogID: id(dst),
              destCloudID: c.cloudId,
              sourceCatalogIDs: obj.isDir ? [oid] : [],
              sourceCloudID: c.cloudId,
              sourceContentIDs: obj.isDir ? [] : [oid],
            });
            return;
        }
      },

      remove,

      async put(dir, f) {
        noShare("upload");
        if (usesNewUpload()) return putNew(dir, f);
        const { body, size } = await fileBody(f);
        const u = await legacyInit(dir, f.name, size);
        if (size <= u.partSize) {
          await legacyPart(u, f.name, 0, body, size);
          return;
        }
        let off = 0;
        for await (const chunk of chunkStream(new Response(body).body!, u.partSize)) {
          await legacyPart(u, f.name, off, chunk, chunk.byteLength);
          off += chunk.byteLength;
        }
      },

      // Legacy range-upload API; uploadId = base64url(JSON LegacyUpload).
      multipart: {
        async init(dir, name, size) {
          noShare("upload");
          if (T === "personal_new") throw new DriverError("NOT_SUPPORTED", "personal_new uploads need the whole-file SHA-256 up front; files above the request limit cannot be uploaded");
          const u = await legacyInit(dir, name, size);
          u.partSize = Math.min(u.partSize, MAX_PART);
          return { uploadId: encodeLegacy(u), partSize: u.partSize };
        },
        async part(_dir, name, uploadId, partNumber, body, size) {
          const u = decodeLegacy(uploadId);
          const sized = await sizedBody(body, size);
          await legacyPart(u, name, (partNumber - 1) * u.partSize, sized.body, sized.size);
          return { etag: String(partNumber) };
        },
        async complete() {
          // The legacy API finalises the file once the last range has been received.
        },
      },
    };
    return driver;
  },
});
