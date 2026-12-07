/**
 * Crypt: transparent rclone-compatible encryption on top of another cf-pan path
 * (port of OpenList's Crypt driver, which wraps rclone's crypt backend).
 *
 * Encrypted data lives under `remotePath` (any other mount); this driver lists it with
 * decrypted names/sizes, decrypts downloads on the fly (with Range support) and encrypts
 * uploads while streaming. Files are readable by `rclone` with the same password/salt.
 */
import {
  DriverError,
  defineDriver,
  fromBase64,
  joinPath,
  normalizePath,
  sha256Hex,
  toBase64,
  type Driver,
  type Obj,
} from "@cf-pan/sdk";
import {
  BLOCK_DATA_SIZE,
  BLOCK_SIZE,
  ByteReader,
  Cipher,
  CryptError,
  FILE_HEADER_SIZE,
  deriveKey,
  nonceAdd,
  parseHeader,
  type NameEncoding,
  type NameMode,
} from "./cipher";
import { openRange } from "./range";

interface Config {
  remotePath: string;
  filenameEncryption: NameMode;
  directoryNameEncryption: "false" | "true";
  password: string;
  salt: string;
  encryptedSuffix: string;
  filenameEncoding: NameEncoding;
  showHidden: boolean;
}

const OBFUSCATED_PREFIX = "___Obfuscated___";
// rclone's fixed key for "obscured" config values (fs/config/obscure).
const OBSCURE_KEY = new Uint8Array([
  0x9c, 0x93, 0x5b, 0x48, 0x73, 0x0a, 0x55, 0x4d, 0x6b, 0xfd, 0x7c, 0x63, 0xc8, 0x86, 0xa9, 0x2b,
  0xd3, 0x90, 0x19, 0x8e, 0xb8, 0x12, 0x8a, 0xfb, 0xf4, 0xde, 0x16, 0x2b, 0x8b, 0x95, 0xf6, 0x38,
]);

/** Accept values copied from an OpenList config ("___Obfuscated___" + rclone-obscured). */
async function reveal(value: string): Promise<string> {
  if (!value.startsWith(OBFUSCATED_PREFIX)) return value;
  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = fromBase64(value.slice(OBFUSCATED_PREFIX.length));
  } catch {
    throw new DriverError("INVALID_CONFIG", "obscured password/salt is not valid base64");
  }
  if (raw.length < 16) throw new DriverError("INVALID_CONFIG", "obscured password/salt is too short");
  const key = await crypto.subtle.importKey("raw", OBSCURE_KEY, "AES-CTR", false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({ name: "AES-CTR", counter: raw.slice(0, 16), length: 128 }, key, raw.slice(16));
  return new TextDecoder().decode(plain);
}

/** Small per-instance cache of file nonces so seeks don't re-read the header. */
const NONCE_CACHE_MAX = 512;

