<div align="center">

# ☁️ cf-pan

**运行在 Cloudflare Workers 上的开源网盘**

默认存储到 R2 · 内置 82 种存储驱动，覆盖 OpenList 支持的存储 · WebDAV · S3 兼容接口 · shadcn/ui 界面

无需服务器，一条命令部署到 Cloudflare 全球边缘网络。

**简体中文** · [English](README.en.md)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/haradakashiwa/cf-pan)

![文件列表](docs/images/files.png)

</div>

## ✨ 亮点

- **🚀 Serverless，零运维**：整个网盘就是一个 Cloudflare Worker，元数据存 D1，文件默认存 R2。没有服务器、没有容器，免费套餐即可运行。
- **🔌 82 个存储驱动，兼容 OpenList**：OpenList 的 86 个驱动目录中，81 个已原生移植为 TypeScript 插件。115、123、阿里云盘、夸克、百度网盘、天翼云盘、迅雷、PikPak、OneDrive、Google Drive、S3、WebDAV、FTP、MEGA……都能挂载到同一棵目录树里。
- **🧩 开放的插件规范**：驱动就是一个实现了 `list` / `link` 等方法的对象。可以随主程序打包，也可以**部署成独立 Worker，通过 Service Binding 热插拔**，不用重新构建主程序。见 [插件规范](docs/PLUGIN_SPEC.md)。
- **🔐 与 rclone 兼容的加密盘**：crypt 驱动可以给任意存储加一层端到端加密，文件名和内容都加密，密文格式与 rclone 互通。下载时按需解密，支持拖动进度条（Range）。
- **🗄 WebDAV 与 S3 双协议**：`https://你的域名/dav/` 可以用 Finder、Windows 资源管理器、Infuse 等直接挂载；`https://你的域名/s3` 是 S3 兼容接口，rclone、AWS CLI、Cyberduck 和各类备份软件都能直连，支持分片上传，可突破 100 MB 请求体上限。权限都与网页端一致。
- **🎨 精致的界面**：React 19 + Tailwind v4 + shadcn/ui，支持深色模式和移动端，界面支持简体中文和英文。

## 📸 预览

| 网格视图 | 图片预览 |
|---|---|
| ![网格视图](docs/images/grid.png) | ![图片预览](docs/images/preview.png) |
| **存储挂载管理** | **82 种驱动，可搜索** |
| ![存储挂载](docs/images/mounts.png) | ![驱动选择](docs/images/drivers.png) |
| **深色模式** | **公开分享页（提取码）** |
| ![深色模式](docs/images/files-dark.png) | ![分享页](docs/images/share.png) |

<details>
<summary>更多截图：站点设置 / 移动端</summary>

| 站点设置（含 WebDAV） | 移动端 |
|---|---|
| ![站点设置](docs/images/settings.png) | <img src="docs/images/mobile.png" width="320" alt="移动端"> |

</details>

## 🧰 功能

**文件管理**
- 上传（拖拽、多文件、进度显示）；大文件自动分片上传，可突破 Workers 100 MB 的请求体上限
- 新建、重命名、移动、复制、删除、批量操作；列表和网格两种视图；排序
- 在线预览：图片、视频、音频、文本 / 代码、PDF
- 跨存储复制和移动：例如从 OneDrive 复制到 R2，由 Worker 流式中转

**存储与挂载**
- 多个存储挂载到同一棵目录树，挂载点可以嵌套
- 下载方式可按挂载选择：302 直链（省流量）或 Worker 代理（隐藏源站）
- 视频拖动（HTTP Range）、签名下载链接（可设置有效期）
- 包装驱动：**alias**（合并多个目录）、**crypt**（加密）、**chunk**（把大文件切块存储）、**strm**（为媒体服务器生成 `.strm` 文件）

**分享与权限**
- 分享文件或文件夹，可设提取码和有效期，带访问计数
- 多用户：每个用户限定在自己的根目录内，读、写、删、分享权限分别控制
- 访客模式：匿名只读访问指定目录

**协议与集成**
- WebDAV 服务端（`/dav/`）
- S3 兼容接口（`/s3`）：SigV4 签名和预签名链接，每个用户自己管理访问密钥，Bucket 由管理员映射到目录，支持分片上传
- `openlist` 桥接驱动：本地磁盘、SFTP、SMB 等无法在 Workers 中运行的存储，可经远程 OpenList 接入
- 完整的 HTTP API，见 [docs/API.md](docs/API.md)
- 界面支持简体中文和英文，默认跟随浏览器语言

## 🗂 支持的存储

