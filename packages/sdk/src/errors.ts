export type DriverErrorCode =
  | "NOT_FOUND"
  | "ALREADY_EXISTS"
  | "NOT_SUPPORTED"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "INVALID_CONFIG"
  | "RATE_LIMITED"
  | "UPSTREAM"
  | "INTERNAL";

const STATUS: Record<DriverErrorCode, number> = {
  NOT_FOUND: 404,
  ALREADY_EXISTS: 409,
  NOT_SUPPORTED: 501,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  INVALID_CONFIG: 400,
  RATE_LIMITED: 429,
  UPSTREAM: 502,
  INTERNAL: 500,
};

/**
 * Throw this from drivers. Any other error is treated as INTERNAL.
 * The error crosses RPC boundaries as `{ name: "DriverError", message: "CODE: message" }`,
 * so `DriverError.from()` can restore the code on the host side.
 */
export class DriverError extends Error {
  readonly code: DriverErrorCode;
  readonly status: number;
  constructor(code: DriverErrorCode, message?: string) {
    super(`${code}: ${message ?? code.toLowerCase().replace(/_/g, " ")}`);
    this.name = "DriverError";
    this.code = code;
    this.status = STATUS[code];
  }
  get detail(): string {
    return this.message.slice(this.code.length + 2);
  }
  static from(err: unknown): DriverError {
    if (err instanceof DriverError) return err;
    const msg = err instanceof Error ? err.message : String(err);
    const m = /^([A-Z_]+): ([\s\S]*)$/.exec(msg);
    if (m && m[1] in STATUS) return new DriverError(m[1] as DriverErrorCode, m[2]);
    return new DriverError("INTERNAL", msg);
  }
}

export const notFound = (what = "object") => new DriverError("NOT_FOUND", `${what} not found`);
export const notSupported = (op: string) => new DriverError("NOT_SUPPORTED", `${op} is not supported by this storage`);

/** Map an upstream HTTP status to a DriverError. */
export function errorFromStatus(status: number, message: string): DriverError {
  if (status === 404) return new DriverError("NOT_FOUND", message);
  if (status === 401) return new DriverError("UNAUTHORIZED", message);
  if (status === 403) return new DriverError("FORBIDDEN", message);
  if (status === 409 || status === 412) return new DriverError("ALREADY_EXISTS", message);
  if (status === 429) return new DriverError("RATE_LIMITED", message);
  return new DriverError("UPSTREAM", `HTTP ${status}: ${message}`);
}
