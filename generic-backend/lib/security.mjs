// 管理面安全门禁：Host 防 DNS 重绑定 + Origin / Sec-Fetch-Site / CSRF 防跨站 + 可选本地密码会话。
// 与源 WorkBuddy/Quick 口径对齐：浏览器 POST 自带 Origin（回环即放行）；无 Origin 的脚本请求需带 X-Console-CSRF: 1。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { randomHex, safeEqual } from "./util.mjs";

function hostOnly(h) {
  const s = String(h || "").trim().toLowerCase();
  if (!s) return "";
  if (s.startsWith("[")) return s.slice(1, s.indexOf("]"));
  const i = s.indexOf(":");
  return i >= 0 ? s.slice(0, i) : s;
}

export function isLoopbackHostname(h) {
  const host = hostOnly(h);
  return host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "127.0.0.1" || host.startsWith("127.") || /^10\.\d+\.\d+\.\d+$/.test(host) || /^192\.168\.\d+\.\d+$/.test(host) || /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host);
}

const HOST_RE = /^(?:\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::\d{1,5})?$/;
export function isAdminHostAllowed(rawHost) {
  const raw = String(rawHost || "").trim().toLowerCase();
  if (!raw) return true;
  if (!HOST_RE.test(raw)) return false;
  if (isLoopbackHostname(raw)) return true;
  // 允许局域网 IP / 单标签主机名（本地部署），拒绝带公网域名的 Host（DNS rebinding）
  const h = hostOnly(raw);
  if (!h.includes(".") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".lan")) return true;
  return false;
}

export function checkOriginAndCsrf(req, { requireCsrfHeaderOnCookie = true } = {}) {
  const method = String(req.method || "GET").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    const sfs = String(req.headers["sec-fetch-site"] || "").toLowerCase();
    // 对写副作用 GET 与敏感导出也拦截跨站 <img> 盲打（与源 admin() 一致）
    if (sfs === "cross-site") return { ok: false, status: 403, message: "跨站请求被拒绝（Sec-Fetch-Site: cross-site）", type: "cross_site_forbidden" };
    return { ok: true };
  }
  const sfs = String(req.headers["sec-fetch-site"] || "").toLowerCase();
  if (sfs === "cross-site") return { ok: false, status: 403, message: "跨站请求被拒绝（Sec-Fetch-Site: cross-site）", type: "cross_site_forbidden" };

  const origin = req.headers.origin ? String(Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin).trim() : "";
  const hasCookie = /(?:^|;\s*)wb_admin_session=/.test(String(req.headers.cookie || ""));
  if (origin) {
    try {
      const u = new URL(origin);
      if (!isLoopbackHostname(u.hostname)) return { ok: false, status: 403, message: "跨站 Origin 被拒绝：" + u.hostname, type: "origin_forbidden" };
      // 若 Host 本身是回环地址，Origin 的端口应与本服务一致（同站跨端口视为不同源）
      const reqHost = String(req.headers.host || "").toLowerCase();
      const oHost = u.host.toLowerCase();
      if (reqHost && isLoopbackHostname(reqHost) && hostOnly(reqHost).replace(/^\[|\]$/g, "") !== "localhost") {
        const oHostOnly = u.hostname.toLowerCase();
        const reqHostOnly = hostOnly(reqHost).replace(/^\[|\]$/g, "");
        if (oHostOnly !== reqHostOnly && !(oHostOnly === "127.0.0.1" && reqHostOnly === "::1") && !(oHostOnly === "localhost")) {
          // 允许 localhost ↔ 127.0.0.1 互认（本机别名），但端口不同或非本机 IP 拒绝
          const reqPort = reqHost.includes(":") ? reqHost.split(":").pop() : "";
          const oPort = u.port || (u.protocol === "https:" ? "443" : "80");
          if (oPort !== reqPort && !(oHostOnly === "localhost" || reqHostOnly === "localhost")) {
            return { ok: false, status: 403, message: `Origin 端口与控制台不一致（${oHost} vs ${reqHost}）`, type: "origin_forbidden" };
          }
        } else if (oHost !== reqHost) {
          const reqPort = reqHost.includes(":") ? reqHost.split(":").pop() : "";
          const oPort = u.port || (u.protocol === "https:" ? "443" : "80");
          if (oPort !== reqPort) return { ok: false, status: 403, message: "Origin 端口不一致", type: "origin_forbidden" };
        }
      }
      return { ok: true };
    } catch {
      return { ok: false, status: 403, message: "Origin 格式非法", type: "origin_forbidden" };
    }
  }
  // 无 Origin（curl / 本地脚本）：要求自定义头（浏览器跨站 simple request 无法带自定义头而不触发预检）
  if (req.headers["x-console-csrf"] === "1" || !hasCookie && sfs !== "cross-site") {
    if (req.headers["x-console-csrf"] === "1") return { ok: true };
    // 非浏览器纯本机客户端（如 Python requests 无 Origin/Sec-Fetch-Site）：允许本机直连，但拒绝任何带跨站迹象的
    if (!sfs) return { ok: true };
  }
  if (requireCsrfHeaderOnCookie && hasCookie) {
    return { ok: false, status: 403, message: "缺少 X-Console-CSRF: 1 头", type: "csrf_required" };
  }
  return { ok: true };
}

