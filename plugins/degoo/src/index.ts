/**
 * Degoo driver (port of OpenList `degoo`). Id-based, GraphQL API.
 *
 * Auth: username/password login (rest-api.degoo.com/login) yields a refresh token, which is
 * exchanged for a JWT access token. Both tokens are persisted with ctx.saveConfig, as OpenList does.
 */
import { DriverError, defineDriver, errorFromStatus, fromBase64, mimeFromName, sizedBody, toBase64, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  rootFolderId: string;
  username: string;
  password: string;
  refreshToken: string;
  accessToken: string;
}

const LOGIN_URL = "https://rest-api.degoo.com/login";
const ACCESS_TOKEN_URL = "https://rest-api.degoo.com/access-token/v2";
const API_URL = "https://production-appsync.degoo.com/graphql";
const API_KEY = "da2-vs6twz5vnjdavpqndtbzg3prra";
const FOLDER_CHECKSUM = "CgAQAg";
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";
const TOKEN_REFRESH_THRESHOLD = 5 * 60 * 1000;
const MIN_REQUEST_INTERVAL = 1000;
/** The upload checksum (seeded SHA-1) is needed before uploading, so the file is buffered. */
const MAX_BUFFERED_UPLOAD = 90 * 1024 * 1024;
const CHECKSUM_SEED = new Uint8Array([13, 7, 2, 2, 15, 40, 75, 117, 13, 10, 19, 16, 29, 23, 3, 36]);

interface DegooItem {
  ID: string;
  ParentID: string;
  Name: string;
  Category: number;
  Size: string;
  URL?: string;
  CreationTime?: string;
  LastModificationTime?: string;
  LastUploadTime?: string;
}

interface GqlError {
  errorType?: string;
  message?: string;
}

interface WriteAuth {
  AuthData: {
    PolicyBase64: string;
    Signature: string;
    BaseURL: string;
    KeyPrefix: string;
    AccessKey: { Key: string; Value: string };
    ACL: string;
    AdditionalBody?: { Key: string; Value: string }[] | null;
  };
  Error: unknown;
}

const Q_CHILDREN = `query GetFileChildren5($Token: String! $ParentID: String $AllParentIDs: [String] $Limit: Int! $Order: Int! $NextToken: String ) { getFileChildren5(Token: $Token ParentID: $ParentID AllParentIDs: $AllParentIDs Limit: $Limit Order: $Order NextToken: $NextToken) { Items { ID ParentID Name Category Size CreationTime LastModificationTime LastUploadTime FilePath IsInRecycleBin DeviceID MetadataID } NextToken } }`;
const Q_DEVICES = `query GetFileChildren5($Token: String! $ParentID: String $AllParentIDs: [String] $Limit: Int! $Order: Int! $NextToken: String ) { getFileChildren5(Token: $Token ParentID: $ParentID AllParentIDs: $AllParentIDs Limit: $Limit Order: $Order NextToken: $NextToken) { Items { ParentID } NextToken } }`;
const Q_OVERLAY = `query GetOverlay4($Token: String!, $ID: IDType!) { getOverlay4(Token: $Token, ID: $ID) { ID ParentID Name Category Size CreationTime LastModificationTime LastUploadTime URL FilePath IsInRecycleBin DeviceID MetadataID } }`;
const M_UPLOAD_FILE = `mutation SetUploadFile3($Token: String!, $FileInfos: [FileInfoUpload3]!) { setUploadFile3(Token: $Token, FileInfos: $FileInfos) }`;
const M_MOVE = `mutation SetMoveFile($Token: String!, $Copy: Boolean, $NewParentID: String!, $FileIDs: [String]!) { setMoveFile(Token: $Token, Copy: $Copy, NewParentID: $NewParentID, FileIDs: $FileIDs) }`;
const M_RENAME = `mutation SetRenameFile($Token: String!, $FileRenames: [FileRenameInfo]!) { setRenameFile(Token: $Token, FileRenames: $FileRenames) }`;
const M_DELETE = `mutation SetDeleteFile5($Token: String!, $IsInRecycleBin: Boolean!, $IDs: [IDType]!) { setDeleteFile5(Token: $Token, IsInRecycleBin: $IsInRecycleBin, IDs: $IDs) }`;
const Q_WRITE_AUTH = `query GetBucketWriteAuth4(
    $Token: String!
    $ParentID: String!
    $StorageUploadInfos: [StorageUploadInfo2]
  ) {
    getBucketWriteAuth4(
      Token: $Token
      ParentID: $ParentID
      StorageUploadInfos: $StorageUploadInfos
    ) {
      AuthData {
        PolicyBase64
        Signature
        BaseURL
        KeyPrefix
        AccessKey {
          Key
          Value
        }
        ACL
        AdditionalBody {
          Key
          Value
        }
      }
      Error
    }
  }`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function jwtExpiry(token: string): number | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(fromBase64(parts[1]))) as { exp?: number };
    return typeof payload.exp === "number" ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

