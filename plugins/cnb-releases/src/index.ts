/**
 * CNB (cnb.cool) Releases driver.
 *
 * The root lists the repository's releases as directories; each release directory lists
 * its assets. Creating a directory at the root creates a release; uploading into a release
 * adds/overwrites an asset.
 */
import { DriverError, defineDriver, errorFromStatus, mimeFromName, notSupported, type Driver, type Obj } from "@cf-pan/sdk";
import { multipartFileBody } from "./form";

interface Config {
  rootFolderId: string;
  repo: string;
  token: string;
  useTagName: boolean;
  defaultBranch: string;
}

interface ReleaseAsset {
  id: string;
  name: string;
  path: string;
  size: number;
  created_at: string;
  updated_at: string;
}

interface Release {
  id: string;
  name: string;
  tag_name: string;
  created_at: string;
  updated_at: string;
  assets: ReleaseAsset[] | null;
}

interface UploadUrl {
  upload_url: string;
  expires_in_sec: number;
  verify_url: string;
}

const API = "https://api.cnb.cool";
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";

const time = (s: string) => Date.parse(s) || undefined;

export default defineDriver<Config>({
  manifest: {
    name: "cnb-releases",
    displayName: "CNB Releases",
    version: "1.0.0",
    sdk: 1,
    description: "Release assets of a cnb.cool repository.",
    openlist: ["CNB Releases"],
    capabilities: { mkdir: true, rename: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "rootFolderId", label: "Root folder ID", type: "string", default: "", help: "Leave empty to list all releases; a release id shows only that release." },
      { key: "repo", label: "Repo", type: "string", required: true, placeholder: "group/repo" },
      { key: "token", label: "Token", type: "password", required: true, help: "CNB access token with repository release permissions." },
      { key: "useTagName", label: "Use tag name", type: "boolean", default: false, help: "Use tag name instead of release name." },
      { key: "defaultBranch", label: "Default branch", type: "string", default: "main", help: "Default branch for new releases." },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const repoPath = c.repo
      .split("/")
      .map((s) => encodeURIComponent(s))
      .join("/");

    async function request<T = unknown>(method: string, path: string, body?: { json?: unknown; form?: Record<string, string> }): Promise<T> {
      const url = path.startsWith("http") ? path : API + path;
      const headers: Record<string, string> = {
        accept: "application/json",
        authorization: `Bearer ${c.token}`,
        "user-agent": USER_AGENT,
      };
      let payload: BodyInit | undefined;
      if (body?.json !== undefined) {
        headers["content-type"] = "application/json";
        payload = JSON.stringify(body.json);
      } else if (body?.form) {
        headers["content-type"] = "application/x-www-form-urlencoded";
        payload = new URLSearchParams(body.form).toString();
      }
      const res = await ctx.fetch(url, { method, headers, body: payload });
      const text = await res.text();
      if (res.status !== 200 && res.status !== 201 && res.status !== 204) {
        throw errorFromStatus(res.status, text.slice(0, 300) || res.statusText);
      }
      return (text ? JSON.parse(text) : undefined) as T;
    }

    const driver: Driver = {
      async root() {
        return { id: c.rootFolderId ?? "", name: "", size: 0, isDir: true };
      },

      async list(dir) {
        if (!dir.id) {
          const releases = await request<Release[]>("GET", `/${repoPath}/-/releases`);
          return releases.map((r) => ({
            id: r.id,
            name: c.useTagName ? r.tag_name : r.name,
            size: (r.assets ?? []).reduce((n, a) => n + a.size, 0),
            isDir: true,
            created: time(r.created_at),
            modified: time(r.updated_at),
          }));
        }
        const r = await request<Release>("GET", `/${repoPath}/-/releases/${encodeURIComponent(dir.id)}`);
        return (r.assets ?? []).map(
          (a): Obj => ({
            id: a.id,
            name: a.name,
            size: a.size,
            isDir: false,
            created: time(a.created_at),
            modified: time(a.updated_at),
            mime: mimeFromName(a.name),
            extra: { path: a.path, parentId: dir.id },
          }),
        );
      },

      async link(file) {
        const path = file.extra?.path as string | undefined;
        if (!path) throw new DriverError("NOT_FOUND", "asset path unknown");
        return { url: "https://cnb.cool" + path };
      },

      async mkdir(parent, name) {
        if (parent.id) throw notSupported("creating folders inside a release");
        await request("POST", `/${repoPath}/-/releases`, {
          json: { name, tag_name: name, target_commitish: c.defaultBranch || "main" },
        });
      },

      async rename(obj, newName) {
        if (!obj.isDir || c.useTagName) throw notSupported("renaming assets or tag-named releases");
        await request("PATCH", `/${repoPath}/-/releases/${encodeURIComponent(obj.id ?? "")}`, { form: { name: newName } });
      },

      async remove(obj) {
        if (obj.isDir) {
          await request("DELETE", `/${repoPath}/-/releases/${encodeURIComponent(obj.id ?? "")}`);
          return;
        }
        const parentId = obj.extra?.parentId as string | undefined;
        if (!parentId) throw new DriverError("INTERNAL", "unable to get release ID");
        await request("DELETE", `/${repoPath}/-/releases/${encodeURIComponent(parentId)}/assets/${encodeURIComponent(obj.id ?? "")}`);
      },

      async put(dir, file) {
        if (!dir.id) throw notSupported("uploading outside a release");
        const form = await multipartFileBody(file);
        const info = await request<UploadUrl>("POST", `/${repoPath}/-/releases/${encodeURIComponent(dir.id)}/asset-upload-url`, {
          json: { asset_name: file.name, overwrite: true, size: form.fileSize },
        });
        const res = await ctx.fetch(info.upload_url, {
          method: "POST",
          headers: { "content-type": form.contentType, "user-agent": USER_AGENT },
          body: form.body,
          signal: AbortSignal.timeout((info.expires_in_sec + 1) * 1000),
        });
        if (res.status !== 204) {
          const text = await res.text();
          throw errorFromStatus(res.status, `upload file failed: ${text.slice(0, 300) || res.statusText}`);
        }
        await request("POST", info.verify_url);
      },
    };
    return driver;
  },
});
