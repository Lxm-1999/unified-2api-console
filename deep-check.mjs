#!/usr/bin/env node
/**
 * 统一前端六页深度校验器（页面顺序固定：总览 → 号池 → 日志 → 模型 → 网关 → 设置；前置基础静态检查）。
 *
 * 默认严格只读：只发送 GET 请求，不发任何 POST（包括 export、playground、非法参数探测）。
 *   - 请求统一携带 X-Console-CSRF: 1 与 agent:false（原生 Connection: close，避免 keep-alive 占用导致误报）。
 *   - index.html 核对服务端响应字节 vs 蓝本 brandIndexHtml 动态哈希（--expect-hash 或 --template-root 传入），绝不自比本地文件。
 * 加 --write（或 --write-roundtrip）才执行非破坏性写往返自检（自建自删测试密钥/分组/模型启停复原，不碰真实账号、不清空真实日志、不强制消费上游额度）。
 *
 * 用法：
 *   node deep-check.mjs --base http://127.0.0.1:41790 [--template-root "<模板根>"] [--project-name X] [--expect-hash <sha256>] [--write] [--json]
 */
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

function arg(name, fallback = "") {
  const eq = process.argv.find((a) => a.startsWith("--" + name + "="));
  if (eq) return eq.slice(name.length + 3);
  const i = process.argv.indexOf("--" + name);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--")) return process.argv[i + 1];
  return fallback;
}
const BASE = String(arg("base", "http://127.0.0.1:41790")).replace(/\/+$/, "");
const WRITE = process.argv.includes("--write") || process.argv.includes("--write-roundtrip");
const ALLOW_CLEAR_LOGS = process.argv.includes("--allow-clear-logs");
const AS_JSON = process.argv.includes("--json");
const TIMEOUT = Number(arg("timeout", 20000));
const WEB_DIR = arg("web-dir", "");
const EXPECT_HASH_ARG = arg("expect-hash", "");
const ALLOW_CUSTOMIZED_HTML = process.argv.includes("--allow-customized-html");
const SKIP_PLAYGROUND = process.argv.includes("--skip-playground");
const SKIP_MODEL_TOGGLE = process.argv.includes("--skip-model-toggle");
const TEMPLATE_ROOT_ARG = arg("template-root", "");
const PROJECT_NAME = arg("project-name", "");

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const sha256File = (p) => { try { return sha256(fs.readFileSync(p)); } catch { return ""; } };
const LB_OK = new Set(["quota-aware", "quota-first", "least-busy", "round-robin", "credits", "lru"]);
const SECRET_KEYS = new Set(["apikey", "api_key", "token", "accesstoken", "access_token", "refreshtoken", "refresh_token", "jwt", "password", "secret", "cookie", "proxyurl", "proxy"]);

function isObj(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }
function findSecretField(obj, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 4) return null;
  if (Array.isArray(obj)) { for (const v of obj) { const r = findSecretField(v, depth + 1); if (r) return r; } return null; }
  for (const [k, v] of Object.entries(obj)) {
    const kl = k.toLowerCase();
    if (SECRET_KEYS.has(kl) && typeof v === "string" && v.length > 4 && !v.startsWith("****") && !kl.startsWith("masked")) return k;
  }
  return null;
}

/** 基于原生 http/https.request + agent:false 发请求：保证 Connection: close 与自定义 X-Console-CSRF 头。 */
export function rawFetch(method, urlStr, body, timeoutMs = TIMEOUT) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(urlStr); } catch { resolve({ status: 0, json: null, text: "", err: "invalid url: " + urlStr }); return; }
    const mod = u.protocol === "https:" ? https : http;
    const payload = body !== undefined ? Buffer.from(typeof body === "string" ? body : JSON.stringify(body), "utf8") : null;
    const headers = { "X-Console-CSRF": "1", "X-Console-Lang": "zh", Accept: "*/*", Host: u.host, Connection: "close" };
    if (payload) { headers["Content-Type"] = "application/json"; headers["Content-Length"] = payload.length; }
    const req = mod.request({ hostname: u.hostname, port: u.port || (u.protocol === "https:" ? 443 : 80), path: u.pathname + u.search, method, headers, agent: false, timeout: timeoutMs }, (res) => {
      const chunks = [];
      let size = 0;
      res.on("data", (c) => { size += c.length; if (size <= 32 * 1024 * 1024) chunks.push(c); });
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        const text = buf.toString("utf8");
        let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* non-json */ }
        resolve({ status: res.statusCode || 0, json, text, buf, headers: res.headers });
      });
      res.on("error", (e) => resolve({ status: res.statusCode || 0, json: null, text: "", buf: Buffer.alloc(0), err: e.message }));
    });
    req.on("timeout", () => { req.destroy(new Error("request timeout")); });
    req.on("error", (e) => resolve({ status: 0, json: null, text: "", buf: Buffer.alloc(0), err: e.message || String(e) }));
    req.end(payload || undefined);
  });
}

