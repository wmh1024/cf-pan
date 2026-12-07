/**
 * 123Pan direct links (123云盘直链) driver. Path-based and read-only: the directory tree is
 * described as indented text, and links are optionally signed with the account's
 * direct-link authentication key (鉴权密钥).
 */
import { DriverError, defineDriver, md5Hex, mimeFromName, notFound, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  originUrls: string;
  privateKey: string;
  uid: number;
  validDuration: number;
}

interface Node {
  url: string;
  name: string;
  level: number;
  modified: number;
  size: number;
  children: Node[];
}

/**
 * Text format (2-space indents):
 *   FolderName:
 *     [FileSize:][Modified:]Url
 * Without a name, the last URL segment is used.
 */
function buildTree(text: string): Node {
  const root: Node = { url: "", name: "root", level: -1, modified: 0, size: 0, children: [] };
  const stack: Node[] = [root];
  for (let line of text.split("\n")) {
    let indent = 0;
    while (indent < line.length && line[indent] === " ") indent++;
    if (indent % 2 !== 0) throw new DriverError("INVALID_CONFIG", `the line '${line}' is not a multiple of 2`);
    const level = indent / 2;
    line = line.slice(indent).trim();
    if (!line) continue;
    while (level <= stack[stack.length - 1].level) stack.pop();
    const parent = stack[stack.length - 1];
    if (line.endsWith(":")) {
      const node: Node = { url: "", name: line.slice(0, -1), level, modified: 0, size: 0, children: [] };
      parent.children.push(node);
      stack.push(node);
    } else {
      const node = parseFileLine(line);
      node.level = level;
      parent.children.push(node);
    }
  }
  calSize(root);
  return root;
}

function parseFileLine(line: string): Node {
  if (!line.includes("http://") && !line.includes("https://"))
    throw new DriverError("INVALID_CONFIG", `invalid line: ${line}, because url is required for file`);
  let index = line.indexOf("http://");
  if (index === -1) index = line.indexOf("https://");
  const url = line.slice(index);
  let info = line.slice(0, index);
  let name = url.replace(/\/+$/, "");
  name = name.slice(name.lastIndexOf("/") + 1) || "/";
  try {
    name = decodeURIComponent(name);
  } catch {}
  const node: Node = { url, name, level: 0, modified: 0, size: 0, children: [] };
  if (index > 0) {
    if (!info.endsWith(":")) throw new DriverError("INVALID_CONFIG", `invalid line: ${line}, because file info must end with ':'`);
    info = info.slice(0, -1);
    if (!info) throw new DriverError("INVALID_CONFIG", `invalid line: ${line}, because file name can't be empty`);
    const parts = info.split(":");
    if (!/^[+-]?\d+$/.test(parts[0])) throw new DriverError("INVALID_CONFIG", `invalid line: ${line}, because file size must be an integer`);
    node.size = Number(parts[0]);
    if (parts.length > 1) {
      if (!/^[+-]?\d+$/.test(parts[1]))
        throw new DriverError("INVALID_CONFIG", `invalid line: ${line}, because file modified must be an unix timestamp`);
      node.modified = Number(parts[1]);
    } else {
      node.modified = Math.floor(Date.now() / 1000);
    }
  }
  return node;
}

const isFile = (n: Node) => n.url !== "";

function calSize(n: Node): number {
  if (isFile(n)) return n.size;
  n.size = n.children.reduce((s, c) => s + calSize(c), 0);
  return n.size;
}

function getByPath(node: Node | undefined, parts: string[]): Node | undefined {
  if (!parts.length || !node || node.name !== parts[0]) return undefined;
  if (parts.length === 1) return node;
  for (const child of node.children) {
    const hit = getByPath(child, parts.slice(1));
    if (hit) return hit;
  }
  return undefined;
}

function nodeByPath(root: Node, path: string): Node | undefined {
  const parts = path === "/" ? ["root"] : path.split("/");
  parts[0] = "root";
  return getByPath(root, parts);
}

const toObj = (n: Node): Obj => ({
  name: n.name,
  size: n.size,
  isDir: !isFile(n),
  modified: n.modified ? n.modified * 1000 : undefined,
  mime: isFile(n) ? mimeFromName(n.name) : undefined,
});

async function signUrl(origin: string, privateKey: string, uid: number, validMinutes: number): Promise<string> {
  if (!privateKey) return origin;
  const ts = Math.floor(Date.now() / 1000) + validMinutes * 60;
  const rInt = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);
  const u = new URL(origin);
  let path = u.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {}
  const sum = await md5Hex(`${path}-${ts}-${rInt}-${uid}-${privateKey}`);
  u.searchParams.append("auth_key", `${ts}-${rInt}-${uid}-${sum}`);
  return u.toString();
}

export default defineDriver<Config>({
  manifest: {
    name: "123-link",
    displayName: "123云盘直链",
    version: "1.0.0",
    sdk: 1,
    description: "Read-only tree of 123Pan direct links, optionally signed with the URL auth key.",
    openlist: ["123PanLink"],
    capabilities: { range: true },
    defaultDownloadMode: "redirect",
    config: [
      {
        key: "originUrls",
        label: "Origin URLs",
        type: "text",
        required: true,
        default: "https://vip.123pan.com/29/folder/file.mp3",
        help: "structure:FolderName:\n  [FileSize:][Modified:]Url",
      },
      { key: "privateKey", label: "Private key", type: "password", help: "直链鉴权密钥 (URL auth key). Leave empty for unsigned links." },
      { key: "uid", label: "UID", type: "number" },
      { key: "validDuration", label: "Valid duration", type: "number", default: 30, help: "minutes" },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const root = buildTree(c.originUrls ?? "");

    const driver: Driver = {
      async get(path) {
        const n = nodeByPath(root, path);
        return n ? toObj(n) : null;
      },

      async list(dir) {
        const n = nodeByPath(root, dir.path ?? "/");
        if (!n) throw notFound("folder");
        if (isFile(n)) throw new DriverError("NOT_FOUND", "not a folder");
        return n.children.map(toObj);
      },

      async link(file) {
        const n = nodeByPath(root, file.path ?? "/");
        if (!n) throw notFound("file");
        if (!isFile(n)) throw new DriverError("NOT_FOUND", "not a file");
        const validMinutes = Number(c.validDuration) || 0;
        const url = await signUrl(n.url, c.privateKey ?? "", Number(c.uid) || 0, validMinutes);
        return c.privateKey && validMinutes > 0 ? { url, expiresAt: Date.now() + validMinutes * 60_000 } : { url };
      },
    };
    return driver;
  },
});