// ---------- 可选本地管理员密码（默认免登录，与母本一致；开启后真实 scrypt 校验 + HMAC 签名会话 Cookie） ----------
export class AdminPasswordAuth {
  constructor(dataDir, enabled = false) {
    this.file = path.join(dataDir, "admin-auth.json");
    this.secretFile = path.join(dataDir, ".session-secret");
    this.enabled = enabled;
    this._secret = this._loadSecret();
  }

  _loadSecret() {
    try {
      const s = fs.readFileSync(this.secretFile, "utf8").trim();
      if (s.length >= 32) return s;
    } catch { /* ignore */ }
    const s = randomHex(32);
    try { fs.writeFileSync(this.secretFile, s, { encoding: "utf8", mode: 0o600 }); } catch { fs.writeFileSync(this.secretFile, s, "utf8"); }
    return s;
  }

  isPasswordConfigured() {
    if (!this.enabled) return false;
    try { return fs.existsSync(this.file) && !!JSON.parse(fs.readFileSync(this.file, "utf8")).hash; } catch { return false; }
  }

  needsSetup() {
    return this.enabled && !this.isPasswordConfigured();
  }

  _sign(body) {
    return crypto.createHmac("sha256", this._secret).update(body).digest("base64url");
  }

  issueSession(res, extraHeaders = {}) {
    const payload = Buffer.from(JSON.stringify({ exp: Date.now() + 7 * 86400000, nonce: randomHex(8) })).toString("base64url");
    const token = payload + "." + this._sign(payload);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Set-Cookie": `wb_admin_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 86400}` });
    res.end(JSON.stringify({ ok: true }));
  }

  clearSession(res) {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Set-Cookie": "wb_admin_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0" });
    res.end(JSON.stringify({ ok: true }));
  }

  hasValidSession(req) {
    const m = String(req.headers.cookie || "").match(/(?:^|;\s*)wb_admin_session=([^;]+)/);
    if (!m) return false;
    const token = decodeURIComponent(m[1]);
    const dot = token.lastIndexOf(".");
    if (dot < 0) return false;
    const body = token.slice(0, dot), sig = token.slice(dot + 1);
    if (!safeEqual(sig, this._sign(body))) return false;
    try {
      const data = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
      return Number(data.exp) > Date.now();
    } catch { return false; }
  }

  verifyPassword(password) {
    if (!this.isPasswordConfigured()) return false;
    try {
      const rec = JSON.parse(fs.readFileSync(this.file, "utf8"));
      const salt = Buffer.from(String(rec.salt || ""), "hex");
      const expected = Buffer.from(String(rec.hash || ""), "hex");
      const actual = crypto.scryptSync(String(password || ""), salt, expected.length || 32);
      return crypto.timingSafeEqual(actual, expected);
    } catch { return false; }
  }

  setPassword(newPassword) {
    const salt = crypto.randomBytes(16);
    const hash = crypto.scryptSync(String(newPassword), salt, 32);
    const tmp = this.file + ".tmp-" + process.pid;
    fs.writeFileSync(tmp, JSON.stringify({ salt: salt.toString("hex"), hash: hash.toString("hex"), updatedAt: new Date().toISOString() }, null, 2), "utf8");
    fs.renameSync(tmp, this.file);
  }

  isPublicRoute(method, p) {
    if (p === "/login" || p === "/v1/admin/login" || p === "/admin/api/auth/login" || p === "/v1/admin/setup") return true;
    if (p === "/v1/admin/session" || p === "/v1/admin/setup-status" || p === "/admin/api/auth/check") return true;
    if (p === "/ui-shell.css" || p === "/ui-shell.js" || p === "/quick-icon.png" || p === "/favicon.ico" || p === "/health") return true;
    return false;
  }
}

export function renderLoginPage(projectName) {
  const safeName = String(projectName || "控制台").replace(/[<>&"]/g, "");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeName} - 登录</title>
<style>body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#0f172a;color:#e2e8f0;display:flex;min-height:100vh;align-items:center;justify-content:center}.card{background:#1e293b;border:1px solid #334155;border-radius:14px;padding:28px;width:360px}h2{margin:0 0 8px}p{color:#94a3b8;font-size:13px;margin:0 0 18px}input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #475569;background:#0f172a;color:#fff;margin-bottom:12px;font-size:14px}button{width:100%;padding:10px;border:0;border-radius:8px;background:#3b82f6;color:#fff;font-weight:600;cursor:pointer}.err{color:#fca5a5;font-size:12px;min-height:16px;margin-bottom:8px}</style></head>
<body><form class="card" id="f"><h2>${safeName}</h2><p>请输入管理员密码进入控制台</p><div class="err" id="e"></div><input id="p" type="password" placeholder="管理员密码" autocomplete="current-password" required autofocus><button type="submit">登录</button></form>
<script>document.getElementById('f').onsubmit=async function(ev){ev.preventDefault();var e=document.getElementById('e');e.textContent='';try{var r=await fetch('/v1/admin/login',{method:'POST',headers:{'Content-Type':'application/json','X-Console-CSRF':'1'},body:JSON.stringify({password:document.getElementById('p').value})});if(r.ok){location.href='/';return;}var j=await r.json().catch(function(){return{}});e.textContent=(j.error&&j.error.message)||'密码错误';}catch(err){e.textContent='网络错误：'+err.message;}};</script></body></html>`;
}
