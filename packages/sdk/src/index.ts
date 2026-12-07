export * from "./types";
export * from "./errors";
export * from "./utils";
export * from "./crypto";

import type { DriverPlugin } from "./types";

/** Identity helper that gives full type inference for a driver plugin. */
export function defineDriver<C = Record<string, unknown>>(plugin: DriverPlugin<C>): DriverPlugin<C> {
  return plugin;
}
