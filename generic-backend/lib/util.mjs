import crypto from "node:crypto";

export function sendJSON(res, status, data, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(data), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(body);
  return true;
}

export function sendError(res, status, type, message, extra = {}) {
  return sendJSON(res, status, { error: { message, type, ...extra } });
}

export function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on("data", (c) => {
      if (done) return;
      size += c.length;
      if (size > limit) {
        done = true;
        reject(Object.assign(new Error("请求体过大"), { status: 413, type: "payload_too_large" }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      if (!chunks.length) return resolve(null);
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text.trim()) return resolve(null);
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error("JSON 请求体格式非法"), { status: 400, type: "invalid_json" }));
      }
    });
    req.on("error", (e) => {
      if (done) return;
      done = true;
      reject(e);
    });
  });
}

export async function readRawBody(req, limit = 64 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error("请求体过大"), { status: 413, type: "payload_too_large" });
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

export function randomHex(bytes = 16) {
  return crypto.randomBytes(bytes).toString("hex");
}

export function sha256Hex(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

export function maskToken(raw) {
  const s = String(raw || "");
  if (!s) return "";
  if (s.length <= 8) return "****";
  return s.slice(0, 4) + "****" + s.slice(-4);
}

export function maskIp(ip) {
  const s = String(ip || "").trim().replace(/^::ffff:/, "");
  if (!s) return "";
  if (s.includes(".")) {
    const p = s.split(".");
    return p.length === 4 ? `${p[0]}.*.*.*` : s;
  }
  if (s.includes(":")) {
    const p = s.split(":");
    return `${p[0]}:****`;
  }
  return s;
}

export function num(v, d = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

export function numOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function isoNow(ms = Date.now()) {
  return new Date(ms).toISOString();
}

export function parseTimeMs(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v > 1e11 ? v : (v > 1e9 && v < 1e11 ? v * 1000 : v);
  if (typeof v === "string" && v.trim()) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 1e8) return n < 1e11 ? n * 1000 : n;
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return NaN;
}

export function validProxyUrl(v) {
  const s = String(v || "").trim();
  if (!s) return true;
  if (/^(https?|socks5h?|ss):\/\/[^\s]+$/i.test(s)) return true;
  if (/^[^\s:/]+:\d{1,5}$/.test(s)) {
    const port = Number(s.split(":").pop());
    return port >= 1 && port <= 65535;
  }
  return false;
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export async function mapLimit(items, concurrency, fn) {
  const list = Array.isArray(items) ? items : [];
  const limit = Math.max(1, Number(concurrency) || 1);
  const out = new Array(list.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, list.length || 1) }, async () => {
    while (idx < list.length) {
      const i = idx++;
      out[i] = await fn(list[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

const SENSITIVE_KEYS = new Set([
  "apikey", "api_key", "access_token", "access_token_expires_at", "accesstoken", "refresh_token", "refreshtoken",
  "id_token", "idtoken", "token", "tokens", "jwt", "cookie", "cookies", "password", "oldpassword", "newpassword",
  "client_secret", "clientsecret", "secret", "private_key", "privatekey", "authorization", "set-cookie",
]);

/** 递归剥离明文敏感字段；maskedKey / maskedToken / tokenMasked 等掩码字段保留。 */
export function stripSecrets(value, extraDeny = []) {
  const deny = new Set(extraDeny.map((s) => String(s).toLowerCase()));
  const walk = (v, depth) => {
    if (depth > 12 || v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      const kl = k.toLowerCase();
      if (kl === "proxyurl" || kl === "proxy" || kl === "proxy_url") continue; // 代理地址可能带账号密码，只回掩码
      if (SENSITIVE_KEYS.has(kl) || deny.has(kl)) {
        if (val === null || val === undefined) { out[k] = null; continue; }
        if (k === "tokens" || k === "tokensMask") continue;
        continue;
      }
      out[k] = walk(val, depth + 1);
    }
    return out;
  };
  return walk(value, 0);
}

export function safeEqual(a, b) {
  const ab = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}
