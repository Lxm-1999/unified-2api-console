// 零依赖真实代理传输层：直连 / HTTP CONNECT / SOCKS5(含认证、精确字节读) / Shadowsocks AEAD(TCP)。
import net from "node:net";
import tls from "node:tls";
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import { Duplex, Readable } from "node:stream";

// 在已连接 socket 上发送 HTTP/1.1 请求并解析响应（强制 Connection: close）
function sendOverSocket(socket, { path, method, headers, payload, timeoutMs, stream, maxBytes }) {
  socket.setNoDelay?.(true);

  // 字节队列 + 事件唤醒：支持消费方立即取消（下游客户端断开/流被销毁）；区分消费方取消与上游真实超时/断流错误
  let inBuf = Buffer.alloc(0), eof = false, readErr = null, wakeFn = null, stopped = false, consumerCancel = false;
  const wake = () => { if (wakeFn) { const w = wakeFn; wakeFn = null; w(); } };
  const closeUpstream = (err, byConsumer = false) => {
    if (byConsumer) consumerCancel = true;
    if (!stopped) {
      stopped = true;
      eof = true;
      readErr = readErr || err || Object.assign(new Error("上游读取已取消"), { name: "AbortError", code: "ECONNRESET" });
      try { socket.setTimeout?.(0); } catch { /* ignore */ }
      try { socket.destroy(); } catch { /* ignore */ }
    }
    wake();
  };
  const onIdleTimeout = () => {
    const e = new Error(`上游响应空闲超时（${timeoutMs}ms 无数据）`);
    e.code = "ETIMEDOUT";
    closeUpstream(e, false);
  };
  // socket 级空闲超时独立于生成器 pull 调度：即使下游背压暂停读取，静默上游也会被断开
  socket.setTimeout?.(timeoutMs, onIdleTimeout);
  const onData = (d) => { if (stopped) return; inBuf = Buffer.concat([inBuf, d]); wake(); };
  const onEnd = () => { eof = true; wake(); };
  const onErr = (e) => { readErr = readErr || e; eof = true; wake(); };
  socket.on("data", onData);
  socket.on("end", onEnd);
  socket.on("close", onEnd);
  socket.on("error", onErr);

  async function waitMore(timeout) {
    if (readErr && !consumerCancel) throw readErr;
    if (eof || stopped) return;
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        if (wakeFn === onWake) wakeFn = null;
        const e = new Error("上游响应超时");
        e.code = "ETIMEDOUT";
        closeUpstream(e, false);
        reject(e);
      }, timeout);
      const onWake = () => { clearTimeout(t); resolve(); };
      wakeFn = onWake;
      if (stopped || eof || readErr) { clearTimeout(t); wakeFn = null; if (readErr && !consumerCancel) reject(readErr); else resolve(); }
    });
    if (consumerCancel) return;
    if (readErr) throw readErr;
  }
  async function readExactBytes(n, timeout) {
    while (inBuf.length < n && !eof) {
      if (readErr) throw readErr;
      await waitMore(timeout);
    }
    if (readErr) throw readErr;
    if (inBuf.length < n) throw new Error("上游连接提前关闭（响应体不完整）");
    const out = inBuf.subarray(0, n);
    inBuf = inBuf.subarray(n);
    return out;
  }
  async function readLine(timeout) {
    while (true) {
      const idx = inBuf.indexOf("\r\n");
      if (idx >= 0) {
        const line = inBuf.subarray(0, idx).toString("utf8");
        inBuf = inBuf.subarray(idx + 2);
        return line;
      }
      if (readErr) throw readErr;
      if (eof) throw new Error("上游在响应行未结束时断开");
      if (inBuf.length > 65536) throw new Error("HTTP 行超长");
      await waitMore(timeout);
    }
  }

  const headLines = [`${method} ${path} HTTP/1.1`];
  for (const [k, v] of Object.entries(headers)) headLines.push(`${k}: ${v}`);
  const reqHead = Buffer.from(headLines.join("\r\n") + "\r\n\r\n", "utf8");
  socket.write(payload ? Buffer.concat([reqHead, payload]) : reqHead);

  async function readHead() {
    while (true) {
      while (inBuf.indexOf("\r\n\r\n") < 0) {
        if (readErr) throw readErr;
        if (eof) throw new Error("上游未返回响应头即关闭连接");
        if (inBuf.length > 128 * 1024) throw new Error("上游响应头过大");
        await waitMore(timeoutMs);
      }
      const end = inBuf.indexOf("\r\n\r\n");
      const rawHead = inBuf.subarray(0, end).toString("latin1");
      inBuf = inBuf.subarray(end + 4);
      const lines = rawHead.split("\r\n");
      const status = Number((lines[0] || "").split(" ")[1] || 0);
      const headers = {};
      for (const ln of lines.slice(1)) {
        const c = ln.indexOf(":");
        if (c < 0) continue;
        const k = ln.slice(0, c).trim().toLowerCase(), v = ln.slice(c + 1).trim();
        if (headers[k] === undefined) headers[k] = v;
        else if (Array.isArray(headers[k])) headers[k].push(v);
        else headers[k] = [headers[k], v];
      }
      if (status >= 100 && status < 200 && status !== 101) continue;
      return { status, headers };
    }
  }

  return (async () => {
    const { status, headers: rh } = await readHead();
    const isNoBody = method === "HEAD" || status === 204 || status === 304 || (status >= 100 && status < 200);
    const te = String(rh["transfer-encoding"] || "").toLowerCase();
    const isChunked = !isNoBody && te.includes("chunked");
    const cl = !isNoBody && rh["content-length"] !== undefined ? Number(rh["content-length"]) : -1;

    if (!stream) {
      const chunks = [];
      let size = 0;
      const pushChunk = (b) => { size += b.length; if (size > maxBytes) throw new Error("响应体超过大小上限"); chunks.push(b); };
      try {
        if (isNoBody) { /* no body */ }
        else if (isChunked) {
          while (true) {
            const line = await readLine(timeoutMs);
            const n = parseInt(line.split(";")[0].trim(), 16);
            if (!Number.isFinite(n) || n < 0) throw new Error("非法 chunked 长度: " + line);
            if (n === 0) { while ((await readLine(timeoutMs)) !== "") { /* trailer headers */ } break; }
            pushChunk(await readExactBytes(n, timeoutMs));
            await readExactBytes(2, timeoutMs);
          }
        } else if (cl >= 0) {
          if (cl > maxBytes) throw new Error("响应体超过大小上限");
          if (cl > 0) pushChunk(await readExactBytes(cl, timeoutMs));
        } else {
          while (!eof) {
            if (inBuf.length) { pushChunk(inBuf); inBuf = Buffer.alloc(0); }
            if (!eof) await waitMore(timeoutMs);
          }
          if (inBuf.length) pushChunk(inBuf);
        }
      } catch (e) {
        closeUpstream(e, false);
        throw e;
      }
      try { socket.setTimeout?.(0); } catch {}
      try { socket.destroy(); } catch {}
      return { status, headers: rh, buf: Buffer.concat(chunks) };
    }

    // 流式输出：标准 async generator -> Readable.from，由 Node 原生处理背压/read() 调度/销毁，零自研 pullBusy 竞态。
    // 每次读取都用「当前时间 + timeoutMs」的空闲超时：持续有数据的长 SSE（>10 分钟）不会被固定 deadline 掐断，真断流则按 timeoutMs 断开。
    async function* bodyGen() {
      try {
        if (isNoBody) return;
        if (isChunked) {
          while (true) {
            const line = await readLine(timeoutMs);
            const n = parseInt(line.split(";")[0].trim(), 16);
            if (!Number.isFinite(n) || n < 0) throw new Error("非法 chunked 长度: " + line);
            if (n === 0) { while ((await readLine(timeoutMs)) !== "") { /* trailer headers */ } return; }
            yield await readExactBytes(n, timeoutMs);
            await readExactBytes(2, timeoutMs); // chunk 尾部 CRLF
          }
        } else if (cl >= 0) {
          let left = cl;
          while (left > 0) {
            const step = Math.min(left, 65536);
            yield await readExactBytes(step, timeoutMs);
            left -= step;
          }
          return;
        } else {
          while (true) {
            if (inBuf.length && !consumerCancel) { const b = inBuf; inBuf = Buffer.alloc(0); yield b; }
            if (consumerCancel) return;
            if (readErr) throw readErr;
            if (eof) return;
            await waitMore(timeoutMs);
          }
        }
      } catch (e) {
        // 消费方主动 destroy 触发的上游中断静默结束（此时流已销毁，不应再产生 error）；真实断流/超时的错误照常抛出
        if (consumerCancel || e?.name === "AbortError") return;
        throw e;
      } finally {
        // 正常结束或下游提前断开（客户端关闭页面/停止生成）都会走到这里，关闭上游 socket 释放连接
        closeUpstream(undefined, consumerCancel);
      }
    }
    const bodyStream = Readable.from(bodyGen(), { objectMode: false, highWaterMark: 16 * 1024 });
    // 同步挂钩 _destroy：一旦调用方 destroy() 立即断开底层 socket（不等 async generator 当前 await 自然结束）
    const innerDestroy = bodyStream._destroy.bind(bodyStream);
    bodyStream._destroy = (err, cb) => {
      const byConsumer = consumerCancel || (!err && !bodyStream.readableEnded && !bodyStream._readableState?.endEmitted);
      closeUpstream(err || undefined, byConsumer);
      innerDestroy(err, cb);
    };
    bodyStream.on("close", () => { try { socket.destroy(); } catch { /* ignore */ } });
    return { status, headers: rh, stream: bodyStream, destroyUpstream: () => closeUpstream(undefined, true) };
  })().catch((e) => { try { socket.destroy(); } catch {} throw e; });
}

