/**
 * cf-pan Driver Plugin SDK — core type definitions.
 *
 * See docs/PLUGIN_SPEC.md for the normative specification.
 */

/** Version of the driver contract. Bumped only on breaking changes. */
export const SDK_VERSION = 1 as const;

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

export type ConfigFieldType =
  | "string"
  | "password"
  | "number"
  | "boolean"
  | "select"
  | "text"
  | "url";

export interface ConfigField {
  /** Key in the config object passed to the driver. */
  key: string;
  /** Human readable label rendered in the admin UI. */
  label: string;
  type: ConfigFieldType;
  required?: boolean;
  default?: string | number | boolean;
  /** For `select` fields. */
  options?: { label: string; value: string }[];
  placeholder?: string;
  /** Help text shown under the field. Markdown links allowed. */
  help?: string;
  /**
   * Secret values are never returned to the browser after saving; the admin
   * UI shows a placeholder and only overwrites them when the user types a new value.
   * `password` fields are secret implicitly.
   */
  secret?: boolean;
}

export interface Capabilities {
  mkdir?: boolean;
  rename?: boolean;
  move?: boolean;
  copy?: boolean;
  remove?: boolean;
  /** Single-request streaming upload via `put`. */
  upload?: boolean;
  /** Chunked upload via `multipart` (needed for files above the Worker request size limit). */
  multipart?: boolean;
  /** `link()` honours `args.range` (for `body` results) or the upstream URL supports HTTP Range. */
  range?: boolean;
}

export type DownloadMode = "redirect" | "proxy";

export interface DriverManifest {
  /** Unique, stable, lowercase id (`[a-z0-9][a-z0-9-]*`). Stored in the database — never rename. */
  name: string;
  displayName: string;
  version: string;
  description?: string;
  author?: string;
  homepage?: string;
  /** Must equal SDK_VERSION of the SDK the driver was built against. */
  sdk: typeof SDK_VERSION;
  /** OpenList driver names this plugin is equivalent to (used for the compatibility matrix). */
  openlist?: string[];
  capabilities: Capabilities;
  config: ConfigField[];
  /**
   * Recommended download mode. `redirect` = browser is sent a 302 to the upstream URL;
   * `proxy` = the Worker streams the bytes. Admins may override per mount,
   * except that links carrying `headers` are always proxied.
   */
  defaultDownloadMode?: DownloadMode;
}

// ---------------------------------------------------------------------------
// Objects
// ---------------------------------------------------------------------------

