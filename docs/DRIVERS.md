# Storage drivers & OpenList compatibility

cf-pan reaches a storage in one of two ways:

1. **Native plugin.** A cf-pan driver talks to the storage directly from the Worker. See [PLUGIN_SPEC.md](./PLUGIN_SPEC.md) to write one.
2. **OpenList bridge.** The `openlist` plugin mounts a folder from a remote
   [OpenList](https://github.com/OpenListTeam/OpenList) (or AList v3) server. Run OpenList on
   a VPS, NAS or container, add the storage there, then mount it in cf-pan. **This works for every
   driver OpenList supports**, including the ones a Worker cannot run itself.

## Built-in native plugins

82 drivers, generated from their manifests by `pnpm docs:drivers`. "Multipart" = files larger than the
Worker request limit can be uploaded in parts. Links that need custom headers are always proxied, whatever the default.

| cf-pan plugin | Name | Write | Multipart | Default download | OpenList equivalent |
|---|---|---|---|---|---|
| `115` | 115网盘 | ✅ | – | proxy | `115 Cloud` |
| `115-open` | 115开放平台 | ✅ | – | proxy | `115 Open` |
| `115-share` | 115分享 | read-only | – | proxy | `115 Share` |
| `123` | 123云盘 | ✅ | – | proxy | `123Pan` |
| `123-link` | 123云盘直链 | read-only | – | redirect | `123PanLink` |
| `123-open` | 123云盘开放平台 | ✅ | – | redirect | `123 Open` |
| `123-share` | 123云盘分享 | read-only | – | proxy | `123PanShare` |
| `139` | 中国移动云盘 | ✅ | ✅ | redirect | `139Yun` |
| `189` | 天翼云盘 | ✅ | ✅ | redirect | `189Cloud` |
| `189-tv` | 天翼云盘 TV | ✅ | – | proxy | `189CloudTV` |
| `189pc` | 天翼云盘客户端 | ✅ | ✅ | redirect | `189CloudPC` |
| `alias` | Alias | ✅ | – | proxy | `Alias` |
| `alidoc` | 钉钉文档 | ✅ | ✅ | proxy | `AliDoc` |
| `aliyundrive` | 阿里云盘 | ✅ | ✅ | proxy | `Aliyundrive` |
| `aliyundrive-open` | 阿里云盘 Open | ✅ | ✅ | redirect | `AliyundriveOpen` |
| `aliyundrive-share` | 阿里云盘分享 | read-only | – | proxy | `AliyundriveShare` |
| `autoindex` | AutoIndex | read-only | – | redirect | `AutoIndex` |
| `azure-blob` | Azure Blob Storage | ✅ | ✅ | redirect | `Azure Blob Storage` |
| `baidu-netdisk` | 百度网盘 | ✅ | ✅ | proxy | `BaiduNetdisk` |
| `baidu-photo` | 一刻相册 | ✅ | – | proxy | `BaiduPhoto` |
| `bunny-storage` | Bunny Storage | ✅ | – | redirect | `Bunny Storage` |
| `chaoxing` | 超星小组盘 | ✅ | – | proxy | `ChaoXingGroupDrive` |
| `chunk` | Chunk | ✅ | ✅ | proxy | `Chunk` |
| `cloudflare-imgbed` | CloudFlare ImgBed | ✅ | ✅ | redirect | `cloudflare_imgbed` |
| `cloudreve` | Cloudreve | ✅ | ✅ | proxy | `Cloudreve` |
| `cloudreve-v4` | Cloudreve V4 | ✅ | ✅ | proxy | `Cloudreve V4` |
| `cnb-releases` | CNB Releases | ✅ | – | redirect | `CNB Releases` |
| `crypt` | Crypt | ✅ | – | proxy | `Crypt` |
| `ctfile` | 城通网盘 | ✅ | – | proxy | `CtFile` |
| `degoo` | Degoo | ✅ | – | redirect | `Degoo` |
| `doubao` | 豆包 | ✅ | ✅ | proxy | `Doubao` |
| `doubao-new` | 豆包 (新版) | ✅ | – | proxy | `DoubaoNew` |
| `doubao-share` | 豆包分享 | read-only | – | proxy | `DoubaoShare` |
| `dropbox` | Dropbox | ✅ | ✅ | redirect | `Dropbox` |
| `emby` | Emby | read-only | – | proxy | `Emby` |
| `febbox` | FebBox | ✅ | – | redirect | `FebBox` |
| `ftp` | FTP | ✅ | – | proxy | `FTP` |
| `github` | GitHub Repository | ✅ | – | redirect | `GitHub API` |
| `github-releases` | GitHub Releases | read-only | – | redirect | `GitHub Releases` |
| `google-drive` | Google Drive | ✅ | ✅ | proxy | `GoogleDrive` |
| `google-photo` | Google Photos | read-only | – | proxy | `GooglePhoto` |
| `guangyapan` | 光鸭云盘 | ✅ | ✅ | redirect | `GuangYaPan` |
| `halalcloud-open` | HalalCloud Open | ✅ | ✅ | redirect | `HalalCloudOpen` |
| `ilanzou` | 蓝奏云优享版 / 飞机盘 | ✅ | – | redirect | `ILanZou`, `FeijiPan` |
| `ipfs-api` | IPFS API | ✅ | – | redirect | `IPFS API` |
| `kodbox` | KodBox | ✅ | – | proxy | `KodBox` |
| `lanzou` | 蓝奏云 | ✅ | – | proxy | `Lanzou` |
| `lenovonas-share` | 联想个人云分享 | read-only | – | proxy | `LenovoNasShare` |
| `mediafire` | MediaFire | ✅ | – | proxy | `MediaFire` |
| `mediatrack` | MediaTrack | ✅ | ✅ | redirect | `MediaTrack` |
| `mega` | MEGA | ✅ | – | proxy | `Mega_nz` |
| `misskey` | Misskey | ✅ | – | redirect | `Misskey` |
| `mopan` | 魔盘 | ✅ | – | redirect | `MoPan` |
| `netease-music` | 网易云音乐 | ✅ | – | redirect | `NeteaseMusic` |
| `onedrive` | OneDrive / SharePoint | ✅ | ✅ | redirect | `OneDrive` |
| `onedrive-app` | OneDrive App | ✅ | ✅ | redirect | `OnedriveAPP` |
| `onedrive-sharelink` | OneDrive Sharelink | ✅ | ✅ | redirect | `Onedrive Sharelink` |
| `openlist` | OpenList / AList v3 | ✅ | – | redirect | `OpenList`, `AList V3` |
| `openlist-share` | OpenList Share | read-only | – | redirect | `OpenListShare` |
| `pikpak` | PikPak | ✅ | ✅ | redirect | `PikPak` |
| `pikpak-share` | PikPak 分享 | read-only | – | redirect | `PikPakShare` |
| `proton-drive` | Proton Drive | read-only | – | proxy | `ProtonDrive` |
| `quark-open` | 夸克网盘 Open | ✅ | – | proxy | `QuarkOpen` |
| `quark-uc` | 夸克网盘 / UC网盘 | ✅ | – | redirect | `Quark`, `UC` |
| `quark-uc-tv` | 夸克网盘 TV / UC网盘 TV | read-only | – | redirect | `QuarkTV`, `UCTV` |
| `r2` | Cloudflare R2 | ✅ | ✅ | proxy | `S3` |
| `s3` | S3 Compatible | ✅ | ✅ | redirect | `S3`, `Doge` |
| `seafile` | Seafile | ✅ | ✅ | redirect | `Seafile` |
| `strm` | Strm | read-only | – | proxy | `Strm` |
| `teambition` | Teambition | ✅ | ✅ | redirect | `Teambition` |
| `teldrive` | Teldrive | ✅ | ✅ | redirect | `Teldrive` |
| `terabox` | TeraBox | ✅ | ✅ | proxy | `Terabox` |
| `thunder` | 迅雷云盘 | ✅ | ✅ | proxy | `Thunder`, `ThunderExpert` |
| `thunder-browser` | 迅雷浏览器 | ✅ | ✅ | proxy | `ThunderBrowser`, `ThunderBrowserExpert` |
| `thunderx` | ThunderX | ✅ | ✅ | proxy | `ThunderX`, `ThunderXExpert` |
| `url-tree` | URL Tree | read-only | – | redirect | `UrlTree` |
| `uss` | 又拍云 USS | ✅ | ✅ | redirect | `USS` |
| `webdav` | WebDAV | ✅ | – | proxy | `WebDav` |
| `weiyun` | 腾讯微云 | ✅ | – | proxy | `WeiYun` |
| `wopan` | 联通云盘 | ✅ | – | redirect | `WoPan` |
| `wps` | WPS 云盘 | ✅ | – | proxy | `WPS` |
| `yandex-disk` | Yandex Disk | ✅ | – | redirect | `YandexDisk` |

## OpenList driver matrix

This matrix follows the directories under
[`OpenList/drivers`](https://github.com/OpenListTeam/OpenList/tree/main/drivers). It was checked against
`main` in December 2026, so re-check it when OpenList adds drivers.

Legend:

- **✅ native**: a built-in cf-pan plugin covers it (81 of 86 directories; `virtual` is not a storage).
- **Status of the port:** every native driver was ported from OpenList's Go source and typechecks, but most have
  **not yet been run against a live account**. Treat third-party drivers as beta and report issues. The wrapper
  drivers (alias, crypt, chunk, strm) and R2 are covered by end-to-end tests on a local Worker.
- **⛔ bridge only**: the storage cannot run natively in a Worker (reason given). It still works through the bridge.

| OpenList driver | Storage | Status | Notes |
|---|---|---|---|
| `115` | 115 cloud (cookie) | ✅ native | `115` |
| `115_open` | 115 Open Platform | ✅ native | `115-open` |
| `115_share` | 115 share links | ✅ native | `115-share` |
| `123` | 123pan | ✅ native | `123` |
| `123_link` | 123pan direct-link | ✅ native | `123-link` |
| `123_open` | 123pan Open Platform | ✅ native | `123-open` |
| `123_share` | 123pan share links | ✅ native | `123-share` |
| `139` | China Mobile Cloud (移动云盘) | ✅ native | `139` |
| `189` | China Telecom Cloud (天翼云盘) | ✅ native | `189` |
| `189_tv` | Tianyi Cloud TV API | ✅ native | `189-tv` |
| `189pc` | Tianyi Cloud PC API | ✅ native | `189pc` |
| `alias` | Merge several paths into one | ✅ native | `alias` |
| `alidoc` | Aliyun doc storage | ✅ native | `alidoc` |
| `alist_v3` | AList v3 server | ✅ native | `openlist` |
| `openlist` | OpenList server | ✅ native | `openlist` |
| `openlist_share` | OpenList share links | ✅ native | `openlist-share` |
| `aliyundrive` | Aliyun Drive (refresh token, web API) | ✅ native | `aliyundrive` |
| `aliyundrive_open` | Aliyun Drive Open Platform | ✅ native | `aliyundrive-open` |
| `aliyundrive_share` | Aliyun Drive share links | ✅ native | `aliyundrive-share` |
| `autoindex` | nginx/Apache directory index pages | ✅ native | `autoindex` |
| `azure_blob` | Azure Blob Storage | ✅ native | `azure-blob` |
| `baidu_netdisk` | Baidu Netdisk | ✅ native | `baidu-netdisk` |
| `baidu_photo` | Baidu Photo (一刻相册) | ✅ native | `baidu-photo` |
| `bunny_storage` | Bunny.net Storage | ✅ native | `bunny-storage` |
| `chaoxing` | Chaoxing group files (超星) | ✅ native | `chaoxing` |
| `chunk` | Split large files over another storage | ✅ native | `chunk` |
| `cloudflare_imgbed` | CloudFlare ImgBed | ✅ native | `cloudflare-imgbed` |
| `cloudreve` | Cloudreve v3 | ✅ native | `cloudreve` |
| `cloudreve_v4` | Cloudreve v4 | ✅ native | `cloudreve-v4` |
| `cnb_releases` | CNB releases | ✅ native | `cnb-releases` |
| `crypt` | Encrypt files on another storage (rclone-compatible) | ✅ native | `crypt` |
| `ctfile` | CTFile (城通网盘) | ✅ native | `ctfile` |
| `degoo` | Degoo | ✅ native | `degoo` |
| `doubao` | Doubao (豆包) | ✅ native | `doubao` |
| `doubao_new` | Doubao (new API) | ✅ native | `doubao-new` |
| `doubao_share` | Doubao share links | ✅ native | `doubao-share` |
| `dropbox` | Dropbox | ✅ native | `dropbox` |
| `emby` | Emby media server | ✅ native | `emby` |
| `febbox` | FebBox | ✅ native | `febbox` |
| `ftp` | FTP | ✅ native | `ftp` |
| `github` | GitHub repository | ✅ native | `github` |
| `github_releases` | GitHub release assets | ✅ native | `github-releases` |
| `google_drive` | Google Drive | ✅ native | `google-drive` |
| `google_photo` | Google Photos | ✅ native | `google-photo` |
| `guangyapan` | Guangya Pan | ✅ native | `guangyapan` |
| `halalcloud` | HalalCloud | ⛔ bridge only | uses gRPC, which Worker `fetch` cannot speak |
| `halalcloud_open` | HalalCloud Open | ✅ native | `halalcloud-open` |
| `ilanzou` | iLanzou (蓝奏云优享) | ✅ native | `ilanzou` |
| `ipfs_api` | IPFS (Kubo RPC) | ✅ native | `ipfs-api` |
| `kodbox` | KodBox | ✅ native | `kodbox` |
| `lanzou` | Lanzou Cloud (蓝奏云) | ✅ native | `lanzou` |
| `lenovonas_share` | Lenovo NAS share links | ✅ native | `lenovonas-share` |
| `local` | Local filesystem | ⛔ bridge only | Workers have no persistent filesystem |
| `mediafire` | MediaFire | ✅ native | `mediafire` |
| `mediatrack` | MediaTrack | ✅ native | `mediatrack` |
| `mega` | MEGA | ✅ native | `mega` |
| `misskey` | Misskey drive | ✅ native | `misskey` |
| `mopan` | Mopan (魔盘) | ✅ native | `mopan` |
| `netease_music` | NetEase Music cloud | ✅ native | `netease-music` |
| `onedrive` | OneDrive / SharePoint | ✅ native | `onedrive` |
| `onedrive_app` | OneDrive (app-only / client credentials) | ✅ native | `onedrive-app` |
| `onedrive_sharelink` | OneDrive share links | ✅ native | `onedrive-sharelink` |
| `pikpak` | PikPak | ✅ native | `pikpak` |
| `pikpak_share` | PikPak share links | ✅ native | `pikpak-share` |
| `proton_drive` | Proton Drive | ✅ native | `proton-drive` |
| `quark_open` | Quark Open Platform | ✅ native | `quark-open` |
| `quark_uc` | Quark / UC Drive (cookie) | ✅ native | `quark-uc` |
| `quark_uc_tv` | Quark / UC TV API | ✅ native | `quark-uc-tv` |
| `s3` | S3-compatible (+ `Doge`) | ✅ native | `s3` |
| `seafile` | Seafile | ✅ native | `seafile` |
| `sftp` | SFTP | ⛔ bridge only | SSH over raw TCP. Needs an SSH implementation on top of `cloudflare:sockets` |
| `smb` | SMB / CIFS | ⛔ bridge only | SMB2 over raw TCP (usually a LAN). Not practical from a Worker |
| `strm` | Generate `.strm` files for media servers | ✅ native | `strm` |
| `teambition` | Teambition | ✅ native | `teambition` |
| `teldrive` | TelDrive (Telegram-backed) | ✅ native | `teldrive` |
| `terabox` | TeraBox | ✅ native | `terabox` |
| `thunder` | Thunder / Xunlei (迅雷) | ✅ native | `thunder` |
| `thunder_browser` | Thunder Browser | ✅ native | `thunder-browser` |
| `thunderx` | ThunderX | ✅ native | `thunderx` |
| `url_tree` | URL tree | ✅ native | `url-tree` |
| `uss` | Upyun USS | ✅ native | `uss` |
| `virtual` | Virtual test storage | – | OpenList development aid, not a real storage |
| `webdav` | WebDAV | ✅ native | `webdav` |
| `weiyun` | Tencent Weiyun (微云) | ✅ native | `weiyun` |
| `wopan` | China Unicom Wopan (联通沃盘) | ✅ native | `wopan` |
| `wps` | WPS cloud docs | ✅ native | `wps` |
| `yandex_disk` | Yandex Disk | ✅ native | `yandex-disk` |

`base`, `template` and `all.go` in that directory are shared code, a scaffold and the registry. They are not storages.

## Using the bridge

1. Deploy OpenList anywhere reachable over HTTPS and add storages in its admin UI.
2. In cf-pan → Admin → Mounts → New, choose **OpenList / AList v3**. Enter the server URL and either an
   admin token or a username and password. Optionally set the remote root path.
3. Downloads use OpenList's `/d/…` endpoint by default. Upstream headers such as UA, referer and
   cookies are handled by OpenList, which redirects or proxies according to that storage's settings
   there. Switch the cf-pan mount to `proxy` if the remote URL must not be exposed to browsers.

## Porting an OpenList driver

Most OpenList drivers map directly onto the cf-pan contract:

| OpenList (Go) | cf-pan (TS) |
|---|---|
| `Addition` struct + `driver.Config` | `manifest.config` + `manifest.capabilities` |
| `Init` / `Drop` | `init()` / `drop()` |
| `GetRoot` | `root()` |
| `List(dir)` | `list(dir)` |
| `Get(path)` (optional `Getter`) | `get(path)` |
| `Link(file, args)` → `model.Link{URL, Header, RangeReadCloser}` | `link(file, args)` → `{ url, headers }` or `{ body }` |
| `MakeDir` / `Rename` / `Move` / `Copy` / `Remove` / `Put` | `mkdir` / `rename` / `move` / `copy` / `remove` / `put` |
| `op.MustSaveDriverStorage` (persist rotated tokens) | `ctx.saveConfig(patch)` |
| `base.RestyClient` | `ctx.fetch` + `fetchJson` from `@cf-pan/sdk` |

Things that do not port directly: Go crypto libraries (use WebCrypto and the SDK's `md5Hex`/`hmacHex`/`hashStream` helpers; MD5 is available as a
Workers extension), local temp files (stream instead, or use multipart), and long-running
background tasks (Workers requests have CPU and duration limits).
