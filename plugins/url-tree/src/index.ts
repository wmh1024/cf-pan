/**
 * UrlTree driver: a read-only virtual tree of links described in plain text,
 * compatible with OpenList's "UrlTree" format.
 *
 *   folder1:
 *     name1:https://example.com/a.zip
 *     https://example.com/b.mp4
 *     sub:
 *       c.iso:734003200:https://example.com/c.iso
 *   https://example.com/top.txt
 *
 * File lines are `[name:][size:][modified:]url`. Folder lines are `name:`.
 * Nesting is expressed by indentation (any consistent amount of spaces/tabs).
 */
import { DriverError, defineDriver, mimeFromName, notFound, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  tree: string;
}

interface Node {
  name: string;
  isDir: boolean;
  url?: string;
  size: number;
  modified?: number;
  children?: Node[];
}

export default defineDriver<Config>({
  manifest: {
    name: "url-tree",
    displayName: "URL Tree",
    version: "1.0.0",
    sdk: 1,
    description: "Read-only folder tree of direct links written as indented text (OpenList UrlTree format).",
    openlist: ["UrlTree"],
    capabilities: { range: true },
    defaultDownloadMode: "redirect",
    config: [
      {
        key: "tree",
        label: "Tree",
        type: "text",
        required: true,
        placeholder: "folder:\n  name:https://example.com/a.zip\n  https://example.com/b.mp4",
        help: "One entry per line. Files: `[name:][size:][modified:]url`. Folders: `name:` with children indented below.",
      },
    ],
  },

  create(ctx) {
    const root = parseTree(ctx.config.tree ?? "");

    const find = (path: string): Node | null => {
      let node: Node = root;
      for (const seg of path.split("/").filter(Boolean)) {
        const next = node.children?.find((c) => c.name === seg);
        if (!next) return null;
        node = next;
      }
      return node;
    };

    const toObj = (n: Node): Obj => ({
      name: n.name,
      size: n.size,
      isDir: n.isDir,
      modified: n.modified,
      mime: n.isDir ? undefined : mimeFromName(n.name),
    });

    const driver: Driver = {
      async list(dir) {
        const node = find(dir.path ?? "/");
        if (!node || !node.isDir) throw notFound(dir.path);
        return (node.children ?? []).map(toObj);
      },
      async get(path) {
        const node = find(path);
        return node ? toObj(node) : null;
      },
      async link(file) {
        const node = find(file.path ?? "/");
        if (!node?.url) throw notFound(file.path);
        return { url: node.url };
      },
    };
    return driver;
  },
});

export function parseTree(text: string): Node {
  const root: Node = { name: "", isDir: true, size: 0, children: [] };
  const stack: { indent: number; node: Node }[] = [{ indent: -1, node: root }];

  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine.trim() || rawLine.trim().startsWith("#")) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const line = rawLine.trim();
    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop();
    const parent = stack[stack.length - 1].node;

    const urlStart = line.search(/[a-z][a-z0-9+.-]*:\/\//i);
    if (urlStart < 0) {
      if (!line.endsWith(":")) throw new DriverError("INVALID_CONFIG", `invalid line (no URL, not a folder): ${line}`);
      const dir: Node = { name: line.slice(0, -1).trim(), isDir: true, size: 0, children: [] };
      parent.children!.push(dir);
      stack.push({ indent, node: dir });
      continue;
    }

    const url = line.slice(urlStart).trim();
    const meta = line.slice(0, urlStart).replace(/:$/, "");
    const parts = meta ? meta.split(":") : [];
    let name = parts[0]?.trim() || nameFromUrl(url);
    const size = parts[1] ? Number(parts[1]) || 0 : 0;
    const modified = parts[2] ? Number(parts[2]) * (parts[2].length <= 10 ? 1000 : 1) || undefined : undefined;
    if (!name) name = "file";
    parent.children!.push({ name, isDir: false, url, size, modified });
  }
  return root;
}

function nameFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const seg = u.pathname.split("/").filter(Boolean).pop() ?? u.hostname;
    return decodeURIComponent(seg);
  } catch {
    return url;
  }
}