export interface Obj {
  /** Driver-specific id. Path-based drivers may omit it. */
  id?: string;
  name: string;
  /** Size in bytes; 0 for directories when unknown. */
  size: number;
  isDir: boolean;
  /** Last modification time, unix epoch milliseconds. */
  modified?: number;
  created?: number;
  mime?: string;
  /** Thumbnail URL reachable by the browser. */
  thumb?: string;
  /** Known hashes, e.g. `{ md5: "…", sha1: "…" }`. */
  hash?: Record<string, string>;
  /**
   * Mount-relative absolute path (`/`, `/a`, `/a/b.txt`).
   * Filled in by the host before an object is handed to the driver — drivers never need to set it.
   */
  path?: string;
  /** Opaque driver-private data. Kept in host memory/cache, never sent to clients. */
  extra?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Links (downloads)
// ---------------------------------------------------------------------------

export interface ByteRange {
  offset: number;
  /** Undefined = until end of file. */
  length?: number;
}

export interface LinkArgs {
  /** Requested range, if the client sent a Range header. */
  range?: ByteRange;
  /** Client IP (CF-Connecting-IP). Some upstreams bind links to an IP. */
  ip?: string;
  userAgent?: string;
}

export type Link =
  | {
      /** URL the bytes can be fetched from. */
      url: string;
      /**
       * Headers required when fetching `url`. If present, the host always proxies
       * (browsers cannot be redirected with custom headers).
       */
      headers?: Record<string, string>;
      /** Epoch ms after which the URL is invalid; used for link caching. */
      expiresAt?: number;
    }
  | {
      /** Raw bytes. The host streams them to the client. */
      body: ReadableStream<Uint8Array>;
      /** Total file size, if known. */
      size?: number;
      contentType?: string;
      /** Set when `body` already contains only `args.range`. */
      range?: { offset: number; length: number; total: number };
      etag?: string;
    };

// ---------------------------------------------------------------------------
// Uploads
// ---------------------------------------------------------------------------

export interface FileStream {
  name: string;
  /** Size in bytes, -1 if unknown. */
  size: number;
  mime?: string;
  stream: ReadableStream<Uint8Array>;
}

export interface MultipartUpload {
  /** Start an upload. Returns an opaque upload id. Optional preferred part size in bytes. */
  init(dir: Obj, name: string, size: number, mime?: string): Promise<{ uploadId: string; partSize?: number }>;
  /** Upload one part (1-based `partNumber`). Returns the part's etag. */
  part(
    dir: Obj,
    name: string,
    uploadId: string,
    partNumber: number,
    body: ReadableStream<Uint8Array>,
    size: number,
  ): Promise<{ etag: string }>;
  complete(
    dir: Obj,
    name: string,
    uploadId: string,
    parts: { partNumber: number; etag: string }[],
  ): Promise<Obj | void>;
  abort?(dir: Obj, name: string, uploadId: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

export interface Driver {
  /** Called once per driver instance before any other method. Validate config / refresh tokens here. */
  init?(): Promise<void>;
  /** Called when the instance is discarded (config changed / mount removed). Best-effort. */
  drop?(): Promise<void>;
  /** The mount root directory. Default: `{ id: config.rootId ?? "", name: "", isDir: true, size: 0 }`. */
  root?(): Promise<Obj>;
  /** List children of a directory. */
  list(dir: Obj): Promise<Obj[]>;
  /**
   * Optional fast path: resolve a mount-relative path directly. Return `null` if not found.
   * Without it the host resolves paths by walking `list()` (with caching).
   */
  get?(path: string): Promise<Obj | null>;
  /** Produce a way to read a file. */
  link(file: Obj, args: LinkArgs): Promise<Link>;

  mkdir?(parent: Obj, name: string): Promise<Obj | void>;
  rename?(obj: Obj, newName: string): Promise<Obj | void>;
  move?(obj: Obj, dstDir: Obj): Promise<Obj | void>;
  copy?(obj: Obj, dstDir: Obj): Promise<Obj | void>;
  remove?(obj: Obj): Promise<void>;
  put?(dir: Obj, file: FileStream): Promise<Obj | void>;
  multipart?: MultipartUpload;
}

// ---------------------------------------------------------------------------
// Host context
// ---------------------------------------------------------------------------

export interface KVState {
  get<T = unknown>(key: string): Promise<T | null>;
  /** `ttl` in seconds. */
  set(key: string, value: unknown, ttl?: number): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface Logger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

/**
 * Access to the whole cf-pan virtual file system, for "wrapper" drivers that build on
 * other mounts (alias, crypt, chunk, strm…). Paths are absolute cf-pan paths, not jailed
 * to any user. Objects returned carry `path` = that absolute path.
 */
export interface HostFS {
  list(path: string): Promise<Obj[]>;
  stat(path: string): Promise<Obj>;
  link(path: string, args?: LinkArgs): Promise<Link>;
  put(path: string, file: Omit<FileStream, "name">): Promise<void>;
  mkdir(path: string): Promise<void>;
  rename(path: string, newName: string): Promise<void>;
  move(path: string, dstDir: string): Promise<void>;
  copy(path: string, dstDir: string): Promise<void>;
  remove(path: string): Promise<void>;
}

export interface DriverContext<C = Record<string, unknown>> {
  /** Validated config, with defaults applied. */
  readonly config: C;
  readonly mount: { id: string; path: string };
  /** Persistent per-mount key/value store (tokens, cursors…). */
  readonly state: KVState;
  /**
   * Merge `patch` into the stored config and persist it (e.g. a rotated refresh token).
   * Also updates `ctx.config` in place.
   */
  saveConfig(patch: Partial<C>): Promise<void>;
  /** `fetch` to use for outbound requests. */
  fetch: typeof fetch;
  /**
   * Access a Worker binding by name (R2 bucket, KV, service…). Only available to
   * bundled plugins; returns undefined for remote plugins.
   */
  binding<T = unknown>(name: string): T | undefined;
  readonly log: Logger;
  /** Extend the request lifetime for background work. */
  waitUntil(promise: Promise<unknown>): void;
  /**
   * The host's virtual file system (bundled plugins only; undefined for remote plugins).
   * Calls into the driver's own mount are rejected to prevent recursion.
   */
  readonly fs?: HostFS;
}

export interface DriverPlugin<C = any> {
  manifest: DriverManifest;
  create(ctx: DriverContext<C>): Driver | Promise<Driver>;
}
