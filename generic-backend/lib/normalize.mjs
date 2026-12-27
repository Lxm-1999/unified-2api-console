import { maskIp, maskToken, num, numOrNull, parseTimeMs, stripSecrets } from "./util.mjs";

export function maskUrl(value) {
  const s = String(value || "");
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.username) u.username = "***";
    if (u.password) u.password = "***";
    if (u.search) {
      for (const k of [...u.searchParams.keys()]) u.searchParams.set(k, "***");
    }
    return u.toString();
  } catch {
    return s.replace(/\/\/([^/@]+)@/, "//***@").replace(/([?&][^=]+)=([^&]+)/g, "$1=***");
  }
}

export function maskProxyUrl(url) {
  return maskUrl(url);
}

// 与 Go models.CallModelID 完全同口径：credits/rate（如 "x0.11 credits"）里的倍率数字拼 "<id>-<倍率>"。
export function deriveModelCallId(m) {
  if (!m || typeof m !== "object") return undefined;
  if (typeof m.callId === "string" && m.callId.trim()) return m.callId.trim();
  for (const raw of [m.rate, m.credits]) {
    if (raw == null || typeof raw === "object") continue;
    const match = String(raw).match(/x\s*([0-9]+(?:\.[0-9]+)?)/i);
    if (match && m.id) return `${m.id}-${match[1]}`;
  }
  return undefined;
}

export function deriveModelRate(m) {
  if (!m || typeof m !== "object") return undefined;
  if (typeof m.rate === "string" && m.rate.trim()) return m.rate.trim();
  for (const raw of [m.credits]) {
    if (raw == null || typeof raw === "object") continue;
    const match = String(raw).match(/x\s*([0-9]+(?:\.[0-9]+)?)/i);
    if (match) return `x${match[1]}`;
  }
  return undefined;
}

export function normalizeModel(m = {}, idx = 0) {
  const id = String(m.id || m.model || m.slug || "").trim();
  const callId = deriveModelCallId({ ...m, id });
  const rate = deriveModelRate({ ...m, id });
  const out = {
    ...m,
    id,
    displayName: String(m.displayName || m.display_name || m.name || id || `model-${idx}`),
    enabled: m.enabled !== false && m.hidden !== true && m.disabled !== true,
    pool: String(m.pool || m.provider || m.group || "default"),
  };
  if (callId) out.callId = callId;
  if (rate) out.rate = rate;
  for (const k of ["contextWindow", "context", "maxOutput", "context_window"]) {
    if (out[k] != null && typeof out[k] !== "string" && typeof out[k] !== "number") delete out[k];
  }
  if (out.context == null && m.context_window != null) out.context = String(m.context_window);
  if (out.maxOutput == null && m.max_tokens != null) out.maxOutput = String(m.max_tokens);
  return out;
}

// 内部完整账号（可含 proxyUrl/apiKey 供转发层用）；对外一律走 publicAccount。
export function normalizeAccount(a = {}, idx = 0) {
  const slotId = String(a.slotId || a.id || a.uid || `slot_${idx + 1}`);
  const rawKey = a.apiKey || a.accessToken || a.access_token || a.token || a.jwt || "";
  const rawProxy = typeof a.proxyUrl === "string" ? a.proxyUrl : (typeof a.proxy === "string" ? a.proxy : "");
  const maskedProxy = a.maskedProxy || (rawProxy ? maskProxyUrl(rawProxy) : "");
  const out = {
    ...a,
    slotId,
    label: String(a.label || a.nickname || a.remark || a.name || a.email || a.importName || a.displayName || slotId),
    enabled: a.enabled !== false && a.excluded !== true && a.disabled !== true,
    healthy: a.healthy !== false && !a.needsRelogin && a.needs_relogin !== true,
    maskedKey: String(a.maskedKey || a.maskedToken || (rawKey ? maskToken(rawKey) : "****")),
    group: a.group ?? a.accountGroup ?? a.groupName ?? null,
    maskedProxy,
    proxyDisplay: a.proxyDisplay || maskedProxy,
    proxyUrl: rawProxy || "",
  };
  if (a.needsRelogin || a.needs_relogin) out.status = a.status && a.status !== "ok" ? a.status : "reauth";
  else if (!a.status || a.status === "ok") out.status = out.healthy ? "ok" : "error";
  return out;
}

// 对外号池账号：绝不泄露 token/jwt/apiKey/proxy 明文，仅保留掩码与前端需要的字段。
export function publicAccount(a = {}, idx = 0) {
  const n = normalizeAccount(a, idx);
  const clean = stripSecrets(n);
  delete clean.proxyUrl;
  delete clean.apiKey;
  delete clean.token;
  delete clean.jwt;
  delete clean.accessToken;
  delete clean.access_token;
  delete clean.refreshToken;
  delete clean.refresh_token;
  clean.maskedKey = n.maskedKey || "****";
  clean.maskedProxy = n.maskedProxy || "";
  clean.proxyDisplay = n.proxyDisplay || n.maskedProxy || "";
  clean.enabled = !!n.enabled;
  clean.healthy = n.healthy !== false;
  return clean;
}

export function keyPoolView(accounts = []) {
  return accounts.map((a, i) => publicAccount(a, i));
}

const NULLABLE_ALLOWED = new Set(["ttftMs", "durationMs", "toolCount", "cacheWriteTokens", "reasoningTokens", "imageCount", "accountGroup", "resolvedModel", "toolNames"]);

