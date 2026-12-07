<div align="center">

# ☁️ cf-pan

**An open-source cloud drive that runs on Cloudflare Workers**

R2 storage by default · 82 built-in storage drivers covering what OpenList supports · WebDAV · S3-compatible API · shadcn/ui interface

No servers. One command deploys it to Cloudflare's global edge network.

[简体中文](README.md) · **English**

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/haradakashiwa/cf-pan)

![File list](docs/images/en/files.png)

</div>

## ✨ Highlights

- **🚀 Serverless, zero ops**: the whole drive is a single Cloudflare Worker. Metadata lives in D1 and files go to R2 by default. No servers or containers, and the free plan is enough to run it.
- **🔌 82 storage drivers, OpenList-compatible**: 81 of the 86 drivers in OpenList's catalogue are ported natively as TypeScript plugins. 115, 123pan, Aliyun Drive, Quark, Baidu Netdisk, Tianyi Cloud, Thunder, PikPak, OneDrive, Google Drive, S3, WebDAV, FTP, MEGA and more all mount into one directory tree.
- **🧩 Open plugin spec**: a driver is just an object implementing methods like `list` and `link`. Bundle it with the app, or **deploy it as a separate Worker and hot-plug it through a Service Binding** without rebuilding the app. See the [plugin spec](docs/PLUGIN_SPEC.md).
- **🔐 rclone-compatible encryption**: the crypt driver adds end-to-end encryption on top of any storage. File names and contents are both encrypted, and the format is interoperable with rclone. Files are decrypted on the fly when downloaded, with seeking (Range) supported.
- **🗄 WebDAV and S3**: mount `https://your-domain/dav/` in Finder, Windows Explorer, Infuse and others. `https://your-domain/s3` is an S3-compatible API for rclone, the AWS CLI, Cyberduck and backup tools, with multipart uploads that get past the 100 MB request body limit. Both use the same permissions as the web UI.
- **🎨 Polished UI**: React 19 + Tailwind v4 + shadcn/ui, with dark mode, mobile layouts, and Chinese and English.

## 📸 Screenshots

| Grid view | Image preview |
|---|---|
| ![Grid view](docs/images/en/grid.png) | ![Image preview](docs/images/en/preview.png) |
| **Storage mounts** | **82 drivers, searchable** |
| ![Storage mounts](docs/images/en/mounts.png) | ![Driver picker](docs/images/en/drivers.png) |
| **Dark mode** | **Public share page (access code)** |
| ![Dark mode](docs/images/en/files-dark.png) | ![Share page](docs/images/en/share.png) |

<details>
<summary>More: site settings / mobile</summary>

| Site settings (WebDAV, S3) | Mobile |
|---|---|
| ![Site settings](docs/images/en/settings.png) | <img src="docs/images/en/mobile.png" width="320" alt="Mobile"> |

</details>

## 🧰 Features

**File management**
- Uploads with drag and drop, multiple files and progress. Large files are uploaded in parts automatically, getting past the 100 MB Workers request body limit
- New folder, rename, move, copy, delete and batch actions; list and grid views; sorting
- Previews for images, video, audio, text and code, and PDF
- Copy and move across storages, e.g. from OneDrive to R2, streamed through the Worker

**Storage and mounts**
- Mount many storages into one tree; mount points can be nested
- Per-mount download mode: 302 to a direct link (saves bandwidth) or proxy through the Worker (hides the origin)
- Video seeking (HTTP Range) and signed download links with a configurable lifetime
- Wrapper drivers: **alias** (merge folders), **crypt** (encryption), **chunk** (store large files in pieces) and **strm** (generate `.strm` files for media servers)

**Sharing and permissions**
- Share files or folders with an optional access code and expiry, with view counts
- Multiple users, each confined to their own root folder, with separate read, write, delete and share permissions
- Guest mode: anonymous read-only access to a chosen folder

**Protocols and integrations**
- WebDAV server (`/dav/`)
- S3-compatible API (`/s3`): SigV4 signatures and presigned URLs, per-user access keys, buckets mapped to folders by the admin, multipart uploads
- `openlist` bridge driver: storages that can't run on Workers (local disk, SFTP, SMB…) can be attached through a remote OpenList
- Complete HTTP API, see [docs/API.md](docs/API.md)
- UI in Simplified Chinese and English, following the browser language by default

## 🗂 Supported storage