| 分类 | 驱动 |
|---|---|
| 对象存储 | Cloudflare R2（默认）、S3 兼容（AWS / MinIO / B2 / OSS / COS…）、Azure Blob、又拍云 USS、Bunny Storage、IPFS |
| 国际网盘 | OneDrive（个人 / 应用 / 分享链接）、Google Drive、Google Photos、Dropbox、MEGA、Proton Drive、Yandex Disk、MediaFire、Degoo、TeraBox |
| 国内网盘 | 115（4 种）、123 云盘（4 种）、阿里云盘（4 种）、夸克 / UC（3 种）、百度网盘、一刻相册、天翼云盘（3 种）、移动云盘、联通沃盘、腾讯微云、迅雷（3 种）、PikPak、蓝奏云、蓝奏优享、城通网盘、豆包、WPS、光鸭云盘、魔盘…… |
| 自建服务 | WebDAV、FTP、Cloudreve v3 / v4、Seafile、可道云 KodBox、Emby、Teldrive、Misskey、OpenList / AList |
| 其它 | GitHub 仓库、GitHub Releases、CNB Releases、AutoIndex 目录索引、URL 目录树 |

完整列表、各驱动的能力（读写、分片上传、下载方式），以及与 OpenList 的逐项对照见 **[docs/DRIVERS.md](docs/DRIVERS.md)**。

## 🚀 部署

### 一键部署（推荐）

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/haradakashiwa/cf-pan)

点击按钮后，Cloudflare 会：

1. 把本仓库复制到你的 GitHub / GitLab 账号下；
2. 自动创建 D1 数据库和 R2 存储桶，并写入配置；
3. 构建前端、执行数据库迁移、部署 Worker，并为之后的提交开启自动部署（Workers Builds）。

部署向导会预填构建命令 `pnpm run build` 和部署命令 `pnpm run deploy`，保持默认即可。完成后打开 Worker 地址，首次访问会进入初始化页面创建管理员，同时自动把 R2 挂载到 `/`。

> 签名密钥 `JWT_SECRET` 可以不配置：首次运行时会自动生成一个随机密钥并保存在 D1 中。如果想自己指定，部署后在 Worker 的「设置 → 变量和机密」中添加。

### 手动部署

需要 Node 20+、pnpm 9+ 和一个 Cloudflare 账号。

```bash
git clone https://github.com/haradakashiwa/cf-pan.git && cd cf-pan
pnpm install
npx wrangler login

npx wrangler d1 create cf-pan            # 把输出的 database_id 填进根目录的 wrangler.jsonc
npx wrangler r2 bucket create cf-pan
npx wrangler secret put JWT_SECRET       # 可选：不设置则自动生成并保存在 D1

pnpm run build                           # 构建前端
pnpm run deploy                          # 执行 D1 迁移并部署 Worker
```

> 注意是 `pnpm run deploy`。`pnpm deploy` 是 pnpm 的内置命令，不会执行本项目的部署脚本。

打开 Worker 地址完成初始化，之后在「管理 → 存储挂载」中添加其它存储。

## 💻 本地开发

```bash
pnpm install
pnpm db:migrate:local
pnpm dev      # wrangler dev (:8787) + vite (:5173)，/api、/d、/dav、/s3 代理到 8787
```

8787 端口被占用时，可以换一组端口：

```bash
cd apps/server && npx wrangler dev --config ../../wrangler.jsonc --persist-to .wrangler/state --port 8799
cd apps/web && BACKEND_PORT=8799 npx vite --port 5180
```

常用脚本：

| 命令 | 作用 |
|---|---|
| `pnpm typecheck` | 对所有包做类型检查 |
| `pnpm gen:plugins` | 根据 `plugins/*` 重新生成驱动注册表 |
| `pnpm check:plugins` | 校验每个驱动的 manifest，以及声明的能力是否都实现了 |
| `pnpm check:i18n` | 检查界面文案是否都有英文翻译 |
| `pnpm docs:drivers` | 根据驱动 manifest 重新生成 `docs/DRIVERS.md` 中的驱动表 |

## 🗄 WebDAV

| 客户端 | 连接方式 |
|---|---|
| macOS Finder | 「前往 → 连接服务器」，输入 `https://你的域名/dav/` |
| Windows | 「映射网络驱动器」，输入 `https://你的域名/dav/` |
| rclone | `rclone config` → webdav → vendor 选 `other` |
| Infuse / nPlayer / Kodi | 添加 WebDAV 源 |

用户名和密码与网页登录相同。可在「站点设置」中开关 WebDAV，并选择下载走 Worker 中转还是 302 直链。

## 🪣 S3 兼容接口

1. 管理员在「站点设置 → S3 兼容接口」中启用接口并配置 Bucket。默认有一个 `cf-pan` Bucket，对应各用户的根目录。
2. 用户在侧边栏「S3 访问密钥」页面创建密钥。Secret 只显示一次。
3. 客户端选择 path-style 寻址，Region 随意填写：

