#!/usr/bin/env node
/**
 * 前端蓝本后端契约只读校验器（技术栈无关：只通过 HTTP 探测任意语言实现的后端）。
 *
 * 用法：
 *   node check-contract.mjs [--base http://127.0.0.1:3456] [--contract ./api-contract.json] [--json] [--verbose]
 *
 * 只发送 GET/静态资源请求，不触发任何写操作或上游额度强制刷新。
 * 退出码：0 全部通过；1 存在失败；2 参数/契约文件错误。
 */
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
function arg(name, fallback) {
  const idx = process.argv.indexOf("--" + name);
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  const eq = process.argv.find((a) => a.startsWith("--" + name + "="));
  return eq ? eq.slice(name.length + 3) : fallback;
}
const hasFlag = (name) => process.argv.includes("--" + name);

const base = String(arg("base", process.env.CONTRACT_BASE || "http://127.0.0.1:3456")).replace(/\/+$/, "");
const contractPath = path.resolve(arg("contract", path.join(__dirname, "api-contract.json")));
const jsonOut = hasFlag("json");
const verbose = hasFlag("verbose");

let contract;
try {
  contract = JSON.parse(fs.readFileSync(contractPath, "utf8"));
} catch (err) {
  console.error("无法读取契约文件:", contractPath, err instanceof Error ? err.message : err);
  process.exit(2);
}

// 契约自洽检查：interactions.json 引用的每个 METHOD /path 必须在 api-contract.json 中存在。
const interactionsPath = path.join(path.dirname(contractPath), "interactions.json");
if (fs.existsSync(interactionsPath)) {
  let interactions;
  try {
    interactions = JSON.parse(fs.readFileSync(interactionsPath, "utf8"));
  } catch (err) {
    console.error("无法读取交互矩阵:", interactionsPath, err instanceof Error ? err.message : err);
    process.exit(2);
  }
  const known = new Set(contract.endpoints.map((ep) => `${ep.method} ${ep.path}`));
  const missingRefs = [];
  for (const item of interactions.interactions || []) {
    for (const ref of item.endpoints || []) {
      if (!known.has(ref)) missingRefs.push(`${item.id} -> ${ref}`);
    }
  }
  if (missingRefs.length > 0) {
    console.error("契约自洽检查失败：interactions.json 引用了 api-contract.json 未定义的接口:");
    for (const line of missingRefs) console.error("  - " + line);
    process.exit(2);
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function checkPrimitive(value, token) {
  switch (token) {
    case "any":
      return true;
    case "null":
      return value === null;
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    default:
      return true;
  }
}

function validate(value, shape, at, errors, depth = 0) {
  if (errors.length >= 40 || depth > 8) return;
  if (typeof shape === "string") {
    const tokens = shape.split("|").map((s) => s.trim()).filter(Boolean);
    if (!tokens.some((t) => checkPrimitive(value, t))) {
      errors.push(`${at}: 期望 ${shape}，实际 ${describe(value)}`);
    }
    return;
  }
  if (Array.isArray(shape)) {
    if (!Array.isArray(value)) {
      errors.push(`${at}: 期望数组，实际 ${describe(value)}`);
      return;
    }
    for (let i = 0; i < value.length && i < 50; i += 1) validate(value[i], shape[0], `${at}[${i}]`, errors, depth + 1);
    return;
  }
  if (isPlainObject(shape) && "$items" in shape) {
    if (!Array.isArray(value)) {
      errors.push(`${at}: 期望数组，实际 ${describe(value)}`);
      return;
    }
    for (let i = 0; i < value.length; i += 1) {
      validate(value[i], shape.$items, `${at}[${i}]`, errors, depth + 1);
      if (errors.length >= 40) break;
    }
    return;
  }
  if (isPlainObject(shape) && "$map" in shape) {
    if (!isPlainObject(value)) {
      errors.push(`${at}: 期望对象映射，实际 ${describe(value)}`);
      return;
    }
    for (const k of Object.keys(value)) validate(value[k], shape.$map, `${at}.${k}`, errors, depth + 1);
    return;
  }
  if (isPlainObject(shape)) {
    if (!isPlainObject(value)) {
      errors.push(`${at}: 期望对象，实际 ${describe(value)}`);
      return;
    }
    for (const rawKey of Object.keys(shape)) {
      const optional = rawKey.endsWith("?");
      const key = optional ? rawKey.slice(0, -1) : rawKey;
      if (!(key in value)) {
        if (!optional) errors.push(`${at}.${key}: 缺少字段`);
        continue;
      }
      validate(value[key], shape[rawKey], `${at}.${key}`, errors, depth + 1);
    }
    return;
  }
  // unknown shape spec: ignore
}

function describe(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "string") return `string(${JSON.stringify(v.slice(0, 24))})`;
  if (typeof v === "number") return `number(${v})`;
  return typeof v;
}

// 使用原生 http/https + agent:false + Connection: close，避免 undici keep-alive 复用半开连接在部分原生服务上偶发失败
function fetchWithTimeout(url, ms = 10000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === "https:" ? https : http;
    const req = mod.request({
      hostname: u.hostname, port: u.port || (u.protocol === "https:" ? 443 : 80),
      path: u.pathname + u.search, method: "GET", agent: false, timeout: ms,
      headers: { "X-Console-CSRF": "1", "X-Console-Lang": "zh", Connection: "close", Accept: "*/*" },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => { if (Buffer.concat(chunks).length < 32 * 1024 * 1024) chunks.push(c); });
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        let cachedText = null;
        const asText = () => (cachedText !== null ? cachedText : (cachedText = buf.toString("utf8")));
        resolve({
          status: res.statusCode || 0,
          headers: { get: (k) => { const v = res.headers[String(k).toLowerCase()]; return Array.isArray(v) ? v.join(", ") : (v ?? null); } },
          text: async () => asText(),
          json: async () => JSON.parse(asText()),
          arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
        });
      });
      res.on("error", reject);
    });
    req.on("timeout", () => { req.destroy(Object.assign(new Error("超时"), { name: "AbortError" })); });
    req.on("error", reject);
    req.end();
  });
}