export default defineDriver<Config>({
  manifest: {
    name: "crypt",
    displayName: "Crypt",
    version: "1.0.0",
    sdk: 1,
    description: "rclone-compatible encryption layer on top of another cf-pan path.",
    openlist: ["Crypt"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "filenameEncryption", label: "Filename encryption", type: "select", required: true, default: "off", options: [
        { label: "off", value: "off" },
        { label: "standard", value: "standard" },
        { label: "obfuscate", value: "obfuscate" },
      ] },
      { key: "directoryNameEncryption", label: "Directory name encryption", type: "select", required: true, default: "false", options: [
        { label: "false", value: "false" },
        { label: "true", value: "true" },
      ] },
      { key: "remotePath", label: "Remote path", type: "string", required: true, placeholder: "/r2/encrypted", help: "This is where the encrypted data stores: an absolute cf-pan path on another mount (not inside this mount)." },
      { key: "password", label: "Password", type: "password", required: true, help: "the main password. Values copied from an OpenList config (`___Obfuscated___…`) are accepted too." },
      { key: "salt", label: "Salt", type: "password", help: "If you don't know what is salt, treat it as a second password. Optional but recommended (rclone's `password2`)." },
      { key: "encryptedSuffix", label: "Encrypted suffix", type: "string", required: true, default: ".bin", help: "for advanced user only! encrypted files will have this suffix (used when filename encryption is off)" },
      { key: "filenameEncoding", label: "Filename encoding", type: "select", required: true, default: "base64", options: [
        { label: "base64", value: "base64" },
        { label: "base32", value: "base32" },
        { label: "base32768", value: "base32768" },
      ], help: "for advanced user only! Note that rclone itself defaults to base32." },
      { key: "showHidden", label: "Show hidden", type: "boolean", default: true, help: "show hidden directories and files" },
    ],
  },

  create(ctx) {
    const fs = ctx.fs;
    if (!fs) throw new DriverError("INVALID_CONFIG", "crypt needs access to other mounts and cannot run as a remote plugin");
    const cfg = ctx.config;
    const remoteRoot = normalizePath(cfg.remotePath || "");
    if (!cfg.remotePath) throw new DriverError("INVALID_CONFIG", "remote path is required");
    const own = normalizePath(ctx.mount.path);
    if (own === "/" || remoteRoot === own || remoteRoot.startsWith(own + "/")) {
      throw new DriverError("INVALID_CONFIG", "remote path must not be inside this mount");
    }
    const suffix = cfg.encryptedSuffix || ".bin";
    if (!/^[.][A-Za-z0-9-_]{2,}$/.test(suffix)) throw new DriverError("INVALID_CONFIG", "EncryptedSuffix is Illegal");
    if (!cfg.password) throw new DriverError("INVALID_CONFIG", "password is required");

    let cipher!: Cipher;
    const nonces = new Map<string, Uint8Array>();

    /** Mount-relative path → absolute path of the encrypted object. */
    const encryptPath = (path: string, isDir: boolean) => {
      const segs = normalizePath(path).split("/").filter(Boolean);
      const enc = segs.map((s, i) => (i === segs.length - 1 && !isDir ? cipher.encryptFileName(s) : cipher.encryptDirName(s)));
      return joinPath(remoteRoot, ...enc);
    };
    const remoteOf = (o: Obj) => (typeof o.extra?.remote === "string" ? o.extra.remote : encryptPath(o.path ?? "/", o.isDir));

    /** Decrypted view of an object of the remote listing, or null if it isn't ours. */
    const decrypt = (o: Obj, remote: string): Obj | null => {
      let name: string;
      let size = o.size;
      try {
        if (o.isDir) {
          name = cipher.decryptDirName(o.name);
        } else {
          size = Cipher.decryptedSize(o.size);
          name = cipher.decryptFileName(o.name);
        }
      } catch (err) {
        if (!(err instanceof CryptError)) throw err;
        // Folders that only exist because another mount lives below are shown as-is.
        if (o.isDir && (o as { mountPoint?: boolean }).mountPoint) name = o.name;
        else return null;
      }
      return { name, size: o.isDir ? 0 : size, isDir: o.isDir, modified: o.modified, created: o.created, extra: { remote } };
    };

    async function fileNonce(remote: string, file: Obj): Promise<Uint8Array> {
      const key = `${remote}\u0000${file.size}\u0000${file.modified ?? ""}`;
      const hit = nonces.get(key);
      if (hit) return hit.slice();
      const header = await new ByteReader(await openRange(fs!, ctx.fetch, remote, 0, FILE_HEADER_SIZE)).readFull(FILE_HEADER_SIZE);
      const nonce = parseHeader(header);
      if (nonces.size >= NONCE_CACHE_MAX) nonces.delete(nonces.keys().next().value!);
      nonces.set(key, nonce);
      return nonce.slice();
    }

    const cryptErr = (err: unknown): never => {
      if (err instanceof CryptError) throw new DriverError("UPSTREAM", err.message);
      throw err;
    };

    const driver: Driver = {
      async init() {
        const password = await reveal(cfg.password);
        const salt = await reveal(cfg.salt || "");
        // scrypt is CPU heavy: cache the derived key per mount, keyed by a fingerprint of the inputs.
        const fp = await sha256Hex(`${password}\u0000${salt}`);
        const cached = await ctx.state.get<{ fp: string; key: string }>("derived_key");
        let key: Uint8Array;
        if (cached?.fp === fp) {
          key = fromBase64(cached.key);
        } else {
          key = deriveKey(password, salt);
          await ctx.state.set("derived_key", { fp, key: toBase64(key) });
        }
        cipher = new Cipher(key, {
          mode: cfg.filenameEncryption,
          dirNameEncrypt: cfg.directoryNameEncryption === "true",
          encoding: cfg.filenameEncoding || "base64",
          suffix,
        });
      },

      async get(path) {
        const name = path.slice(path.lastIndexOf("/") + 1);
        // Same guess as OpenList: names without a dot are tried as folders first.
        const folderFirst = !name.includes(".");
        for (const isDir of [folderFirst, !folderFirst]) {
          const remote = encryptPath(path, isDir);
          let o: Obj;
          try {
            o = await fs.stat(remote);
          } catch (err) {
            if (DriverError.from(err).code === "NOT_FOUND") continue;
            throw err;
          }
          if (o.isDir !== isDir) continue;
          const d = decrypt(o, remote);
          // Like OpenList, fall back to the raw size/name if it doesn't decrypt.
          return d ? { ...d, name } : { name, size: o.size, isDir: o.isDir, modified: o.modified, created: o.created, extra: { remote } };
        }
        return null;
      },

      async list(dir) {
        const remoteDir = remoteOf(dir);
        const out: Obj[] = [];
        for (const o of await fs.list(remoteDir)) {
          const d = decrypt(o, joinPath(remoteDir, o.name));
          if (!d) continue;
          if (!cfg.showHidden && d.name.startsWith(".")) continue;
          out.push(d);
        }
        return out;
      },

      async link(file, args) {
        const remote = remoteOf(file);
        const total = file.size;
        const encSize = Cipher.encryptedSize(total);
        const offset = Math.min(args.range?.offset ?? 0, total);
        const length = Math.min(args.range?.length ?? total - offset, total - offset);
        const range = args.range ? { offset, length, total } : undefined;

        const blocks = Math.floor(offset / BLOCK_DATA_SIZE);
        const discard = offset % BLOCK_DATA_SIZE;
        const uOffset = FILE_HEADER_SIZE + blocks * BLOCK_SIZE;
        const uEnd = Math.min(encSize, FILE_HEADER_SIZE + Math.ceil((offset + length) / BLOCK_DATA_SIZE) * BLOCK_SIZE);

        try {
          let nonce: Uint8Array;
          let reader: ByteReader;
          if (offset === 0) {
            // One request: header + the blocks we need.
            reader = new ByteReader(await openRange(fs, ctx.fetch, remote, 0, uEnd));
            nonce = parseHeader(await reader.readFull(FILE_HEADER_SIZE));
          } else {
            nonce = await fileNonce(remote, file);
            reader = new ByteReader(await openRange(fs, ctx.fetch, remote, uOffset, Math.max(0, uEnd - uOffset)));
          }
          nonceAdd(nonce, blocks);
          return { body: cipher.decryptStream(reader, nonce, discard, length), size: total, range };
        } catch (err) {
          return cryptErr(err);
        }
      },

      async mkdir(parent, name) {
        await fs.mkdir(joinPath(remoteOf(parent), cipher.encryptDirName(name)));
      },

      async rename(obj, newName) {
        await fs.rename(remoteOf(obj), obj.isDir ? cipher.encryptDirName(newName) : cipher.encryptFileName(newName));
      },

      async move(obj, dstDir) {
        await fs.move(remoteOf(obj), remoteOf(dstDir));
      },

      async copy(obj, dstDir) {
        await fs.copy(remoteOf(obj), remoteOf(dstDir));
      },

      async remove(obj) {
        await fs.remove(remoteOf(obj));
      },

      async put(dir, file) {
        // Rapid upload is pointless for encrypted data; always stream.
        await fs.put(joinPath(remoteOf(dir), cipher.encryptFileName(file.name)), {
          size: file.size >= 0 ? Cipher.encryptedSize(file.size) : -1,
          mime: "application/octet-stream",
          stream: cipher.encryptStream(file.stream),
        });
      },
    };
    return driver;
  },
});
