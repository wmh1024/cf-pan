/**
 * MEGA (mega.nz) driver, ported from OpenList's Mega_nz driver / go-mega.
 *
 * Everything on MEGA is client-side encrypted: the driver logs in (v1 or v2 key derivation),
 * RSA-decrypts the session id, fetches the whole node tree (`f`) and decrypts node keys and
 * names. Downloads are streamed through the Worker and decrypted with AES-CTR on the fly
 * (any byte range). Uploads encrypt with AES-CTR and compute MEGA's chunk MACs.
 */
import { DriverError, defineDriver, mimeFromName, type Driver, type Obj } from "@cf-pan/sdk";
import { Aes, fromWords, toWords } from "./aes";
import {
  b64,
  decryptAttr,
  decryptSessionId,
  encryptAttr,
  passwordKey,
  pbkdf2,
  randString,
  randomWords,
  solveHashcash,
  stringHash,
  totp,
  unb64,
  type Attr,
} from "./crypto";

interface Config {
  email: string;
  password: string;
  twoFACode: string;
  twoFASecret: string;
  moveToTrash: boolean;
}

const API = "https://g.api.mega.co.nz";
const TREE_TTL = 60_000;

const FILE = 0;
const FOLDER = 1;
const ROOT = 2;
const TRASH = 4;

interface Session {
  sid: string;
  /** Master key, base64url. */
  k: string;
}

interface FSNode {
  h: string;
  p: string;
  u: string;
  t: number;
  a: string;
  k: string;
  ts: number;
  su?: string;
  sk?: string;
  s?: number;
}

interface Node {
  h: string;
  p: string;
  t: number;
  name: string;
  size: number;
  ts: number;
  /** Decrypted compkey (32 bytes for files, 16 for folders). */
  key?: Uint8Array;
  attr?: Attr;
}

interface Tree {
  at: number;
  nodes: Map<string, Node>;
  children: Map<string, Node[]>;
  root: string;
  trash: string;
}

const ERRORS: Record<number, [DriverError["code"], string]> = {
  [-1]: ["UPSTREAM", "internal error"],
  [-2]: ["UPSTREAM", "invalid arguments"],
  [-3]: ["UPSTREAM", "try again"],
  [-4]: ["RATE_LIMITED", "rate limit reached"],
  [-5]: ["UPSTREAM", "upload failed"],
  [-6]: ["RATE_LIMITED", "too many concurrent IP addresses"],
  [-7]: ["UPSTREAM", "out of range"],
  [-8]: ["UPSTREAM", "upload URL expired"],
  [-9]: ["NOT_FOUND", "object not found"],
  [-10]: ["UPSTREAM", "circular linkage"],
  [-11]: ["FORBIDDEN", "access violation"],
  [-12]: ["ALREADY_EXISTS", "already exists"],
  [-13]: ["UPSTREAM", "incomplete resource"],
  [-14]: ["UPSTREAM", "decryption failed"],
  [-15]: ["UNAUTHORIZED", "invalid or expired session"],
  [-16]: ["FORBIDDEN", "user blocked"],
  [-17]: ["FORBIDDEN", "over quota"],
  [-18]: ["RATE_LIMITED", "temporarily unavailable"],
  [-19]: ["RATE_LIMITED", "too many connections"],
  [-24]: ["FORBIDDEN", "not enough quota"],
  [-26]: ["UNAUTHORIZED", "multi-factor authentication required"],
};

class MegaError extends DriverError {
  constructor(readonly errno: number) {
    const [code, msg] = ERRORS[errno] ?? ["UPSTREAM", "unknown error"];
    super(code, `mega error ${errno}: ${msg}`);
  }
}

/** go-mega getChunkSizes(): 128K, 256K … 1M, then 1M chunks. */
function chunkSizes(size: number): { pos: number; size: number }[] {
  const out: { pos: number; size: number }[] = [];
  let p = 0;
  for (let i = 1; size > 0; i++) {
    const c = Math.min(i <= 8 ? i * 131072 : 1048576, size);
    out.push({ pos: p, size: c });
    p += c;
    size -= c;
  }
  return out;
}

/** 16-byte AES-CTR counter block for absolute byte `pos` (block aligned). */
function ctrBlock(nonce: Uint8Array, pos: number): Uint8Array<ArrayBuffer> {
  const ctr = new Uint8Array(16);
  ctr.set(nonce.subarray(0, 8));
  const blk = Math.floor(pos / 16);
  const v = new DataView(ctr.buffer);
  v.setUint32(8, Math.floor(blk / 2 ** 32));
  v.setUint32(12, blk >>> 0);
  return ctr;
}