| Category | Drivers |
|---|---|
| Object storage | Cloudflare R2 (default), S3-compatible (AWS / MinIO / B2 / OSS / COS…), Azure Blob, UpYun USS, Bunny Storage, IPFS |
| International drives | OneDrive (personal / app / share link), Google Drive, Google Photos, Dropbox, MEGA, Proton Drive, Yandex Disk, MediaFire, Degoo, TeraBox |
| Chinese drives | 115 (4 variants), 123pan (4), Aliyun Drive (4), Quark / UC (3), Baidu Netdisk, Baidu Photos, Tianyi Cloud (3), China Mobile Cloud, WoPan, Tencent Weiyun, Thunder (3), PikPak, Lanzou, iLanzou, CTFile, Doubao, WPS, Guangya, MoPan… |
| Self-hosted | WebDAV, FTP, Cloudreve v3 / v4, Seafile, KodBox, Emby, Teldrive, Misskey, OpenList / AList |
| Other | GitHub repos, GitHub Releases, CNB Releases, AutoIndex listings, URL tree |

The full list, each driver's capabilities (read/write, multipart upload, download mode) and a driver-by-driver comparison with OpenList are in **[docs/DRIVERS.md](docs/DRIVERS.md)**.

## 🚀 Deploy

### One-click deploy (recommended)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/haradakashiwa/cf-pan)

After you click the button, Cloudflare will:

1. Copy this repository to your GitHub / GitLab account;
2. Create the D1 database and R2 bucket and write them into the config;
3. Build the frontend, run the database migrations, deploy the Worker, and turn on automatic deploys for future commits (Workers Builds).

The wizard pre-fills the build command `pnpm run build` and the deploy command `pnpm run deploy`; keep the defaults. When it finishes, open the Worker URL. The first visit shows a setup page where you create the admin account, and R2 is mounted at `/` automatically.

> The signing key `JWT_SECRET` is optional: on first run a random key is generated and stored in D1. To set your own, add it after deploying under the Worker's Settings → Variables and Secrets.

### Manual deploy

You need Node 20+, pnpm 9+ and a Cloudflare account.

```bash
git clone https://github.com/haradakashiwa/cf-pan.git && cd cf-pan
pnpm install
npx wrangler login

npx wrangler d1 create cf-pan            # put the printed database_id into the root wrangler.jsonc
npx wrangler r2 bucket create cf-pan
npx wrangler secret put JWT_SECRET       # optional: generated and stored in D1 if unset

pnpm run build                           # build the frontend
pnpm run deploy                          # run D1 migrations and deploy the Worker
```

> Note it is `pnpm run deploy`. `pnpm deploy` is a pnpm built-in command and won't run this project's deploy script.

Open the Worker URL to finish setup, then add other storages under Admin → Storage mounts.

## 💻 Local development

```bash
pnpm install
pnpm db:migrate:local
pnpm dev      # wrangler dev (:8787) + vite (:5173); /api, /d, /dav and /s3 are proxied to 8787
```

If port 8787 is taken, use another pair of ports:

```bash
cd apps/server && npx wrangler dev --config ../../wrangler.jsonc --persist-to .wrangler/state --port 8799
cd apps/web && BACKEND_PORT=8799 npx vite --port 5180
```

Useful scripts:

| Command | Purpose |
|---|---|
| `pnpm typecheck` | Type-check all packages |
| `pnpm gen:plugins` | Regenerate the driver registry from `plugins/*` |
| `pnpm check:plugins` | Validate every driver manifest and that declared capabilities are implemented |
| `pnpm check:i18n` | Check that every UI string has an English translation |
| `pnpm docs:drivers` | Regenerate the driver table in `docs/DRIVERS.md` from driver manifests |

## 🗄 WebDAV

| Client | How to connect |
|---|---|
| macOS Finder | Go → Connect to Server, enter `https://your-domain/dav/` |
| Windows | Map network drive, enter `https://your-domain/dav/` |
| rclone | `rclone config` → webdav → vendor `other` |
| Infuse / nPlayer / Kodi | Add a WebDAV source |

The username and password are the same as for the web UI. In Site settings you can turn WebDAV on or off and choose whether downloads are proxied by the Worker or redirected (302) to direct links.

## 🪣 S3-compatible API

1. As admin, enable the API and configure buckets under Site settings → S3-compatible API. A `cf-pan` bucket mapped to each user's root folder exists by default.
2. Each user creates keys on the "S3 access keys" page in the sidebar. The secret is shown only once.
3. Configure the client for path-style addressing; any region name works:

