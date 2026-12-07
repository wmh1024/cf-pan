/**
 * Remote plugin entry. Attach to cf-pan with:
 *   "services": [{ "binding": "DRIVER_HTTP_INDEX", "service": "cf-pan-driver-http-index", "entrypoint": "Driver" }]
 *   "vars": { "REMOTE_DRIVERS": "DRIVER_HTTP_INDEX" }
 */
import { createRemoteDriver } from "@cf-pan/sdk/remote";
import plugin from "./driver";

export const Driver = createRemoteDriver(plugin);

export default {
  fetch: () => new Response(`cf-pan driver: ${plugin.manifest.name}`),
} satisfies ExportedHandler;
