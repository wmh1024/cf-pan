export interface Env {
  DB: D1Database;
  /** Default R2 bucket (optional: the instance can run with other drivers only). */
  BUCKET?: R2Bucket;
  /** HMAC secret for tokens and signed links. Generated and stored in D1 when unset. */
  JWT_SECRET?: string;
  /** Comma-separated service binding names of remote driver plugins. */
  REMOTE_DRIVERS?: string;
  /** Any other binding a plugin may ask for via ctx.binding(). */
  [binding: string]: unknown;
}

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

export type AppEnv = { Bindings: Env; Variables: { user: User | null } };
