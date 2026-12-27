// 项目适配层桥接：读取 <root>/adapter.json，把契约中 reuse=adapter 的请求转发给项目自己的适配服务。
import fs from "node:fs";
import path from "node:path";

export function loadAdapterConfig(root, fallback = {}) {
  const base = {
    baseUrl: "",
    timeoutMs: 30000,
    ...(fallback || {}),
  };
  try {
    const raw = fs.readFileSync(path.join(root, "adapter.json"), "utf8");
    const cfg = JSON.parse(raw);
    if (cfg && typeof cfg === "object") {
      if (typeof cfg.baseUrl === "string") base.baseUrl = cfg.baseUrl.trim();
      if (Number.isFinite(Number(cfg.timeoutMs))) base.timeoutMs = Math.max(1000, Number(cfg.timeoutMs));
      if (typeof cfg.token === "string") base.token = cfg.token;
      if (Array.isArray(cfg.capabilities)) base.capabilities = cfg.capabilities;
      if (cfg.fullProxy === true) base.fullProxy = true;
      if (cfg.keysOwnedByAdapter === true) base.keysOwnedByAdapter = true;
      if (Array.isArray(cfg.proxyPrefixes)) base.proxyPrefixes = cfg.proxyPrefixes.map(String).filter(Boolean);
    }
  } catch { /* 没有 adapter.json 时使用默认（未配置） */ }
  base.baseUrl = String(base.baseUrl || "").replace(/\/+$/, "");
  return base;
}

export async function adapterFetch(adapter, method, pathWithQuery, body, extraHeaders = {}, forwardHeaders = null) {
  if (!adapter || !adapter.baseUrl) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), adapter.timeoutMs || 30000);
  const headers = {
    Accept: "application/json",
    "X-Console-CSRF": "1",
    "X-Console-Lang": "zh",
    ...extraHeaders,
  };
  // 透传浏览器会话头（Cookie / Authorization / CSRF / Lang），避免上游基于会话的鉴权中断
  // 先统一小写建表，兼容任意大小写的 headers 对象（Node req.headers 本为小写，但调用方可能传原始头）
  if (forwardHeaders) {
    const lower = {};
    for (const [k, v] of Object.entries(forwardHeaders)) lower[String(k).toLowerCase()] = v;
    for (const k of ["cookie", "authorization", "x-console-csrf", "x-console-lang", "content-type", "user-agent", "referer", "origin"]) {
      const v = lower[k];
      if (v) headers[k] = v;
    }
  }
  if (adapter.token && !headers.authorization && !headers.Authorization) headers.Authorization = `Bearer ${adapter.token}`;
  let payload;
  if (body !== undefined && body !== null && method !== "GET" && method !== "HEAD") {
    if (Buffer.isBuffer(body)) payload = body;
    else {
      headers["Content-Type"] = headers["Content-Type"] || headers["content-type"] || "application/json";
      payload = JSON.stringify(body);
    }
  }
  try {
    const res = await fetch(adapter.baseUrl + pathWithQuery, {
      method,
      headers,
      body: payload,
      signal: ctrl.signal,
    });
    const buf = Buffer.from(await res.arrayBuffer());
    // 仅当内容是 JSON 时按 UTF-8 解析；非 UTF-8/二进制响应保持字节级原样，避免乱码与损坏
    const contentType = res.headers.get("content-type") || "";
    const looksJson = /json/i.test(contentType) || /^\s*[\[{]/.test(buf.subarray(0, 64).toString("utf8"));
    let data = null;
    try { data = looksJson && buf.length ? JSON.parse(buf.toString("utf8")) : null; } catch { data = null; }
    return {
      status: res.status, ok: res.ok, data, buf,
      text: looksJson ? buf.toString("utf8") : "",
      contentType,
      setCookie: typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : (res.headers.get("set-cookie") ? [res.headers.get("set-cookie")] : []),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function adapterErrorPayload(err) {
  const msg = err && err.name === "AbortError"
    ? "适配层请求超时"
    : `适配层不可用: ${err && err.message ? err.message : String(err)}`;
  return { status: 502, body: { error: { message: msg, type: "adapter_unreachable" } } };
}
