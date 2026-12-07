/**
 * Proton Drive driver (read-only), ported from OpenList's ProtonDrive driver
 * (henrybear327/Proton-API-Bridge + go-proton-api).
 *
 * Login is SRP (or reusable UID/refresh-token/salted-key-pass credentials, as OpenList stores
 * them). The user/address/share/node OpenPGP keys are unlocked with openpgp.js, names are
 * decrypted per directory listing and file blocks are decrypted on the fly while streaming.
 * Signatures are not verified (block SHA-256 hashes are).
 */
import * as openpgp from "openpgp";
import { DriverError, defineDriver, errorFromStatus, fromBase64, mimeFromName, toBase64, type Driver, type Obj } from "@cf-pan/sdk";
import { saltedKeyPass as deriveKeyPass, srpProofs } from "./srp";

interface Config {
  email: string;
  password: string;
  twoFACode: string;
  useReusableLogin: boolean;
  uid: string;
  accessToken: string;
  refreshToken: string;
  saltedKeyPass: string;
  rootFolderId: string;
}

const API = "https://mail.proton.me/api";
const APP_VERSION = "windows-drive@1.11.3+rclone+proton";
const USER_AGENT = "ProtonDrive/v1.70.0 (Windows NT 10.0.22000; Win64; x64)";
const PAGE_SIZE = 150;
const BLOCK_PAGE = 50;

const LINK_FOLDER = 1;
const LINK_STATE_ACTIVE = 1;
const VOLUME_ACTIVE = 1;

interface ApiKey {
  ID: string;
  PrivateKey: string;
  Token?: string;
  Signature?: string;
  Primary: number;
  Active: number;
}

interface Link {
  LinkID: string;
  ParentLinkID: string | null;
  Type: number;
  Name: string;
  Size: number;
  State: number;
  MIMEType: string;
  CreateTime: number;
  ModifyTime: number;
  NodeKey: string;
  NodePassphrase: string;
  FileProperties?: {
    ContentKeyPacket: string;
    ActiveRevision?: { ID: string; XAttr?: string; Size?: number };
  } | null;
}

interface Block {
  Index: number;
  BareURL: string;
  Token: string;
  Hash: string;
}

interface Session {
  shareId: string;
  rootLinkId: string;
  shareKey: openpgp.PrivateKey;
}

class ProtonError extends DriverError {
  constructor(
    readonly httpStatus: number,
    readonly apiCode: number,
    message: string,
  ) {
    const base = errorFromStatus(httpStatus, message);
    let code = base.code;
    if (apiCode === 9001) code = "FORBIDDEN";
    else if (apiCode === 8002 || apiCode === 10013) code = "UNAUTHORIZED";
    else if (apiCode === 2501) code = "NOT_FOUND";
    else if (apiCode === 2500) code = "ALREADY_EXISTS";
    super(code, apiCode === 9001 ? "Proton requires human verification (CAPTCHA) for this login; log in elsewhere and paste reusable credentials instead" : message);
  }
}

const utf8 = new TextDecoder();

