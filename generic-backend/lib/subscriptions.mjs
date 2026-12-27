import net from "node:net";
import dns from "node:dns/promises";
import { randomHex, validProxyUrl } from "./util.mjs";
import { maskUrl, maskProxyUrl } from "./normalize.mjs";
import { openProxyTunnel, rawHttpRequest } from "./http-proxy.mjs";

export { maskUrl, maskProxyUrl };

const DIRECT_PROTOCOLS = new Set(["http", "https", "socks5", "socks5h", "ss"]);
const KNOWN_UNSUPPORTED_PROTOCOLS = new Set(["vmess", "vless", "trojan", "hysteria", "hysteria2", "hy2", "tuic", "ssr", "wireguard", "wg", "snell"]);
const SS_CIPHERS = new Set([
  "aes-128-gcm", "aes-192-gcm", "aes-256-gcm",
  "chacha20-ietf-poly1305", "chacha20-poly1305", "xchacha20-ietf-poly1305",
]);

function tryBase64(text) {
  const s = String(text || "").replace(/\s+/g, "");
  if (s.length < 8 || !/^[A-Za-z0-9+/=_-]+$/.test(s)) return "";
  try {
    const out = Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    if (!out || out.includes("�")) return "";
    return out;
  } catch { return ""; }
}

function nodeUrl(protocol, host, port, username, password, cipher, raw) {
  if (raw) return raw;
  if (protocol === "ss") {
    const method = cipher || username || "";
    const pass = password || "";
    if (method && pass) return `ss://${Buffer.from(`${method}:${pass}`).toString("base64")}@${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`;
    return `ss://${host}:${port}`;
  }
  const auth = username || password ? `${encodeURIComponent(username || "")}:${encodeURIComponent(password || "")}@` : "";
  return `${protocol}://${auth}${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`;
}

function makeNode(protocol, host, port, opts = {}) {
  const proto = String(protocol || "").toLowerCase();
  const h = String(host || "").trim().replace(/^\[|\]$/g, "");
  const p = Number(port);
  if (!DIRECT_PROTOCOLS.has(proto)) {
    if (KNOWN_UNSUPPORTED_PROTOCOLS.has(proto)) return { skip: `协议 ${proto} 需要专用代理内核（mihomo 等），通用侧车直连拨号支持 http/https/socks5/ss` };
    return { skip: `不支持的协议: ${proto || "(空)"}` };
  }
  if (!h || !Number.isFinite(p) || p < 1 || p > 65535) return { skip: "节点地址或端口无效" };
  if (proto === "ss" && opts.cipher && !SS_CIPHERS.has(String(opts.cipher).toLowerCase())) return { skip: `不支持的 SS 加密方式: ${opts.cipher}` };
  if (opts.raw) {
    if (!validProxyUrl(opts.raw)) return { skip: "代理 URL 格式非法" };
  }
  const url = nodeUrl(proto, h, p, opts.username || "", opts.password || "", opts.cipher || "", opts.raw);
  return {
    node: {
      id: "pn_" + randomHex(6),
      name: String(opts.name || `${h}:${p}`).trim().slice(0, 120),
      protocol: proto, host: h, port: p,
      username: opts.username || "", password: opts.password || "", cipher: opts.cipher || "",
      url, maskedUrl: maskProxyUrl(url),
    },
  };
}

function decodeSsUserinfo(userinfo) {
  try {
    const d = tryBase64(userinfo);
    if (d && d.includes(":")) return d;
  } catch { /* ignore */ }
  try { return decodeURIComponent(userinfo); } catch { return userinfo; }
}