const SS_CIPHERS = {
  "aes-128-gcm": { keyLen: 16, chacha: false },
  "aes-192-gcm": { keyLen: 24, chacha: false },
  "aes-256-gcm": { keyLen: 32, chacha: false },
  "chacha20-ietf-poly1305": { keyLen: 32, chacha: true },
  "chacha20-poly1305": { keyLen: 32, chacha: true },
  "xchacha20-ietf-poly1305": { keyLen: 32, chacha: true },
};

export function ssCipher(method) {
  const c = SS_CIPHERS[String(method || "").toLowerCase()];
  if (!c) throw new Error(`不支持的 SS 加密方式: ${method}`);
  return c;
}

export function ssAead(method) {
  const c = ssCipher(method);
  if (c.chacha) return { alg: "chacha20-poly1305", keyLen: c.keyLen };
  return { alg: `aes-${c.keyLen * 8}-gcm`, keyLen: c.keyLen };
}

export function evpBytesToKey(password, keyLen) {
  const pw = Buffer.isBuffer(password) ? password : Buffer.from(String(password), "utf8");
  const chunks = [];
  let prev = Buffer.alloc(0);
  let total = 0;
  while (total < keyLen) {
    prev = crypto.createHash("md5").update(Buffer.concat([prev, pw])).digest();
    chunks.push(prev);
    total += prev.length;
  }
  return Buffer.concat(chunks).subarray(0, keyLen);
}

