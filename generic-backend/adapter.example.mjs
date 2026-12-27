#!/usr/bin/env node
/**
 * 项目适配层示例（可任意技术栈替代：Python / Go / Rust / Java / Node 均可）。
 *
 * 通用后端（generic-backend/server.mjs）负责所有通用接口；这里只实现「项目专属」接口，
 * 并把 <root>/adapter.json 的 baseUrl 指向本服务端口（默认 40791）。
 *
 * 运行：
 *   node generic-backend/adapter.example.mjs [--root <项目根>] [--port 40791]
 *
 * 约定：
 *   - 请求与响应形状严格按 ../backend-contract/api-contract.json（reuse=adapter 的端点）。
 *   - 项目不具备的能力返回 501 + { error: { message, type } }，禁止假成功/mock。
 *   - 数据可以来自项目自己的数据库/客户端/上游；本示例只演示两种最省事的接入方式：
 *       1) 读取 <root>/adapter-data.json（{"accounts":[...], "models":[...], "version":"x"})
 *       2) 在下面 TODO 处替换成项目真实逻辑/上游调用
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
function arg(name, fallback) {
  const idx = process.argv.indexOf("--" + name);
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  const eq = process.argv.find((a) => a.startsWith("--" + name + "="));
  return eq ? eq.slice(name.length + 3) : fallback;
}
const root = path.resolve(arg("root", path.resolve(scriptDir, "..")));
const port = Number(arg("port", 40791));
const host = String(arg("host", "127.0.0.1"));

function send(res, status, data) {
  const body = Buffer.from(JSON.stringify(data), "utf8");
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": body.length, "Cache-Control": "no-store" });
  res.end(body);
}
function error(res, status, type, message) { send(res, status, { error: { message, type } }); }
function readData() {
  try { return JSON.parse(fs.readFileSync(path.join(root, "adapter-data.json"), "utf8")); } catch { return {}; }
}
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      try { resolve(text ? JSON.parse(text) : null); } catch { resolve(null); }
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${host}`);
  const p = url.pathname;
  const m = req.method || "GET";
  const data = readData();

  if (p === "/health") return send(res, 200, { ok: true, role: "adapter-example", root });

  // ---- 模型目录（项目真实模型源） ----
  if (p === "/v1/admin/models" && m === "GET") {
    // TODO: 换成项目上游/客户端真实模型列表
    // 注意：透传 rate / callId 等模型元数据（不要只挑白名单字段，否则模型页「请求名」列会丢掉 deepseek-v4.1-flash-0.11 这种带倍率的调用名）。
    const deriveCallId = (x) => {
      if (typeof x.callId === "string" && x.callId.trim()) return x.callId.trim();
      for (const raw of [x.rate, x.credits]) {
        const match = raw != null && String(raw).match(/x\s*([0-9]+(?:\.[0-9]+)?)/i);
        if (match) return `${x.id}-${match[1]}`;
      }
      return undefined;
    };
    const raw = Array.isArray(data.models) ? data.models : [];
    const models = raw.filter((x) => x && typeof x === "object" && x.id).map((x) => {
      const callId = deriveCallId(x);
      return {
        ...x,
        id: String(x.id),
        ...(callId ? { callId } : {}),
        displayName: String(x.displayName || x.name || x.id),
        enabled: x.enabled !== false,
        pool: String(x.pool || "default"),
        parameters: Array.isArray(x.parameters) ? x.parameters : [],
        parameterSpecs: Array.isArray(x.parameterSpecs) ? x.parameterSpecs : [],
      };
    });
    return send(res, 200, { models, disabledModels: models.filter((x) => x.enabled === false).map((x) => x.id) });
  }

  // ---- 额度/账号（号池唯一数据源） ----
  if (p === "/v1/quota" && m === "GET") {
    // TODO: 换成项目真实账号 + 额度查询；force=1 时刷新上游额度
    // 安全：accounts 只输出契约白名单字段，不把 apiKey/token/cookie 等内部凭证原样返回
    const raw = Array.isArray(data.accounts) ? data.accounts : [];
    const accounts = raw.filter((a) => a && typeof a === "object").map((a, i) => {
      const slotId = String(a.slotId || a.id || `slot_${i + 1}`);
      return {
        slotId,
        label: String(a.label || a.name || a.email || slotId),
        enabled: a.enabled !== false,
        healthy: a.healthy !== false,
        maskedKey: String(a.maskedKey || a.maskedToken || "****"),
        authType: String(a.authType || "apikey"),
        group: a.group ?? null,
        quota: a.quota && typeof a.quota === "object" ? a.quota : undefined,
        identity: a.identity && typeof a.identity === "object" ? a.identity : undefined,
        capabilities: a.capabilities && typeof a.capabilities === "object" ? a.capabilities : undefined,
        maskedProxy: typeof a.maskedProxy === "string" ? a.maskedProxy : "",
      };
    });
    return send(res, 200, {
      object: "list",
      accounts,
      settings: { lbStrategy: "quota-first" },
      runtime: { standbyWs: 0 },
      groups: [],
      keyPool: accounts.map((a) => ({
        slotId: a.slotId, label: a.label,
        enabled: a.enabled, healthy: a.healthy, maskedKey: a.maskedKey,
      })),
      affinities: [],
      gatewaySessionUsage: { startedAt: new Date().toISOString(), uptimeSeconds: 0, totals: {}, byAccount: {}, byModel: {}, cacheHitRatePercent: 0 },
    });
  }

  // ---- 版本（非自更新项目可固定空态） ----
  if (p === "/v1/admin/version" && m === "GET") {
    const v = String(data.version || "0.1.0");
    return send(res, 200, {
      ok: true, currentVersion: v, latestVersion: v, hasUpdate: false,
      releaseNotes: "", releaseUrl: "", repo: "",
      selfUpdate: { enabled: false, canApply: false, canRollback: false, builtinVersion: v, currentVersion: v, reason: "not_supported", supervised: false },
      updateInProgress: false,
    });
  }

  // ---- 提示词（无提示词体系返回空） ----
  if (p === "/v1/admin/prompts" && m === "GET") {
    return send(res, 200, { ok: true, totalCount: 0, items: [] });
  }
  // ---- 代理订阅（口径见 api-contract.json；通用实现见 generic-backend/lib/subscriptions.mjs） ----
  if (p === "/v1/admin/proxy/subscriptions" && m === "GET") {
    return send(res, 200, { ok: true, subscriptions: [] });
  }
  if (p.startsWith("/v1/admin/proxy/subscriptions")) {
    return error(res, 501, "not_supported", "代理订阅未实现：可移植 WorkBuddy Go 参考的 internal/proxysub 或在此接入项目代理订阅逻辑");
  }

  // ---- 凭证/账号写操作（实现后通用后端会自动转发到这里） ----
  if (p.startsWith("/v1/admin/keys")) {
    // TODO: 按 api-contract.json 实现 keys-add / keys-patch / keys-delete / keys-batch / keys-recheck /
    //       keys-export / keys-import-json / keys-local-import* / keys-clear-cloud-sessions /
    //       keys-sync-agents / keys/:slotId/agents*；无此能力返回 501。
    return error(res, 501, "not_supported", "凭证管理未实现：请在 adapter 中实现 /v1/admin/keys* 并对接项目真实账号存储");
  }
  if (p.startsWith("/v1/admin/oauth")) {
    // TODO: 实现 oauth/discovery-url、oauth/start、oauth/status、oauth/complete；无 OAuth 的项目返回 501。
    return error(res, 501, "not_supported", "OAuth 授权未实现：不支持时返回 501，前端会 toast 可读错误");
  }
  if (p === "/v1/admin/playground" && m === "POST") {
    // TODO: 用项目真实推理入口做在线测试
    return error(res, 501, "not_supported", "在线测试未实现：请在 adapter 中对接项目真实推理入口");
  }
  if (p === "/v1/admin/affinity/clear" && m === "POST") {
    // 示例：没有真实亲和表时返回 501 可读错误，不假成功；接入项目真实会话表后再返回 {ok:true}
    return error(res, 501, "not_supported", "亲和清理未实现：接入项目真实会话亲和表后在此实现");
  }
  if (p.startsWith("/v1/admin/update")) {
    return error(res, 501, "not_supported", "自更新未支持");
  }
  if (p === "/__adapter/group-event" && m === "POST") {
    // 可选钩子：通用后端重命名/删除分组时通知；项目在这里同步自己账号里的 group 字段
    const body = await readBody(req);
    return send(res, 200, { ok: true, received: body });
  }

  return error(res, 404, "not_found", `adapter 未实现: ${m} ${p}`);
});

server.on("error", (e) => { console.error(`[adapter-example] 监听失败 ${host}:${port}: ${e && e.message ? e.message : e}`); process.exit(1); });
server.listen(port, host, () => {
  console.log(`[adapter-example] 监听 http://${host}:${port}  根目录=${root}`);
  console.log(`[adapter-example] 请把 ${path.join(root, "adapter.json")} 的 baseUrl 设为 http://${host}:${port}`);
});