function parseLine(line) {
  let raw = String(line || "").trim();
  if (!raw || raw.startsWith("#") || raw.startsWith(";") || raw.startsWith("//")) return null;
  let name = "";
  if (raw.includes("|") && raw.indexOf("|") < 120) {
    const idx = raw.indexOf("|");
    const left = raw.slice(0, idx).trim(), right = raw.slice(idx + 1).trim();
    if (right.includes("://") || /^\d/.test(right) || right.includes(":")) { name = left; raw = right; }
  }

  if (/^ss:\/\//i.test(raw)) {
    let rest = raw.slice(5), frag = "";
    const hashIdx = rest.indexOf("#");
    if (hashIdx >= 0) { try { frag = decodeURIComponent(rest.slice(hashIdx + 1)); } catch { frag = rest.slice(hashIdx + 1); } rest = rest.slice(0, hashIdx); }
    rest = rest.replace(/\/+$/, "");
    let method = "", pass = "", host = "", port = "";
    if (rest.includes("@")) {
      const at = rest.lastIndexOf("@");
      const info = decodeSsUserinfo(rest.slice(0, at));
      const ci = info.indexOf(":");
      if (ci < 0) return { skip: "SS 节点缺少加密方式/密码" };
      method = info.slice(0, ci); pass = info.slice(ci + 1);
      const hp = rest.slice(at + 1);
      if (hp.startsWith("[")) { const e = hp.indexOf("]"); host = hp.slice(1, e); port = hp.slice(e + 2); }
      else { const c = hp.lastIndexOf(":"); host = hp.slice(0, c); port = hp.slice(c + 1); }
    } else {
      const dec = tryBase64(rest);
      if (!dec || !dec.includes("@")) return { skip: "SS 节点无法解析" };
      const at = dec.lastIndexOf("@");
      const info = dec.slice(0, at), hp = dec.slice(at + 1);
      const ci = info.indexOf(":");
      method = info.slice(0, ci); pass = info.slice(ci + 1);
      const c = hp.lastIndexOf(":");
      host = hp.slice(0, c).replace(/^\[|\]$/g, ""); port = hp.slice(c + 1);
    }
    const r = makeNode("ss", host, port, { name: name || frag, cipher: method, password: pass });
    return r.node ? { node: r.node } : { skip: r.skip };
  }

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    const proto = raw.slice(0, raw.indexOf("://")).toLowerCase();
    if (!DIRECT_PROTOCOLS.has(proto) && KNOWN_UNSUPPORTED_PROTOCOLS.has(proto)) {
      return { skip: `协议 ${proto} 需专用内核（支持 http/https/socks5/ss）` };
    }
    let u;
    try { u = new URL(raw); } catch { return { skip: "URL 解析失败" }; }
    let frag = u.hash ? u.hash.slice(1) : "";
    try { frag = decodeURIComponent(frag); } catch { /* ignore */ }
    const r = makeNode(proto, u.hostname, u.port || (proto === "https" ? 443 : 80), {
      name: name || frag || u.hostname,
      username: decodeURIComponent(u.username || ""), password: decodeURIComponent(u.password || ""),
    });
    return r.node ? { node: r.node } : { skip: r.skip };
  }

  const parts = raw.split(":");
  if (parts.length >= 2) {
    const r = makeNode("http", parts[0], parts[1], { name, username: parts[2] || "", password: parts.slice(3).join(":") || "" });
    return r.node ? { node: r.node } : { skip: r.skip };
  }
  return { skip: "无法识别的节点行" };
}

function stripQuotes(s) {
  let v = String(s || "").trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
  return v;
}