```ini
# rclone.conf
[cf-pan]
type = s3
provider = Other
endpoint = https://your-domain/s3
access_key_id = CFP…
secret_access_key = …
force_path_style = true
```

```bash
aws s3 ls s3://cf-pan/ --endpoint-url https://your-domain/s3
```

- Let clients use multipart uploads for large files (rclone and the AWS CLI do by default). Parts go straight to the storage when the target is R2 or S3; for other storages they are staged in the default R2 bucket and written to the target in one go on completion.
- Only SigV4 is supported. For boto3, set `signature_version="s3v4"`.
- Supported operations are listed in [docs/API.md](docs/API.md#s3-compatible-api).

## 🔌 Writing a driver plugin

```ts
import { defineDriver } from "@cf-pan/sdk";

export default defineDriver<{ url: string }>({
  manifest: {
    name: "my-storage", displayName: "My Storage", version: "1.0.0", sdk: 1,
    capabilities: { range: true },
    config: [{ key: "url", label: "API URL", type: "url", required: true }],
  },
  create(ctx) {
    return {
      async list(dir) { /* return Obj[] */ return []; },
      async link(file) { return { url: `${ctx.config.url}/raw${file.path}` }; },
    };
  },
});
```

- **Bundled plugins**: put the package in `plugins/`, run `pnpm gen:plugins && pnpm install`, then redeploy.
- **Remote plugins**: `export const Driver = createRemoteDriver(plugin)`, deploy it as a separate Worker, then add a Service Binding to the main app and list it in `REMOTE_DRIVERS`. See the template in [examples/remote-driver](examples/remote-driver).

Full spec: **[docs/PLUGIN_SPEC.md](docs/PLUGIN_SPEC.md)**, covering the lifecycle, object model, downloads and uploads, error codes, runtime limits, and a porting guide for OpenList drivers.

## 🏗 Architecture

```
wrangler.jsonc  Worker config (D1, R2, static assets; read by the deploy button)
apps/server     Hono Worker: auth, virtual file system, mounts, download proxy, WebDAV, S3 API (metadata in D1)
apps/web        Vite + React 19 + Tailwind v4 + shadcn/ui (served as Workers Static Assets)
packages/sdk    @cf-pan/sdk: driver plugin SDK (types, errors, hash / stream helpers, remote plugin entry)
plugins/*       82 bundled drivers
examples/       remote plugin template
docs/           plugin spec · HTTP API · driver compatibility matrix
```

## ⚠️ Known limitations

- **Driver maturity**: third-party drivers are ported from OpenList's source and most **have not been verified with real accounts yet**, so treat them as beta and please open an issue if something breaks. R2 and alias / crypt / chunk / strm have end-to-end tests.
- **Large uploads**: some Chinese drives (115, 123pan, Quark, WPS…) require the whole file's hash before uploading, so those drivers currently cap single files at about 64–100 MB.
- **WebDAV uploads**: WebDAV has no chunking, so single files are limited by the Workers request body size (100 MB on Free / Pro). Use the web UI or S3 multipart uploads for larger files.
- **S3 API**: path-style addressing only; versioning, ACLs, lifecycle and other bucket configuration are not supported. Recursive listings without a delimiter walk folder by folder and are slow on remote drives.
- **Storage that can't run on Workers**: local disk, SFTP, SMB and HalalCloud (gRPC) need the `openlist` bridge; FTP only reaches public addresses; an SMB server can't be offered either.
- **Directory cache**: listings are cached for 30 seconds per isolate, so changes made through another edge location may need a refresh to show up.
- **Translations**: the UI is in Chinese and English; driver configuration labels come from each driver's manifest and are not translated.

## 🙏 Thanks

- [OpenList](https://github.com/OpenListTeam/OpenList): the driver ports are based on its implementations
- [rclone](https://github.com/rclone/rclone): the crypt encryption format
- [shadcn/ui](https://ui.shadcn.com), [Hono](https://hono.dev), [Cloudflare Workers](https://workers.cloudflare.com)

## 📄 License

[AGPL-3.0](LICENSE). Most drivers are ported from [OpenList](https://github.com/OpenListTeam/OpenList) (AGPL-3.0); third-party code sources are listed in [NOTICE](NOTICE).

Under the AGPL, if you modify cf-pan and offer it to others over a network, you must make the modified source available to those users.
