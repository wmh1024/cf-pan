import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Override when 8787 is taken: BACKEND_PORT=8799 pnpm dev
const backend = `http://localhost:${process.env.BACKEND_PORT ?? 8787}`;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "./src") } },
  server: {
    proxy: {
      "/api": backend,
      "/d/": backend,
      "/dav": backend,
      // xfwd: S3 clients sign the Host header; the Worker checks X-Forwarded-Host in dev.
      "^/s3(/|$)": { target: backend, xfwd: true },
    },
  },
  build: { outDir: "dist" },
});
