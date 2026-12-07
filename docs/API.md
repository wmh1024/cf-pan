# cf-pan HTTP API

All JSON endpoints live under `/api`. Responses:

- success → HTTP 2xx, body `{ "data": <payload> }`
- failure → HTTP 4xx/5xx, body `{ "error": { "code": "NOT_FOUND", "message": "…" } }`

Authentication: `Authorization: Bearer <token>` (JWT returned by login/setup).
Requests without a token are treated as the **guest** user when guest access is enabled.

All `path` values are **user-visible paths** (`/`, `/docs`, `/docs/a.pdf`), relative to the
user's `basePath`. Paths are always absolute, `/`-separated, without trailing slash.

## Types

```ts
type Role = "admin" | "user" | "guest";

interface User {
  id: number;            // 0 for guest
  username: string;
  role: Role;
  basePath: string;      // root the user is jailed to, e.g. "/" or "/team"
  perms: { write: boolean; delete: boolean; share: boolean };
  disabled?: boolean;
  createdAt?: number;
}

interface FileItem {
  name: string;
  path: string;          // user-visible path
  size: number;
  isDir: boolean;
  modified?: number;     // epoch ms
  mime?: string;
  thumb?: string;
  mountPoint?: boolean;  // true for a virtual folder that is a mount root
  url?: string;          // files only: signed download URL ("/d/…?sign=…"), usable in <img>/<video>/<a>
}

interface Capabilities {   // of the storage backing the listed directory
  mkdir?: boolean; rename?: boolean; move?: boolean; copy?: boolean;
  remove?: boolean; upload?: boolean; multipart?: boolean; range?: boolean;
}

interface DriverManifest {   // see packages/sdk/src/types.ts
  name: string; displayName: string; version: string; description?: string;
  openlist?: string[]; capabilities: Capabilities; defaultDownloadMode?: "redirect" | "proxy";
  config: ConfigField[]; remote?: boolean;
}
interface ConfigField {
  key: string; label: string;
  type: "string" | "password" | "number" | "boolean" | "select" | "text" | "url";
  required?: boolean; default?: string | number | boolean;
  options?: { label: string; value: string }[]; placeholder?: string; help?: string; secret?: boolean;
}

interface Mount {
  id: string;
  path: string;                       // absolute mount path, "/" allowed
  driver: string;                     // DriverManifest.name
  config: Record<string, unknown>;    // secret fields come back as "******"
  downloadMode: "redirect" | "proxy" | null;   // null = driver default
  disabled: boolean;
  order: number;
  remark: string;
  status: "ok" | "error" | "unknown";
  error?: string;
  updatedAt: number;
}

interface Share {
  id: string;            // public slug
  path: string;          // user-visible path of shared file/folder (owner's view)
  name: string;
  isDir: boolean;
  hasPassword: boolean;
  expiresAt: number | null;
  createdAt: number;
  views: number;
  creator: string;
}

interface Settings {
  siteTitle: string;
  guestEnabled: boolean;
  guestBasePath: string;
  linkExpiry: number;    // seconds a signed download URL stays valid, 0 = forever
  webdavEnabled: boolean;
  webdavRedirect: boolean; // WebDAV GET may 302 to the storage instead of proxying
  s3Enabled: boolean;      // S3-compatible API at /s3
  s3Buckets: { name: string; path: string }[]; // bucket → folder, relative to each user's base path
}
```

## Public

| Method | Path | Body / Query | Response |
|---|---|---|---|
| GET | `/api/public/info` | – | `{ siteTitle, guestEnabled, webdavEnabled, initialized, version }` |

`initialized === false` means no user exists yet → show the setup page.

## Auth

| Method | Path | Body | Response |
|---|---|---|---|
| POST | `/api/auth/setup` | `{ username, password }` | `{ token, user }` — only when not initialized; creates the admin and a default R2 mount at `/` |
| POST | `/api/auth/login` | `{ username, password }` | `{ token, user }` |
| GET | `/api/auth/me` | – | `{ user }` (guest user if anonymous and guest enabled; else 401) |
| POST | `/api/auth/password` | `{ oldPassword, newPassword }` | `{ token }` — all other sessions are signed out; use the new token |