function probeUrl(ep) {
  return base + ep.path + (ep.probeQuery ? (ep.path.includes("?") ? "&" : "?") + ep.probeQuery : "");
}

const results = [];
const endpoints = contract.endpoints
  .filter((ep) => ep.probe === true && ep.method === "GET")
  .sort((a, b) => a.path.localeCompare(b.path));

for (const ep of endpoints) {
  const url = probeUrl(ep);
  const item = { id: ep.id, method: ep.method, path: ep.path, url, ok: false, status: 0, errors: [], group: ep.group, reuse: ep.reuse };
  try {
    const res = await fetchWithTimeout(url);
    item.status = res.status;
    if (res.status !== 200) {
      item.errors.push(`HTTP ${res.status}（期望 200）`);
      // 读取一点错误体便于定位
      try {
        const text = await res.text();
        if (text) item.errors.push("响应: " + text.slice(0, 160).replace(/\s+/g, " "));
      } catch { /* ignore */ }
    } else if (ep.staticFile) {
      if (ep.contentType === "image/png") {
        const buf = new Uint8Array(await res.arrayBuffer());
        if (buf.length < 100) item.errors.push(`文件过小（${buf.length} bytes）`);
      } else {
        const text = await res.text();
        if (!text.trim()) item.errors.push("响应体为空");
      }
    } else {
      const ct = String(res.headers.get("content-type") || "");
      if (!ct.toLowerCase().includes("json")) item.errors.push(`Content-Type 不是 JSON: ${ct || "(空)"}`);
      let data;
      try {
        data = await res.json();
      } catch {
        item.errors.push("响应体不是合法 JSON");
      }
      if (data !== undefined) {
        if (!isPlainObject(data)) item.errors.push(`响应体应为 JSON 对象，实际 ${describe(data)}`);
        else if (ep.response) validate(data, ep.response, "$", item.errors);
      }
    }
  } catch (err) {
    item.errors.push("请求失败: " + (err && err.name === "AbortError" ? "超时" : err instanceof Error ? err.message : String(err)));
  }
  item.ok = item.errors.length === 0;
  results.push(item);
}

const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;

if (jsonOut) {
  console.log(JSON.stringify({ base, contract: contract.name, contractVersion: contract.contractVersion, total: results.length, passed, failed, results }, null, 2));
} else {
  console.log(`后端契约校验  base=${base}  contract=${contract.name}@${contract.contractVersion}`);
  console.log("");
  for (const r of results) {
    const mark = r.ok ? "PASS" : "FAIL";
    const extra = r.ok ? "" : " — " + r.errors.join("; ");
    console.log(`[${mark}] ${r.method} ${r.path} (${r.status})${extra}`);
    if (verbose && r.ok) console.log(`       ${r.url}`);
  }
  console.log("");
  console.log(`结果: ${passed} 通过 / ${failed} 失败 / 共 ${results.length} 项只读探测`);
  if (failed > 0) {
    console.log("提示：先补齐 FAIL 的 GET 接口，再按 api-contract.json 与 README.md 补齐写接口；无数据字段返回 [] / null / 0 即可通过。");
  }
}
process.exitCode = failed > 0 ? 1 : 0;