/** Degoo checksum: base64(0x0a, len, sha1(seed ‖ data), 0x10, 0x00) with "/" → "_". */
async function degooChecksum(data: Uint8Array): Promise<string> {
  const buf = new Uint8Array(CHECKSUM_SEED.length + data.byteLength);
  buf.set(CHECKSUM_SEED);
  buf.set(data, CHECKSUM_SEED.length);
  const cs = new Uint8Array(await crypto.subtle.digest("SHA-1", buf));
  const out = new Uint8Array(cs.length + 4);
  out.set([10, cs.length]);
  out.set(cs, 2);
  out.set([16, 0], cs.length + 2);
  return toBase64(out).replace(/\//g, "_");
}

/** utils.Ext: lowercase extension without the dot. */
const ext = (name: string) => {
  const i = name.lastIndexOf(".");
  return i < 0 ? "" : name.slice(i + 1).toLowerCase();
};

export default defineDriver<Config>({
  manifest: {
    name: "degoo",
    displayName: "Degoo",
    version: "1.0.0",
    sdk: 1,
    description: "Degoo cloud storage through its GraphQL API.",
    openlist: ["Degoo"],
    capabilities: { mkdir: true, rename: true, move: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "rootFolderId", label: "Root folder id", type: "string", default: "0", help: "Leave 0 to detect your account root automatically." },
      { key: "username", label: "Username", type: "string", help: "Your Degoo account email" },
      { key: "password", label: "Password", type: "password", help: "Your Degoo account password" },
      { key: "refreshToken", label: "Refresh token", type: "password", help: "Refresh token for automatic token renewal, obtained automatically" },
      { key: "accessToken", label: "Access token", type: "password", help: "Access token for Degoo API, obtained automatically" },
    ],
  },

  create(ctx) {
    const c = ctx.config;

    // OpenList paces all Degoo requests at least 1s apart.
    let nextSlot = 0;
    async function throttle() {
      const now = Date.now();
      const at = Math.max(now, nextSlot);
      nextSlot = at + MIN_REQUEST_INTERVAL;
      if (at > now) await sleep(at - now);
    }

    function checkHttp(res: Response, op: string) {
      if (res.status === 429) throw new DriverError("RATE_LIMITED", `${op} rate limited (429), please try again later`);
      if (res.status !== 200) throw errorFromStatus(res.status === 400 ? 401 : res.status, `${op} failed: HTTP ${res.status}`);
    }

    async function accessFromRefresh(refreshToken: string): Promise<string> {
      const res = await ctx.fetch(ACCESS_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": USER_AGENT },
        body: JSON.stringify({ RefreshToken: refreshToken }),
      });
      checkHttp(res, "refresh token");
      const data = (await res.json().catch(() => ({}))) as { AccessToken?: string };
      if (!data.AccessToken) throw new DriverError("UNAUTHORIZED", "empty access token received");
      return data.AccessToken;
    }

    async function refresh(): Promise<void> {
      if (!c.refreshToken) throw new DriverError("UNAUTHORIZED", "no refresh token available");
      await ctx.saveConfig({ accessToken: await accessFromRefresh(c.refreshToken) });
    }

    async function login(): Promise<void> {
      if (!c.username || !c.password) throw new DriverError("INVALID_CONFIG", "username or password not provided");
      const res = await ctx.fetch(LOGIN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": USER_AGENT, Origin: "https://app.degoo.com" },
        body: JSON.stringify({ GenerateToken: true, Username: c.username, Password: c.password }),
      });
      if (res.status === 429) throw new DriverError("RATE_LIMITED", "login rate limited (429), please try again later");
      if (res.status !== 200) throw new DriverError("UNAUTHORIZED", `login failed: HTTP ${res.status}`);
      const data = (await res.json().catch(() => ({}))) as { Token?: string; RefreshToken?: string };
      if (data.RefreshToken) {
        await ctx.saveConfig({ accessToken: await accessFromRefresh(data.RefreshToken), refreshToken: data.RefreshToken });
      } else if (data.Token) {
        await ctx.saveConfig({ accessToken: data.Token, refreshToken: "" });
      } else {
        throw new DriverError("UNAUTHORIZED", "login failed, no valid token returned");
      }
    }

    const isExpired = () => {
      if (!c.accessToken) return true;
      const exp = jwtExpiry(c.accessToken);
      return exp === null || Date.now() + TOKEN_REFRESH_THRESHOLD > exp;
    };

    let inflight: Promise<void> | null = null;
    function renew(forceLogin: boolean): Promise<void> {
      inflight ??= (async () => {
        if (!forceLogin && c.refreshToken) {
          try {
            return await refresh();
          } catch (e) {
            if (!c.username || !c.password) throw e;
          }
        }
        await login();
      })().finally(() => (inflight = null));
      return inflight;
    }

    async function ensureValidToken() {
      if (isExpired() && (c.refreshToken || (c.username && c.password))) await renew(false);
    }

    async function gql<T = any>(operationName: string, query: string, vars: Record<string, unknown> = {}): Promise<T> {
      for (let attempt = 0; ; attempt++) {
        await throttle();
        await ensureValidToken();
        const res = await ctx.fetch(API_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "User-Agent": USER_AGENT,
            "x-api-key": API_KEY,
            ...(c.accessToken ? { Authorization: `Bearer ${c.accessToken}` } : {}),
          },
          body: JSON.stringify({ operationName, query, variables: { Token: c.accessToken, ...vars } }),
        });
        checkHttp(res, "GraphQL API");
        const data = (await res.json()) as { data?: T; errors?: GqlError[] };
        const err = data.errors?.[0];
        if (!err) return data.data as T;
        if (err.errorType === "Unauthorized") {
          if (attempt === 0) {
            // OpenList re-logs in; fall back to the refresh token when no password is configured.
            await renew(!!(c.username && c.password));
            continue;
          }
          throw new DriverError("UNAUTHORIZED", `GraphQL API error: ${err.message ?? "unauthorized"}`);
        }
        const msg = `GraphQL API error: ${err.message ?? err.errorType ?? "unknown"}`;
        if (/not ?found/i.test(msg)) throw new DriverError("NOT_FOUND", msg);
        throw new DriverError("UPSTREAM", msg);
      }
    }

    const toObj = (s: DegooItem): Obj => {
      const isDir = s.Category === 1 || s.Category === 2 || s.Category === 10;
      const created = s.CreationTime ? Date.parse(s.CreationTime) : NaN;
      const modified = s.LastModificationTime ? Number(s.LastModificationTime) : NaN;
      return {
        id: s.ID,
        name: s.Name,
        size: Number(s.Size) || 0,
        isDir,
        modified: Number.isFinite(modified) ? modified : undefined,
        created: Number.isFinite(created) ? created : undefined,
        mime: isDir ? undefined : mimeFromName(s.Name),
      };
    };

    const id = (o: Obj) => {
      if (!o.id) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };

    async function setUploadFile(parentId: string, name: string, checksum: string, size: number) {
      const r = await gql<{ setUploadFile3: boolean }>("SetUploadFile3", M_UPLOAD_FILE, {
        FileInfos: [{ Checksum: checksum, CreationTime: String(Date.now()), Name: name, ParentID: parentId, Size: String(size) }],
      });
      if (!r.setUploadFile3) throw new DriverError("UPSTREAM", "setUploadFile3 failed");
    }

    async function uploadS3(auth: WriteAuth["AuthData"], data: Uint8Array, name: string, checksum: string) {
      const e = ext(name);
      const key = `${auth.KeyPrefix}${e}/${checksum}.${e}`;
      const boundary = "----cfpan" + crypto.randomUUID().replace(/-/g, "");
      const fields: [string, string][] = [
        ["key", key],
        ["acl", auth.ACL],
        ["policy", auth.PolicyBase64],
        ["signature", auth.Signature],
        [auth.AccessKey.Key, auth.AccessKey.Value],
        ...(auth.AdditionalBody ?? []).map((a): [string, string] => [a.Key, a.Value]),
        ["Content-Type", ""],
      ];
      const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      let headStr = "";
      for (const [k, v] of fields) headStr += `--${boundary}\r\nContent-Disposition: form-data; name="${esc(k)}"\r\n\r\n${v}\r\n`;
      headStr += `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${esc(key)}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
      const head = new TextEncoder().encode(headStr);
      const tail = new TextEncoder().encode(`\r\n--${boundary}--\r\n`);
      const total = head.byteLength + data.byteLength + tail.byteLength;
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(head);
          ctrl.enqueue(data);
          ctrl.enqueue(tail);
          ctrl.close();
        },
      });
      const { body } = await sizedBody(stream, total);
      const res = await ctx.fetch(auth.BaseURL, {
        method: "POST",
        headers: { "ngsw-bypass": "1", "Content-Type": `multipart/form-data; boundary=${boundary}` },
        body,
      });
      const text = await res.text();
      if (res.status !== 204) throw errorFromStatus(res.status === 200 ? 502 : res.status, `upload failed with status code ${res.status}: ${text.slice(0, 200)}`);
    }

    const driver: Driver = {
      async init() {
        await ensureValidToken();
        if (!c.accessToken) throw new DriverError("INVALID_CONFIG", "provide username/password or a refresh token");
        const r = await gql<{ getFileChildren5: { Items: { ParentID: string }[] } }>("GetFileChildren5", Q_DEVICES, {
          ParentID: "0",
          Limit: 10,
          Order: 3,
        });
        if ((c.rootFolderId || "0") === "0") {
          const rootId = r.getFileChildren5?.Items?.[0]?.ParentID;
          if (rootId) await ctx.saveConfig({ rootFolderId: rootId });
        }
      },

      async root() {
        return { id: c.rootFolderId || "0", name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const out: Obj[] = [];
        let nextToken = "";
        do {
          const r = await gql<{ getFileChildren5: { Items: DegooItem[] | null; NextToken: string | null } }>("GetFileChildren5", Q_CHILDREN, {
            ParentID: id(dir),
            Limit: 1000,
            Order: 3,
            ...(nextToken ? { NextToken: nextToken } : {}),
          });
          for (const s of r.getFileChildren5?.Items ?? []) out.push(toObj(s));
          nextToken = r.getFileChildren5?.NextToken ?? "";
        } while (nextToken);
        return out;
      },

      async link(file) {
        const r = await gql<{ getOverlay4: DegooItem }>("GetOverlay4", Q_OVERLAY, { ID: { FileID: id(file) } });
        const url = r.getOverlay4?.URL;
        if (!url) throw new DriverError("UPSTREAM", "no download url");
        return { url };
      },

      async mkdir(parent, name) {
        await gql("SetUploadFile3", M_UPLOAD_FILE, {
          FileInfos: [{ Checksum: FOLDER_CHECKSUM, Name: name, CreationTime: Date.now(), ParentID: id(parent), Size: 0 }],
        });
      },

      async move(obj, dst) {
        await gql("SetMoveFile", M_MOVE, { Copy: false, NewParentID: id(dst), FileIDs: [id(obj)] });
      },

      async rename(obj, newName) {
        await gql("SetRenameFile", M_RENAME, { FileRenames: [{ ID: id(obj), NewName: newName }] });
      },

      async remove(obj) {
        await gql("SetDeleteFile5", M_DELETE, { IsInRecycleBin: false, IDs: [{ FileID: id(obj) }] });
      },

      async put(dir, file) {
        if (file.size > MAX_BUFFERED_UPLOAD)
          throw new DriverError("NOT_SUPPORTED", `Degoo uploads need a whole-file checksum up front; files above ${MAX_BUFFERED_UPLOAD >> 20} MiB are not supported`);
        const data = new Uint8Array(await new Response(file.stream).arrayBuffer());
        if (data.byteLength > MAX_BUFFERED_UPLOAD) throw new DriverError("NOT_SUPPORTED", `file too large to buffer (> ${MAX_BUFFERED_UPLOAD >> 20} MiB)`);
        const parentId = id(dir);
        const checksum = await degooChecksum(data);
        const auths = await gql<{ getBucketWriteAuth4: WriteAuth[] }>("GetBucketWriteAuth4", Q_WRITE_AUTH, {
          ParentID: parentId,
          StorageUploadInfos: [{ FileName: file.name, Checksum: checksum, Size: String(data.byteLength) }],
        });
        const auth = auths.getBucketWriteAuth4?.[0];
        if (!auth) throw new DriverError("UPSTREAM", "getBucketWriteAuth4 returned no authorization");
        // "Already exist!" = rapid upload: the content is already stored, only metadata is needed.
        if (auth.Error !== "Already exist!") {
          await uploadS3(auth.AuthData, data, file.name, checksum);
        }
        await setUploadFile(parentId, file.name, checksum, data.byteLength);
      },
    };
    return driver;
  },
});
