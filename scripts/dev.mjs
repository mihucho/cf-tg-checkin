#!/usr/bin/env node
/**
 * 本地开发：Vite 开发服务器（默认 8787，支持前端热更新）作为入口，
 * 同时启动 Worker（wrangler dev，默认 8788），/api 请求由 Vite 代理到 Worker。
 * 浏览器访问 Vite 的地址（默认 http://127.0.0.1:8787）即可。
 */
import { spawn } from "node:child_process";
import path from "node:path";
import process from "node:process";

const root = process.cwd();
const webPort = String(process.env.DEV_WEB_PORT || 8787);
const workerPort = String(process.env.DEV_WORKER_PORT || 8788);
const suffix = process.platform === "win32" ? ".cmd" : "";
const bin = (name) => path.join(root, "node_modules", ".bin", `${name}${suffix}`);
const env = { ...process.env, DEV_WEB_PORT: webPort, DEV_WORKER_PORT: workerPort };

const children = [
  {
    name: "worker",
    child: spawn(bin("wrangler"), ["dev", "--ip", "127.0.0.1", "--port", workerPort], {
      cwd: root,
      env,
      stdio: "inherit",
      shell: process.platform === "win32",
    }),
  },
  {
    name: "web",
    child: spawn(bin("vite"), [], { cwd: root, env, stdio: "inherit", shell: process.platform === "win32" }),
  },
];

let stopping = false;

function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const { child } of children) {
    if (!child.killed) {
      try {
        child.kill("SIGTERM");
      } catch {
        /* 进程已退出 */
      }
    }
  }
  process.exit(code);
}

for (const { name, child } of children) {
  child.on("error", (error) => {
    console.error(`[dev] ${name} 启动失败：${error.message}`);
    stop(1);
  });
  child.on("exit", (code, signal) => {
    if (stopping) return;
    if (signal) return;
    console.error(`[dev] ${name} 已退出（code=${code ?? 0}）`);
    stop(code ?? 1);
  });
}

process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));

console.log(`前端热更新：http://127.0.0.1:${webPort}/`);
console.log(`Worker（接口）：http://127.0.0.1:${workerPort}（由 Vite 代理 /api）`);
