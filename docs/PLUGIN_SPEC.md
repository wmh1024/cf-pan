# cf-pan 存储驱动插件规范（Driver Plugin Specification）

- 规范版本：**SDK 1**（`SDK_VERSION = 1`）
- 状态：Stable
- 参考实现：[`plugins/r2`](../plugins/r2/src/index.ts)
- 类型定义（规范的机器可读部分）：[`packages/sdk/src/types.ts`](../packages/sdk/src/types.ts)

本文中的 **必须（MUST）**、**不得（MUST NOT）**、**应当（SHOULD）**、**可以（MAY）** 按 RFC 2119 理解。

---

## 1. 概述

cf-pan 把各种存储统一挂载到同一棵目录树上。每种存储由一个**驱动插件（driver plugin）** 实现。
宿主（Host，即 cf-pan Worker）负责鉴权、路径解析、挂载合并、缓存、签名下载链接、分享等；
驱动只需把"某个存储"翻译成一组简单的文件操作。

| 术语 | 含义 |
|---|---|
| Host | cf-pan 主 Worker（`apps/server`） |
| Plugin | 一个 `DriverPlugin` 对象：`{ manifest, create(ctx) }` |
| Driver | `create()` 返回的实例，实现 `list` / `link` 等方法 |
| Mount | 管理员创建的挂载：挂载路径 + 驱动名 + 配置。一个插件可以被挂载多次 |
| Obj | 驱动返回的文件/目录对象 |
| 挂载内路径（sub path） | 相对挂载点的绝对路径，如挂载在 `/od` 的 `/od/a/b.txt` → `/a/b.txt` |