// 轻量 Clash YAML 解析：支持块式 `- name: x` + 缩进键值，也兼容常见单行 flow map
function parseClash(text) {
  const nodes = [], skipped = [];
  const lines = text.split(/\r?\n/);
  let inProxies = false, current = null;
  const flush = () => {
    if (!current) return;
    const type = String(current.type || "").toLowerCase();
    const r = makeNode(type, current.server, current.port, {
      name: current.name, username: current.username, password: current.password || current.cipher_pass, cipher: current.cipher,
      raw: current.url,
    });
    if (r.node) nodes.push(r.node);
    else skipped.push({ name: String(current.name || current.server || "(未命名)").slice(0, 80), type, reason: r.skip });
    current = null;
  };
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, "");
    if (/^\s*proxies\s*:\s*$/i.test(line)) { inProxies = true; continue; }
    if (/^\s*proxies\s*:\s*\[/.test(line)) {
      const m = line.match(/proxies\s*:\s*(\[[\s\S]*\])/);
      if (m) {
        const items = m[1].match(/\{[^{}]+\}/g) || [];
        for (const it of items) flush(), parseFlowInto(it);
      }
      continue;
    }
    if (inProxies && /^[A-Za-z0-9_-]+\s*:/.test(line) && !/^\s/.test(line)) { flush(); inProxies = false; continue; }
    if (!inProxies) continue;
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    if (t.startsWith("-")) {
      flush();
      const rest = t.slice(1).trim();
      if (!rest) { current = {}; continue; }
      current = {};
      if (rest.startsWith("{")) { parseFlowInto(rest, current); continue; }
      const kv = rest.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      if (kv) current[kv[1]] = stripQuotes(kv[2]);
      continue;
    }
    if (current) {
      const kv = t.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      if (kv) current[kv[1]] = stripQuotes(kv[2]);
    }
  }
  flush();
  return { nodes, skipped };

  function parseFlowInto(rest, target) {
    const inner = rest.replace(/^\{|\}$/g, "");
    const parts = inner.match(/(?:[^,"']|"[^"]*"|'[^']*')+/g) || [];
    const obj = target || {};
    for (const p of parts) {
      const idx = p.indexOf(":");
      if (idx < 0) continue;
      const k = p.slice(0, idx).trim().replace(/^['"]|['"]$/g, "");
      const v = stripQuotes(p.slice(idx + 1));
      obj[k] = v;
    }
    if (!target) {
      const type = String(obj.type || "").toLowerCase();
      const r = makeNode(type, obj.server, obj.port, { name: obj.name, username: obj.username, password: obj.password, cipher: obj.cipher });
      if (r.node) nodes.push(r.node); else skipped.push({ name: String(obj.name || "").slice(0, 80), type, reason: r.skip });
    }
  }
}

function parseJson(text) {
  const data = JSON.parse(text);
  const arr = Array.isArray(data) ? data : Array.isArray(data.nodes) ? data.nodes : Array.isArray(data.proxies) ? data.proxies : [];
  const nodes = [], skipped = [];
  for (const item of arr) {
    if (typeof item === "string") {
      const r = parseLine(item);
      if (r && r.node) nodes.push(r.node); else if (r && r.skip) skipped.push({ line: item.slice(0, 80), reason: r.skip });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    if (typeof item.url === "string" || typeof item.proxy === "string") {
      const r = parseLine(item.url || item.proxy);
      if (r && r.node) { if (item.name) r.node.name = String(item.name); nodes.push(r.node); }
      else if (r && r.skip) skipped.push({ name: String(item.name || ""), reason: r.skip });
      continue;
    }
    const r = makeNode(String(item.type || item.protocol || "http"), item.server || item.host, item.port, {
      name: item.name, username: item.username, password: item.password, cipher: item.cipher,
    });
    if (r.node) nodes.push(r.node); else skipped.push({ name: String(item.name || item.host || ""), reason: r.skip });
  }
  return { nodes, skipped };
}

export function parseSubscriptionContent(text) {
  let raw = String(text || "").trim();
  if (!raw) return { nodes: [], skipped: [] };
  if (/^[\[{]/.test(raw)) {
    try { const r = parseJson(raw); if (r.nodes.length || r.skipped.length) return r; } catch { /* fallthrough */ }
  }
  if (!raw.includes("://") && !/proxies\s*:/i.test(raw)) {
    const dec = tryBase64(raw);
    if (dec && (dec.includes("://") || /proxies\s*:/i.test(dec))) raw = dec;
  }
  if (/proxies\s*:/i.test(raw)) return parseClash(raw);
  const nodes = [], skipped = [];
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const r = parseLine(t);
    if (!r) continue;
    if (r.node) nodes.push(r.node); else skipped.push({ line: t.slice(0, 80), reason: r.skip });
  }
  return { nodes, skipped };
}

// 真实代理握手探活（不是单纯 TCP 连端口）：HTTP CONNECT / SOCKS5 / SS 实际打通隧道才算健康。
export async function probeNode(node, { timeoutMs = 6000, targetHost = process.env.PROXY_PROBE_TARGET_HOST || "www.gstatic.com", targetPort = Number(process.env.PROXY_PROBE_TARGET_PORT || 80) } = {}) {
  const start = Date.now();
  let tunnel = null;
  try {
    tunnel = await openProxyTunnel(node.url, targetHost, targetPort, timeoutMs);
    const latencyMs = Date.now() - start;
    try { tunnel.destroy(); } catch { /* ignore */ }
    return { healthy: true, latencyMs, checkedAt: new Date().toISOString(), healthError: "" };
  } catch (e) {
    try { tunnel?.destroy?.(); } catch { /* ignore */ }
    return { healthy: false, latencyMs: null, checkedAt: new Date().toISOString(), healthError: String(e && e.message ? e.message : e || "连接失败").slice(0, 200) };
  }
}

export async function probeNodes(nodes, { timeoutMs = 6000, concurrency = 8 } = {}) {
  const list = Array.isArray(nodes) ? nodes : [];
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, list.length)) }, async () => {
    while (idx < list.length) {
      const i = idx++;
      Object.assign(list[i], await probeNode(list[i], { timeoutMs }));
    }
  });
  await Promise.all(workers);
  return list;
}

export function isPrivateOrReservedIp(ip) {
  const s = String(ip || "").trim().toLowerCase();
  if (!s) return true;
  if (s.startsWith("::ffff:")) return isPrivateOrReservedIp(s.slice(7));
  if (net.isIP(s) === 4) {
    const p = s.split(".").map(Number);
    if (p[0] === 0 || p[0] === 10 || p[0] === 127 || p[0] >= 224) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && (p[1] === 168 || p[1] === 0)) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
    if (p[0] === 198 && (p[1] === 18 || p[1] === 19)) return true;
    return false;
  }
  if (s === "::" || s === "::1" || s.startsWith("fc") || s.startsWith("fd") || /^fe[89ab]/.test(s) || s.startsWith("2001:db8")) return true;
  return false;
}

export async function assertSafeSubscriptionUrl(rawUrl, allowPrivate = false) {
  let u;
  try { u = new URL(String(rawUrl || "").trim()); } catch { throw Object.assign(new Error("订阅链接格式非法"), { status: 400, type: "invalid_url" }); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw Object.assign(new Error("订阅链接仅支持 http:// 或 https://"), { status: 400, type: "invalid_url" });
  if (u.username || u.password) { /* URL 可带认证信息，拉取时由 fetch 处理 */ }
  if (allowPrivate) return u;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) throw Object.assign(new Error(`订阅地址指向内网/回环地址，已被 SSRF 防护拒绝（${host}）`), { status: 400, type: "ssrf_forbidden" });
  } else {
    const addrs = await dns.lookup(host, { all: true, verbatim: true });
    if (!addrs.length || addrs.some((a) => isPrivateOrReservedIp(a.address))) {
      throw Object.assign(new Error(`订阅域名解析到内网/回环地址，已被 SSRF 防护拒绝（${host}）`), { status: 400, type: "ssrf_forbidden" });
    }
  }
  return u;
}

