/**
 * S3-compatible API at /s3 (path-style: https://<host>/s3/<bucket>/<key>).
 *
 * Buckets are directories configured in site settings (`s3Buckets`), resolved inside each
 * user's base path. Requests are authenticated with AWS SigV4 using per-user access keys
 * (`s3_keys`), and keep the user's write/delete permissions.
 *
 * Supported: ListBuckets, HeadBucket, GetBucketLocation, ListObjects (v1/v2), Get/Head/Put/
 * Delete/CopyObject, DeleteObjects, multipart uploads (Create/UploadPart/Complete/Abort/
 * ListParts/ListMultipartUploads), presigned URLs, aws-chunked bodies.
 *
 * Multipart uploads go straight to the storage when it has S3 semantics (R2, S3 driver);
 * for any other storage the parts are staged in the default R2 bucket and streamed to the
 * target in one piece on completion.
 */
import { DriverError, basename, dirname, hashThrough, joinPath, sizedBody, toHex } from "@cf-pan/sdk";
import type { Context } from "hono";
import type { AppEnv, Env, Perms, User } from "../env";
import { rowToUser, toReal, type UserRow } from "../lib/auth";
import { randomId } from "../lib/crypto";
import { toApiError } from "../lib/http";
import { getSettings, type S3Bucket } from "../lib/settings";
import { SigV4Error, awsChunkedDecoder, parseSigV4, queryPairs } from "../lib/sigv4";
import { VFS, type Entry } from "../fs/vfs";
import { serveFile } from "./download";

const PREFIX = "/s3";
const NS = 'xmlns="http://s3.amazonaws.com/doc/2006-03-01/"';
const STAGING = ".cf-pan/s3-staging/";
/** Drivers whose own multipart API matches S3 (unknown total size, parts in any order). */
const NATIVE_MULTIPART = new Set(["r2", "s3"]);
/** Upper bound on directory listings per recursive ListObjects call (Workers subrequest limits). */
const MAX_WALK_DIRS = 40;

// ---------------------------------------------------------------------------
// Errors & XML
// ---------------------------------------------------------------------------

class S3Error extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