export function hkdfSha1(key, salt, info, length) {
  const prk = crypto.createHmac("sha1", salt && salt.length ? salt : Buffer.alloc(20)).update(key).digest();
  const blocks = [];
  let prev = Buffer.alloc(0);
  let counter = 1;
  let have = 0;
  while (have < length) {
    prev = crypto.createHmac("sha1", prk).update(Buffer.concat([prev, info, Buffer.from([counter++])])).digest();
    blocks.push(prev);
    have += prev.length;
  }
  return Buffer.concat(blocks).subarray(0, length);
}

export function ssEncryptChunk(aead, subkey, nonceCounter, plain) {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64LE(BigInt(nonceCounter), 0);
  const cipher = crypto.createCipheriv(aead.alg, subkey, nonce);
  return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

export function ssDecryptChunk(aead, subkey, nonceCounter, sealed) {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64LE(BigInt(nonceCounter), 0);
  const tag = sealed.subarray(sealed.length - 16);
  const ct = sealed.subarray(0, sealed.length - 16);
  const decipher = crypto.createDecipheriv(aead.alg, subkey, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

function expandIpv6(h) {
  const [a, b] = h.split("::");
  const left = a ? a.split(":").filter(Boolean) : [];
  const right = b ? b.split(":").filter(Boolean) : [];
  const zeros = Math.max(0, 8 - left.length - right.length);
  return [...left, ...Array(zeros).fill("0"), ...right];
}

export function encodeSocksAddr(host, port) {
  const pb = Buffer.alloc(2);
  pb.writeUInt16BE(Number(port));
  const h = String(host);
  if (net.isIP(h) === 4) return Buffer.concat([Buffer.from([1]), Buffer.from(h.split(".").map((x) => Number(x) & 255)), pb]);
  if (net.isIP(h) === 6) {
    const groups = expandIpv6(h);
    const buf = Buffer.alloc(16);
    groups.forEach((g, i) => buf.writeUInt16BE(parseInt(g || "0", 16) & 0xffff, i * 2));
    return Buffer.concat([Buffer.from([4]), buf, pb]);
  }
  const hb = Buffer.from(h, "utf8");
  return Buffer.concat([Buffer.from([3, hb.length]), hb, pb]);
}

function parseSsUrl(proxyUrl) {
  const s = String(proxyUrl).trim();
  const rest = s.slice(5).split("#")[0];
  let method = "", pass = "", host = "", port = 0;
  const b64dec = (x) => Buffer.from(x.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  if (rest.includes("@")) {
    const at = rest.lastIndexOf("@");
    let user = rest.slice(0, at);
    const dec = b64dec(user);
    if (dec.includes(":")) user = dec; else user = decodeURIComponent(user);
    const ci = user.indexOf(":");
    method = user.slice(0, ci); pass = user.slice(ci + 1);
    const hp = rest.slice(at + 1).replace(/\/+$/, "");
    const u = new URL(`ss://${hp}`);
    host = u.hostname.replace(/^\[|\]$/g, ""); port = Number(u.port);
  } else {
    const dec = b64dec(rest);
    const at = dec.lastIndexOf("@");
    const info = dec.slice(0, at), hp = dec.slice(at + 1).replace(/\/+$/, "");
    const ci = info.indexOf(":");
    method = info.slice(0, ci); pass = info.slice(ci + 1);
    const u = new URL(`ss://${hp}`);
    host = u.hostname.replace(/^\[|\]$/g, ""); port = Number(u.port);
  }
  return { method, password: pass, host, port };
}

// 精确读取 n 字节（带已读剩余缓冲），用于 SOCKS5 握手阶段
class ExactReader {
  constructor(sock, timeoutMs) { this.sock = sock; this.timeoutMs = timeoutMs; this.buf = Buffer.alloc(0); this.waiter = null; this.closed = false; this.onData = (d) => { this.buf = Buffer.concat([this.buf, d]); this._wake(); }; this.onEnd = () => { this.closed = true; this._wake(); }; sock.on("data", this.onData); sock.on("end", this.onEnd); sock.on("close", this.onEnd); }
  _wake() { if (this.waiter) { const w = this.waiter; this.waiter = null; w(); } }
  async read(n) {
    const deadline = Date.now() + this.timeoutMs;
    while (this.buf.length < n) {
      if (this.closed) throw new Error("连接在读取完整响应前关闭");
      const remain = deadline - Date.now();
      if (remain <= 0) throw new Error("读取超时");
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => { this.waiter = null; reject(new Error("读取超时")); }, remain);
        this.waiter = () => { clearTimeout(t); resolve(); };
      });
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }
  detach() {
    this.sock.off("data", this.onData); this.sock.off("end", this.onEnd); this.sock.off("close", this.onEnd);
    if (this.buf.length) this.sock.unshift(this.buf);
  }
}

// SS 隧道 Duplex：_write 将明文凭条加密发出，socket data 解密后 push 给上层
export function createSSTunnel(proxyUrl, targetHost, targetPort, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const cfg = parseSsUrl(proxyUrl);
    const aead = ssAead(cfg.method);
    const master = evpBytesToKey(cfg.password, aead.keyLen);
    const clientSalt = crypto.randomBytes(aead.keyLen);
    const clientSub = hkdfSha1(master, clientSalt, Buffer.from("ss-subkey"), aead.keyLen);
    let serverSub = null, wCounter = 0, rCounter = 0;
    let cipherIn = Buffer.alloc(0), expectedLen = -1, settled = false, ended = false;

    const sock = net.connect({ host: cfg.host, port: cfg.port });
    const onError = (e) => {
      if (!settled) { settled = true; reject(e); } else { duplex.destroy(e); }
      sock.destroy();
    };
    sock.setTimeout(timeoutMs, () => onError(new Error("SS 代理连接超时")));

    const duplex = new Duplex({
      read() {},
      write(chunk, _enc, cb) {
        try {
          for (let off = 0; off < chunk.length; off += 0x3fff) {
            const piece = chunk.subarray(off, Math.min(chunk.length, off + 0x3fff));
            const lb = Buffer.alloc(2); lb.writeUInt16BE(piece.length);
            const out = Buffer.concat([ssEncryptChunk(aead, clientSub, wCounter++, lb), ssEncryptChunk(aead, clientSub, wCounter++, piece)]);
            sock.write(out);
          }
          cb();
        } catch (e) { cb(e); }
      },
      final(cb) { sock.end(); cb(); },
      destroy(err, cb) { sock.destroy(); cb(err); },
    });

    function drain() {
      try {
        if (!serverSub) {
          if (cipherIn.length < aead.keyLen) return;
          serverSub = hkdfSha1(master, cipherIn.subarray(0, aead.keyLen), Buffer.from("ss-subkey"), aead.keyLen);
          cipherIn = cipherIn.subarray(aead.keyLen);
        }
        while (true) {
          if (expectedLen < 0) {
            if (cipherIn.length < 18) return;
            const lp = ssDecryptChunk(aead, serverSub, rCounter++, cipherIn.subarray(0, 18));
            cipherIn = cipherIn.subarray(18);
            expectedLen = lp.readUInt16BE(0);
            if (expectedLen <= 0 || expectedLen > 0x3fff) throw new Error(`SS 分块长度非法: ${expectedLen}`);
          }
          if (cipherIn.length < expectedLen + 16) return;
          const chunk = ssDecryptChunk(aead, serverSub, rCounter++, cipherIn.subarray(0, expectedLen + 16));
          cipherIn = cipherIn.subarray(expectedLen + 16);
          expectedLen = -1;
          duplex.push(chunk);
        }
      } catch (e) { onError(e); }
    }

    sock.on("connect", () => {
      const addr = encodeSocksAddr(targetHost, targetPort);
      const lb = Buffer.alloc(2); lb.writeUInt16BE(addr.length);
      sock.write(Buffer.concat([clientSalt, ssEncryptChunk(aead, clientSub, wCounter++, lb), ssEncryptChunk(aead, clientSub, wCounter++, addr)]));
      settled = true;
      resolve(duplex);
    });
    sock.on("data", (d) => { cipherIn = Buffer.concat([cipherIn, d]); drain(); });
    sock.on("end", () => { if (!ended) { ended = true; duplex.push(null); } });
    sock.on("error", onError);
  });
}