/** AES-CTR transform of `data` located at absolute offset `pos`. */
async function ctrXor(key: CryptoKey, nonce: Uint8Array, pos: number, data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const skip = pos % 16;
  const input = new Uint8Array(skip + data.length);
  input.set(data, skip);
  const out = await crypto.subtle.encrypt({ name: "AES-CTR", counter: ctrBlock(nonce, pos - skip), length: 64 }, key, input);
  return new Uint8Array(out, skip);
}

/** Read exactly `n` bytes from a reader (fewer only at end of stream). */
async function readExact(r: ReadableStreamDefaultReader<Uint8Array>, n: number, carry: { buf: Uint8Array }): Promise<Uint8Array<ArrayBuffer>> {
  const out = new Uint8Array(n);
  let got = 0;
  while (got < n) {
    if (!carry.buf.length) {
      const { done, value } = await r.read();
      if (done) break;
      carry.buf = value;
    }
    const take = Math.min(n - got, carry.buf.length);
    out.set(carry.buf.subarray(0, take), got);
    carry.buf = carry.buf.subarray(take);
    got += take;
  }
  return got === n ? out : out.slice(0, got);
}

export default defineDriver<Config>({
  manifest: {
    name: "mega",
    displayName: "MEGA",
    version: "1.0.0",
    sdk: 1,
    description: "MEGA (mega.nz) cloud storage. End-to-end encrypted, so downloads are decrypted and proxied by the Worker.",
    openlist: ["Mega_nz"],
    capabilities: { mkdir: true, rename: true, move: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "email", label: "Email", type: "string", required: true },
      { key: "password", label: "Password", type: "password", required: true },
      {
        key: "twoFACode",
        label: "2FA code",
        type: "string",
        help: "2FA 6-digit code, filling in the 2FA code alone will not support reloading driver",
      },
      { key: "twoFASecret", label: "2FA secret", type: "password", help: "2FA secret (base32). Lets the driver log in again by itself." },
      { key: "moveToTrash", label: "Move to trash", type: "boolean", default: true, help: "move to trash when deleting files" },
    ],
  },

  create(ctx) {
    const cfg = ctx.config;
    let session: Session | null = null;
    let loggingIn: Promise<Session> | null = null;
    let tree: Tree | null = null;
    let loadingTree: Promise<Tree> | null = null;

    async function rawApi(cmd: Record<string, unknown>, sid?: string): Promise<any> {
      let url = `${API}/cs?id=${Math.floor(Math.random() * 1e9)}`;
      if (sid) url += `&sid=${encodeURIComponent(sid)}`;
      const body = JSON.stringify([cmd]);
      let delay = 200;
      for (let attempt = 0; ; attempt++) {
        let res = await ctx.fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body });
        if (res.status === 402) {
          const challenge = res.headers.get("x-hashcash");
          const cash = challenge ? await solveHashcash(challenge, Date.now() + 20_000) : null;
          if (!cash) throw new DriverError("RATE_LIMITED", "MEGA requested a hashcash proof of work that could not be solved in time");
          res = await ctx.fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-hashcash": cash }, body });
        }
        if (!res.ok) {
          if (attempt < 3 && res.status >= 500) {
            await new Promise((r) => setTimeout(r, delay));
            delay *= 2;
            continue;
          }
          throw new DriverError(res.status === 402 || res.status === 429 ? "RATE_LIMITED" : "UPSTREAM", `MEGA API HTTP ${res.status}`);
        }
        const data = (await res.json()) as unknown;
        const v = Array.isArray(data) ? data[0] : data;
        if (typeof v === "number" && v < 0) {
          if (v === -3 && attempt < 5) {
            await new Promise((r) => setTimeout(r, delay));
            delay *= 2;
            continue;
          }
          throw new MegaError(v);
        }
        if (v && typeof v === "object" && typeof (v as { e?: number }).e === "number" && (v as { e: number }).e < 0) {
          throw new MegaError((v as { e: number }).e);
        }
        return v;
      }
    }

    async function login(): Promise<Session> {
      const email = cfg.email.trim().toLowerCase();
      const pre = await rawApi({ a: "us0", user: email });
      const version = Number(pre?.v ?? 0);
      if (version !== 1 && version !== 2) throw new DriverError("UNAUTHORIZED", `unsupported MEGA account version ${version}`);
      let mfa = cfg.twoFACode?.trim() || undefined;
      if (cfg.twoFASecret) {
        try {
          mfa = await totp(cfg.twoFASecret);
        } catch {
          throw new DriverError("INVALID_CONFIG", "invalid 2FA secret");
        }
      }
      let passkey: Uint8Array;
      const msg: Record<string, unknown> = { a: "us", user: email };
      if (version === 1) {
        passkey = passwordKey(cfg.password);
        msg.uh = stringHash(email, passkey);
      } else {
        if (!pre.s) throw new DriverError("UPSTREAM", "prelogin: no salt returned");
        const dk = await pbkdf2(cfg.password, unb64(pre.s));
        passkey = dk.subarray(0, 16);
        msg.uh = b64(dk.subarray(16));
        msg.sek = b64(crypto.getRandomValues(new Uint8Array(16)));
      }
      if (mfa) msg.mfa = mfa;
      let res: { k: string; privk: string; csid: string };
      try {
        res = await rawApi(msg);
      } catch (e) {
        if (e instanceof MegaError && (e.errno === -9 || e.errno === -2)) throw new DriverError("UNAUTHORIZED", "MEGA login failed: wrong email or password");
        throw e;
      }
      if (!res?.csid || !res.privk || !res.k) throw new DriverError("UNAUTHORIZED", "MEGA login failed: unexpected response");
      const master = new Aes(passkey).ecbDecrypt(unb64(res.k).subarray(0, 16));
      const sid = decryptSessionId(res.privk, res.csid, master);
      const s = { sid, k: b64(master) };
      await ctx.state.set("session", s);
      return s;
    }

    async function getSession(force = false): Promise<Session> {
      if (!force) {
        if (session) return session;
        const saved = await ctx.state.get<Session>("session");
        if (saved?.sid) return (session = saved);
      }
      loggingIn ??= login().finally(() => (loggingIn = null));
      return (session = await loggingIn);
    }

    /** Authenticated API call; re-logs in once on an expired session. */
    async function api(cmd: Record<string, unknown>): Promise<any> {
      const s = await getSession();
      try {
        return await rawApi(cmd, s.sid);
      } catch (e) {
        if (!(e instanceof MegaError && e.errno === -15)) throw e;
        await ctx.state.delete("session");
        session = null;
        return rawApi(cmd, (await getSession(true)).sid);
      }
    }

    const masterAes = async () => new Aes(unb64((await getSession()).k));

    async function loadTree(): Promise<Tree> {
      const res = (await api({ a: "f", c: 1 })) as { f?: FSNode[]; ok?: { h: string; k: string }[] };
      const master = await masterAes();
      const shareKeys = new Map<string, Uint8Array>();
      for (const sk of res.ok ?? []) shareKeys.set(sk.h, master.ecbDecrypt(unb64(sk.k)));
      const t: Tree = { at: Date.now(), nodes: new Map(), children: new Map(), root: "", trash: "" };
      for (const itm of res.f ?? []) {
        const node: Node = { h: itm.h, p: itm.p ?? "", t: itm.t, name: "", size: itm.s ?? 0, ts: itm.ts ?? 0 };
        if (itm.t === FILE || itm.t === FOLDER) {
          const parts = (itm.k ?? "").split(":");
          if (parts.length < 2) continue;
          const user = parts[0];
          const itemKey = unb64(parts[1].split("/")[0]);
          let compkey: Uint8Array;
          try {
            if (user === itm.u) compkey = master.ecbDecrypt(itemKey);
            else if (itm.su && itm.sk) {
              const sk = master.ecbDecrypt(unb64(itm.sk));
              shareKeys.set(itm.h, sk);
              compkey = new Aes(sk).ecbDecrypt(itemKey);
            } else {
              const sk = shareKeys.get(user);
              if (!sk) continue;
              compkey = new Aes(sk).ecbDecrypt(itemKey);
            }
          } catch {
            continue;
          }
          let key: Uint8Array;
          if (itm.t === FILE) {
            if (compkey.length < 32) continue;
            const w = toWords(compkey);
            key = fromWords([w[0] ^ w[4], w[1] ^ w[5], w[2] ^ w[6], w[3] ^ w[7]]);
          } else key = compkey.subarray(0, 16);
          const attr = decryptAttr(key, itm.a ?? "");
          node.name = attr?.n ?? "BAD ATTRIBUTE";
          node.attr = attr ?? undefined;
          node.key = compkey;
        } else if (itm.t === ROOT) t.root = itm.h;
        else if (itm.t === TRASH) t.trash = itm.h;
        t.nodes.set(node.h, node);
        if (node.p) {
          const list = t.children.get(node.p);
          if (list) list.push(node);
          else t.children.set(node.p, [node]);
        }
      }
      if (!t.root) throw new DriverError("UPSTREAM", "MEGA returned no root node");
      return t;
    }

    async function getTree(): Promise<Tree> {
      if (tree && Date.now() - tree.at < TREE_TTL) return tree;
      loadingTree ??= loadTree().finally(() => (loadingTree = null));
      return (tree = await loadingTree);
    }

    const invalidate = () => {
      tree = null;
    };

    const toObj = (n: Node): Obj => ({
      id: n.h,
      name: n.name,
      size: n.t === FILE ? n.size : 0,
      isDir: n.t !== FILE,
      modified: n.ts * 1000,
      created: n.ts * 1000,
      mime: n.t === FILE ? mimeFromName(n.name) : undefined,
      extra: n.key ? { k: b64(n.key), attr: n.attr ?? {} } : undefined,
    });

    /** Node key material, from the Obj or the tree. */
    async function keyOf(o: Obj): Promise<{ compkey: Uint8Array; attr: Attr }> {
      const k = o.extra?.k as string | undefined;
      if (k) return { compkey: unb64(k), attr: (o.extra?.attr as Attr) ?? {} };
      const n = (await getTree()).nodes.get(o.id!);
      if (!n?.key) throw new DriverError("NOT_FOUND", "node key not found");
      return { compkey: n.key, attr: n.attr ?? {} };
    }

    async function moveNode(h: string, to: string) {
      await api({ a: "m", n: h, t: to, i: randString(10) });
    }

    async function removeNode(h: string) {
      if (cfg.moveToTrash !== false) {
        const t = await getTree();
        if (!t.trash) throw new DriverError("UPSTREAM", "MEGA trash folder not found");
        await moveNode(h, t.trash);
      } else await api({ a: "d", n: h, i: randString(10) });
    }

    const driver: Driver = {
      async init() {
        await getTree();
      },

      async root() {
        const t = await getTree();
        return { id: t.root, name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const t = await getTree();
        // Same as OpenList: for duplicate names keep the most recent node.
        const byName = new Map<string, Node>();
        for (const n of t.children.get(dir.id!) ?? []) {
          if (n.t !== FILE && n.t !== FOLDER) continue;
          const prev = byName.get(n.name);
          if (!prev || n.ts > prev.ts) byName.set(n.name, n);
        }
        return [...byName.values()].map(toObj);
      },

      async link(file, args) {
        const { compkey } = await keyOf(file);
        const w = toWords(compkey);
        const key = await crypto.subtle.importKey(
          "raw",
          fromWords([w[0] ^ w[4], w[1] ^ w[5], w[2] ^ w[6], w[3] ^ w[7]]),
          "AES-CTR",
          false,
          ["encrypt"],
        );
        const nonce = fromWords([w[4], w[5]]);
        const g = (await api({ a: "g", g: 1, n: file.id, ssl: 2 })) as { g?: string; s?: number };
        if (!g?.g) throw new DriverError("UPSTREAM", "MEGA returned no download URL");
        const total = Number(g.s ?? file.size);
        const offset = Math.min(args.range?.offset ?? 0, total);
        const length = args.range?.length !== undefined ? Math.min(args.range.length, total - offset) : total - offset;
        const range = args.range ? { offset, length, total } : undefined;
        if (length <= 0) return { body: new Response(new Uint8Array(0)).body!, size: 0, range, contentType: mimeFromName(file.name) };
        const res = await ctx.fetch(`${g.g.replace(/^http:/, "https:")}/${offset}-${offset + length - 1}`);
        if (!res.ok || !res.body) throw new DriverError(res.status === 509 ? "FORBIDDEN" : "UPSTREAM", `MEGA download HTTP ${res.status}`);
        let pos = offset;
        const body = res.body.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            async transform(chunk, ctrl) {
              ctrl.enqueue(await ctrXor(key, nonce, pos, chunk));
              pos += chunk.length;
            },
          }),
        );
        return { body, size: length, range, contentType: mimeFromName(file.name) };
      },

      async mkdir(parent, name) {
        const ukey = fromWords(randomWords(4));
        const master = await masterAes();
        const res = await api({
          a: "p",
          t: parent.id,
          n: [{ h: "xxxxxxxx", t: FOLDER, a: encryptAttr(ukey, { n: name }), k: b64(master.ecbEncrypt(ukey)) }],
          i: randString(10),
        });
        invalidate();
        const f = (res as { f?: FSNode[] })?.f?.[0];
        return f ? { id: f.h, name, size: 0, isDir: true, modified: f.ts * 1000, extra: { k: b64(ukey), attr: { n: name } } } : undefined;
      },

      async rename(obj, newName) {
        const { compkey, attr } = await keyOf(obj);
        let key: Uint8Array = compkey;
        if (!obj.isDir) {
          const w = toWords(compkey);
          key = fromWords([w[0] ^ w[4], w[1] ^ w[5], w[2] ^ w[6], w[3] ^ w[7]]);
        }
        const master = await masterAes();
        await api({
          a: "a",
          attr: encryptAttr(key.subarray(0, 16), { ...attr, n: newName }),
          key: b64(master.ecbEncrypt(compkey)),
          n: obj.id,
          i: randString(10),
        });
        invalidate();
      },

      async move(obj, dstDir) {
        await moveNode(obj.id!, dstDir.id!);
        invalidate();
      },

      async remove(obj) {
        await removeNode(obj.id!);
        invalidate();
      },

      async put(dir, file) {
        let stream = file.stream;
        let size = file.size;
        if (size < 0) {
          const buf = await new Response(stream).arrayBuffer();
          size = buf.byteLength;
          stream = new Response(buf).body!;
        }
        const up = (await api({ a: "u", s: size, ssl: 2 })) as { p?: string };
        if (!up?.p) throw new DriverError("UPSTREAM", "MEGA returned no upload URL");
        const uploadUrl = up.p.replace(/^http:/, "https:");

        const ukey = randomWords(6);
        const kbytes = fromWords(ukey.slice(0, 4));
        const nonce = fromWords([ukey[4], ukey[5]]);
        const macIv = fromWords([ukey[4], ukey[5], ukey[4], ukey[5]]);
        const ctrKey = await crypto.subtle.importKey("raw", kbytes, "AES-CTR", false, ["encrypt"]);
        const cbcKey = await crypto.subtle.importKey("raw", kbytes, "AES-CBC", false, ["encrypt"]);
        const fileAes = new Aes(kbytes);

        const chunks = chunkSizes(size);
        if (!chunks.length) chunks.push({ pos: 0, size: 0 });
        const reader = stream.getReader();
        const carry = { buf: new Uint8Array(0) as Uint8Array };
        let metaMac = [0, 0, 0, 0];
        let handle = "";
        try {
          for (const c of chunks) {
            const plain = await readExact(reader, c.size, carry);
            if (plain.length !== c.size) throw new DriverError("UPSTREAM", "upload stream ended early");
            // Chunk MAC: CBC-MAC with IV = [n0,n1,n0,n1] over the zero padded chunk.
            let chunkMac = [0, 0, 0, 0];
            if (c.size) {
              const padded = new Uint8Array(Math.ceil(c.size / 16) * 16);
              padded.set(plain);
              const cbc = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv: macIv }, cbcKey, padded));
              chunkMac = toWords(cbc.subarray(padded.length - 16, padded.length));
            }
            metaMac = fileAes.encryptWords(metaMac.map((x, i) => x ^ chunkMac[i]));
            const enc = c.size ? await ctrXor(ctrKey, nonce, c.pos, plain) : new Uint8Array(0);
            let res: Response | undefined;
            for (let attempt = 0; attempt < 3; attempt++) {
              res = await ctx.fetch(`${uploadUrl}/${c.pos}`, { method: "POST", body: enc });
              if (res.ok) break;
              await res.body?.cancel();
            }
            if (!res?.ok) throw new DriverError("UPSTREAM", `MEGA upload HTTP ${res?.status}`);
            const text = await res.text();
            if (/^-\d+$/.test(text.trim())) throw new MegaError(Number(text.trim()));
            if (text) handle = text;
          }
        } finally {
          reader.releaseLock();
        }
        if (!handle) throw new DriverError("UPSTREAM", "MEGA upload returned no completion handle");

        const mac = [metaMac[0] ^ metaMac[1], metaMac[2] ^ metaMac[3]];
        const key = [ukey[0] ^ ukey[4], ukey[1] ^ ukey[5], ukey[2] ^ mac[0], ukey[3] ^ mac[1], ukey[4], ukey[5], mac[0], mac[1]];
        const master = await masterAes();
        const dup = (await getTree()).children.get(dir.id!)?.filter((n) => n.t === FILE && n.name === file.name) ?? [];
        await api({
          a: "p",
          t: dir.id,
          n: [{ h: handle, t: FILE, a: encryptAttr(kbytes, { n: file.name }), k: b64(master.ecbEncrypt(fromWords(key))) }],
        });
        // Overwrite semantics: drop older files with the same name.
        for (const d of dup) await removeNode(d.h);
        invalidate();
      },
    };
    return driver;
  },
});
