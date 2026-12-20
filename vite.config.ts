import { fileURLToPath, URL } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const webPort = Number(process.env.DEV_WEB_PORT || 8787);
const workerPort = Number(process.env.DEV_WORKER_PORT || 8788);
const workerOrigin = `http://127.0.0.1:${workerPort}`;

export default defineConfig({
  root: "frontend",
  publicDir: "public",
  build: {
    outDir: "../dist/web",
    emptyOutDir: true,
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./frontend/src", import.meta.url)),
    },
  },
  plugins: [react(), tailwindcss()],
  server: {
    host: "127.0.0.1",
    port: webPort,
    strictPort: true,
    proxy: {
      "/api": {
        target: workerOrigin,
        changeOrigin: true,
        configure(proxy) {
          // Worker 校验 Origin 与请求 Host 一致；代理转发时把来源改成 Worker 自己的地址
          proxy.on("proxyReq", (proxyReq) => {
            proxyReq.setHeader("origin", workerOrigin);
            proxyReq.setHeader("referer", `${workerOrigin}/`);
          });
        },
      },
    },
  },
});
