#!/usr/bin/env node
// 兼容入口：独立 HTTP 适配层（当其他系统需要单独对接 adapter 端口时使用）。
// 内部与 server.mjs 的 adapter 模式共用同一套内置适配桥与统一分发器（同一份代码，不再有两套漂移逻辑）。
// 常规使用无需启动本进程：upgrade.mjs 默认在 server.mjs 内直接调用适配桥（少一跳、少一个端口）。
// 运行：node generic-backend/adapter.profile.mjs --root <项目根> --port <端口>
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "./lib/store.mjs";
import { sendJSON, sendError, readBody } from "./lib/util.mjs";
import { createLocalAdapter } from "./lib/local-adapter.mjs";
import { createBuiltinByKind, loadAdapterWithCustom } from "./lib/adapters/index.mjs";
import { createUnifiedDispatcher } from "./lib/dispatch.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
function arg(name, fallback) {
  const idx = process.argv.indexOf("--" + name);
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  const eq = process.argv.find((a) => a.startsWith("--" + name + "="));
  return eq ? eq.slice(name.length + 3) : fallback;
}
const root = path.resolve(arg("root", process.cwd()));
const port = Number(arg("port", "40791"));
const host = String(arg("host", "127.0.0.1"));
const profile = JSON.parse(fs.readFileSync(path.join(root, "project-adapter.json"), "utf8") || "{}");
const store = new Store(path.join(root, "data", "console"));
const localAdapter = createLocalAdapter({ rootDir: root, store, config: { settingsDefaults: {} } });
const baseAdapter = profile.kind ? createBuiltinByKind(profile.kind, { rootDir: root, store, config: {}, localAdapter }, profile) : localAdapter;
let current = baseAdapter;
loadAdapterWithCustom({ rootDir: root, store, config: {}, profile, baseAdapter }).then((ad) => { current = ad; });

const dispatcher = createUnifiedDispatcher({ rootDir: root, config: { name: profile.kind || "adapter", version: "2.4.0" }, store, getAdapter: () => current, localGateway: null });

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
  if (url.pathname === "/health") return sendJSON(res, 200, { ok: true, adapterKind: profile.kind || "local", profileMode: true });
  const m = req.method || "GET";
  if (m !== "GET" && m !== "OPTIONS") {
    const o = String(req.headers.origin || "");
    if (o && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(o)) return sendError(res, 403, "origin_forbidden", "跨站 Origin 拒绝");
  }
  if (!url.pathname.startsWith("/v1/") && !url.pathname.startsWith("/admin/api/") && !url.pathname.startsWith("/api/")) return sendError(res, 404, "not_found", "未找到路径");
  try {
    const body = ["POST", "PATCH", "PUT", "DELETE"].includes(m) ? await readBody(req) : null;
    const out = await dispatcher.handle({ method: m, path: url.pathname, query: url.searchParams, body });
    return sendJSON(res, out.status || 200, out.body ?? {});
  } catch (e) {
    return sendError(res, 500, "internal_error", e.message || String(e));
  }
});

server.listen(port, host, () => {
  console.log(`[adapter.profile] kind=${profile.kind} 监听 http://${host}:${port} root=${root} upstream=${profile.upstream || "-"}`);
});
server.on("error", (e) => { console.error(`[adapter.profile] 监听失败: ${e.message}`); process.exit(1); });
