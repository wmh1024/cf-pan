import { DriverError } from "@cf-pan/sdk";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
  }
}

export const badRequest = (msg: string) => new ApiError(400, "BAD_REQUEST", msg);
export const unauthorized = (msg = "login required") => new ApiError(401, "UNAUTHORIZED", msg);
export const forbidden = (msg = "permission denied") => new ApiError(403, "FORBIDDEN", msg);
export const notFound = (msg = "not found") => new ApiError(404, "NOT_FOUND", msg);

export function ok<T>(c: Context, data: T, status: ContentfulStatusCode = 200) {
  return c.json({ data }, status);
}

export function toApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  const d = DriverError.from(err);
  if (d.code === "INTERNAL") console.error(err);
  return new ApiError(d.status, d.code, d.detail);
}

export async function readJson<T>(c: Context): Promise<T> {
  try {
    return (await c.req.json()) as T;
  } catch {
    throw badRequest("invalid JSON body");
  }
}