const x = (s: string) => s.replace(/[<>&"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const unx = (s: string) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&amp;/g, "&");

function xml(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`, {
    status,
    headers: { "content-type": "application/xml", ...headers },
  });
}

function errorXml(code: string, message: string, resource: string, requestId: string) {
  return `<Error><Code>${x(code)}</Code><Message>${x(message)}</Message><Resource>${x(resource)}</Resource><RequestId>${requestId}</RequestId></Error>`;
}

function toS3Error(err: unknown): S3Error {
  if (err instanceof S3Error) return err;
  if (err instanceof SigV4Error) return new S3Error(err.code === "RequestTimeTooSkewed" || err.code === "AccessDenied" || err.code === "SignatureDoesNotMatch" ? 403 : 400, err.code, err.message);
  const e = toApiError(err);
  switch (e.code) {
    case "NOT_FOUND":
      return new S3Error(404, "NoSuchKey", e.message);
    case "FORBIDDEN":
    case "UNAUTHORIZED":
      return new S3Error(403, "AccessDenied", e.message);
    case "NOT_SUPPORTED":
      return new S3Error(501, "NotImplemented", e.message);
    case "ALREADY_EXISTS":
      return new S3Error(409, "OperationAborted", e.message);
    default:
      return new S3Error(e.status >= 500 ? 500 : e.status, e.status >= 500 ? "InternalError" : "InvalidRequest", e.message);
  }
}

const isoDate = (ms?: number) => new Date(ms ?? 0).toISOString().replace(/\.\d{3}Z$/, ".000Z");

/** ETag: the real MD5 when the storage knows it; otherwise a stable token that is not mistaken for one. */
function etagOf(e: Pick<Entry, "hash" | "modified" | "size">): string {
  const md5 = e.hash?.md5;
  if (md5 && /^[0-9a-f]{32}$/i.test(md5)) return `"${md5.toLowerCase()}"`;
  return `"${(e.modified ?? 0).toString(16)}-${e.size.toString(16)}"`;
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

const lastUsedWrite = new Map<string, number>();

async function authenticate(c: Context<AppEnv>): Promise<User> {
  const sig = parseSigV4(c.req.raw);
  if (!sig) throw new S3Error(403, "AccessDenied", "anonymous access is not allowed; sign requests with a cf-pan S3 access key");
  const row = await c.env.DB.prepare("SELECT k.secret AS s3_secret, u.* FROM s3_keys k JOIN users u ON u.id = k.user_id WHERE k.access_key = ?")
    .bind(sig.accessKey)
    .first<UserRow & { s3_secret: string }>();
  if (!row) throw new S3Error(403, "InvalidAccessKeyId", "the access key ID does not exist");
  if (!(await sig.verify(row.s3_secret))) {
    throw new S3Error(403, "SignatureDoesNotMatch", "the request signature does not match; check the secret key and that the client uses path-style addressing");
  }
  if (row.disabled) throw new S3Error(403, "AccessDenied", "account is disabled");

  // Record usage at most every 10 minutes per isolate.
  const now = Date.now();
  if ((lastUsedWrite.get(sig.accessKey) ?? 0) < now - 600_000) {
    lastUsedWrite.set(sig.accessKey, now);
    c.executionCtx.waitUntil(
      c.env.DB.prepare("UPDATE s3_keys SET last_used_at = ? WHERE access_key = ?").bind(now, sig.accessKey).run().catch(() => {}),
    );
  }
  return rowToUser(row);
}

function need(user: User, perm: keyof Perms) {
  if (user.role !== "admin" && !user.perms[perm]) throw new S3Error(403, "AccessDenied", `your account lacks the "${perm}" permission`);
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

interface Target {
  bucket?: S3Bucket;
  bucketName?: string;
  key?: string;
}

function parseTarget(pathname: string): Target {
  const rest = pathname.slice(PREFIX.length).replace(/^\//, "");
  if (!rest) return {};
  const i = rest.indexOf("/");
  const bucketName = decodeURIComponent(i < 0 ? rest : rest.slice(0, i));
  if (i < 0 || i === rest.length - 1) return { bucketName };
  const key = rest
    .slice(i + 1)
    .split("/")
    .map((seg) => decodeURIComponent(seg))
    .join("/");
  return { bucketName, key };
}

function checkKey(key: string) {
  const segs = key.replace(/\/$/, "").split("/");
  if (key.length > 1024 || segs.some((s) => !s || s === "." || s === "..")) {
    throw new S3Error(400, "InvalidArgument", "object keys may not contain empty, '.' or '..' path segments");
  }
}

/** Absolute real path of a key inside a bucket, for this user. */
function realPath(user: User, bucket: S3Bucket, key = ""): string {
  if (key) checkKey(key);
  return toReal(user, joinPath(bucket.path, key.replace(/\/$/, "")));
}

async function tryStat(vfs: VFS, real: string): Promise<Entry | null> {
  try {
    return await vfs.stat(real);
  } catch (err) {
    if (DriverError.from(err).code === "NOT_FOUND") return null;
    throw err;
  }
}

/** S3 has no directories: create any missing parents of `real` (up to the bucket root). */
async function mkdirp(vfs: VFS, real: string, root: string) {
  const missing: string[] = [];
  let p = real;
  while (p !== root && p !== "/") {
    const e = await tryStat(vfs, p);
    if (e) {
      if (!e.isDir) throw new S3Error(409, "InvalidRequest", `${basename(p)} is a file, not a folder`);
      break;
    }
    missing.unshift(p);
    p = dirname(p);
  }
  for (const m of missing) {
    try {
      await vfs.mkdir(m);
    } catch (err) {
      if (DriverError.from(err).code !== "ALREADY_EXISTS") throw err;
    }
  }
}

/** Request body as a plain byte stream (undoing aws-chunked framing) and its decoded length. */
function requestBody(req: Request): { stream: ReadableStream<Uint8Array>; size: number } {
  const body = req.body ?? new Blob([]).stream();
  const sha = req.headers.get("x-amz-content-sha256") ?? "";
  const chunked = sha.startsWith("STREAMING-") || /aws-chunked/i.test(req.headers.get("content-encoding") ?? "");
  if (chunked) {
    const decoded = req.headers.get("x-amz-decoded-content-length");
    return { stream: body.pipeThrough(awsChunkedDecoder()), size: decoded ? Number(decoded) : -1 };
  }
  const len = req.headers.get("content-length");
  return { stream: body, size: len !== null ? Number(len) : -1 };
}

function contentType(req: Request): string | undefined {
  const t = req.headers.get("content-type");
  return t && t !== "binary/octet-stream" ? t : undefined;
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export async function s3(c: Context<AppEnv>): Promise<Response> {
  const requestId = randomId(16);
  const url = new URL(c.req.url);
  const resource = url.pathname.slice(PREFIX.length) || "/";
  try {
    const settings = await getSettings(c.env);
    if (!settings.s3Enabled) throw new S3Error(403, "AccessDenied", "the S3 API is disabled on this site");
    if (c.req.method === "OPTIONS") return new Response(null, { status: 204 });

    const user = await authenticate(c);
    const q = new Map(queryPairs(url.search));
    const target = parseTarget(url.pathname);
    const vfs = new VFS(c.env);

    if (!target.bucketName) {
      if (c.req.method !== "GET") throw new S3Error(405, "MethodNotAllowed", "method not allowed on the service");
      return listBuckets(user, settings.s3Buckets);
    }
    const bucket = settings.s3Buckets.find((b) => b.name === target.bucketName);
    if (!bucket) {
      // Creating a bucket that is already configured is a no-op; new ones are configured by an admin.
      throw new S3Error(404, "NoSuchBucket", `bucket "${target.bucketName}" does not exist (buckets are configured in cf-pan's site settings)`);
    }

    const res = target.key === undefined ? await bucketOp(c, vfs, user, bucket, q) : await objectOp(c, vfs, user, bucket, target.key, q);
    res.headers.set("x-amz-request-id", requestId);
    return res;
  } catch (err) {
    const e = toS3Error(err);
    if (e.status >= 500) console.error("s3", c.req.method, url.pathname, err);
    const body = c.req.method === "HEAD" ? null : `<?xml version="1.0" encoding="UTF-8"?>\n${errorXml(e.code, e.message, resource, requestId)}`;
    return new Response(body, {
      status: e.status,
      headers: { "content-type": "application/xml", "x-amz-request-id": requestId },
    });
  }
}

function listBuckets(user: User, buckets: S3Bucket[]): Response {
  const items = buckets.map((b) => `<Bucket><Name>${x(b.name)}</Name><CreationDate>${isoDate(0)}</CreationDate></Bucket>`).join("");
  return xml(
    `<ListAllMyBucketsResult ${NS}><Owner><ID>${user.id}</ID><DisplayName>${x(user.username)}</DisplayName></Owner><Buckets>${items}</Buckets></ListAllMyBucketsResult>`,
  );
}

const UNSUPPORTED_BUCKET = [
  "acl", "policy", "cors", "lifecycle", "tagging", "website", "logging", "encryption", "object-lock", "notification",
  "replication", "requestPayment", "accelerate", "ownershipControls", "publicAccessBlock", "versions", "analytics",
  "inventory", "metrics", "intelligent-tiering", "policyStatus",
];

async function bucketOp(c: Context<AppEnv>, vfs: VFS, user: User, bucket: S3Bucket, q: Map<string, string>): Promise<Response> {
  const root = realPath(user, bucket);
  switch (c.req.method) {
    case "HEAD": {
      const e = await tryStat(vfs, root);
      if (!e?.isDir) throw new S3Error(404, "NoSuchBucket", "bucket folder does not exist");
      return new Response(null, { headers: { "x-amz-bucket-region": "us-east-1" } });
    }
    case "PUT":
      if ([...q.keys()].length) throw new S3Error(501, "NotImplemented", "bucket configuration is not supported");
      return new Response(null, { headers: { location: `/${bucket.name}` } });
    case "DELETE":
      throw new S3Error(403, "AccessDenied", "buckets are managed in cf-pan's site settings");
    case "POST":
      if (q.has("delete")) return deleteObjects(c, vfs, user, bucket);
      throw new S3Error(501, "NotImplemented", "unsupported bucket operation");
    case "GET": {
      if (q.has("location")) return xml(`<LocationConstraint ${NS}></LocationConstraint>`);
      if (q.has("versioning")) return xml(`<VersioningConfiguration ${NS}/>`);
      if (q.has("uploads")) return listUploads(c.env, user, bucket, q);
      if (q.has("acl")) {
        return xml(
          `<AccessControlPolicy ${NS}><Owner><ID>${user.id}</ID><DisplayName>${x(user.username)}</DisplayName></Owner><AccessControlList><Grant><Grantee xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="CanonicalUser"><ID>${user.id}</ID></Grantee><Permission>FULL_CONTROL</Permission></Grant></AccessControlList></AccessControlPolicy>`,
        );
      }
      if (UNSUPPORTED_BUCKET.some((k) => q.has(k))) throw new S3Error(501, "NotImplemented", "this bucket sub-resource is not supported");
      return listObjects(vfs, bucket, root, q);
    }
    default:
      throw new S3Error(405, "MethodNotAllowed", "method not allowed");
  }
}

// ---------------------------------------------------------------------------
// ListObjects (v1 & v2)
// ---------------------------------------------------------------------------

interface Listed {
  key: string;
  entry?: Entry; // absent for common prefixes
}

async function listObjects(vfs: VFS, bucket: S3Bucket, root: string, q: Map<string, string>): Promise<Response> {
  const v2 = q.get("list-type") === "2";
  const prefix = q.get("prefix") ?? "";
  const delimiter = q.get("delimiter") ?? "";
  const maxKeys = Math.max(0, Math.min(1000, Number(q.get("max-keys") ?? 1000) || 0));
  const urlEncode = q.get("encoding-type") === "url";
  const enc = (s: string) => (urlEncode ? encodeURIComponent(s).replace(/%2F/g, "/") : s);

  // Lower bound: v2 continuation token (ours, opaque) / start-after; v1 marker.
  let after = "";
  let inclusive = false;
  const token = q.get("continuation-token");
  if (v2 && token) {
    try {
      const t = atob(token.replace(/-/g, "+").replace(/_/g, "/"));
      inclusive = t.startsWith(">=");
      after = decodeURIComponent(t.slice(inclusive ? 2 : 1));
    } catch {
      throw new S3Error(400, "InvalidArgument", "invalid continuation token");
    }
  } else {
    after = (v2 ? q.get("start-after") : q.get("marker")) ?? "";
  }
  const beyond = (k: string) => (inclusive ? k >= after : k > after);
  /** True when every key under `dirPrefix` (which ends in "/") is at or below the bound. */
  const subtreeDone = (dirPrefix: string) => !!after && after > dirPrefix && !after.startsWith(dirPrefix);

  const out: Listed[] = [];
  let truncated = false;
  let resume: { key: string; inclusive: boolean } | null = null;

  // Start from the deepest directory named by the prefix.
  const dirPart = prefix.slice(0, prefix.lastIndexOf("/") + 1);
  if (dirPart) {
    try {
      checkKey(dirPart);
    } catch {
      return listResult();
    }
  }
  const startDir = dirPart ? joinPath(root, dirPart.slice(0, -1)) : root;

  const listDir = async (real: string): Promise<Entry[] | null> => {
    try {
      const { items } = await vfs.list(real);
      // Order as S3 would: by key, where a folder sorts as "name/".
      return items.sort((a, b) => {
        const ka = a.isDir ? a.name + "/" : a.name;
        const kb = b.isDir ? b.name + "/" : b.name;
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
    } catch (err) {
      if (DriverError.from(err).code === "NOT_FOUND") return null;
      throw err;
    }
  };

  if (maxKeys > 0) {
    if (delimiter === "/") {
      const items = (await listDir(startDir)) ?? [];
      for (const e of items) {
        const key = dirPart + e.name + (e.isDir ? "/" : "");
        if (!key.startsWith(prefix) || !beyond(key)) continue;
        if (out.length >= maxKeys) {
          truncated = true;
          break;
        }
        out.push(e.isDir ? { key } : { key, entry: e });
      }
      if (truncated) resume = { key: out[out.length - 1].key, inclusive: false };
    } else {
      // Recursive: depth-first in key order, pruning subtrees entirely below the bound.
      let budget = MAX_WALK_DIRS;
      const walk = async (real: string, keyPrefix: string): Promise<boolean> => {
        if (budget-- <= 0) {
          resume = { key: keyPrefix, inclusive: true };
          return false;
        }
        const items = (await listDir(real)) ?? [];
        for (const e of items) {
          const key = keyPrefix + e.name;
          if (e.isDir) {
            const dp = key + "/";
            if (!(dp.startsWith(prefix) || prefix.startsWith(dp))) continue;
            if (subtreeDone(dp)) continue;
            if (!(await walk(joinPath(real, e.name), dp))) return false;
          } else {
            if (!key.startsWith(prefix) || !beyond(key)) continue;
            if (out.length >= maxKeys) {
              resume = { key: out[out.length - 1].key, inclusive: false };
              return false;
            }
            out.push({ key, entry: e });
          }
        }
        return true;
      };
      truncated = !(await walk(startDir, dirPart));
    }
  }

  return listResult();

  function listResult(): Response {
    const contents = out
      .filter((o) => o.entry)
      .map(
        (o) =>
          `<Contents><Key>${x(enc(o.key))}</Key><LastModified>${isoDate(o.entry!.modified)}</LastModified><ETag>${x(etagOf(o.entry!))}</ETag><Size>${o.entry!.size}</Size><StorageClass>STANDARD</StorageClass></Contents>`,
      )
      .join("");
    const prefixes = out
      .filter((o) => !o.entry)
      .map((o) => `<CommonPrefixes><Prefix>${x(enc(o.key))}</Prefix></CommonPrefixes>`)
      .join("");
    const common = [
      `<Name>${x(bucket.name)}</Name>`,
      `<Prefix>${x(enc(prefix))}</Prefix>`,
      delimiter ? `<Delimiter>${x(enc(delimiter))}</Delimiter>` : "",
      `<MaxKeys>${maxKeys}</MaxKeys>`,
      urlEncode ? "<EncodingType>url</EncodingType>" : "",
      `<IsTruncated>${truncated}</IsTruncated>`,
    ].join("");
    if (v2) {
      const next =
        truncated && resume
          ? btoa((resume.inclusive ? ">=" : ">") + encodeURIComponent(resume.key)).replace(/\+/g, "-").replace(/\//g, "_")
          : "";
      return xml(
        `<ListBucketResult ${NS}>${common}<KeyCount>${out.length}</KeyCount>${token ? `<ContinuationToken>${x(token)}</ContinuationToken>` : ""}${next ? `<NextContinuationToken>${next}</NextContinuationToken>` : ""}${q.get("start-after") ? `<StartAfter>${x(enc(q.get("start-after")!))}</StartAfter>` : ""}${contents}${prefixes}</ListBucketResult>`,
      );
    }
    // v1 can only resume after a key; for a walk cut short by the directory budget, resume
    // just before the next subtree (a key that sorts immediately below it).
    let nextMarker = "";
    if (truncated && resume) nextMarker = resume.inclusive ? resume.key.slice(0, -1) + "." : resume.key;
    return xml(
      `<ListBucketResult ${NS}>${common}<Marker>${x(enc(q.get("marker") ?? ""))}</Marker>${nextMarker ? `<NextMarker>${x(enc(nextMarker))}</NextMarker>` : ""}${contents}${prefixes}</ListBucketResult>`,
    );
  }
}

// ---------------------------------------------------------------------------
// Objects
// ---------------------------------------------------------------------------

async function objectOp(
  c: Context<AppEnv>,
  vfs: VFS,
  user: User,
  bucket: S3Bucket,
  key: string,
  q: Map<string, string>,
): Promise<Response> {
  const root = realPath(user, bucket);
  const real = realPath(user, bucket, key);
  const isDirKey = key.endsWith("/");
  const req = c.req.raw;

  switch (c.req.method) {
    case "HEAD":
    case "GET": {
      if (q.has("uploadId")) return listParts(c.env, user, bucket, key, q.get("uploadId")!);
      if (q.has("acl") || q.has("tagging")) {
        if (q.has("tagging")) return xml(`<Tagging ${NS}><TagSet/></Tagging>`);
        return xml(`<AccessControlPolicy ${NS}><Owner><ID>${user.id}</ID></Owner><AccessControlList/></AccessControlPolicy>`);
      }
      const e = await tryStat(vfs, real);
      if (!e || e.isDir !== isDirKey) throw new S3Error(404, "NoSuchKey", "the specified key does not exist");
      const meta = objectHeaders(e);
      if (isDirKey) return new Response(null, { headers: { ...meta, "content-length": "0", "content-type": "application/x-directory" } });

      const ifNoneMatch = req.headers.get("if-none-match");
      if (ifNoneMatch && ifNoneMatch.split(",").some((t) => t.trim() === meta.etag || t.trim() === "*")) {
        return new Response(null, { status: 304, headers: meta });
      }
      const ifMatch = req.headers.get("if-match");
      if (ifMatch && !ifMatch.split(",").some((t) => t.trim() === meta.etag || t.trim() === "*")) {
        throw new S3Error(412, "PreconditionFailed", "If-Match condition failed");
      }

      if (c.req.method === "HEAD") {
        return new Response(null, {
          headers: { ...meta, "content-length": String(e.size), "content-type": e.mime ?? "application/octet-stream", "accept-ranges": "bytes" },
        });
      }
      const res = await serveFile(req, c.env, real, { forceProxy: true });
      const out = new Response(res.body, res);
      for (const [k, v] of Object.entries(meta)) out.headers.set(k, v);
      out.headers.delete("content-security-policy");
      // Presigned-URL response overrides (e.g. a browser download with a chosen name).
      for (const h of ["content-type", "content-disposition", "cache-control", "content-language", "expires", "content-encoding"]) {
        const v = q.get(`response-${h}`);
        if (v) out.headers.set(h, v);
      }
      if (!q.has("response-content-disposition")) out.headers.delete("content-disposition");
      return out;
    }

    case "PUT": {
      need(user, "write");
      if (q.has("uploadId")) {
        if (req.headers.get("x-amz-copy-source")) throw new S3Error(501, "NotImplemented", "UploadPartCopy is not supported");
        return uploadPart(c, user, bucket, key, q.get("uploadId")!, Number(q.get("partNumber")));
      }
      if (q.has("acl") || q.has("tagging")) return new Response(null);
      const copySource = req.headers.get("x-amz-copy-source");
      if (copySource) return copyObject(c, vfs, user, bucket, key, copySource);

      if (isDirKey) {
        // Folder marker: create the directory (and its parents).
        await mkdirp(vfs, real, root);
        return new Response(null, { headers: { etag: '"d41d8cd98f00b204e9800998ecf8427e"' } });
      }
      const existing = await tryStat(vfs, real);
      if (existing?.isDir) throw new S3Error(409, "InvalidRequest", "a folder exists at this key");
      await mkdirp(vfs, dirname(real), root);
      const body = requestBody(req);
      const hashed = hashThrough("MD5", body.stream);
      hashed.digest.catch(() => {});
      await vfs.put(real, { size: body.size, mime: contentType(req), stream: hashed.stream });
      return new Response(null, { headers: { etag: `"${toHex(await hashed.digest)}"` } });
    }

    case "POST": {
      need(user, "write");
      if (q.has("uploads")) return createUpload(c, vfs, user, bucket, key, real, root);
      if (q.has("uploadId")) return completeUpload(c, vfs, user, bucket, key, q.get("uploadId")!);
      throw new S3Error(501, "NotImplemented", "unsupported object operation");
    }

    case "DELETE": {
      if (q.has("uploadId")) {
        need(user, "write");
        return abortUpload(c, user, bucket, key, q.get("uploadId")!);
      }
      need(user, "delete");
      await deleteKey(vfs, real, root, isDirKey);
      return new Response(null, { status: 204 });
    }

    default:
      throw new S3Error(405, "MethodNotAllowed", "method not allowed");
  }
}

function objectHeaders(e: Entry): Record<string, string> {
  return { etag: etagOf(e), "last-modified": new Date(e.modified ?? 0).toUTCString() };
}

/** S3 DeleteObject semantics: missing keys succeed; a folder is only removed when empty. */
async function deleteKey(vfs: VFS, real: string, root: string, isDirKey: boolean) {
  if (real === root) return;
  const e = await tryStat(vfs, real);
  if (!e || e.isDir !== isDirKey) return;
  if (e.isDir) {
    const { items } = await vfs.list(real, true);
    if (items.length) return;
  }
  await vfs.remove(real);
}

async function deleteObjects(c: Context<AppEnv>, vfs: VFS, user: User, bucket: S3Bucket): Promise<Response> {
  need(user, "delete");
  const body = await c.req.text();
  if (body.length > 2 * 1024 * 1024) throw new S3Error(400, "MalformedXML", "request body too large");
  const quiet = /<Quiet>\s*true\s*<\/Quiet>/i.test(body);
  const keys = [...body.matchAll(/<Object>([\s\S]*?)<\/Object>/g)].map((m) => unx(/<Key>([\s\S]*?)<\/Key>/.exec(m[1])?.[1] ?? ""));
  if (keys.length > 1000) throw new S3Error(400, "MalformedXML", "at most 1000 keys per request");
  const root = realPath(user, bucket);
  const results: string[] = [];
  for (const key of keys) {
    try {
      await deleteKey(vfs, realPath(user, bucket, key), root, key.endsWith("/"));
      if (!quiet) results.push(`<Deleted><Key>${x(key)}</Key></Deleted>`);
    } catch (err) {
      const e = toS3Error(err);
      results.push(`<Error><Key>${x(key)}</Key><Code>${e.code}</Code><Message>${x(e.message)}</Message></Error>`);
    }
  }
  return xml(`<DeleteResult ${NS}>${results.join("")}</DeleteResult>`);
}

async function copyObject(c: Context<AppEnv>, vfs: VFS, user: User, bucket: S3Bucket, key: string, source: string): Promise<Response> {
  const settings = await getSettings(c.env);
  // "bucket/key" or "/bucket/key", URL-encoded as a whole (clients differ on encoding "/"), maybe "?versionId=…".
  let src: string;
  try {
    src = decodeURIComponent(source.replace(/\?versionId=.*$/, "")).replace(/^\//, "");
  } catch {
    throw new S3Error(400, "InvalidArgument", "invalid x-amz-copy-source encoding");
  }
  const i = src.indexOf("/");
  if (i < 1 || i === src.length - 1) throw new S3Error(400, "InvalidArgument", "invalid x-amz-copy-source");
  const srcBucketName = src.slice(0, i);
  const srcKey = src.slice(i + 1);
  const srcBucket = settings.s3Buckets.find((b) => b.name === srcBucketName);
  if (!srcBucket) throw new S3Error(404, "NoSuchBucket", `bucket "${srcBucketName}" does not exist`);
  if (key.endsWith("/") || srcKey.endsWith("/")) throw new S3Error(400, "InvalidRequest", "folders cannot be copied with CopyObject");

  const srcReal = realPath(user, srcBucket, srcKey);
  const dstReal = realPath(user, bucket, key);
  const e = await tryStat(vfs, srcReal);
  if (!e || e.isDir) throw new S3Error(404, "NoSuchKey", "the source key does not exist");
  // Copying onto itself (metadata-only update) is a no-op here.
  if (srcReal !== dstReal) {
    await mkdirp(vfs, dirname(dstReal), realPath(user, bucket));
    await vfs.copyFileAs(srcReal, dstReal);
  }
  const copied = (await tryStat(vfs, dstReal)) ?? e;
  return xml(`<CopyObjectResult ${NS}><LastModified>${isoDate(copied.modified ?? Date.now())}</LastModified><ETag>${x(etagOf(copied))}</ETag></CopyObjectResult>`);
}

// ---------------------------------------------------------------------------
// Multipart uploads
// ---------------------------------------------------------------------------

interface UploadRow {
  id: string;
  user_id: number;
  bucket: string;
  key: string;
  path: string;
  mode: "native" | "staged";
  native_id: string | null;
  mime: string | null;
  created_at: number;
}

async function getUpload(env: Env, user: User, bucket: S3Bucket, key: string, id: string): Promise<UploadRow> {
  const row = await env.DB.prepare("SELECT * FROM s3_uploads WHERE id = ?").bind(id).first<UploadRow>();
  if (!row || row.user_id !== user.id || row.bucket !== bucket.name || row.key !== key) {
    throw new S3Error(404, "NoSuchUpload", "the specified multipart upload does not exist");
  }
  return row;
}

function stagingBucket(env: Env): R2Bucket {
  if (!env.BUCKET) throw new S3Error(501, "NotImplemented", "multipart uploads to this storage need the default R2 bucket (BUCKET binding) for staging");
  return env.BUCKET;
}

async function createUpload(c: Context<AppEnv>, vfs: VFS, user: User, bucket: S3Bucket, key: string, real: string, root: string): Promise<Response> {
  if (key.endsWith("/")) throw new S3Error(400, "InvalidRequest", "cannot upload to a folder key");
  const existing = await tryStat(vfs, real);
  if (existing?.isDir) throw new S3Error(409, "InvalidRequest", "a folder exists at this key");
  await mkdirp(vfs, dirname(real), root);

  const mime = contentType(c.req.raw) ?? null;
  const id = randomId(32);
  const info = await vfs.driverInfo(real);
  let mode: UploadRow["mode"];
  let nativeId: string | null = null;
  if (info.multipart && NATIVE_MULTIPART.has(info.driver)) {
    mode = "native";
    nativeId = (await vfs.multipartInit(real, -1, mime ?? undefined)).uploadId;
  } else {
    mode = "staged";
    nativeId = (await stagingBucket(c.env).createMultipartUpload(STAGING + id)).uploadId;
  }
  await c.env.DB.prepare(
    "INSERT INTO s3_uploads (id, user_id, bucket, key, path, mode, native_id, mime, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(id, user.id, bucket.name, key, real, mode, nativeId, mime, Date.now())
    .run();

  // Forget uploads abandoned for over a week (R2 expires their parts on its own).
  c.executionCtx.waitUntil(
    c.env.DB.prepare("DELETE FROM s3_uploads WHERE created_at < ?").bind(Date.now() - 7 * 86400_000).run().catch(() => {}),
  );

  return xml(
    `<InitiateMultipartUploadResult ${NS}><Bucket>${x(bucket.name)}</Bucket><Key>${x(key)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
  );
}

async function uploadPart(c: Context<AppEnv>, user: User, bucket: S3Bucket, key: string, id: string, partNumber: number): Promise<Response> {
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
    throw new S3Error(400, "InvalidArgument", "partNumber must be an integer between 1 and 10000");
  }
  const row = await getUpload(c.env, user, bucket, key, id);
  const body = requestBody(c.req.raw);
  let etag: string;
  if (row.mode === "native") {
    etag = (await new VFS(c.env).multipartPart(row.path, row.native_id!, partNumber, body.stream, body.size)).etag;
  } else {
    const up = stagingBucket(c.env).resumeMultipartUpload(STAGING + id, row.native_id!);
    etag = (await up.uploadPart(partNumber, (await sizedBody(body.stream, body.size)).body)).etag;
  }
  return new Response(null, { headers: { etag: `"${etag.replace(/"/g, "")}"` } });
}

function parseParts(body: string): { partNumber: number; etag: string }[] {
  const parts = [...body.matchAll(/<Part>([\s\S]*?)<\/Part>/g)].map((m) => ({
    partNumber: Number(/<PartNumber>\s*(\d+)\s*<\/PartNumber>/.exec(m[1])?.[1]),
    etag: unx(/<ETag>([\s\S]*?)<\/ETag>/.exec(m[1])?.[1] ?? "").replace(/"/g, "").trim(),
  }));
  if (!parts.length || parts.some((p) => !p.partNumber || !p.etag)) throw new S3Error(400, "MalformedXML", "invalid part list");
  for (let i = 1; i < parts.length; i++) {
    if (parts[i].partNumber <= parts[i - 1].partNumber) throw new S3Error(400, "InvalidPartOrder", "parts must be listed in ascending order");
  }
  return parts;
}

async function completeUpload(c: Context<AppEnv>, vfs: VFS, user: User, bucket: S3Bucket, key: string, id: string): Promise<Response> {
  const row = await getUpload(c.env, user, bucket, key, id);
  const parts = parseParts(await c.req.text());
  const etag = `"${toHex(crypto.getRandomValues(new Uint8Array(16)))}-${parts.length}"`;
  const result = `<CompleteMultipartUploadResult ${NS}><Location>${x(new URL(c.req.url).origin + PREFIX + "/" + bucket.name + "/" + key)}</Location><Bucket>${x(bucket.name)}</Bucket><Key>${x(key)}</Key><ETag>${x(etag)}</ETag></CompleteMultipartUploadResult>`;
  const done = () => c.env.DB.prepare("DELETE FROM s3_uploads WHERE id = ?").bind(id).run();

  if (row.mode === "native") {
    await vfs.multipartComplete(row.path, row.native_id!, parts);
    await done();
    return xml(result);
  }

  // Staged: join the parts in R2, then stream the result into the target storage. That can take
  // a while for big files, so answer right away and keep the connection alive with whitespace,
  // as S3 does; failures are reported as an <Error> document in the 200 body.
  const r2 = stagingBucket(c.env);
  const stagingKey = STAGING + id;
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const te = new TextEncoder();
  const work = (async () => {
    await writer.write(te.encode('<?xml version="1.0" encoding="UTF-8"?>\n'));
    const keepAlive = setInterval(() => writer.write(te.encode(" ")).catch(() => {}), 10_000);
    try {
      try {
        await r2.resumeMultipartUpload(stagingKey, row.native_id!).complete(parts);
      } catch (err) {
        // A retried Complete after the join succeeded but the copy failed: reuse the joined object.
        if (!(await r2.head(stagingKey))) throw err;
      }
      const obj = await r2.get(stagingKey);
      if (!obj) throw new DriverError("UPSTREAM", "staged object disappeared");
      await new VFS(c.env).put(row.path, { size: obj.size, mime: row.mime ?? undefined, stream: obj.body });
      await r2.delete(stagingKey);
      await done();
      clearInterval(keepAlive);
      await writer.write(te.encode(result));
    } catch (err) {
      clearInterval(keepAlive);
      console.error("s3 complete (staged)", err);
      const e = toS3Error(err);
      await writer.write(te.encode(errorXml(e.status >= 500 ? "InternalError" : e.code, e.message, `/${bucket.name}/${key}`, id)));
    } finally {
      await writer.close().catch(() => {});
    }
  })();
  c.executionCtx.waitUntil(work);
  return new Response(readable, { headers: { "content-type": "application/xml" } });
}

async function abortUpload(c: Context<AppEnv>, user: User, bucket: S3Bucket, key: string, id: string): Promise<Response> {
  const row = await getUpload(c.env, user, bucket, key, id);
  if (row.mode === "native") await new VFS(c.env).multipartAbort(row.path, row.native_id!).catch(() => {});
  else await stagingBucket(c.env).resumeMultipartUpload(STAGING + id, row.native_id!).abort().catch(() => {});
  await c.env.DB.prepare("DELETE FROM s3_uploads WHERE id = ?").bind(id).run();
  return new Response(null, { status: 204 });
}

async function listParts(env: Env, user: User, bucket: S3Bucket, key: string, id: string): Promise<Response> {
  await getUpload(env, user, bucket, key, id);
  // Neither R2 nor the driver API can enumerate uploaded parts; clients only need this to resume.
  return xml(
    `<ListPartsResult ${NS}><Bucket>${x(bucket.name)}</Bucket><Key>${x(key)}</Key><UploadId>${id}</UploadId><PartNumberMarker>0</PartNumberMarker><NextPartNumberMarker>0</NextPartNumberMarker><MaxParts>1000</MaxParts><IsTruncated>false</IsTruncated></ListPartsResult>`,
  );
}

async function listUploads(env: Env, user: User, bucket: S3Bucket, q: Map<string, string>): Promise<Response> {
  const prefix = q.get("prefix") ?? "";
  const rows = await env.DB.prepare("SELECT * FROM s3_uploads WHERE user_id = ? AND bucket = ? ORDER BY key, created_at LIMIT 1000")
    .bind(user.id, bucket.name)
    .all<UploadRow>();
  const items = rows.results
    .filter((r) => r.key.startsWith(prefix))
    .map((r) => `<Upload><Key>${x(r.key)}</Key><UploadId>${r.id}</UploadId><Initiated>${isoDate(r.created_at)}</Initiated><StorageClass>STANDARD</StorageClass></Upload>`)
    .join("");
  return xml(
    `<ListMultipartUploadsResult ${NS}><Bucket>${x(bucket.name)}</Bucket><Prefix>${x(prefix)}</Prefix><MaxUploads>1000</MaxUploads><IsTruncated>false</IsTruncated>${items}</ListMultipartUploadsResult>`,
  );
}