```ini
# rclone.conf
[cf-pan]
type = s3
provider = Other
endpoint = https://你的域名/s3
access_key_id = CFP…
secret_access_key = …
force_path_style = true
```

```bash
aws s3 ls s3://cf-pan/ --endpoint-url https://你的域名/s3
```

- 大文件请让客户端分片上传（rclone、AWS CLI 默认就会）。目标是 R2 或 S3 存储时，分片直接写入存储；其它存储会先把分片暂存在默认 R2 桶中，完成时再一次性写入。
- 只支持 SigV4 签名。boto3 需要设置 `signature_version="s3v4"`。
- 支持的操作见 [docs/API.md](docs/API.md#s3-compatible-api)。

## 🔌 编写驱动插件

```ts
import { defineDriver } from "@cf-pan/sdk";

export default defineDriver<{ url: string }>({
  manifest: {
    name: "my-storage", displayName: "My Storage", version: "1.0.0", sdk: 1,
    capabilities: { range: true },
    config: [{ key: "url", label: "API 地址", type: "url", required: true }],
  },
  create(ctx) {
    return {
      async list(dir) { /* 返回 Obj[] */ return []; },
      async link(file) { return { url: `${ctx.config.url}/raw${file.path}` }; },
    };
  },
});
```

- **内置插件**：放进 `plugins/`，运行 `pnpm gen:plugins && pnpm install`，然后重新部署。
- **远程插件**：`export const Driver = createRemoteDriver(plugin)`，部署为独立 Worker，在主程序中添加 Service Binding 并写入 `REMOTE_DRIVERS`。模板见 [examples/remote-driver](examples/remote-driver)。

完整规范：**[docs/PLUGIN_SPEC.md](docs/PLUGIN_SPEC.md)**，包括生命周期、对象模型、下载与上传、错误码、运行时限制，以及 OpenList 驱动移植对照表。

## 🏗 架构

```
wrangler.jsonc  Worker 配置（D1、R2、静态资源；一键部署按钮读取它）
apps/server     Hono Worker：鉴权、虚拟文件系统、挂载管理、下载代理、WebDAV、S3 接口（D1 存元数据）
apps/web        Vite + React 19 + Tailwind v4 + shadcn/ui（以 Workers Static Assets 提供）
packages/sdk    @cf-pan/sdk：驱动插件 SDK（类型、错误、哈希 / 流工具、远程插件入口）
plugins/*       82 个内置驱动
examples/       远程插件模板
docs/           插件规范 · HTTP API · 驱动兼容矩阵
```

## ⚠️ 已知限制

- **驱动成熟度**：第三方驱动都是从 OpenList 源码移植的，大多数**尚未用真实账号验证**，请视为 beta；遇到问题欢迎提 Issue。R2 和 alias / crypt / chunk / strm 已有端到端测试。
- **大文件上传**：部分国内网盘（115、123、夸克、WPS 等）的上传接口要求先提供整个文件的哈希，这些驱动目前单文件上传上限约 64–100 MB。
- **WebDAV 上传**：WebDAV 协议没有分片，单文件受 Workers 请求体限制（Free / Pro 套餐 100 MB）。更大的文件请用网页上传，或用 S3 接口分片上传。
- **S3 接口**：只支持 path-style 寻址，不支持版本、ACL、生命周期等 Bucket 配置；不带分隔符的递归列举需要逐个目录遍历，对远程网盘较慢。
- **无法在 Workers 中运行的存储**：本地磁盘、SFTP、SMB、HalalCloud（gRPC）请经 `openlist` 桥接；FTP 只能连接公网地址；也无法提供 SMB 服务端。
- **目录缓存**：目录列表在每个 isolate 内缓存 30 秒，其它节点上的修改可能需要点击刷新才能看到。
- **翻译范围**：界面支持中文和英文；驱动配置项的名称和说明来自各驱动的 manifest，不随界面语言切换。

## 🙏 致谢

- [OpenList](https://github.com/OpenListTeam/OpenList)：驱动移植参考了它的实现
- [rclone](https://github.com/rclone/rclone)：crypt 加密格式
- [shadcn/ui](https://ui.shadcn.com)、[Hono](https://hono.dev)、[Cloudflare Workers](https://workers.cloudflare.com)

## 📄 License

[AGPL-3.0](LICENSE)。大部分驱动移植自 [OpenList](https://github.com/OpenListTeam/OpenList)（AGPL-3.0），第三方代码来源见 [NOTICE](NOTICE)。

依照 AGPL：如果你修改了 cf-pan，并通过网络向他人提供服务，需要向这些用户公开修改后的源码。