## Files

| Method | Path | Body / Query | Response |
|---|---|---|---|
| GET | `/api/fs/list` | `?path=/a&refresh=1` | `{ path, items: FileItem[], capabilities: Capabilities }` |
| GET | `/api/fs/get` | `?path=/a/b.txt` | `{ item: FileItem }` |
| POST | `/api/fs/mkdir` | `{ path }` (full path of new dir) | `{}` |
| POST | `/api/fs/rename` | `{ path, name }` | `{}` |
| POST | `/api/fs/move` | `{ paths: string[], dst }` | `{}` |
| POST | `/api/fs/copy` | `{ paths: string[], dst }` | `{}` |
| POST | `/api/fs/remove` | `{ paths: string[] }` | `{}` |
| PUT | `/api/fs/put` | raw body; headers `X-Path: encodeURIComponent(fullFilePath)`, `Content-Length`, `Content-Type` | `{}` |
| POST | `/api/fs/multipart/init` | `{ path, size, mime }` | `{ token, partSize }` |
| PUT | `/api/fs/multipart/part` | `?token=…&part=N` (1-based), raw body | `{ etag }` |
| POST | `/api/fs/multipart/complete` | `{ token, parts: { partNumber, etag }[] }` | `{}` |
| POST | `/api/fs/multipart/abort` | `{ token }` | `{}` |

Upload strategy for clients: if `capabilities.multipart` and `size > 90 MiB` use multipart with
`partSize` (default 20 MiB); otherwise single `PUT /api/fs/put`. (Workers reject request bodies over
100 MB on Free/Pro plans.)

## Downloads

`GET /d/<encoded user path>?sign=<sig>` — streams or 302-redirects to the file. Honors `Range`.
Add `&dl=1` to force `Content-Disposition: attachment`. `FileItem.url` is already a complete URL.
Admins/users may also call `/d/...` with a Bearer token instead of `sign`.

## WebDAV

`/dav/` serves the same tree over WebDAV (class 1, plus dummy class-2 locks so Finder/Windows allow writes).

- Auth: HTTP Basic with cf-pan username/password (cached per isolate after the first PBKDF2 check).
  Anonymous requests get read-only guest access when guest mode is on; writes always return 401.
- Paths, base-path jail and `write`/`delete` permissions are the same as the JSON API.
  `MOVE` needs `write` + `delete`; overwriting an existing destination needs `delete`.
- Methods: OPTIONS, PROPFIND (Depth 0/1; `infinity` is served as 1), GET/HEAD (Range), PUT,
  MKCOL, DELETE, COPY, MOVE (with `Overwrite`), PROPPATCH (accepted, not stored), LOCK/UNLOCK.
- GET is proxied through the Worker unless the admin enables `webdavRedirect`.
- PUT bodies are limited by the Worker request size (100 MB on Free/Pro); WebDAV has no chunking.
- Settings: `webdavEnabled` (default true), `webdavRedirect` (default false); `/api/public/info` exposes `webdavEnabled`.

## S3-compatible API

`/s3` serves the tree to S3 clients (rclone, AWS CLI/SDKs, boto3, Cyberduck, …).

- Addressing: **path-style only**, endpoint `https://<host>/s3` → `https://<host>/s3/<bucket>/<key>`.
  Any region name is accepted (`auto`, `us-east-1`, …).
- Buckets: configured by the admin in `s3Buckets` (default `[{ name: "cf-pan", path: "/" }]`).
  Each bucket is a folder resolved inside the caller's base path. Buckets cannot be created or
  deleted over S3 (`CreateBucket` on a configured bucket succeeds as a no-op).
- Auth: AWS Signature V4, by header or presigned URL (up to 7 days). SigV2 and anonymous requests
  are rejected. Keys are per user (see below) and carry the user's `write`/`delete` permissions.
