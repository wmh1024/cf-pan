import { Hono } from "hono";
import type { AppEnv } from "./env";
import { authenticate } from "./lib/auth";
import { ApiError, toApiError } from "./lib/http";
import { adminRoutes } from "./routes/admin";
import { authRoutes, publicRoutes } from "./routes/auth";
import { download } from "./routes/download";
import { fsRoutes } from "./routes/fs";
import { publicShareRoutes, shareRoutes } from "./routes/shares";
import { s3 } from "./routes/s3";
import { s3KeyRoutes } from "./routes/s3keys";
import { webdav } from "./routes/webdav";

const app = new Hono<AppEnv>();

app.onError((err, c) => {
  const e = toApiError(err);
  return c.json({ error: { code: e.code, message: e.message } }, e.status as any);
});
app.notFound((c) => c.json({ error: { code: "NOT_FOUND", message: `no route for ${c.req.method} ${c.req.path}` } }, 404));

app.use("/api/*", async (c, next) => {
  await next();
  c.header("cache-control", "no-store");
});
app.use("/api/*", authenticate);
app.use("/d/*", authenticate);

app.route("/api/public", publicRoutes);
app.route("/api/auth", authRoutes);
app.route("/api/fs", fsRoutes);
app.route("/api/shares", shareRoutes);
app.route("/api/s", publicShareRoutes);
app.route("/api/admin", adminRoutes);
app.route("/api/s3keys", s3KeyRoutes);
app.get("/d/*", download);
// WebDAV does its own (Basic) auth and must accept PROPFIND, MKCOL, LOCK…
app.all("/dav", webdav);
app.all("/dav/*", webdav);
// S3-compatible API (path-style, SigV4 with per-user access keys).
app.all("/s3", s3);
app.all("/s3/*", s3);

app.all("/api/*", () => {
  throw new ApiError(404, "NOT_FOUND", "unknown API endpoint");
});

export default app;