驱动的设计与 [OpenList](https://github.com/OpenListTeam/OpenList) 的 driver 接口一一对应，便于移植（见 §13）。

## 2. 插件形态

| 形态 | 运行位置 | 安装方式 | 能否访问 Worker 绑定 | 适用场景 |
|---|---|---|---|---|
| **内置插件（bundled）** | 与 Host 打包在同一 Worker | npm 包 + 在 `apps/server/src/plugins.ts` 注册，重新部署 | ✅ `ctx.binding()` | 官方/常用驱动、需要 R2/KV 等绑定 |
| **远程插件（remote）** | 独立 Worker，经 Service Binding RPC 调用 | 部署插件 Worker + 在 Host 的 `wrangler.jsonc` 添加 service binding 并写入 `REMOTE_DRIVERS` | ❌（只能用插件自己 Worker 的绑定） | 第三方分发、独立升级、隔离依赖体积 |

> Cloudflare Workers 禁止运行时 `eval`/动态加载代码，因此"插件"只能在**构建时打包**或**作为独立 Worker 通过 RPC 调用**。两种形态使用**完全相同**的 `DriverPlugin` 代码，区别仅在入口文件。

## 3. 包结构与命名

```
cf-pan-driver-foo/
├── package.json
├── tsconfig.json
├── README.md          # 必须说明：配置项如何获取（如 OAuth 刷新令牌）、已知限制
└── src/index.ts       # export default defineDriver({...})
```

- npm 包名 **应当** 为 `cf-pan-driver-<name>` 或 `@<scope>/cf-pan-driver-<name>`；`keywords` **应当** 包含 `"cf-pan-driver"`。
- 包 **必须** 是 ESM，默认导出一个 `DriverPlugin`。
- 包 **必须** 把 `@cf-pan/sdk` 声明为 `dependencies`（或 `peerDependencies`），只能 `import type` 之外从 SDK 引入运行时工具函数，不得依赖 Host 内部模块。
- 依赖 **必须** 能在 Workers 运行时执行（见 §11）。

## 4. Manifest

```ts
export interface DriverManifest {
  name: string;               // 唯一 id
  displayName: string;
  version: string;            // 插件自身 semver
  description?: string;
  author?: string;
  homepage?: string;
  sdk: 1;                     // 必须等于 SDK_VERSION
  openlist?: string[];        // 等价的 OpenList 驱动名
  capabilities: Capabilities;
  config: ConfigField[];
  defaultDownloadMode?: "redirect" | "proxy";
}
```

### 4.1 `name`

- **必须** 匹配 `^[a-z0-9][a-z0-9-]*$`，全局唯一。
- 它会被写入数据库（`mounts.driver`），**发布后不得更改**，否则已有挂载失效。
- 与内置驱动重名的远程插件会被 Host 忽略并记录错误。

### 4.2 `sdk`

Host 只加载 `manifest.sdk === SDK_VERSION` 的插件。SDK 的不兼容变更会提升该数字。

### 4.3 `capabilities`

声明驱动实现了哪些可选能力，前端据此显示/隐藏操作按钮。

| 字段 | 含义 | 对应方法 |
|---|---|---|
| `mkdir` | 新建目录 | `mkdir` |
| `rename` | 重命名 | `rename` |
| `move` | 同一挂载内移动 | `move` |
| `copy` | 同一挂载内复制 | `copy` |
| `remove` | 删除 | `remove` |
| `upload` | 单请求流式上传 | `put` |
| `multipart` | 分片上传（大文件） | `multipart` |
| `range` | 下载支持 HTTP Range（视频拖动、断点续传） | `link` |

规则：

- 声明为 `true` 的能力 **必须** 有对应方法实现；未实现的方法 **不得** 声明为 `true`。
- Host 以**方法是否存在**为最终依据：调用缺失的方法会返回 `NOT_SUPPORTED`（501）。
- 跨挂载的移动/复制由 Host 实现（读源 `link` → 写目标 `put`），驱动无需关心。

### 4.4 `config`：配置表单

管理后台根据 `config` 自动渲染表单，Host 把用户填写的值（套用默认值、类型转换后）作为 `ctx.config` 传给驱动。

```ts
interface ConfigField {
  key: string;
  label: string;
  type: "string" | "password" | "number" | "boolean" | "select" | "text" | "url";
  required?: boolean;
  default?: string | number | boolean;
  options?: { label: string; value: string }[];   // type = "select"
  placeholder?: string;
  help?: string;                                    // 支持 Markdown 链接
  secret?: boolean;
}
```

- `password` 类型与 `secret: true` 的字段为**机密字段**：保存后不会再回传给浏览器（显示为 `******`），未修改时保留原值。所有令牌、密钥、Cookie **必须** 标记为机密。
- `number` / `boolean` 字段会被 Host 转成对应 JS 类型。
- `select` 的值 **必须** 是 `options` 之一，Host 会校验。
- `required` 字段为空时，挂载会以 `INVALID_CONFIG` 失败。
- `text` 为多行文本（如 UrlTree 的目录结构）。
- 驱动 **应当** 为可选字段提供合理的 `default`。

### 4.5 `defaultDownloadMode`

- `redirect`：浏览器 302 到上游直链，流量不经过 Worker（推荐，省钱、快）。
- `proxy`：Worker 中转字节流。
- 管理员可以对单个挂载覆盖该值；但当 `link()` 返回的链接带有 `headers` 时 **总是** 代理（浏览器跳转无法携带自定义请求头）。
- 返回 `body` 的驱动（如 R2）天然是代理模式。

## 5. 生命周期与并发模型

```
create(ctx)  ──►  init()  ──►  list / get / link / put / …（并发、多次） ──►  drop()
```

1. **create(ctx)** — 同步或异步构造驱动实例，**不应** 做网络请求（放到 `init`）。配置明显非法时 **可以** 抛 `INVALID_CONFIG`。
2. **init()** — 可选。校验配置、登录、刷新令牌、探测根目录。抛错时挂载状态变为 `error`，错误信息展示在后台，实例不会被缓存（下次请求重试）。
3. **业务方法** — 同一实例会被**多个请求并发调用**。驱动 **不得** 在实例上保存"当前请求"相关的可变状态。
4. **drop()** — 可选，配置变更或挂载删除时尽力调用，不保证执行。

实例缓存规则：

- 实例按挂载缓存在 **单个 isolate 的内存** 里。Cloudflare 会同时运行多个 isolate，也会随时回收它们。驱动 **不得** 假设实例常驻或唯一。
- 需要跨请求/跨 isolate 持久化的数据（access token、游标等）**必须** 写入 `ctx.state`；需要持久化到配置里的数据（轮换后的 refresh token）**必须** 调用 `ctx.saveConfig()`。
- 管理员修改挂载配置后，旧实例被丢弃，新实例重新 `create` + `init`。
- 其它 isolate 通过 `saveConfig` 写入的新值，会在 Host 重新读取挂载表时（≤15 秒）原地合并进 `ctx.config`。

## 6. 宿主上下文 `DriverContext`

```ts
interface DriverContext<C> {
  readonly config: C;                         // 已应用默认值的配置
  readonly mount: { id: string; path: string };
  readonly state: KVState;                    // 每个挂载独立的持久 KV
  saveConfig(patch: Partial<C>): Promise<void>;
  fetch: typeof fetch;                        // 发起外部请求必须使用它
  binding<T>(name: string): T | undefined;    // 仅内置插件可用
  readonly log: Logger;
  waitUntil(p: Promise<unknown>): void;
  readonly fs?: HostFS;                       // 仅内置插件可用，见 §6.1
}
```

| 成员 | 规则 |
|---|---|
| `config` | 只读视图；**不得** 直接修改，用 `saveConfig`。 |
| `state.get/set/delete` | 值须可 JSON 序列化；`set(key, value, ttl秒)`。存储在 D1，带进程内读缓存。用于 token、上传会话等小数据（单值 < 100 KB）。 |
| `saveConfig(patch)` | 合并写回数据库并同步更新 `ctx.config`。典型用途：OAuth 刷新时上游返回了新的 refresh token。 |
| `fetch` | 外部 HTTP 请求 **应当** 用 `ctx.fetch`，以便 Host 将来统一加入超时、代理与审计。 |
| `binding(name)` | 读取 Worker 绑定（R2/KV/Service…）。远程插件中返回的是**插件 Worker 自己**的绑定。 |
| `log` | 日志会出现在 Workers Logs 中。**不得** 输出令牌、密码、Cookie 等机密。 |
| `waitUntil` | 在响应返回后继续执行后台任务（如异步刷新缓存）。 |
| `fs` | 访问整个 cf-pan 虚拟文件系统，见 §6.1。 |

### 6.1 包装型驱动与 `ctx.fs`

alias（合并目录）、crypt（加密）、chunk（分块）、strm 这类驱动不直接对接存储，而是建立在**其它挂载**之上。它们通过 `ctx.fs` 读写其它挂载：

```ts
interface HostFS {
  list(path): Promise<Obj[]>;  stat(path): Promise<Obj>;
  link(path, args?): Promise<Link>;
  put(path, file): Promise<void>;
  mkdir(path); rename(path, newName); move(path, dstDir); copy(path, dstDir); remove(path);
}
```

- 路径是 cf-pan 的**绝对路径**（如 `/r2/backup`），不受用户目录限制；配置项中的目标路径由管理员填写。
- 访问驱动自身挂载范围内的路径会被拒绝（`FORBIDDEN`），防止自我递归。多个包装挂载之间互相引用形成的环由管理员避免。
- 返回的 Obj 的 `path` 为绝对路径。
- 远程插件中 `ctx.fs` 为 `undefined`。

## 7. 对象模型与路径

```ts
interface Obj {
  id?: string;                 // 基于 id 的存储必须提供
  name: string;                // 不含 "/"
  size: number;                // 字节；目录可为 0
  isDir: boolean;
  modified?: number;           // 毫秒时间戳
  created?: number;
  mime?: string;
  thumb?: string;              // 浏览器可直接访问的缩略图 URL
  hash?: Record<string, string>;   // 如 { md5, sha1 }
  path?: string;               // 由 Host 填写，驱动无需设置
  extra?: Record<string, unknown>; // 驱动私有数据，不会发送给客户端
}
```

### 7.1 路径语义

- 所有路径都是**挂载内**的绝对路径：以 `/` 开头、无结尾 `/`、无 `.`/`..`；根目录为 `/`。
- Host 在把 Obj 交给驱动前，**一定** 会填写 `obj.path`。基于路径的驱动直接使用 `obj.path` 即可。
- 驱动 **必须** 视 `name` 为不可信输入（Host 会拒绝含 `/` 的名字，但驱动仍需对上游 API 做正确转义）。

### 7.2 路径解析

Host 把挂载内路径解析为 Obj 的流程：

1. `/` → 调用 `root()`；未实现时使用 `{ id: config.rootId ?? "", name: "", isDir: true, size: 0 }`。
   **基于 id 的驱动必须实现 `root()`**（例如返回 `config.rootFolderId`）。
2. 若实现了 `get(path)`，直接调用；返回 `null` 表示不存在。
3. 否则从根开始逐级 `list()` 并按名字查找（结果有缓存）。

基于路径的存储（S3、WebDAV、OneDrive…）**应当** 实现 `get()` 以避免逐级遍历。

### 7.3 `extra` 的保证

传给驱动的每个 Obj 都来自该驱动自己的 `root` / `list` / `get` 返回值（可能取自 Host 缓存），`extra` 原样保留；远程插件经 RPC 结构化克隆，同样保留。但缓存会过期，驱动 **不得** 依赖某个 Obj 被长期持有。

### 7.4 缓存

Host 在每个 isolate 内缓存目录列表与对象 30 秒，写操作后立即失效相关条目；用户可在前端强制刷新。驱动 **不应** 再做目录级缓存。

## 8. 方法契约

| 方法 | 必需 | 参数 | 返回 | 说明 |
|---|---|---|---|---|
| `list(dir)` | ✅ | 目录 Obj | `Obj[]` | 返回**全部**子项，分页由驱动内部处理完。不得包含 `.`/`..`，不得包含目录占位对象。 |
| `link(file, args)` | ✅ | 文件 Obj, `LinkArgs` | `Link` | 见 §9。 |
| `init()` | | | | 见 §5。 |
| `root()` | 基于 id 时 ✅ | | `Obj` | 挂载根目录。 |
| `get(path)` | | 挂载内路径 | `Obj \| null` | 快速路径解析。 |
| `mkdir(parent, name)` | | | `Obj \| void` | 同名已存在时 **应当** 抛 `ALREADY_EXISTS`（Host 也会预先检查）。 |
| `rename(obj, newName)` | | | `Obj \| void` | 目标已存在时 **应当** 抛 `ALREADY_EXISTS`（若上游支持检测）。 |
| `move(obj, dstDir)` | | | `Obj \| void` | 仅同挂载内调用。目录需整体移动。 |
| `copy(obj, dstDir)` | | | `Obj \| void` | 仅同挂载内调用。不支持目录复制时抛 `NOT_SUPPORTED`。 |
| `remove(obj)` | | | `void` | 目录需递归删除。可移入回收站（由配置决定）。 |
| `put(dir, file)` | | 目录 Obj, `FileStream` | `Obj \| void` | 见 §10。同名文件 **应当** 覆盖。 |
| `multipart` | | | | 见 §10.2。 |
| `drop()` | | | | 见 §5。 |

所有方法返回 Promise。写操作返回的 Obj 目前仅作提示，Host 会在写后重新读取列表。

## 9. 下载：`link()`

```ts
interface LinkArgs { range?: { offset: number; length?: number }; ip?: string; userAgent?: string }

type Link =
  | { url: string; headers?: Record<string, string>; expiresAt?: number }
  | { body: ReadableStream<Uint8Array>; size?: number; contentType?: string;
      range?: { offset: number; length: number; total: number }; etag?: string };
```

**URL 形式**（推荐）：

- 返回上游可直接下载的 URL。若 `expiresAt` 存在，Host 会在过期前 60 秒内复用该链接，减少 API 调用。
- 需要特定请求头（鉴权、User-Agent、Referer）时放入 `headers`，Host 将强制代理。
- 代理时 **Host 会自行转发客户端的 `Range` 头**，驱动无需处理 `args.range`。
- 链接与客户端 IP 绑定的上游，可使用 `args.ip`（注意：代理模式下实际请求方是 Cloudflare）。

**Body 形式**：

- 驱动直接返回字节流（如 R2 binding、需要解密/拼接的存储）。
- 若驱动按 `args.range` 只返回了部分内容，**必须** 填写 `range`，Host 返回 206；否则 Host 返回 200 全量。
- **应当** 提供 `size`，以便设置 `Content-Length`。

Host 统一处理：`Content-Disposition`、`nosniff`、对用户内容的 CSP 沙箱、`?dl=1` 强制下载、416 等。

## 10. 上传

### 10.1 `put(dir, file)`

```ts
interface FileStream { name: string; size: number /* -1 = 未知 */; mime?: string; stream: ReadableStream<Uint8Array> }
```

- 流只能读取**一次**；失败重试需要驱动自己缓冲（注意 128 MB 内存上限）。
- 多数上游需要已知长度的请求体：使用 SDK 的 `fileBody(file)` / `sizedBody(stream, size)`（已知长度时用 `FixedLengthStream` 流式发送，否则缓冲）。
- Workers 单个请求体上限 100 MB（Free/Pro 套餐），超过此大小的文件由前端走分片上传。

### 10.2 `multipart`（分片上传）

```ts
interface MultipartUpload {
  init(dir, name, size, mime?): Promise<{ uploadId: string; partSize?: number }>;
  part(dir, name, uploadId, partNumber, body, size): Promise<{ etag: string }>;
  complete(dir, name, uploadId, parts: { partNumber, etag }[]): Promise<Obj | void>;
  abort?(dir, name, uploadId): Promise<void>;
}
```

- `uploadId` 对 Host 是**不透明字符串**，驱动 **可以** 把需要的状态（如总大小、上游会话 URL）编码进去，或存入 `ctx.state`。
- `partSize` 为驱动要求的分片大小（字节），**应当** ≤ 90 MiB；默认 20 MiB。除最后一片外，客户端严格按此大小切片。
- 官方前端**按顺序、串行**上传分片（`partNumber` 从 1 开始），因此只支持顺序追加的上游（OneDrive、Google Drive、Dropbox 的上传会话）可以用 `(partNumber - 1) * partSize` 计算偏移。
- `etag` 可以是驱动自定义的任意字符串（如分片 MD5），Host 原样带回 `complete`。
- Host 会把 `uploadId` 放进签名令牌（24 小时有效）交给客户端，客户端无法篡改。

## 11. 运行时约束（Cloudflare Workers）

驱动运行在 Workers 中，**必须** 遵守：

| 约束 | 影响与对策 |
|---|---|
| 无文件系统 | 无法实现本地存储；临时数据放内存或 `ctx.state`。 |
| 无原生 TCP/UDP（仅 `cloudflare:sockets` 出站 TCP） | FTP/SFTP/SMB 需要自行实现协议，建议通过 OpenList 桥接（见 docs/DRIVERS.md）。 |
| 禁止 `eval` / `new Function` / 动态 import 远程代码 | 不能用依赖于此的库。 |
| 内存 128 MB / isolate | 大文件必须流式处理，禁止整文件缓冲。 |
| 子请求数上限（Free 50 / Paid 1000 每请求） | `list` 分页、递归删除要注意次数；必要时让上游做服务端批量操作。 |
| CPU 时间（Free 10ms / Paid 默认 30s） | 避免在 JS 中做大量哈希计算；I/O 等待不计 CPU。 |
| 哈希与加解密 | Workers 的 `crypto.subtle` **支持 MD5**（非标准扩展），并提供 `crypto.DigestStream` 流式哈希。SDK 已封装 `md5Hex`、`sha1Hex`、`sha256Hex`、`hmacHex`、`hashStream`、`hashThrough`、`toBase64`/`fromBase64`、`toHex`/`fromHex`，请直接使用。RSA/AES 用 `crypto.subtle`。 |
| Node 内置模块 | Host 开启了 `nodejs_compat`，常用 `node:buffer`、`node:crypto`（部分）可用；但 **应当** 优先使用 Web 标准 API。 |

## 12. 错误处理

驱动 **应当** 抛出 `DriverError`：

```ts
import { DriverError, errorFromStatus, notFound, notSupported } from "@cf-pan/sdk";
throw new DriverError("NOT_FOUND", "file not found");
```

| code | HTTP | 场景 |
|---|---|---|
| `NOT_FOUND` | 404 | 对象不存在 |
| `ALREADY_EXISTS` | 409 | 目标已存在 |
| `NOT_SUPPORTED` | 501 | 能力未实现/上游不支持 |
| `UNAUTHORIZED` | 401 | 令牌失效、登录失败 |
| `FORBIDDEN` | 403 | 无权限、配额不足 |
| `INVALID_CONFIG` | 400 | 配置缺失/非法 |
| `RATE_LIMITED` | 429 | 上游限流 |
| `UPSTREAM` | 502 | 上游返回异常 |
| `INTERNAL` | 500 | 其它（任意非 DriverError 异常都归为此类） |

- `errorFromStatus(status, msg)` 把上游 HTTP 状态映射为 DriverError；`fetchJson()` 已内置该映射。
- 错误消息会展示给用户，**不得** 包含机密。
- 错误跨 RPC 边界时只保留 `message`；`DriverError` 的消息格式为 `"CODE: detail"`，Host 用 `DriverError.from()` 还原错误码，因此远程插件同样适用。

## 13. 从 OpenList 移植驱动

| OpenList（Go） | cf-pan SDK |
|---|---|
| `driver.Config{Name, OnlyProxy, NoUpload, LocalSort, DefaultRoot}` | `manifest.name/defaultDownloadMode/capabilities`；排序由前端完成 |
| `Addition` 结构体及其 tag（`json`/`required`/`type:"select"`/`options`/`default`/`help`） | `manifest.config: ConfigField[]` |
| `Init(ctx)` / `Drop(ctx)` | `init()` / `drop()` |
| `GetRoot` / `driver.RootID` / `driver.RootPath` | `root()`（id 型）/ 路径型无需实现 |
| `List(ctx, dir, args)` | `list(dir)` |
| `Get(ctx, path)`（Getter 接口） | `get(path)` |
| `Link(ctx, file, args)` → `model.Link{URL, Header, Expiration, RangeReadCloser}` | `link(file, args)` → `{ url, headers, expiresAt }` 或 `{ body, range }` |
| `MakeDir` / `Move` / `Rename` / `Copy` / `Remove` | `mkdir` / `move` / `rename` / `copy` / `remove` |
| `Put(ctx, dstDir, stream, up)` | `put(dir, file)`；大文件分片 → `multipart` |
| `op.MustSaveDriverStorage(d)`（保存刷新后的 token） | `ctx.saveConfig({ refreshToken })` |
| 进程内缓存的 AccessToken | `ctx.state.set("access_token", v, ttl)` 或 `oauthTokenManager()` |
| `base.RestyClient` | `ctx.fetch` + `fetchJson()` |
| `model.Obj.ID / Name / Size / Modified / IsFolder` | `Obj.id / name / size / modified(ms) / isDir` |

移植步骤：

1. 复制 OpenList `drivers/<name>/meta.go` 的配置项 → `manifest.config`；把 token/cookie 类字段标记为 `password` 或 `secret`。
2. 翻译 `driver.go` 中各方法；`util.go` 中的请求封装用 `fetchJson` 实现。
3. 只依赖 `crypto/md5` 等 Web Crypto 不提供的算法时，引入纯 JS 实现。
4. 依赖本地文件、长连接 TCP、原生二进制的驱动无法原生移植，保留"经 OpenList 桥接"方案。
5. 在 `manifest.openlist` 填写原驱动名，并在 `docs/DRIVERS.md` 更新兼容矩阵。

## 14. 远程插件（Service Binding RPC）

### 14.1 插件侧

```ts
// src/index.ts
import { createRemoteDriver } from "@cf-pan/sdk/remote";
import plugin from "./driver";              // 与内置插件完全相同的 defineDriver(...)

export const Driver = createRemoteDriver(plugin);   // WorkerEntrypoint，具名导出
export default { fetch: () => new Response("cf-pan driver: " + plugin.manifest.name) };
```

```jsonc
// wrangler.jsonc
{ "name": "cf-pan-driver-foo", "main": "src/index.ts", "compatibility_date": "2026-11-01" }
```

模板见 [`examples/remote-driver`](../examples/remote-driver)。

### 14.2 Host 侧

```jsonc
// wrangler.jsonc（仓库根目录）
"services": [{ "binding": "DRIVER_FOO", "service": "cf-pan-driver-foo", "entrypoint": "Driver" }],
"vars": { "REMOTE_DRIVERS": "DRIVER_FOO" }
```

`REMOTE_DRIVERS` 默认不在配置中（等同于空），只有使用远程插件时才需要添加。请在仓库的 `wrangler.jsonc` 中修改：每次部署都会用配置文件覆盖在 Cloudflare 控制台设置的变量和绑定。

重新部署 Host 后，该驱动会出现在"添加挂载"的驱动列表中（标记为 remote）。插件升级只需重新部署插件 Worker。

### 14.3 RPC 协议

`createRemoteDriver` 导出的入口实现三个 RPC 方法：

| 方法 | 说明 |
|---|---|
| `manifest()` | 返回 `DriverManifest` |
| `methods(call, host)` | 返回驱动实现的方法名列表（如 `["get","mkdir","multipart.init",…]`） |
| `invoke(call, host)` | 调用 `call.method`，参数为 `call.args` |

`call = { mount, configVersion, config, method, args }`；`host` 是 Host 传入的 `RpcTarget`，提供 `stateGet/stateSet/stateDelete/saveConfig/log` 回调，SDK 已把它包装为标准 `DriverContext`。插件侧按 `mount.id + configVersion` 缓存实例。

约束：

- 参数与返回值 **必须** 可被结构化克隆（纯对象、数组、`ReadableStream`、`Uint8Array`）；**不得** 返回类实例或函数。
- `ReadableStream` 可以直接跨 RPC 传递（下载 `body`、上传 `stream`）。
- Host 不会把 `init` 作为独立调用转发；插件侧在创建实例时自动执行 `init()`。

## 15. 注册内置插件

1. 把插件放入 `plugins/<name>`（workspace 包）；或安装 npm 包并把包名加入 `scripts/extra-plugins.json`（字符串数组）。
2. 运行 `pnpm gen:plugins && pnpm install`：脚本会重新生成 `apps/server/src/plugins.ts` 并更新服务端依赖。**不要手工编辑 `plugins.ts`。**
3. `pnpm typecheck && pnpm run deploy`（注意是 `pnpm run deploy`：`pnpm deploy` 是 pnpm 的内置命令）。

## 16. 安全要求

- 机密配置 **必须** 标记为 `password`/`secret`；**不得** 写入日志、错误消息、`Obj.extra` 之外的返回值。
- `link()` 返回的 URL 会暴露给浏览器（redirect 模式）。**不得** 在 URL 中携带长期有效的凭据；需要凭据时使用 `headers`（强制代理）或上游的临时签名链接。
- 驱动 **不得** 请求管理员未配置的任意 URL（防 SSRF）；上游地址应来自配置或固定常量。
- 驱动 **不得** 修改 `ctx.config` 之外的全局状态。

## 17. 发布前自检清单

- [ ] `manifest.name` 合法、唯一，`sdk: 1`
- [ ] 声明的 `capabilities` 与实现的方法一致
- [ ] 机密字段已标记；日志中无机密
- [ ] `list()` 处理了分页，且不返回占位对象
- [ ] 基于 id 的驱动实现了 `root()`；基于路径的驱动实现了 `get()`
- [ ] `link()`：URL 形式设置了 `expiresAt`；body 形式正确处理 `range`
- [ ] 上传使用流式请求体，未知大小时考虑内存上限
- [ ] 刷新令牌轮换时调用了 `saveConfig`
- [ ] 错误统一抛 `DriverError`，HTTP 状态映射正确
- [ ] `npx tsc -p .` 通过；在 `wrangler dev` 中挂载后完成：列目录、预览、Range 拖动、上传、重命名、移动、删除
- [ ] README 写明配置获取方式与已知限制；`docs/DRIVERS.md` 已更新
