// Mirrors docs/API.md — keep in sync.

export type Role = "admin" | "user" | "guest";

export interface Perms {
  write: boolean;
  delete: boolean;
  share: boolean;
}

export interface User {
  id: number;
  username: string;
  role: Role;
  basePath: string;
  perms: Perms;
  disabled?: boolean;
  createdAt?: number;
}

export interface FileItem {
  name: string;
  path: string;
  size: number;
  isDir: boolean;
  modified?: number;
  mime?: string;
  thumb?: string;
  mountPoint?: boolean;
  url?: string;
}

export interface Capabilities {
  mkdir?: boolean;
  rename?: boolean;
  move?: boolean;
  copy?: boolean;
  remove?: boolean;
  upload?: boolean;
  multipart?: boolean;
  range?: boolean;
}

export interface ListResult {
  path: string;
  items: FileItem[];
  capabilities: Capabilities;
}

export type ConfigFieldType = "string" | "password" | "number" | "boolean" | "select" | "text" | "url";

export interface ConfigField {
  key: string;
  label: string;
  type: ConfigFieldType;
  required?: boolean;
  default?: string | number | boolean;
  options?: { label: string; value: string }[];
  placeholder?: string;
  help?: string;
  secret?: boolean;
}

export type DownloadMode = "redirect" | "proxy";

export interface DriverManifest {
  name: string;
  displayName: string;
  version: string;
  description?: string;
  openlist?: string[];
  capabilities: Capabilities;
  defaultDownloadMode?: DownloadMode;
  config: ConfigField[];
  remote?: boolean;
}

export interface Mount {
  id: string;
  path: string;
  driver: string;
  config: Record<string, unknown>;
  downloadMode: DownloadMode | null;
  disabled: boolean;
  order: number;
  remark: string;
  status: "ok" | "error" | "unknown";
  error?: string;
  updatedAt: number;
}

export type MountInput = Pick<Mount, "path" | "driver" | "config" | "downloadMode" | "disabled" | "order" | "remark">;

export interface Share {
  id: string;
  path: string;
  name: string;
  isDir: boolean;
  hasPassword: boolean;
  expiresAt: number | null;
  createdAt: number;
  views: number;
  creator: string;
}

export interface ShareView {
  share: { id: string; name: string; isDir: boolean; expiresAt: number | null };
  path: string;
  items?: FileItem[];
  item?: FileItem;
}

export interface Settings {
  siteTitle: string;
  guestEnabled: boolean;
  guestBasePath: string;
  linkExpiry: number;
  webdavEnabled: boolean;
  webdavRedirect: boolean;
  s3Enabled: boolean;
  s3Buckets: S3Bucket[];
}

export interface S3Bucket {
  name: string;
  path: string;
}

export interface S3Key {
  accessKey: string;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface PublicInfo {
  siteTitle: string;
  guestEnabled: boolean;
  webdavEnabled: boolean;
  s3Enabled: boolean;
  initialized: boolean;
  version: string;
}

export interface UserInput {
  username: string;
  password?: string;
  role: Role;
  basePath: string;
  perms: Perms;
  disabled?: boolean;
}

/** Placeholder the server returns for saved secret config values. */
export const SECRET_MASK = "******";
