// 本地真实转发网关（mode: "local"）：密钥鉴权 → 模型启停/白名单 → 客户端契约校验 → 账号选号与并发控制 →
// 出口代理 → 上游真实请求（支持流式透传与 OpenAI/Anthropic/Responses 转换）→ 写真实 logs.jsonl。
import fs from "node:fs";
import { randomHex, num, safeEqual } from "./util.mjs";
import { rawHttpRequest } from "./http-proxy.mjs";
import { normalizeModel } from "./normalize.mjs";

function bodyModelHint(bodyJson, rawBody) {
  if (bodyJson && bodyJson.model) return String(bodyJson.model);
  try { return JSON.parse(rawBody?.toString("utf8") || "{}").model || ""; } catch { return ""; }
}

export function createLocalGateway(ctx) {
  const { store, localAdapter, clientContract } = ctx;
  const inflightAcc = new Map(), inflightKey = new Map(), inflightIp = new Map();
  let rrCursor = 0;

  const inc = (m, k) => m.set(k, (m.get(k) || 0) + 1);
  const dec = (m, k) => m.set(k, Math.max(0, (m.get(k) || 1) - 1));

  // 增量日志用量追踪：只解析自上次以来新增的日志字节，且只记录设了 maxRequests 的密钥（按时间戳数组精确支持 statsResetAt）
  const usageTracker = { offset: 0, initialized: false, tsById: new Map(), tsByName: new Map() };
  function syncUsageTracker() {
    const p = store.file("logs.jsonl");
    let size = 0;
    try { size = fs.statSync(p).size; } catch { size = 0; }
    if (!usageTracker.initialized || size < usageTracker.offset) {
      usageTracker.tsById.clear(); usageTracker.tsByName.clear();
      usageTracker.offset = size > 16 * 1024 * 1024 ? size - 16 * 1024 * 1024 : 0;
      usageTracker.initialized = true;
    }
    if (size === usageTracker.offset) return;
    let chunk = Buffer.alloc(0);
    const fd = fs.openSync(p, "r");
    try {
      chunk = Buffer.alloc(size - usageTracker.offset);
      fs.readSync(fd, chunk, 0, chunk.length, usageTracker.offset);
    } finally { fs.closeSync(fd); }
    let start = 0;
    const lastNl = chunk.lastIndexOf(10); // 只消费完整的行（\n）
    if (lastNl < 0) return;
    const lines = chunk.subarray(0, lastNl).toString("utf8").split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      let l; try { l = JSON.parse(line); } catch { continue; }
      const t = Date.parse(l.startedAt || 0) || 0;
      const put = (m, k) => { if (!k) return; let arr = m.get(k); if (!arr) { arr = []; m.set(k, arr); } arr.push(t); if (arr.length > 200000) arr.splice(0, 50000); };
      put(usageTracker.tsById, l.clientKeyId);
      if (!l.clientKeyId) put(usageTracker.tsByName, l.clientKeyName);
    }
    void start;
    usageTracker.offset += lastNl + 1;
  }
  function keyUsedCount(key) {
    syncUsageTracker();
    const resetMs = key.statsResetAt ? Date.parse(key.statsResetAt) : 0;
    const arr = usageTracker.tsById.get(key.id) || usageTracker.tsByName.get(key.name) || [];
    if (!resetMs) return arr.length;
    let n = 0;
    for (const t of arr) if (t >= resetMs) n++;
    return n;
  }

  function authenticate(headers, { allowInternal = false } = {}) {
    if (allowInternal) return { ok: true, key: null };
    const auth = String(headers.authorization || "");
    const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
    const xkey = String(headers["x-api-key"] || "").trim();
    const raw = bearer || xkey;
    const keys = localAdapter.clientKeyListInternal();
    const key = keys.find((k) => safeEqual(k.token, raw));
    if (!raw || !key) return { ok: false, status: 401, type: "invalid_api_key", message: "网关密钥无效或未提供（请在「网关」页创建密钥并以 Bearer 方式调用）" };
    if (key.enabled === false) return { ok: false, status: 401, type: "key_disabled", message: "该网关密钥已被停用" };
    if (key.expiresAt && Date.parse(key.expiresAt) < Date.now()) return { ok: false, status: 401, type: "key_expired", message: "该网关密钥已过期" };
    const logsRaw = localAdapter.getLogsRawSync ? localAdapter.getLogsRawSync() : null;
    return { ok: true, key };
  }

  function pickAccount(accounts, settings, key, modelId) {
    let cands = accounts.filter((a) => a.enabled !== false);
    if (key?.accountGroup) cands = cands.filter((a) => (a.group ?? a.accountGroup ?? null) === key.accountGroup);
    if (Array.isArray(key?.scopeAccounts) && key.scopeAccounts.length) cands = cands.filter((a) => key.scopeAccounts.includes(a.slotId));
    const limit = num(settings.maxInflightPerSlot, 0);
    const avail = limit > 0 ? cands.filter((a) => (inflightAcc.get(a.slotId) || 0) < limit) : cands;
    const pool = avail.length ? avail : [];
    if (!pool.length) return null;
    const remCredit = (a) => {
      const c = a.quota?.credits;
      if (Array.isArray(c)) return c.reduce((n, x) => n + num(x.remain ?? x.remaining ?? x.value, 0), 0);
      if (a.quota?.remaining != null) return num(a.quota.remaining, 0);
      return num(a.credits, 0);
    };
    const strategy = settings.lbStrategy || "quota-first";
    if (strategy === "round-robin") return pool[rrCursor++ % pool.length];
    if (strategy === "least-busy") return pool.sort((a, b) => (inflightAcc.get(a.slotId) || 0) - (inflightAcc.get(b.slotId) || 0))[0];
    // quota-first / quota-aware：健康优先，其次剩余额度与低在途
    return pool.sort((a, b) => {
      if (!!a.healthy !== !!b.healthy) return a.healthy ? -1 : 1;
      const cd = remCredit(b) - remCredit(a);
      if (cd !== 0) return cd;
      return (inflightAcc.get(a.slotId) || 0) - (inflightAcc.get(b.slotId) || 0);
    })[0];
  }

  function resolveSystemProxy(targetUrl, settings) {
    if (settings.egressProxyMode === "manual") return String(settings.egressProxyUrl || "").trim() || null;
    // system: 读取环境代理并遵守 NO_PROXY
    try {
      const u = new URL(targetUrl);
      const noProxy = String(process.env.NO_PROXY || process.env.no_proxy || "").toLowerCase();
      if (noProxy) {
        for (const part of noProxy.split(",").map((s) => s.trim()).filter(Boolean)) {
          if (part === "*") return null;
          if (u.hostname.toLowerCase() === part || u.hostname.toLowerCase().endsWith(part.replace(/^\./, "."))) return null;
        }
      }
      const env = (u.protocol === "https:" ? (process.env.HTTPS_PROXY || process.env.https_proxy) : (process.env.HTTP_PROXY || process.env.http_proxy)) || process.env.ALL_PROXY || process.env.all_proxy || "";
      return env || null;
    } catch { return null; }
  }

  function extractUsage(obj) {
    const u = obj?.usage || {};
    return {
      inputTokens: num(u.prompt_tokens ?? u.input_tokens, 0),
      outputTokens: num(u.completion_tokens ?? u.output_tokens, 0),
      cacheReadTokens: num(u.prompt_cache_hit_tokens ?? u.cache_read_input_tokens ?? u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens, 0),
    };
  }

  async function readAllStream(stream, maxBytes = 32 * 1024 * 1024) {
    const chunks = [];
    let size = 0;
    for await (const c of stream) {
      size += c.length;
      if (size > maxBytes) throw new Error("上游响应体过大");
      chunks.push(c);
    }
    return Buffer.concat(chunks);
  }

  // 核心处理：返回 { status, headers?, body? } 或 { status, stream, headers }（流式）
  async function handle({ method, path: p, headers, rawBody, bodyJson, clientIp, internal = false, forcedModel, forcedPrompt }) {
    const t0 = Date.now();
    const writeLog = (rec) => {
      try { store.appendLine("logs.jsonl", { credit: 0, ...rec }); } catch { /* ignore log write error */ }
    };
    const rejectReq = (status, message, type, extra = {}) => {
      writeLog({
        id: "req_" + randomHex(10), startedAt: new Date(t0).toISOString(), httpStatus: status, isError: true, status: "error",
        protocol: p.endsWith("/messages") ? "anthropic" : (p.endsWith("/responses") ? "responses" : "openai"), stream: false,
        requestedModel: String(extra.reqModel || bodyModelHint(bodyJson, rawBody)), durationMs: Date.now() - t0,
        inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
        clientIp: String(clientIp || "").replace(/^::ffff:/, ""), client: String(headers["user-agent"] || "").slice(0, 120),
        clientKeyName: extra.key?.name || "", clientKeyId: extra.key?.id || "",
        errorMessage: message,
      });
      return { status, body: { error: { message, type } } };
    };
    const isChat = p.endsWith("/chat/completions");
    const isMessages = p.endsWith("/messages");
    const isResponses = p.endsWith("/responses");
    if (method !== "POST" || (!isChat && !isMessages && !isResponses)) {
      return { status: 404, body: { error: { message: "本地网关未找到路径: " + p, type: "not_found" } } };
    }

    const auth = authenticate(headers, { allowInternal: internal });
    if (!auth.ok) return { status: auth.status, body: { error: { message: auth.message, type: auth.type } } };
    const key = auth.key;

    const body = forcedPrompt !== undefined
      ? { model: forcedModel || "", messages: [{ role: "user", content: String(forcedPrompt || "请用一句话确认网关可用") }], stream: false }
      : (bodyJson ?? (() => { try { return rawBody && rawBody.length ? JSON.parse(rawBody.toString("utf8")) : {}; } catch { return null; } })());
    if (!body || typeof body !== "object") return { status: 400, body: { error: { message: "请求体必须是合法 JSON 对象", type: "invalid_json" } } };

    const settings = localAdapter.getSettingsInternal();
    const eff = localAdapter.effectiveModelsInternal();
    const catalog = eff.models || [];
    const modelsDisabled = new Set(eff.disabledModels || []);
    const disabledById = new Map(catalog.map((m) => [m.id, m.enabled === false]));

    const reqModelRaw = String(body.model || forcedModel || "").trim() || String(catalog.find((m) => m.enabled !== false)?.id || "");
    if (!reqModelRaw) return { status: 400, body: { error: { message: "缺少 model 参数且当前模型目录为空（请先在模型页同步模型）", type: "model_required" } } };
    const catEntry = catalog.find((m) => m.id === reqModelRaw || m.callId === reqModelRaw);
    const realModel = catEntry ? catEntry.id : reqModelRaw;

    const isDisabled = modelsDisabled.has(reqModelRaw) || modelsDisabled.has(realModel) || disabledById.get(reqModelRaw) === true || disabledById.get(realModel) === true || (catEntry && catEntry.enabled === false);
    if (isDisabled) return rejectReq(403, `模型已被禁用：${reqModelRaw}`, "model_disabled", { reqModel: reqModelRaw, key });

    if (key) {
      const allowAll = key.allowAllModels !== false;
      const allowed = Array.isArray(key.allowedModels) ? key.allowedModels : [];
      if (!allowAll && !allowed.includes(reqModelRaw) && !allowed.includes(realModel)) {
        return rejectReq(403, `当前密钥无权调用模型：${reqModelRaw}`, "model_not_allowed", { reqModel: reqModelRaw, key });
      }
      const used = key.maxRequests != null ? keyUsedCount(key) : 0;
      if (key.maxRequests != null && used >= Number(key.maxRequests)) {
        return rejectReq(429, "密钥调用次数已达上限", "key_quota_exceeded", { reqModel: reqModelRaw, key });
      }
      if (key.maxConcurrent != null && Number(key.maxConcurrent) > 0 && (inflightKey.get(key.id) || 0) >= Number(key.maxConcurrent)) {
        return rejectReq(429, "密钥并发数已达上限", "key_concurrency_exceeded", { reqModel: reqModelRaw, key });
      }
    }

    // 客户端契约校验/拦截（真实拦截时会写日志）
    if (clientContract) {
      const cc = clientContract.checkRequestAllowed(null, { method, path: p, headers, body });
      if (cc && cc.allowed === false) {
        writeLog({ id: "req_" + randomHex(10), startedAt: new Date().toISOString(), httpStatus: cc.status || 409, isError: true, status: "error", protocol: isMessages ? "anthropic" : "openai", stream: !!body.stream, requestedModel: reqModelRaw, durationMs: Date.now() - t0, errorMessage: cc.body?.error?.message || "客户端契约拦截", clientKeyName: key?.name || "", clientKeyId: key?.id || "", clientIp: clientIp || "", inputTokens: 0, outputTokens: 0 });
        return { status: cc.status || 409, body: cc.body };
      }
    }

    const accounts = localAdapter.getInternalAccounts();
    const acc = pickAccount(accounts, settings, key, realModel);
    if (!acc) {
      const st = accounts.filter((a) => a.enabled !== false).length ? 429 : 503;
      return rejectReq(st, st === 429 ? "所有可用账号均已达最大并发上限" : "号池无可用启用账号（请先在号池添加并启用账号）", "no_available_account", { reqModel: reqModelRaw, key });
    }

    const baseRaw = String(acc.baseUrl || settings.upstreamBaseUrl || "").replace(/\/+$/, "");
    if (!baseRaw) {
      return rejectReq(400, "未配置上游地址：请给账号设置 baseUrl，或在设置里填写 upstreamBaseUrl（OpenAI 兼容上游根地址，如 https://api.example.com/v1）", "upstream_not_configured", { reqModel: reqModelRaw, key });
    }
    const proxyUrl = String(acc.proxyUrl || "").trim() || resolveSystemProxy(baseRaw, settings);
    const upstreamModel = realModel;
    const ipKey = String(clientIp || "local");

    inc(inflightAcc, acc.slotId);
    if (key) inc(inflightKey, key.id);
    inc(inflightIp, ipKey);
    let released = false;
    const release = () => { if (!released) { released = true; dec(inflightAcc, acc.slotId); if (key) dec(inflightKey, key.id); dec(inflightIp, ipKey); } };

    try {
      // 上游 OpenAI 请求体（Anthropic/Responses 入参先转成 chat.completions 请求上游，统一上游为 OpenAI 兼容）
      const upBody = { ...body, model: upstreamModel };
      if (isMessages) {
        const msgs = [];
        if (body.system) msgs.push({ role: "system", content: typeof body.system === "string" ? body.system : JSON.stringify(body.system) });
        for (const m of Array.isArray(body.messages) ? body.messages : []) {
          let content = m.content;
          if (Array.isArray(content)) content = content.map((b) => b.type === "text" ? b.text : (b.text || "")).join("\n");
          msgs.push({ role: m.role === "assistant" ? "assistant" : "user", content: content ?? "" });
        }
        upBody.messages = msgs;
        delete upBody.system;
        upBody.max_tokens = body.max_tokens || body.max_tokens_to_sample || 4096;
      } else if (isResponses) {
        let prompt = body.input;
        if (Array.isArray(prompt)) prompt = prompt.map((m) => typeof m === "string" ? m : (typeof m.content === "string" ? m.content : JSON.stringify(m.content || ""))).join("\n");
        upBody.messages = [{ role: "user", content: String(prompt || "") }];
        delete upBody.input;
      }

      let url;
      const low = baseRaw.toLowerCase();
      if (low.endsWith("/chat/completions")) url = baseRaw;
      else if (low.endsWith("/v1")) url = baseRaw + "/chat/completions";
      else url = baseRaw + "/v1/chat/completions";

      const upHeaders = {
        "Content-Type": "application/json",
        "Accept": upBody.stream ? "text/event-stream" : "application/json",
        Authorization: `Bearer ${acc.apiKey || ""}`,
      };

      const r = await rawHttpRequest(url, { method: "POST", headers: upHeaders, body: JSON.stringify(upBody), proxyUrl, timeoutMs: num(settings.upstreamTimeoutMs, 120000), stream: true });

      if (upBody.stream) {
        // 流式透传：边转发边捕获前 4MB 用于提取 usage，流结束写日志
        let cap = Buffer.alloc(0), ttftMs = null, finished = false;
        const finish = (statusCode, errMsg) => {
          if (finished) return;
          finished = true;
          release();
          let usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
          try {
            const txt = cap.toString("utf8");
            for (const line of txt.split("\n")) {
              if (!line.startsWith("data:")) continue;
              const s = line.slice(5).trim();
              if (!s || s === "[DONE]") continue;
              const j = JSON.parse(s);
              if (j.usage) usage = extractUsage({ usage: j.usage });
            }
          } catch { /* ignore partial parse */ }
          writeLog({
            id: "req_" + randomHex(10), startedAt: new Date(t0).toISOString(), httpStatus: statusCode, isError: statusCode >= 400, status: statusCode >= 400 ? "error" : "ok",
            protocol: "openai", stream: true, requestedModel: reqModelRaw, resolvedModel: r.headers["x-model"] || upstreamModel,
            ttftMs, durationMs: Date.now() - t0, ...usage, credit: num(r.headers["x-credit"], 0),
            accountLabel: acc.label, slotId: acc.slotId, clientKeyName: key?.name || "", clientKeyId: key?.id || "",
            clientIp: String(clientIp || "").replace(/^::ffff:/, ""), client: String(headers["user-agent"] || "").slice(0, 120), usedProxy: !!proxyUrl, errorMessage: errMsg || "",
          });
        };
        const { Transform } = await import("node:stream");
        const pass = new Transform({
          transform(chunk, _enc, cb) {
            if (ttftMs === null) ttftMs = Date.now() - t0;
            if (cap.length < 4 * 1024 * 1024) cap = Buffer.concat([cap, chunk]);
            cb(null, chunk);
          },
          flush(cb) { finish(r.status, ""); cb(); },
          destroy(err, cb) { if (err) finish(502, err.message); else finish(r.status, ""); cb(err); },
        });
        r.stream.on("error", (e) => pass.destroy(e));
        pass.on("close", () => { try { r.stream.destroy(); } catch { /* ignore */ } });
        r.stream.pipe(pass);
        return { status: r.status, stream: pass, headers: { "Content-Type": r.headers["content-type"] || "text/event-stream", "Cache-Control": "no-cache" } };
      }

      // 非流式
      const buf = await readAllStream(r.stream);
      release();
      const text = buf.toString("utf8");
      let j = null; try { j = JSON.parse(text); } catch { /* non-json */ }
      const usage = j && typeof j === "object" ? extractUsage(j) : { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
      writeLog({
        id: "req_" + randomHex(10), startedAt: new Date(t0).toISOString(), httpStatus: r.status, isError: r.status >= 400, status: r.status >= 400 ? "error" : "ok",
        protocol: isMessages ? "anthropic" : (isResponses ? "responses" : "openai"), stream: false, requestedModel: reqModelRaw, resolvedModel: j?.model || upstreamModel,
        ttftMs: Date.now() - t0, durationMs: Date.now() - t0, ...usage, credit: num(r.headers["x-credit"], 0),
        accountLabel: acc.label, slotId: acc.slotId, clientKeyName: key?.name || "", clientKeyId: key?.id || "",
        clientIp: String(clientIp || "").replace(/^::ffff:/, ""), client: String(headers["user-agent"] || "").slice(0, 120), usedProxy: !!proxyUrl,
        errorMessage: r.status >= 400 ? String(j?.error?.message || text).slice(0, 300) : "",
      });

      if (r.status < 200 || r.status >= 300) {
        if (j) return { status: r.status, body: j };
        return { status: r.status, body: { error: { message: text.slice(0, 500) || "上游返回错误", type: "upstream_error" } } };
      }

      if (isMessages) {
        const choice = (j?.choices || [])[0] || {};
        const msg = choice.message || {};
        const blocks = [];
        if (msg.reasoning_content) blocks.push({ type: "thinking", thinking: String(msg.reasoning_content) });
        blocks.push({ type: "text", text: String(msg.content ?? "") });
        return {
          status: 200,
          body: { id: j.id || "msg_" + randomHex(12), type: "message", role: "assistant", model: j.model || upstreamModel, content: blocks, stop_reason: choice.finish_reason === "length" ? "max_tokens" : (choice.finish_reason || "end_turn"), stop_sequence: null, usage: { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens } },
        };
      }
      if (isResponses) {
        const content = String(j?.choices?.[0]?.message?.content ?? "");
        return {
          status: 200,
          body: { id: j.id || "resp_" + randomHex(12), object: "response", created_at: Math.floor(Date.now() / 1000), status: "completed", model: j.model || upstreamModel, output: [{ id: "msg_" + randomHex(8), type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: content, annotations: [] }] }], output_text: content, usage: { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens, total_tokens: usage.inputTokens + usage.outputTokens } },
        };
      }
      return { status: 200, body: j || { raw: text } };
    } catch (e) {
      release();
      writeLog({
        id: "req_" + randomHex(10), startedAt: new Date(t0).toISOString(), httpStatus: 502, isError: true, status: "error",
        protocol: isMessages ? "anthropic" : "openai", stream: false, requestedModel: reqModelRaw, durationMs: Date.now() - t0,
        accountLabel: acc.label, slotId: acc.slotId, clientKeyName: key?.name || "", clientKeyId: key?.id || "",
        clientIp: String(clientIp || "").replace(/^::ffff:/, ""), usedProxy: !!proxyUrl, errorMessage: e?.message || String(e),
      });
      return { status: 502, body: { error: { message: `上游请求失败：${e?.message || e}`, type: "upstream_unreachable" } } };
    }
  }

  function listModelsForKey(headers, { internal = false } = {}) {
    const auth = authenticate(headers, { allowInternal: internal });
    if (!auth.ok) return { status: auth.status, body: { error: { message: auth.message, type: auth.type } } };
    const eff = localAdapter.effectiveModelsInternal();
    const key = auth.key;
    const list = eff.models.filter((m) => m.enabled !== false && (!key || key.allowAllModels !== false || (key.allowedModels || []).includes(m.id) || (m.callId && key.allowedModels?.includes(m.callId))));
    return {
      status: 200,
      body: { object: "list", data: list.map((m) => ({ id: m.callId || m.id, base_id: m.id, object: "model", created: 1700000000, owned_by: m.pool || "local", display_name: m.displayName || m.id, context_window: m.contextWindow || m.context || undefined, max_output_tokens: m.maxOutput || undefined })) },
    };
  }

  // 在线测试内部实现：用指定模型真实走一遍本地网关链路（强制非流式，复用真实鉴权豁免但其余策略/选号/代理/日志全真实）
  async function playground({ model, prompt }) {
    return handle({ method: "POST", path: "/v1/chat/completions", headers: {}, bodyJson: { model, messages: [{ role: "user", content: prompt || "请用一句话介绍你自己。" }], stream: false, max_tokens: 1024 }, internal: true, forcedModel: model, forcedPrompt: prompt });
  }

  return { handle, listModelsForKey, playground };
}