async function openTcpSocket(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port });
    const cleanup = () => { clearTimeout(t); s.off("error", onErr); };
    const onErr = (e) => { cleanup(); try { s.destroy(); } catch {} reject(e); };
    const t = setTimeout(() => onErr(new Error(`连接 ${host}:${port} 超时`)), timeoutMs);
    s.once("connect", () => { cleanup(); resolve(s); });
    s.once("error", onErr);
  });
}
async function openTlsSocket(opts, timeoutMs) {
  return new Promise((resolve, reject) => {
    const s = tls.connect(opts);
    const cleanup = () => { clearTimeout(t); s.off("error", onErr); };
    const onErr = (e) => { cleanup(); try { s.destroy(); } catch {} reject(e); };
    const t = setTimeout(() => onErr(new Error("TLS 握手超时")), timeoutMs);
    s.once("secureConnect", () => { cleanup(); resolve(s); });
    s.once("error", onErr);
  });
}

export async function openProxyTunnel(proxyUrl, targetHost, targetPort, timeoutMs = 15000) {
  const u = new URL(proxyUrl.includes("://") ? proxyUrl : "http://" + proxyUrl);
  const proto = u.protocol.replace(":", "").toLowerCase();
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const port = Number(u.port) || (proto === "https" ? 443 : proto.startsWith("socks") ? 1080 : 8080);
  if (proto === "ss") return createSSTunnel(proxyUrl, targetHost, targetPort, timeoutMs);

  const sock = proto === "https" ? await openTlsSocket({ host, port, servername: host }, timeoutMs) : await openTcpSocket(host, port, timeoutMs);
  const reader = new ExactReader(sock, timeoutMs);

  try {
    if (proto === "socks5" || proto === "socks5h") {
      sock.write(Buffer.from([5, 2, 0, 2]));
      const g = await reader.read(2);
      if (g[0] !== 5 || g[1] === 0xff) throw new Error("SOCKS5 代理不接受无认证/密码认证");
      if (g[1] === 2) {
        const user = Buffer.from(decodeURIComponent(u.username || ""), "utf8");
        const pass = Buffer.from(decodeURIComponent(u.password || ""), "utf8");
        sock.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
        const a = await reader.read(2);
        if (a[1] !== 0) throw new Error("SOCKS5 用户名或密码错误");
      }
      sock.write(Buffer.concat([Buffer.from([5, 1, 0]), encodeSocksAddr(targetHost, targetPort)]));
      const h = await reader.read(4);
      if (h[1] !== 0) throw new Error(`SOCKS5 CONNECT 失败 reply=${h[1]}`);
      const atyp = h[3];
      if (atyp === 1) await reader.read(4);
      else if (atyp === 4) await reader.read(16);
      else if (atyp === 3) { const l = (await reader.read(1))[0]; await reader.read(l); }
      await reader.read(2);
      reader.detach();
      return sock;
    }

    // HTTP CONNECT
    const auth = u.username ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password || "")}`).toString("base64")}\r\n` : "";
    sock.write(Buffer.from(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n${auth}Connection: keep-alive\r\n\r\n`));
    while (true) {
      const idx = reader.buf.indexOf("\r\n\r\n");
      if (idx >= 0) break;
      if (reader.buf.length > 65536) throw new Error("代理响应头过大");
      const cur = reader.buf.length;
      await new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error("HTTP 代理握手超时")), timeoutMs);
        const prev = reader.waiter;
        reader.waiter = () => { clearTimeout(t); res(); };
        void prev;
      });
    }
    const idx = reader.buf.indexOf("\r\n\r\n");
    const head = reader.buf.subarray(0, idx).toString("utf8");
    reader.buf = reader.buf.subarray(idx + 4);
    const status = Number(head.split(/\r?\n/)[0].split(" ")[1] || 0);
    if (status !== 200) throw new Error(`HTTP 代理 CONNECT 失败: HTTP ${status}`);
    reader.detach();
    return sock;
  } catch (e) {
    try { reader.detach(); } catch { /* ignore */ }
    sock.destroy();
    throw e;
  }
}

// 核心：原始流式 HTTP 请求。
export async function rawHttpRequest(targetUrl, opts = {}) {
  const { method = "GET", headers = {}, body = undefined, proxyUrl = "", timeoutMs = 30000, stream = false, maxBytes = 32 * 1024 * 1024 } = opts;
  const u = new URL(targetUrl);
  const isHttps = u.protocol === "https:";
  const targetHost = u.hostname.replace(/^\[|\]$/g, "");
  const targetPort = Number(u.port) || (isHttps ? 443 : 80);

  const payload = body === undefined || body === null ? null : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body), "utf8");
  const outHeaders = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (v === undefined || v === null) continue;
    if (["host", "content-length", "connection", "transfer-encoding", "accept-encoding"].includes(k.toLowerCase())) continue;
    outHeaders[k] = String(v);
  }
  outHeaders["Host"] = u.host;
  outHeaders["Accept-Encoding"] = "identity";
  outHeaders["Connection"] = "close";
  if (payload) outHeaders["Content-Length"] = String(payload.length);
  else if (!["GET", "HEAD"].includes(method.toUpperCase())) outHeaders["Content-Length"] = "0";

  let socket;
  if (proxyUrl) {
    socket = await openProxyTunnel(proxyUrl, targetHost, targetPort, timeoutMs);
    if (isHttps) socket = await openTlsSocket({ socket, servername: targetHost, rejectUnauthorized: opts.rejectUnauthorized !== false }, timeoutMs);
  } else {
    socket = isHttps
      ? await openTlsSocket({ host: targetHost, port: targetPort, servername: targetHost, rejectUnauthorized: opts.rejectUnauthorized !== false }, timeoutMs)
      : await openTcpSocket(targetHost, targetPort, timeoutMs);
  }

  // 在已建立的 socket 上直接发 HTTP/1.1 请求并解析响应（支持 Content-Length / chunked / 流式 SSE）
  return sendOverSocket(socket, {
    path: (u.pathname || "/") + (u.search || ""),
    method: method.toUpperCase(), headers: outHeaders, payload, timeoutMs, stream, maxBytes,
  });
}

export async function httpJson(url, { method = "GET", body, headers = {}, timeoutMs = 20000, maxBytes = 16 * 1024 * 1024, proxyUrl = "" } = {}) {
  try {
    const r = await rawHttpRequest(url, { method, headers: { Accept: "application/json", ...(body !== undefined && method !== "GET" ? { "Content-Type": "application/json" } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body), timeoutMs, maxBytes, stream: false, proxyUrl });
    const text = r.buf.toString("utf8");
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    return { status: r.status, ok: r.status >= 200 && r.status < 300, data, text, headers: r.headers };
  } catch (e) {
    return { status: 0, ok: false, data: null, text: "", error: e && e.message ? e.message : String(e) };
  }
}