export function normalizeLog(rec = {}) {
  const ms = parseTimeMs(rec.startedAt ?? rec.ts ?? rec.at ?? rec.t ?? rec.time ?? rec.timestamp);
  const tms = Number.isFinite(ms) ? ms : Date.now();
  const startedAt = Number.isFinite(ms) ? new Date(ms).toISOString() : String(rec.startedAt || new Date().toISOString());
  const rawStatusStr = typeof rec.status === "string" ? rec.status.toLowerCase() : "";
  const isRunning = rec.isRunning === true || rawStatusStr === "running" || rawStatusStr === "unfinished" || rec.state === "unfinished";
  const httpStatus = num(rec.httpStatus ?? rec.statusCode ?? rec.http_status ?? (typeof rec.status === "number" ? rec.status : undefined), isRunning ? 200 : (rec.isError || rec.error || rec.ok === false || rec.success === 0 ? 500 : 200));
  const isError = isRunning ? false : (rec.isError === true || rec.success === false || rec.success === 0 || (httpStatus >= 400 && httpStatus !== 499) || (rec.ok === false));
  const status = isRunning ? "running" : (isError ? "error" : "ok");
  const inputTokens = num(rec.inputTokens ?? rec.promptTokens ?? rec.input_tokens ?? rec.input ?? rec.in, 0);
  const outputTokens = num(rec.outputTokens ?? rec.completionTokens ?? rec.output_tokens ?? rec.output ?? rec.out, 0);
  const cacheReadTokens = num(rec.cacheReadTokens ?? rec.cachedTokens ?? rec.cached_tokens ?? rec.cache ?? rec.cache_read, 0);
  const id = String(rec.id || rec.reqId || rec.traceId || rec.request_id || `req_${tms}_${Math.abs(hashStr(startedAt + "|" + inputTokens + "|" + (rec.model || rec.requestedModel || rec.requested_model || rec.model_id || "")))}`);
  const out = {
    ...stripSecrets(rec),
    id,
    startedAt,
    _t: tms,
    status,
    httpStatus,
    isError,
    ...(isRunning ? { isRunning: true } : {}),
    protocol: String(rec.protocol || (String(rec.endpoint || rec.ep || "").includes("messages") ? "anthropic" : "openai")),
    stream: !!(rec.stream ?? rec.isStream ?? false),
    requestedModel: String(rec.requestedModel || rec.requested_model || rec.model || rec.req || rec.model_id || ""),
    resolvedModel: rec.resolvedModel || rec.upstreamModel || rec.upstream_model || rec.resolved_model || null,
    ttftMs: numOrNull(rec.ttftMs ?? rec.ttfbMs ?? rec.ttfb ?? rec.first_response_ms),
    durationMs: numOrNull(rec.durationMs ?? rec.latencyMs ?? rec.totalMs ?? rec.latency_ms ?? rec.ms),
    toolCount: numOrNull(rec.toolCount ?? rec.tool_count ?? rec.emittedToolCallsCount),
    emittedToolCallsCount: num(rec.emittedToolCallsCount, 0),
    hasThinking: !!(rec.hasThinking || rec.thinking || (rec.reasoningTokens ?? 0)),
    upstreamSentChars: num(rec.upstreamSentChars ?? rec.inputChars ?? rec.input_text_characters, 0),
    transcriptTotalChars: num(rec.transcriptTotalChars ?? rec.transcript_chars, 0),
    outputChars: num(rec.outputChars, 0),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens: numOrNull(rec.cacheWriteTokens ?? rec.cache_write_tokens ?? rec.cache_write),
    reasoningTokens: numOrNull(rec.reasoningTokens ?? rec.reasoningTokens ?? rec.reasoning_tokens ?? rec.reasoning),
    credit: num(rec.credit, 0),
    errorMessage: String(rec.errorMessage || (typeof rec.error === "string" ? rec.error : rec.error?.message) || rec.err || ""),
    client: String(rec.client || rec.clientName || rec.agent || rec.userAgent || ""),
    clientIp: rec.clientIp ? maskIp(rec.clientIp) : "",
    clientKeyName: String(rec.clientKeyName || rec.keyName || rec.api_key_label || ""),
    clientKeyId: rec.clientKeyId || rec.keyId || rec.key_id ? String(rec.clientKeyId || rec.keyId || rec.key_id) : "",
    accountLabel: String(rec.accountLabel || rec.account || rec.accountName || rec.email || rec.provider || ""),
    slotId: String(rec.slotId || rec.accountUid || rec.accountId || rec.account_id || ""),
    maskedKey: String(rec.maskedKey || ""),
    accountGroup: rec.accountGroup != null && rec.accountGroup !== "" ? String(rec.accountGroup) : null,
    imageCount: numOrNull(rec.imageCount),
    toolNames: Array.isArray(rec.toolNames) ? rec.toolNames.map(String) : null,
    messageCount: num(rec.messageCount, Array.isArray(rec.messages) ? rec.messages.length : 0),
    fingerprint: rec.fingerprint && typeof rec.fingerprint === "object" && !Array.isArray(rec.fingerprint) ? rec.fingerprint : {},
    attempts: Array.isArray(rec.attempts) ? rec.attempts : null,
    toolBridge: typeof rec.toolBridge === "string" ? rec.toolBridge : null,
    agentMode: typeof rec.agentMode === "string" ? rec.agentMode : null,
    execMode: rec.execMode ? String(rec.execMode) : null,
    usedProxy: typeof rec.usedProxy === "boolean" ? rec.usedProxy : null,
    thinkingEffort: rec.thinkingEffort || rec.reasoning_effort ? String(rec.thinkingEffort || rec.reasoning_effort) : null,
  };
  // 契约中非可空的可选字段在值为 null 时必须省略而不是发 null
  for (const k of Object.keys(out)) if (out[k] === null && !NULLABLE_ALLOWED.has(k)) delete out[k];
  return out;
}

export function publicLog(log = {}) {
  const { _t, ...rest } = log;
  return stripSecrets(rest);
}

function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h | 0;
}