export default defineDriver<Config>({
  manifest: {
    name: "proton-drive",
    displayName: "Proton Drive",
    version: "1.0.0",
    sdk: 1,
    description: "Proton Drive (read-only). End-to-end encrypted: names and file blocks are decrypted inside the Worker. Needs a Workers paid plan (CPU time).",
    openlist: ["ProtonDrive"],
    capabilities: { range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "email", label: "Email", type: "string", required: true },
      { key: "password", label: "Password", type: "password", required: true },
      { key: "twoFACode", label: "2FA code", type: "string", help: "Current 6-digit TOTP code; only used for a fresh password login." },
      {
        key: "useReusableLogin",
        label: "Use reusable login",
        type: "boolean",
        default: true,
        help: "Use reusable login credentials instead of username/password",
      },
      {
        key: "uid",
        label: "Session UID",
        type: "password",
        help: "Filled in automatically after a successful login. If Proton asks for human verification (CAPTCHA) from Cloudflare's IPs, paste the values of an existing session here, e.g. rclone's `client_uid`, `client_access_token`, `client_refresh_token` and `client_salted_key_pass`.",
      },
      { key: "accessToken", label: "Access token", type: "password" },
      { key: "refreshToken", label: "Refresh token", type: "password" },
      { key: "saltedKeyPass", label: "Salted key pass", type: "password", help: "base64, as stored by rclone/OpenList." },
      { key: "rootFolderId", label: "Root folder ID", type: "string", default: "root" },
    ],
  },

  create(ctx) {
    const cfg = ctx.config;
    let session: Promise<Session> | null = null;
    let refreshing: Promise<void> | null = null;
    /** Unlocked folder node keys by LinkID (this isolate only). */
    const nodeKeys = new Map<string, Promise<openpgp.PrivateKey>>();

    const baseHeaders = (): Record<string, string> => ({
      "x-pm-appversion": APP_VERSION,
      "user-agent": USER_AGENT,
      accept: "application/vnd.protonmail.v1+json",
    });

    async function parse(res: Response): Promise<any> {
      const text = await res.text();
      let data: any = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        // non-JSON error body
      }
      if (!res.ok || (data && typeof data.Code === "number" && data.Code !== 1000 && data.Code !== 1001)) {
        throw new ProtonError(res.ok ? 422 : res.status, Number(data?.Code ?? 0), String(data?.Error ?? (text.slice(0, 200) || res.statusText)));
      }
      return data;
    }

    /** Unauthenticated ("manager") request. */
    async function anon(path: string, body: unknown): Promise<any> {
      const res = await ctx.fetch(API + path, {
        method: "POST",
        headers: { ...baseHeaders(), "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return parse(res);
    }

    function authHeaders(): Record<string, string> {
      return { ...baseHeaders(), "x-pm-uid": cfg.uid, authorization: `Bearer ${cfg.accessToken}` };
    }

    async function refresh(): Promise<void> {
      const state = toBase64(crypto.getRandomValues(new Uint8Array(24)), true).slice(0, 32);
      try {
        const auth = await anon("/auth/v4/refresh", {
          UID: cfg.uid,
          RefreshToken: cfg.refreshToken,
          ResponseType: "token",
          GrantType: "refresh_token",
          RedirectURI: "https://protonmail.ch",
          State: state,
        });
        await ctx.saveConfig({ uid: auth.UID || cfg.uid, accessToken: auth.AccessToken, refreshToken: auth.RefreshToken });
      } catch (e) {
        // A dead refresh token: fall back to a fresh password login, as OpenList does on init.
        if (e instanceof ProtonError && (e.httpStatus === 400 || e.httpStatus === 422 || e.httpStatus === 401) && cfg.password) {
          await passwordLogin();
          return;
        }
        throw e;
      }
    }

    /** Authenticated request; refreshes the session once on 401. */
    async function call(method: string, path: string, body?: unknown, query?: Record<string, string | number>): Promise<any> {
      let url = API + path;
      if (query) url += "?" + new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString();
      for (let attempt = 0; ; attempt++) {
        const headers = authHeaders();
        if (body !== undefined) headers["content-type"] = "application/json";
        const res = await ctx.fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
        if (res.status === 401 && attempt === 0) {
          await res.body?.cancel();
          refreshing ??= refresh().finally(() => (refreshing = null));
          await refreshing;
          continue;
        }
        return parse(res);
      }
    }

    async function passwordLogin(): Promise<void> {
      if (!cfg.email || !cfg.password) throw new DriverError("INVALID_CONFIG", "email and password are required");
      const info = await anon("/auth/v4/info", { Username: cfg.email });
      let proofs;
      try {
        proofs = await srpProofs(info.Version, cfg.password, info.Salt, info.Modulus, info.ServerEphemeral);
      } catch (e) {
        throw new DriverError("UNAUTHORIZED", `SRP failed: ${e instanceof Error ? e.message : e}`);
      }
      const auth = await anon("/auth/v4", {
        Username: cfg.email,
        ClientEphemeral: proofs.clientEphemeral,
        ClientProof: proofs.clientProof,
        SRPSession: info.SRPSession,
      });
      if (auth.ServerProof !== proofs.expectedServerProof) throw new DriverError("UNAUTHORIZED", "unexpected server proof");
      await ctx.saveConfig({ uid: auth.UID, accessToken: auth.AccessToken, refreshToken: auth.RefreshToken });
      if ((auth["2FA"]?.Enabled ?? 0) & 1) {
        if (!cfg.twoFACode) throw new DriverError("INVALID_CONFIG", "2FA code required");
        await call("POST", "/auth/v4/2fa", { TwoFactorCode: cfg.twoFACode.trim() });
      }
      if (auth.PasswordMode === 2) throw new DriverError("NOT_SUPPORTED", "two-password mode accounts are not supported");
      const user = (await call("GET", "/core/v4/users")).User as { Keys: ApiKey[] };
      const primary = user.Keys.find((k) => k.Primary) ?? user.Keys[0];
      const salts = (await call("GET", "/core/v4/keys/salts")).KeySalts as { ID: string; KeySalt: string }[];
      const salt = salts.find((s) => s.ID === primary?.ID);
      if (!salt) throw new DriverError("UPSTREAM", "no salt found for the primary user key");
      const kp = deriveKeyPass(cfg.password, fromBase64(salt.KeySalt));
      await ctx.saveConfig({ saltedKeyPass: toBase64(new TextEncoder().encode(kp)) });
    }

    async function unlockKeys(keys: ApiKey[], passphrase: (k: ApiKey) => Promise<string>): Promise<openpgp.PrivateKey[]> {
      const out: openpgp.PrivateKey[] = [];
      for (const k of keys) {
        if (!k.Active) continue;
        try {
          const privateKey = await openpgp.readPrivateKey({ armoredKey: k.PrivateKey });
          out.push(await openpgp.decryptKey({ privateKey, passphrase: await passphrase(k) }));
        } catch {
          // same as go-proton-api: skip keys that cannot be unlocked
        }
      }
      return out;
    }

    async function decryptText(armored: string, keys: openpgp.PrivateKey[]): Promise<string> {
      const message = await openpgp.readMessage({ armoredMessage: armored });
      const { data } = await openpgp.decrypt({ message, decryptionKeys: keys, format: "binary" });
      return utf8.decode(data);
    }

    async function unlockWith(armoredKey: string, armoredPassphrase: string, parent: openpgp.PrivateKey[]): Promise<openpgp.PrivateKey> {
      const passphrase = await decryptText(armoredPassphrase, parent);
      const privateKey = await openpgp.readPrivateKey({ armoredKey });
      return openpgp.decryptKey({ privateKey, passphrase });
    }

    async function startSession(): Promise<Session> {
      const reusable = cfg.useReusableLogin !== false && cfg.uid && cfg.refreshToken && cfg.saltedKeyPass;
      if (!reusable) await passwordLogin();
      let user: { Keys: ApiKey[] };
      try {
        user = (await call("GET", "/core/v4/users")).User;
      } catch (e) {
        if (!reusable || !(e instanceof DriverError && e.code === "UNAUTHORIZED")) throw e;
        await passwordLogin();
        user = (await call("GET", "/core/v4/users")).User;
      }
      const keyPass = utf8.decode(fromBase64(cfg.saltedKeyPass));
      const userKeys = await unlockKeys(user.Keys, async () => keyPass);
      if (!userKeys.length) throw new DriverError("UNAUTHORIZED", "failed to unlock user keys (wrong password or salted key pass)");

      const addresses = (await call("GET", "/core/v4/addresses")).Addresses as { ID: string; Keys: ApiKey[] }[];
      const addrKeys = new Map<string, openpgp.PrivateKey[]>();
      for (const a of addresses) {
        const keys = await unlockKeys(a.Keys, (k) => (k.Token && k.Signature ? decryptText(k.Token, userKeys) : Promise.resolve(keyPass)));
        if (keys.length) addrKeys.set(a.ID, keys);
      }
      if (!addrKeys.size) throw new DriverError("UNAUTHORIZED", "failed to unlock any address keys");

      const volumes = (await call("GET", "/drive/volumes")).Volumes as { State: number; Share: { ShareID: string } }[];
      let shareId = "";
      for (const v of volumes) if (v.State === VOLUME_ACTIVE) shareId = v.Share.ShareID;
      if (!shareId) throw new DriverError("NOT_FOUND", "no active Proton Drive volume");
      const share = (await call("GET", `/drive/shares/${shareId}`)) as { LinkID: string; AddressID: string; Key: string; Passphrase: string };
      const shareAddr = addrKeys.get(share.AddressID);
      if (!shareAddr) throw new DriverError("UNAUTHORIZED", "no key for the main share's address");
      const shareKey = await unlockWith(share.Key, share.Passphrase, shareAddr);
      const rootLinkId = cfg.rootFolderId && cfg.rootFolderId !== "root" ? cfg.rootFolderId : share.LinkID;
      return { shareId, rootLinkId, shareKey };
    }

    function getSession(): Promise<Session> {
      session ??= startSession().catch((e) => {
        session = null;
        throw e;
      });
      return session;
    }

    const getLink = async (s: Session, id: string): Promise<Link> => (await call("GET", `/drive/shares/${s.shareId}/links/${id}`)).Link;

    /** Unlocked node key of a link, walking up to the share key. */
    function linkKey(s: Session, link: Pick<Link, "LinkID" | "ParentLinkID" | "NodeKey" | "NodePassphrase">): Promise<openpgp.PrivateKey> {
      let p = nodeKeys.get(link.LinkID);
      if (!p) {
        p = (async () => {
          const parent = link.ParentLinkID ? await keyById(s, link.ParentLinkID) : s.shareKey;
          return unlockWith(link.NodeKey, link.NodePassphrase, [parent]);
        })();
        p.catch(() => nodeKeys.delete(link.LinkID));
        nodeKeys.set(link.LinkID, p);
      }
      return p;
    }

    async function keyById(s: Session, id: string): Promise<openpgp.PrivateKey> {
      const cached = nodeKeys.get(id);
      if (cached) return cached;
      return linkKey(s, await getLink(s, id));
    }

    const driver: Driver = {
      async init() {
        await getSession();
      },

      async drop() {
        nodeKeys.clear();
      },

      async root() {
        const s = await getSession();
        return { id: s.rootLinkId, name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const s = await getSession();
        const folder = await getLink(s, dir.id!);
        if (folder.State !== LINK_STATE_ACTIVE) return [];
        const key = await linkKey(s, folder);
        const out: Obj[] = [];
        for (let page = 0; ; page++) {
          const res = await call("GET", `/drive/shares/${s.shareId}/folders/${folder.LinkID}/children`, undefined, {
            Page: page,
            PageSize: PAGE_SIZE,
            ShowAll: 1,
          });
          const links = (res.Links ?? []) as Link[];
          if (!links.length) break;
          for (const l of links) {
            if (l.State !== LINK_STATE_ACTIVE) continue;
            let name: string;
            try {
              name = await decryptText(l.Name, [key]);
            } catch {
              continue;
            }
            const isDir = l.Type === LINK_FOLDER;
            out.push({
              id: l.LinkID,
              name,
              size: isDir ? 0 : l.Size,
              isDir,
              modified: l.ModifyTime * 1000,
              created: l.CreateTime * 1000,
              mime: isDir ? undefined : l.MIMEType || mimeFromName(name),
              extra: {
                parent: folder.LinkID,
                nodeKey: l.NodeKey,
                nodePassphrase: l.NodePassphrase,
                contentKeyPacket: l.FileProperties?.ContentKeyPacket,
                revision: l.FileProperties?.ActiveRevision?.ID,
                xattr: l.FileProperties?.ActiveRevision?.XAttr,
              },
            });
          }
          if (links.length < PAGE_SIZE) break;
        }
        return out;
      },

      async link(file, args) {
        const s = await getSession();
        const ex = (file.extra ?? {}) as Record<string, string | undefined>;
        let link: Pick<Link, "LinkID" | "ParentLinkID" | "NodeKey" | "NodePassphrase">;
        let contentKeyPacket = ex.contentKeyPacket;
        let revision = ex.revision;
        let xattr = ex.xattr;
        if (ex.nodeKey && ex.nodePassphrase && ex.parent && contentKeyPacket && revision) {
          link = { LinkID: file.id!, ParentLinkID: ex.parent, NodeKey: ex.nodeKey, NodePassphrase: ex.nodePassphrase };
        } else {
          const l = await getLink(s, file.id!);
          if (!l.FileProperties?.ActiveRevision) throw new DriverError("NOT_FOUND", "file has no active revision");
          link = l;
          contentKeyPacket = l.FileProperties.ContentKeyPacket;
          revision = l.FileProperties.ActiveRevision.ID;
          xattr = l.FileProperties.ActiveRevision.XAttr;
        }
        const nodeKey = await linkKey(s, link);
        const [sessionKey] = await openpgp.decryptSessionKeys({
          message: await openpgp.readMessage({ binaryMessage: fromBase64(contentKeyPacket!) }),
          decryptionKeys: nodeKey,
        });
        if (!sessionKey?.algorithm) throw new DriverError("UPSTREAM", "cannot decrypt the file's content key");
        const sk = { data: sessionKey.data, algorithm: sessionKey.algorithm };

        let total = file.size;
        let blockSizes: number[] | undefined;
        if (xattr) {
          try {
            const common = JSON.parse(await decryptText(xattr, [nodeKey]))?.Common;
            if (typeof common?.Size === "number") total = common.Size;
            if (Array.isArray(common?.BlockSizes)) blockSizes = common.BlockSizes;
          } catch {
            // no usable extended attributes: fall back to sequential seek
          }
        }
        const offset = Math.min(args.range?.offset ?? 0, total);
        const length = args.range?.length !== undefined ? Math.min(args.range.length, total - offset) : total - offset;
        const range = args.range ? { offset, length, total } : undefined;

        // First block index (1-based) and bytes to skip inside it.
        let index = 1;
        let skip = offset;
        if (blockSizes) {
          for (const bs of blockSizes) {
            if (skip < bs) break;
            skip -= bs;
            index++;
          }
        }

        let queue: Block[] = [];
        let nextFrom = index;
        let exhausted = false;
        let left = length;
        const nextBlock = async (): Promise<Block | undefined> => {
          if (!queue.length && !exhausted) {
            const rev = (
              await call("GET", `/drive/shares/${s.shareId}/files/${link.LinkID}/revisions/${revision}`, undefined, {
                FromBlockIndex: nextFrom,
                PageSize: BLOCK_PAGE,
              })
            ).Revision as { Blocks?: Block[] };
            queue = (rev.Blocks ?? []).filter((b) => b.Index >= nextFrom).sort((a, b) => a.Index - b.Index);
            if (queue.length < BLOCK_PAGE) exhausted = true;
            if (queue.length) nextFrom = queue[queue.length - 1].Index + 1;
          }
          return queue.shift();
        };

        const body = new ReadableStream<Uint8Array>({
          async pull(ctrl) {
            for (;;) {
              if (left <= 0) return ctrl.close();
              const b = await nextBlock();
              if (!b) {
                if (left > 0) return ctrl.error(new DriverError("UPSTREAM", "Proton file ended early"));
                return ctrl.close();
              }
              const res = await ctx.fetch(b.BareURL, { headers: { ...authHeaders(), "pm-storage-token": b.Token } });
              if (!res.ok) return ctrl.error(errorFromStatus(res.status, "block download failed"));
              const enc = new Uint8Array(await res.arrayBuffer());
              const hash = toBase64(new Uint8Array(await crypto.subtle.digest("SHA-256", enc)));
              if (b.Hash && hash !== b.Hash) return ctrl.error(new DriverError("UPSTREAM", "block hash verification failed"));
              const { data } = await openpgp.decrypt({
                message: await openpgp.readMessage({ binaryMessage: enc }),
                sessionKeys: sk,
                format: "binary",
              });
              let chunk = data as Uint8Array;
              if (skip) {
                const n = Math.min(skip, chunk.length);
                chunk = chunk.subarray(n);
                skip -= n;
              }
              if (!chunk.length) continue;
              if (chunk.length > left) chunk = chunk.subarray(0, left);
              left -= chunk.length;
              ctrl.enqueue(chunk);
              return;
            }
          },
        });
        return { body, size: length, range, contentType: mimeFromName(file.name) };
      },
    };
    return driver;
  },
});