export async function runDeepCheck({ base = BASE, write = WRITE, expectHash = EXPECT_HASH_ARG, templateRoot = TEMPLATE_ROOT_ARG, projectName = PROJECT_NAME, webDir = WEB_DIR, allowClearLogs = ALLOW_CLEAR_LOGS, allowCustomizedHtml = ALLOW_CUSTOMIZED_HTML, skipPlayground = SKIP_PLAYGROUND, skipModelToggle = SKIP_MODEL_TOGGLE, timeoutMs = TIMEOUT } = {}) {
  base = base.replace(/\/+$/, "");
  let expectedHtmlSha = String(expectHash || "").trim();
  const expectedStatic = new Map();
  if (templateRoot) {
    for (const f of ["ui-shell.css", "ui-shell.js", "quick-icon.png"]) {
      try { const b = fs.readFileSync(path.join(templateRoot, "frontend", f)); expectedStatic.set(f, sha256(b)); } catch { /* ignore */ }
    }
  }
  if (!expectedHtmlSha && templateRoot) {
    try {
      const { brandIndexHtml } = await import(pathToFileURL(path.join(templateRoot, "brand.mjs")).href);
      const raw = fs.readFileSync(path.join(templateRoot, "frontend", "index.html"), "utf8");
      expectedHtmlSha = sha256(Buffer.from(brandIndexHtml(raw, projectName || ""), "utf8"));
    } catch { /* ignore */ }
  }

  const pagesOrder = ["基础静态", "总览", "号池", "日志", "模型", "网关", "设置"];
  const results = new Map(pagesOrder.map((p) => [p, []]));
  const add = (page, name, status, detail = "") => results.get(page).push({ name, status, detail });
  const httpReq = (method, p, body) => rawFetch(method, base + p, body, timeoutMs);

  async function checkBase() {
    const page = "基础静态";
    const r = await httpReq("GET", "/");
    if (r.status !== 200 || !r.text) { add(page, "GET /", "FAIL", `HTTP ${r.status} ${r.err || ""}`); return; }
    const ct = String(r.headers["content-type"] || "");
    add(page, "GET / 为 HTML", /<html/i.test(r.text) && (ct.includes("html") || !ct) ? "PASS" : "FAIL", `${r.buf.length} bytes, ${ct}`);
    const coreUnifiedHtmlOk = /<html/i.test(r.text) && r.text.includes("tbDriftBadge") && r.text.includes("settingsDriftSection") && r.text.includes("ui-shell.js") && r.text.includes("ui-shell.css");
    if (expectedHtmlSha) {
      const got = sha256(r.buf);
      if (got === expectedHtmlSha) add(page, "index.html 与蓝本品牌替换版一致", "PASS", `sha256=${got.slice(0, 16)}…`);
      else if (allowCustomizedHtml && coreUnifiedHtmlOk) add(page, "index.html 项目专属前端微调版", "PASS", `保留统一壳与客户端契约核心标记（哈希与纯模板不同属项目微调，sha256=${got.slice(0, 16)}…）`);
      else add(page, "index.html 与蓝本品牌替换版一致", "FAIL", `服务端=${got.slice(0, 16)}… 期望=${expectedHtmlSha.slice(0, 16)}…${allowCustomizedHtml ? "（且缺少统一壳/客户端契约核心标记）" : ""}`);
    } else if (webDir && fs.existsSync(path.join(webDir, "index.html"))) {
      const localSha = sha256File(path.join(webDir, "index.html"));
      if (sha256(r.buf) === localSha) add(page, "index.html 与本地 web/ 一致", "PASS", "服务端与本地一致");
      else if (allowCustomizedHtml && coreUnifiedHtmlOk) add(page, "index.html 项目专属前端微调版", "PASS", "服务端为项目微调版（保留统一壳与客户端契约核心标记）");
      else add(page, "index.html 与本地 web/ 一致", "WARN", "服务端非本地 web/index.html（若原生内嵌前端需确认磁盘覆盖是否生效）");
    } else {
      add(page, "index.html 与蓝本一致性核对", "FAIL", "未能确定期望 index.html 哈希（templateRoot 缺 brand.mjs/frontend/index.html 或读取失败），拒绝静默跳过哈希核对");
    }
    for (const f of ["ui-shell.css", "ui-shell.js", "quick-icon.png"]) {
      const res = await httpReq("GET", "/" + f);
      const okHttp = res.status === 200 && res.buf.length > 50;
      const expSha = expectedStatic.get(f);
      const okHash = expSha ? sha256(res.buf) === expSha : true;
      add(page, `GET /${f}`, okHttp && okHash ? "PASS" : "FAIL", `HTTP ${res.status} (${res.buf.length}B)${expSha ? (okHash ? " 字节与模板一致" : " 与模板 ui 资产字节不一致（ui-shell/图标不允许被项目脚本改动）") : ""}`);
    }
    const sess = await httpReq("GET", "/v1/admin/session");
    add(page, "会话接口 GET /v1/admin/session", sess.status === 200 && sess.json && sess.json.ok === true ? "PASS" : "WARN", `HTTP ${sess.status}`);
  }

  async function checkOverview() {
    const page = "总览";
    const expectedShape = { today: [6, 4], "7d": [7, 24], "30d": [30, 24] };
    for (const range of ["today", "7d", "30d"]) {
      const r = await httpReq("GET", `/v1/admin/overview?range=${range}`);
      const j = r.json || {};
      const need = ["totals", "trend", "byModel", "byAccount", "byKey", "byIp", "recent", "runtimeMemory", "byAccountCredit", "byRoutedModel", "upstreamAnomalies"];
      const missing = need.filter((k) => !(k in j));
      const trendOk = Array.isArray(j.trend) && j.trend.every((b) => typeof b.credit === "number" && typeof b.requests === "number");
      const recentOk = Array.isArray(j.recent) && j.recent.every((x) => typeof x.at === "number" && typeof x.ttftMs === "number" && typeof x.status === "number" && x.status > 0 && !(x.ok === true && x.state === "running"));
      add(page, `GET /v1/admin/overview?range=${range}`, r.status === 200 && !missing.length && trendOk && recentOk ? "PASS" : "FAIL",
        r.status !== 200 ? `HTTP ${r.status} ${r.err || ""}` : missing.length ? "缺 " + missing.join(",") : (!trendOk ? "trend 缺 credit/requests 数值" : (!recentOk ? "recent 的 at/ttftMs/status 类型不符或状态自相矛盾" : `${(j.totals || {}).requests ?? 0} 请求`)));
      if (r.status !== 200 || !Array.isArray(j.trend)) continue;

      // 2026-12-26 新增硬断言（来自真实项目总览审查缺陷复盘）：
      // 1) 各维度 requests 合计必须与 totals.requests 一致（修复未归属桶丢失/计数口径不一）
      const totReq = Number(j.totals?.requests) || 0;
      const sumReq = (arr) => (Array.isArray(arr) ? arr.reduce((s, x) => s + (Number(x?.requests) || 0), 0) : -1);
      const sM = sumReq(j.byModel), sA = sumReq(j.byAccount), sK = sumReq(j.byKey), sI = sumReq(j.byIp);
      add(page, `${range} 各维度请求数合计与 totals 一致（无丢桶/多吃）`, sM === totReq && sA === totReq && sK === totReq && sI === totReq ? "PASS" : "FAIL",
        `totals=${totReq} model=${sM} account=${sA} key=${sK} ip=${sI}`);

      // 2) byAccountCredit 不吞掉 0 积分的免费请求次数，且补齐 tokens 字段
      const bc = Array.isArray(j.byAccountCredit) ? j.byAccountCredit : [];
      const bcCreditSum = bc.reduce((s, x) => s + (Number(x?.credit) || 0), 0);
      if (totReq > 0 && bcCreditSum > 0) {
        const bcReq = sumReq(bc);
        const bcTokOk = bc.every((x) => typeof x.tokens === "number" && typeof x.totalTokens === "number");
        add(page, `${range} 实际消耗维度请求数与按账号一致且含 tokens`, bcReq === sA && bcTokOk ? "PASS" : "FAIL",
          `byAccountCredit.requests=${bcReq} vs byAccount=${sA}, tokens 字段齐全=${bcTokOk}`);
      }

      // 3) 分桶数量与粒度对齐（today 4h×6 / 7d 24h×7 / 30d 24h×30 自然日桶，杜绝 72h 跨天错切）；
      //    对空骨架原生后端（requests=0 且 trend 为空）降级为 WARN 以兼容最小代理桩。
      const [wantN, wantBH] = expectedShape[range];
      const isBareSkeleton = totReq === 0 && j.trend.length === 0 && j.byModel && !Array.isArray(j.byModel);
      const shapeOk = j.trend.length === wantN && (j.bucketHours === undefined || j.bucketHours === wantBH) && j.trend.every((b, i, arr) => i === 0 || b.t - arr[i - 1].t === wantBH * 3600000);
      add(page, `${range} 趋势分桶粒度（${wantN} 桶 × ${wantBH}h）`, shapeOk ? "PASS" : (isBareSkeleton ? "WARN" : "FAIL"),
        `points=${j.trend.length} bucketHours=${j.bucketHours}`);
    }
    const t = await httpReq("GET", "/v1/admin/overview?range=today");
    if (t.status === 200 && isObj(t.json?.totals)) {
      const sum = (t.json.trend || []).reduce((n, b) => n + (Number(b.requests) || 0), 0);
      const tot = Number(t.json.totals.requests) || 0;
      add(page, "趋势合计与总请求口径一致", sum === tot ? "PASS" : "FAIL", `trend=${sum} totals=${tot}`);
      const eaOk = typeof t.json.earliestLogAt === "number" && t.json.earliestLogAt >= 0;
      add(page, "返回 earliestLogAt 供前端提示历史覆盖范围", eaOk ? "PASS" : (tot === 0 ? "WARN" : "FAIL"), `earliestLogAt=${t.json.earliestLogAt}`);
    }
    const bad = await httpReq("GET", "/v1/admin/overview?range=__bad_range__");
    add(page, "非法 range 参数校验", bad.status === 400 ? "PASS" : "WARN", `HTTP ${bad.status}（GET 只读探测）`);

    const nav = await httpReq("GET", "/admin/api/nav-stats");
    add(page, "顶栏统计 GET /admin/api/nav-stats", nav.status === 200 && Array.isArray(nav.json?.pool) && Array.isArray(nav.json?.models) && typeof nav.json?.gateway === "number" ? "PASS" : "FAIL", `HTTP ${nav.status}`);
    const u = await httpReq("GET", "/v1/usage");
    add(page, "用量统计 GET /v1/usage", u.status === 200 && isObj(u.json?.totals) && isObj(u.json?.byModel) ? "PASS" : "FAIL", `HTTP ${u.status}`);
    const qs = await httpReq("GET", "/admin/api/quota-auto-sync");
    add(page, "额度自动同步状态", qs.status === 200 && typeof (qs.json || {}).intervalMinutes === "number" ? "PASS" : "FAIL", `HTTP ${qs.status}`);
  }

  async function checkPool() {
    const page = "号池";
    const q = await httpReq("GET", "/v1/quota");
    const j = q.json || {};
    const accounts = Array.isArray(j.keyPool) ? j.keyPool : (Array.isArray(j.accounts) ? j.accounts : null);
    if (q.status !== 200 || !accounts) { add(page, "GET /v1/quota", "FAIL", `HTTP ${q.status}`); return; }
    const bad = accounts.find((a) => !a || !a.slotId || typeof a.enabled !== "boolean");
    const leak = findSecretField(j.accounts) || findSecretField(accounts);
    add(page, "号池账号列表 GET /v1/quota", bad ? "FAIL" : "PASS", `${accounts.length} 个账号${bad ? "（缺 slotId/enabled）" : ""}`);
    add(page, "账号敏感信息脱敏", leak ? "FAIL" : "PASS", leak ? `疑似明文敏感字段 ${leak}` : "无 token/apiKey/proxyUrl 明文");
    add(page, "lbStrategy 枚举合法", j.settings && LB_OK.has(j.settings.lbStrategy) ? "PASS" : "FAIL", String(j.settings?.lbStrategy || ""));

    const g = await httpReq("GET", "/v1/admin/groups");
    add(page, "分组列表 GET /v1/admin/groups", g.status === 200 && Array.isArray(g.json?.groups) ? "PASS" : "FAIL", `HTTP ${g.status}`);
    const prev = await httpReq("GET", "/v1/admin/keys/local-import/preview");
    add(page, "本机导入预览", prev.status === 200 && typeof prev.json?.supported === "boolean" && Array.isArray(prev.json?.accounts) ? "PASS" : "WARN", `HTTP ${prev.status}`);

    if (write) {
      // 非破坏性分组往返：finally 兜底清理本次创建的临时分组，绝不留 dc-test-* 残留，也不碰其它分组
      const gname = "dc-test-" + Date.now().toString(36);
      const gname2 = gname + "-r";
      let groupTouched = false;
      try {
        const gc = await httpReq("POST", "/v1/admin/groups", { name: gname });
        groupTouched = gc.status !== 400 && gc.status !== 501;
        if (gc.status === 200) {
          const gr = await httpReq("PATCH", `/v1/admin/groups/${encodeURIComponent(gname)}`, { name: gname2 });
          const gd1 = await httpReq("DELETE", `/v1/admin/groups/${encodeURIComponent(gname2)}`);
          const gd2 = gr.status === 200 ? { status: 200 } : await httpReq("DELETE", `/v1/admin/groups/${encodeURIComponent(gname)}`);
          const cleanOk = [200, 404].includes(gd1.status) && [200, 404].includes(gd2.status);
          add(page, "分组创建/改名/删除往返", gr.status === 200 && cleanOk ? "PASS" : (cleanOk ? "WARN" : "FAIL"), `rename=${gr.status} del=${gd1.status}/${gd2.status}`);
        } else add(page, "分组创建往返", "WARN", `HTTP ${gc.status}（该项目不支持空分组实体或返回可读原因）`);
      } finally {
        if (groupTouched) {
          for (const nm of [gname2, gname]) { try { await httpReq("DELETE", `/v1/admin/groups/${encodeURIComponent(nm)}`); } catch { /* ignore */ } }
        }
      }

      // 临时测试凭证：绝不使用用户账号；删除结果必须以 GET 200 回读确认，且失败时兜底再删一次
      let testSid = null, accGone = false;
      try {
        const acc = await httpReq("POST", "/v1/admin/keys", { apiKey: "sk-deepcheck-nonexist-" + Date.now(), label: "deep-check-temp", baseUrl: "http://127.0.0.1:1/v1" });
        if (acc.status === 200 && acc.json?.slot?.slotId) {
          const sid = acc.json.slot.slotId;
          testSid = sid;
          const patch = await httpReq("PATCH", `/v1/admin/keys/${encodeURIComponent(sid)}`, { label: "dc-renamed" });
          const off = await httpReq("POST", "/v1/admin/keys/batch", { action: "disable", slotIds: [sid] });
          const on = await httpReq("POST", "/v1/admin/keys/batch", { action: "enable", slotIds: [sid] });
          const del = await httpReq("DELETE", `/v1/admin/keys/${encodeURIComponent(sid)}`);
          const after = await httpReq("GET", "/v1/quota?includeDisabled=1");
          const left = after.status === 200 ? [...(after.json?.keyPool || []), ...(after.json?.accounts || [])].some((a) => a && a.slotId === sid) : true;
          accGone = !left && after.status === 200;
          add(page, "测试账号增/改/启停/删往返", patch.status === 200 && off.status === 200 && on.status === 200 && del.status === 200 && accGone ? "PASS" : "FAIL",
            `patch=${patch.status} off=${off.status} on=${on.status} del=${del.status} 回读=${after.status} 残留=${left}`);
        } else add(page, "测试账号添加", "WARN", `HTTP ${acc.status}（引擎真实校验拒绝无效凭证属正常：${String(acc.json?.error?.message || "").slice(0, 60)}）`);
      } finally {
        if (testSid && !accGone) { try { await httpReq("DELETE", `/v1/admin/keys/${encodeURIComponent(testSid)}`); } catch { /* ignore */ } }
      }
    }
  }

  async function checkLogs() {
    const page = "日志";
    const r = await httpReq("GET", "/v1/admin/logs");
    const logs = Array.isArray(r.json?.logs) ? r.json.logs : null;
    if (r.status !== 200 || !logs) { add(page, "GET /v1/admin/logs", "FAIL", `HTTP ${r.status}`); return; }
    add(page, "日志摘要列表", logs.length <= 200 && logs.every((l) => l && typeof l.id === "string" && typeof l.startedAt === "string" && typeof l.status === "string" && typeof l.httpStatus === "number" && typeof l.protocol === "string" && typeof l.stream === "boolean" && typeof l.requestedModel === "string") ? "PASS" : "FAIL",
      `${logs.length} 条` + (logs.length ? "" : "（真实空态）"));
    if (logs.length) {
      const d = await httpReq("GET", `/v1/admin/logs/${encodeURIComponent(logs[0].id)}`);
      const dj = d.json || {};
      const ok = d.status === 200 && dj.id === logs[0].id && typeof dj.messageCount === "number" && (dj.imageCount === null || typeof dj.imageCount === "number") && (dj.toolNames === null || Array.isArray(dj.toolNames)) && isObj(dj.fingerprint);
      add(page, "日志详情 GET /v1/admin/logs/:id", ok ? "PASS" : "FAIL", `HTTP ${d.status} messageCount=${dj.messageCount} fingerprint=${isObj(dj.fingerprint)}`);
    } else add(page, "日志详情（空态跳过）", "PASS", "无日志时不强造数据");
    // 2026-12-26 新增：总览「错误 N」跳转与最近请求按范围查询依赖 GET /v1/admin/logs?range=&status=error
    const lre = await httpReq("GET", "/v1/admin/logs?range=today&status=error&limit=500");
    const reLogs = Array.isArray(lre.json?.logs) ? lre.json.logs : null;
    const reValid = lre.status === 200 && reLogs !== null && reLogs.every((x) => x && typeof x.id === "string" && (x.status === "error" || (Number(x.httpStatus) >= 400 && Number(x.httpStatus) !== 499)));
    add(page, "日志范围/状态筛选 GET /v1/admin/logs?range=today&status=error", reValid ? "PASS" : "FAIL", `HTTP ${lre.status}${reValid ? `（${reLogs.length} 条）` : ""}`);
    const nf = await httpReq("GET", "/v1/admin/logs/__deepcheck_not_exist__");
    add(page, "不存在日志返回 404", nf.status === 404 ? "PASS" : "WARN", `HTTP ${nf.status}`);
    if (write && allowClearLogs) {
      const c = await httpReq("POST", "/v1/admin/logs/clear", {});
      add(page, "清空日志（显式授权）", c.status === 200 || c.status === 501 ? "PASS" : "WARN", `HTTP ${c.status}`);
    }
  }

  async function checkModels() {
    const page = "模型";
    const r = await httpReq("GET", "/v1/admin/models");
    const models = Array.isArray(r.json?.models) ? r.json.models : null;
    if (r.status !== 200 || !models) { add(page, "GET /v1/admin/models", "FAIL", `HTTP ${r.status}`); return; }
    const bad = models.find((m) => !m || !m.id || typeof m.displayName !== "string" || typeof m.enabled !== "boolean" || typeof m.pool !== "string");
    add(page, "模型目录 GET /v1/admin/models", bad ? "FAIL" : "PASS", `${models.length} 个模型，禁用 ${(r.json.disabledModels || []).length}`);
    if (write && models.length && !skipModelToggle) {
      // 优先选目录末尾模型（降低对主力默认模型的短暂影响），并确保任何分支都执行复原
      const candidates = [...models].reverse();
      const target = candidates.find((m) => m.enabled !== false) || candidates[0];
      const wasOn = target.enabled !== false;
      let a1 = { status: 0 }, toggled = false, a2 = { status: 0 }, restored = false;
      try {
        a1 = await httpReq("POST", "/v1/admin/models/batch", { action: wasOn ? "disable" : "enable", models: [target.id] });
        const s1 = (await httpReq("GET", "/v1/admin/models")).json?.models?.find((m) => m.id === target.id);
        toggled = !!(s1 && s1.enabled === !wasOn);
      } finally {
        a2 = await httpReq("POST", "/v1/admin/models/batch", { action: wasOn ? "enable" : "disable", models: [target.id] });
        const s2 = (await httpReq("GET", "/v1/admin/models")).json?.models?.find((m) => m.id === target.id);
        restored = !!(s2 && s2.enabled === wasOn);
      }
      add(page, "模型启停真实往返并复原", a1.status === 200 && a2.status === 200 && toggled && restored ? "PASS" : (a1.status === 501 ? "WARN" : "FAIL"), `disable/enable=${a1.status}/${a2.status} 中间态生效=${toggled} 复原=${restored}`);
    } else if (write && skipModelToggle) {
      add(page, "模型启停切换（--skip-model-toggle 跳过）", "PASS", "生产保护：跳过真实模型短暂启停");
    }
  }

  async function checkGateway() {
    const page = "网关";
    const r = await httpReq("GET", "/v1/admin/client-keys");
    const keys = Array.isArray(r.json?.clientKeys) ? r.json.clientKeys : null;
    if (r.status !== 200 || !keys) { add(page, "GET /v1/admin/client-keys", "FAIL", `HTTP ${r.status}`); return; }
    const bad = keys.find((k) => !k || !k.id || typeof k.name !== "string" || typeof k.maskedToken !== "string" || typeof k.enabled !== "boolean" || !isObj(k.stats));
    const leak = keys.some((k) => "token" in k || "rawToken" in k || "plaintext" in k);
    add(page, "网关密钥列表", bad || leak ? "FAIL" : "PASS", `${keys.length} 个密钥${leak ? "（泄露明文 token 字段）" : ""}`);
    add(page, "网关分组汇总", Array.isArray(r.json?.groups) ? "PASS" : "FAIL", "");

    if (write) {
      // 安全铁律：先用创建前列表做快照，绝不用 slice(-1) 猜最后一个密钥（否则接口不返回 id 时会误删用户真实最后一把密钥并假报 PASS）
      const preResp = await httpReq("GET", "/v1/admin/client-keys");
      const preIds = new Set(((preResp.status === 200 && preResp.json?.clientKeys) ? preResp.json.clientKeys : keys).map((k) => k.id));
      let createdKid = null, keyCleaned = false;
      try {
        const c = await httpReq("POST", "/v1/admin/client-keys", { name: "dc-temp-" + Date.now(), allowAllModels: true });
        if (c.status === 200) {
          const afterCreate = await httpReq("GET", "/v1/admin/client-keys");
          const newIds = afterCreate.status === 200 ? (afterCreate.json?.clientKeys || []).map((k) => k.id).filter((id) => !preIds.has(id)) : [];
          const explicitId = c.json?.key?.id || c.json?.createdKeyId;
          const kid = (explicitId && !preIds.has(explicitId)) ? explicitId : (newIds.length === 1 ? newIds[0] : null);
          createdKid = kid;
          if (!kid) {
            add(page, "测试密钥创建", "WARN", `创建返回 200 但无法唯一确认本次新建密钥 ID，已拒绝删除任何密钥以防误删真实密钥`);
          } else {
            const raw = c.json?.rawToken || "";
            const rev = await httpReq("GET", `/v1/admin/client-keys/${encodeURIComponent(kid)}/reveal`);
            const revOk = rev.status === 200 && rev.json?.token === raw ? true : ([409, 405, 501].includes(rev.status) ? "WARN" : false);
            let del = await httpReq("DELETE", `/v1/admin/client-keys/${encodeURIComponent(kid)}`);
            let after = await httpReq("GET", "/v1/admin/client-keys");
            let left = after.status !== 200 || (after.json?.clientKeys || []).some((k) => k.id === kid);
            if (left && del.status >= 400) {
              await httpReq("PATCH", `/v1/admin/client-keys/${encodeURIComponent(kid)}`, { enabled: false });
              del = await httpReq("DELETE", `/v1/admin/client-keys/${encodeURIComponent(kid)}`);
              after = await httpReq("GET", "/v1/admin/client-keys");
              left = after.status !== 200 || (after.json?.clientKeys || []).some((k) => k.id === kid);
            }
            keyCleaned = !left && del.status === 200;
            add(page, "测试密钥创建/reveal/删除往返", keyCleaned && revOk !== false ? "PASS" : "FAIL", `del=${del.status} 回读=${after.status} 残留=${left} reveal=${revOk === true ? "匹配" : revOk}`);
          }
        } else add(page, "测试密钥创建", "WARN", `HTTP ${c.status}（${String(c.json?.error?.message || "").slice(0, 50)}）`);
      } finally {
        if (createdKid && !keyCleaned) { try { await httpReq("DELETE", `/v1/admin/client-keys/${encodeURIComponent(createdKid)}`); } catch { /* ignore */ } }
      }

      // 在线测试：只对明确允许并选择有目录的模型做真实调用（不强制要求 200，上游无额度/不可达返回可读错误也算接通）
      const models = (await httpReq("GET", "/v1/admin/models")).json?.models || [];
      const m0 = models.find((m) => m.enabled !== false)?.id || models[0]?.id;
      if (m0 && !skipPlayground) {
        const pg = await httpReq("POST", "/v1/admin/playground", { model: m0, prompt: "ping（连通性测试，请简短回复）" });
        const hasChoice = Array.isArray(pg.json?.choices) && pg.json.choices.length > 0;
        const hasErrMsg = isObj(pg.json?.error) && typeof pg.json.error.message === "string";
        add(page, "在线测试 playground", hasChoice ? "PASS" : (hasErrMsg ? "WARN" : "FAIL"), hasChoice ? `真实模型回复成功 (${m0})` : `HTTP ${pg.status} ${(pg.json?.error?.message || "").slice(0, 70)}`);
      } else if (m0 && skipPlayground) {
        add(page, "在线测试 playground（--skip-playground 跳过）", "PASS", "生产保护：跳过真实上游调用");
      }
    } else {
      add(page, "playground 写接口（默认只读跳过）", "PASS", "严格只读模式不发 POST playground");
    }
  }

  async function checkSettings() {
    const page = "设置";
    const r = await httpReq("GET", "/v1/admin/settings");
    const s = r.json?.settings;
    if (r.status !== 200 || !isObj(s)) { add(page, "GET /v1/admin/settings", "FAIL", `HTTP ${r.status}`); return; }
    const lbOk = LB_OK.has(s.lbStrategy);
    add(page, "设置字段完整性", r.json.ok === true && lbOk && typeof s.maxInflightPerSlot === "number" && (s.egressProxyMode === "system" || s.egressProxyMode === "manual") && typeof s.egressProxyUrl === "string" ? "PASS" : "FAIL", `lbStrategy=${s.lbStrategy} inflight=${s.maxInflightPerSlot}`);

    const sub = await httpReq("GET", "/v1/admin/proxy/subscriptions");
    add(page, "代理订阅列表", sub.status === 200 && sub.json?.ok === true && Array.isArray(sub.json?.subscriptions) ? "PASS" : "FAIL", `${(sub.json?.subscriptions || []).length} 条订阅`);

    const sch = await httpReq("GET", "/v1/admin/tasks/schedule");
    add(page, "计划任务配置读取", sch.status === 200 && Array.isArray(sch.json?.tasks) ? "PASS" : "WARN", `HTTP ${sch.status}${sch.status === 501 ? "（该项目无计划任务引擎）" : ""}`);

    const ver = await httpReq("GET", "/v1/admin/version");
    add(page, "版本信息读取", ver.status === 200 && ver.json && typeof ver.json.currentVersion === "string" ? "PASS" : "WARN", `HTTP ${ver.status}`);

    if (write) {
      // 幂等写同一值：零行为改变验证保存接口真实可用
      const p1 = await httpReq("POST", "/v1/admin/settings", { maxInflightPerSlot: s.maxInflightPerSlot });
      add(page, "设置写入接口（写回原值零变更）", p1.status === 200 && isObj(p1.json?.settings) ? "PASS" : (p1.status === 400 || p1.status === 501 ? "WARN" : "FAIL"), `HTTP ${p1.status}`);
      const bad = await httpReq("POST", "/v1/admin/settings", { lbStrategy: "__invalid_strategy__" });
      if (bad.status === 200) {
        await httpReq("POST", "/v1/admin/settings", { lbStrategy: s.lbStrategy });
        add(page, "非法 lbStrategy 拦截", "WARN", "后端接受了非法策略值（已恢复原值）");
      } else add(page, "非法 lbStrategy 拦截", bad.status === 400 ? "PASS" : "WARN", `HTTP ${bad.status}`);
    }
  }

  await checkBase();
  await checkOverview();
  await checkPool();
  await checkLogs();
  await checkModels();
  await checkGateway();
  await checkSettings();

  const summary = [];
  let pass = 0, warn = 0, fail = 0;
  for (const page of pagesOrder) {
    const rows = results.get(page);
    const p = { page, pass: rows.filter((r) => r.status === "PASS").length, warn: rows.filter((r) => r.status === "WARN").length, fail: rows.filter((r) => r.status === "FAIL").length, rows };
    pass += p.pass; warn += p.warn; fail += p.fail;
    summary.push(p);
  }
  return { base, write, expectedIndexSha256: expectedHtmlSha || null, pageOrder: pagesOrder, pass, warn, fail, pages: summary };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const health = await rawFetch("GET", BASE + "/health", undefined, 5000);
  const baseAny = health.status === 0 ? await rawFetch("GET", BASE + "/v1/admin/session", undefined, 5000) : health;
  if (baseAny.status === 0) { console.error(`无法连接 ${BASE}: ${health.err || baseAny.err || "无响应"}`); process.exit(2); }
  const rep = await runDeepCheck();
  if (AS_JSON) console.log(JSON.stringify(rep, null, 2));
  else {
    console.log(`六页深度校验  base=${rep.base}  模式=${rep.write ? "含非破坏性写往返" : "严格只读"}`);
    for (const s of rep.pages) {
      console.log(`\n[${s.page}]  PASS ${s.pass} / WARN ${s.warn} / FAIL ${s.fail}`);
      for (const r of s.rows) console.log(`  ${r.status.padEnd(4)} ${r.name}${r.detail ? " — " + r.detail : ""}`);
    }
    console.log(`\n合计: PASS ${rep.pass} / WARN ${rep.warn} / FAIL ${rep.fail}`);
  }
  process.exit(rep.fail > 0 ? 1 : 0);
}