// 流式拉取订阅 + 逐跳重定向 SSRF 校验 + 2MB 边读边截断
export async function fetchSubscription(rawUrl, { timeoutMs = 15000, maxBytes = 2 * 1024 * 1024, allowPrivate = false } = {}) {
  let current = await assertSafeSubscriptionUrl(rawUrl, allowPrivate);
  const headers = { "User-Agent": "unified-console-proxy-sub/1.0", "Accept": "*/*" };
  if (current.username || current.password) {
    headers.Authorization = "Basic " + Buffer.from(`${decodeURIComponent(current.username)}:${decodeURIComponent(current.password)}`).toString("base64");
  }
  for (let hop = 0; hop <= 5; hop++) {
    const r = await rawHttpRequest(current.toString(), { method: "GET", headers, timeoutMs, stream: true });
    if ([301, 302, 303, 307, 308].includes(r.status)) {
      const loc = r.headers.location;
      try { r.stream.destroy(); } catch { /* ignore */ }
      if (!loc) throw Object.assign(new Error(`订阅重定向缺少 Location（HTTP ${r.status}）`), { status: 502, type: "fetch_failed" });
      const next = new URL(Array.isArray(loc) ? loc[0] : loc, current).toString();
      const nextU = await assertSafeSubscriptionUrl(next, allowPrivate); // 每一跳都重新做 SSRF 校验
      if (nextU.origin !== current.origin) delete headers.Authorization; // 跨域重定向不携带订阅认证头
      current = nextU;
      continue;
    }
    if (r.status < 200 || r.status >= 300) {
      try { r.stream.destroy(); } catch { /* ignore */ }
      throw Object.assign(new Error(`订阅拉取失败: HTTP ${r.status}`), { status: 502, type: "fetch_failed" });
    }
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of r.stream) {
        size += chunk.length;
        if (size > maxBytes) {
          try { r.stream.destroy(); } catch { /* ignore */ }
          throw Object.assign(new Error("订阅内容超过 2MB 限制"), { status: 413, type: "too_large" });
        }
        chunks.push(chunk);
      }
    } catch (e) {
      if (e && e.status) throw e;
      throw Object.assign(new Error(`订阅读取中断: ${e.message || e}`), { status: 502, type: "fetch_failed" });
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  throw Object.assign(new Error("订阅重定向次数超过上限（5 次）"), { status: 502, type: "too_many_redirects" });
}