- Operations: ListBuckets, HeadBucket, GetBucketLocation, GetBucketVersioning, ListObjects v1/v2
  (`prefix`, `delimiter=/` or none, `max-keys`, `continuation-token`/`start-after`/`marker`,
  `encoding-type=url`), GetObject (Range, `If-Match`/`If-None-Match`, `response-*` overrides),
  HeadObject, PutObject (incl. `aws-chunked` streaming bodies), CopyObject, DeleteObject,
  DeleteObjects, CreateMultipartUpload / UploadPart / CompleteMultipartUpload /
  AbortMultipartUpload / ListMultipartUploads / ListParts (always empty).
- Folders: S3 has none. Missing parent folders are created on write; `PUT key/` (empty) creates a
  folder; `DELETE key/` removes a folder only when it is empty. Recursive listings (no delimiter)
  walk at most 40 folders per request and continue via the continuation token.
- ETag: the file's MD5 when the storage reports one (PutObject always returns the MD5 of the body),
  otherwise an opaque `"<mtime>-<size>"` token.
- Multipart: on R2 and S3 mounts parts go straight to the storage's own multipart API. For every
  other storage the parts are staged in the default R2 bucket (`BUCKET`, under `.cf-pan/`) and
  streamed to the target on completion; the Complete response keeps the connection alive with
  whitespace and reports failures as an `<Error>` document in the 200 body, as S3 does.
- Errors are S3 XML (`NoSuchKey`, `NoSuchBucket`, `AccessDenied`, `SignatureDoesNotMatch`, …).

### Access keys (`/api/s3keys`, signed-in users, not guests)

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/api/s3keys` | – | `{ enabled, buckets: {name,path}[], keys: { accessKey, name, createdAt, lastUsedAt }[] }` |
| POST | `/api/s3keys` | `{ name? }` | `{ accessKey, secretKey, name, createdAt, lastUsedAt }` (201; the secret is only returned here) |
| DELETE | `/api/s3keys/:accessKey` | – | `{}` |

At most 20 keys per user; deleting a user deletes their keys. The secret is stored in D1 in plain
form because SigV4 needs it as an HMAC key.

## Shares

| Method | Path | Body / Query | Response |
|---|---|---|---|
| GET | `/api/shares` | – | `Share[]` (own; admins: all) |
| POST | `/api/shares` | `{ path, password?, expiresIn? }` (seconds) | `Share` |
| DELETE | `/api/shares/:id` | – | `{}` |
| GET | `/api/s/:id` | `?path=/sub&password=…` | `{ share: { id, name, isDir, expiresAt }, path, items?: FileItem[], item?: FileItem }` |

`/api/s/:id` errors: `PASSWORD_REQUIRED` (401), `WRONG_PASSWORD` (403), `EXPIRED` (410).
`path` is relative to the shared folder. Item `url`s are signed and need no further auth.
Frontend route for public share pages: `/s/:id`.

## Admin (role `admin` only)

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/api/admin/drivers` | – | `DriverManifest[]` |
| GET | `/api/admin/mounts` | – | `Mount[]` |
| POST | `/api/admin/mounts` | `{ path, driver, config, downloadMode?, disabled?, order?, remark? }` | `Mount` |
| PUT | `/api/admin/mounts/:id` | same as POST; secret fields still equal to `"******"` are kept | `Mount` |
| DELETE | `/api/admin/mounts/:id` | – | `{}` |
| POST | `/api/admin/mounts/:id/test` | – | `{ ok: boolean, error?: string }` |
| GET | `/api/admin/users` | – | `User[]` |
| POST | `/api/admin/users` | `{ username, password, role, basePath, perms, disabled? }` | `User` |
| PUT | `/api/admin/users/:id` | same; `password` optional | `User` |
| DELETE | `/api/admin/users/:id` | – | `{}` |
| GET | `/api/admin/settings` | – | `Settings` |
| PUT | `/api/admin/settings` | `Partial<Settings>` | `Settings` |
