// 客户端契约（1:1 移植自 目标网关项目 gw/internal/drift + clientver，并新增实际请求结构监控）：
// 1) 官方客户端 app.asar 头构造代码语义指纹、头字段集合、上游地址、UA 模板比对；
// 2) 真实请求的头名集合 + 请求体结构指纹变体监控（不存任何提示词正文/密钥）；
// 3) 基线备份与显式确认更新（confirm:true）、漂移事件记录、可选拦截（blockOnDrift）。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { num, numOrNull } from "./util.mjs";
import { httpJson } from "./http-proxy.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PLATFORM = "workbuddy-win32-x64-user";
const STATE_TTL_SECONDS = 3600; // 1h，与 Go drift.StateTTL 一致
const REMOTE_TTL_SECONDS = 6 * 3600; // 6h，与 Go drift.RemoteTTL 一致
const REMOTE_ENDPOINTS = String(process.env.WB_CLIENT_UPDATE_ENDPOINTS || "").split(",").map((s) => s.trim()).filter(Boolean);

const CONTRACT_FILE = "main/server.js";
const ANCHORS = [
  ["buildVlmGatewayHeaders", "function buildVlmGatewayHeaders("],
  ["applyGatewayHeaders", "function applyGatewayHeaders("],
  ["applyTraceHeaders", "function applyTraceHeaders("],
];
const DEFAULT_KNOWN_EXTRA = ["x-machine-id", "x-device-id", "x-session-id", "x-wb-uid", "authorization", "accept-language"];
const DEFAULT_KNOWN_MISSING = ["acp-connection-id"];
const FALLBACK_VERSION = "5.13.2";
const FALLBACK_CLI = "2.185.0";
const MAX_ASAR_HEADER = 64 << 20;
const MAX_ASAR_ENTRY = 256 << 20;
const BASELINE_NOTE = "人工确认过的客户端契约基线。客户端升级或请求结构变化后，先在「设置 → 客户端契约」核对差异，确认无误再更新基线。";

const HOP_HEADERS = new Set(["connection", "keep-alive", "content-length", "transfer-encoding", "upgrade", "host", "proxy-connection", "te", "trailer"]);

// ---------- 与源 Go pyDumps 完全一致的序列化（对象键排序、字符串双引号转义、分隔符 ", " / ": "） ----------
function pyStr(s) {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\b") out += "\\b";
    else if (ch === "\f") out += "\\f";
    else if (c < 0x20) out += "\\u" + c.toString(16).padStart(4, "0");
    else out += ch;
  }
  return out + '"';
}

export function pyDumps(v) {
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return Number.isFinite(v) ? JSON.stringify(v) : "0";
  if (typeof v === "string") return pyStr(v);
  if (Array.isArray(v)) return "[" + v.map((x) => pyDumps(x)).join(", ") + "]";
  if (typeof v === "object") {
    const keys = Object.keys(v).sort();
    return "{" + keys.map((k) => pyStr(k) + ": " + pyDumps(v[k])).join(", ") + "}";
  }
  return pyDumps(String(v));
}

function semanticSha(v) {
  return "sha256:" + crypto.createHash("sha256").update(pyDumps(v), "utf8").digest("hex").slice(0, 32);
}
function rawSha(s) {
  const n = s.replace(/\s+/g, " ").trim();
  return "sha256:" + crypto.createHash("sha256").update(n, "utf8").digest("hex").slice(0, 32);
}

// ---------- ASAR 读取（对齐 Go ReadAsarFile 边界校验） ----------
export function readAsarFile(asarPath, inner = CONTRACT_FILE) {
  const fd = fs.openSync(asarPath, "r");
  try {
    const fsize = fs.fstatSync(fd).size;
    if (fsize < 16) throw new Error("不是 asar 文件（头太短）");
    const head = Buffer.alloc(16);
    fs.readSync(fd, head, 0, 16, 0);
    const jl = head.readUInt32LE(12);
    if (jl <= 0 || jl > MAX_ASAR_HEADER || jl > fsize - 16) throw new Error(`asar 头长度非法（${jl}，文件 ${fsize} 字节）`);
    const base = 16 + ((jl + 3) & ~3);
    const raw = Buffer.alloc(jl);
    fs.readSync(fd, raw, 0, jl, 16);
    const tree = JSON.parse(raw.toString("utf8"));
    let node = tree;
    for (const part of String(inner).replace(/^\/+/, "").split("/")) {
      if (!node || !node.files || !node.files[part]) throw new Error(`asar 内未找到 ${inner}`);
      node = node.files[part];
    }
    if (!node || node.files) throw new Error(`asar 内未找到 ${inner}`);
    if (node.offset === undefined || node.offset === null) return Buffer.alloc(0);
    const off = Number(node.offset);
    const size = Number(node.size);
    if (!Number.isSafeInteger(off) || !Number.isSafeInteger(size) || off < 0 || size < 0 || size > MAX_ASAR_ENTRY) {
      throw new Error(`asar 条目 ${inner} 的 offset/size 非法`);
    }
    if (off > fsize - base || size > fsize - base - off) throw new Error(`asar 条目 ${inner} 超出文件范围`);
    const buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, base + off);
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

// ---------- 片段抓取与语义解析（逐条对应 snapshot.go 正则与配对逻辑） ----------
function grabPaired(r, i, j, open, cl, maxLen) {
  let depth = 0;
  const end = Math.min(r.length, j + maxLen);
  for (let k = j; k < end; k++) {
    if (r[k] === open) depth++;
    else if (r[k] === cl) {
      depth--;
      if (depth === 0) return r.slice(i, k + 1).join("");
    }
  }
  return r.slice(i, end).join("");
}

function runeIndexOf(src, r, byteOrStrIndexAnchor) {
  const pos = src.indexOf(byteOrStrIndexAnchor);
  if (pos < 0) return -1;
  return Array.from(src.slice(0, pos)).length;
}

function grabBraced(src, r, anchor, maxLen) {
  const i = runeIndexOf(src, r, anchor);
  if (i < 0) return "";
  const open = anchor.endsWith("(") ? "{" : "[";
  const cl = open === "{" ? "}" : "]";
  const j = r.indexOf(open, i);
  if (j < 0) return "";
  return grabPaired(r, i, j, open, cl, maxLen);
}

const FOR_OF_RE = /for\s*\(\s*(?:let|const|var)\s*\[[^\]]+\]\s*of\s+([A-Za-z_$][\w$]*)\s*\)/;
const TABLE_PAIR_RE = /\[\s*\x60([^\x60]+)\x60\s*,\s*\x60([^\x60]*)\x60\s*\]/g;
const SET_PAIR_RE = /\.set\(\s*\x60([^\x60]+)\x60\s*,\s*\x60([^\x60]*)\x60\s*\)/g;
const TRACE_TPL_RE = /\.set\(\s*\x60(traceparent|b3)\x60\s*,\s*\x60([^\x60]*)\x60\s*\)/g;
const TPL_VAR_RE = /\$\{[^}]+\}/g;
const ASSIGN_RE = /\[\s*\x60([^\x60]+)\x60\s*\]\s*=/g;
const ASSIGN_VAL_RE = /\[\s*\x60([^\x60]+)\x60\s*\]\s*=\s*\x60([^\x60]*)\x60/g;
const SET_NAME_RE = /\.set\(\s*\x60([^\x60]+)\x60/g;
const BR_NAME_RE = /\[\s*\x60([A-Za-z][A-Za-z0-9-]{2,})\x60\s*\]/g;
const UPSTREAM_RE = /\x60(https?:\/\/[^\x60]+\/v2\/chat\/completions)\x60/g;

function sortPairs(p) {
  return p.sort((a, b) => (a[0] !== b[0] ? (a[0] < b[0] ? -1 : 1) : (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)));
}
function pairsAny(p) { return p.map((x) => [x[0], x[1]]); }

function headerNamesFrom(text) {
  const set = new Set();
  for (const m of text.matchAll(SET_NAME_RE)) set.add(m[1].trim().toLowerCase());
  for (const m of text.matchAll(BR_NAME_RE)) {
    const c = m[1].trim();
    const lc = c.toLowerCase();
    if (c.includes("-") || lc === "b3" || lc === "traceparent") set.add(lc);
  }
  return [...set].filter((n) => n && !n.startsWith("x-cos-")).sort();
}

function setPairsFrom(body) {
  const out = [];
  for (const m of body.matchAll(SET_PAIR_RE)) out.push([m[1], m[2]]);
  return sortPairs(out);
}

function extractDefaults(src, r, gateway) {
  const m = gateway.match(FOR_OF_RE);
  if (!m) return [];
  const re = new RegExp(m[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*=\\s*\\[", "g");
  let match;
  let startRune = -1;
  while ((match = re.exec(src))) {
    const prevChar = match.index > 0 ? src[match.index - 1] : "";
    if (prevChar && /[\w$]/.test(prevChar)) continue;
    const bIdx = src.indexOf("[", match.index);
    if (bIdx >= 0) startRune = Array.from(src.slice(0, bIdx)).length;
    break;
  }
  if (startRune < 0) return [];
  const blob = grabPaired(r, startRune, startRune, "[", "]", 4000);
  const out = [];
  for (const pm of blob.matchAll(TABLE_PAIR_RE)) out.push([pm[1], pm[2]]);
  return sortPairs(out);
}

export function snapshotFromSource(src, { version = "", asarPath = "", asarMtime = 0 } = {}) {
  const r = Array.from(src);
  const snippets = {};
  const order = [];
  for (const [name, anchor] of ANCHORS) {
    const b = grabBraced(src, r, anchor, 4000);
    if (b) { snippets[name] = b; order.push(name); }
  }
  const defaults = extractDefaults(src, r, snippets.applyGatewayHeaders || "");

  const sem = {};
  const gwBody = snippets.applyGatewayHeaders || "";
  if (gwBody) sem.applyGatewayHeaders = { set_headers: headerNamesFrom(gwBody), fixed_values: pairsAny(setPairsFrom(gwBody)), calls_trace: gwBody.includes("applyTraceHeaders(") };
  const trBody = snippets.applyTraceHeaders || "";
  if (trBody) {
    const tpl = {};
    for (const m of trBody.matchAll(TRACE_TPL_RE)) tpl[m[1]] = m[2].replace(TPL_VAR_RE, "${x}");
    const fixed = setPairsFrom(trBody).filter((p) => p[0] !== "traceparent" && p[0] !== "b3");
    sem.applyTraceHeaders = { set_headers: headerNamesFrom(trBody), templates: tpl, fixed_values: pairsAny(fixed) };
  }
  const vlmBody = snippets.buildVlmGatewayHeaders || "";
  if (vlmBody) {
    const assigns = new Set();
    for (const m of vlmBody.matchAll(ASSIGN_RE)) assigns.add(m[1]);
    const fixedSet = new Set();
    for (const m of vlmBody.matchAll(ASSIGN_VAL_RE)) fixedSet.add(JSON.stringify([m[1], m[2]]));
    const fixed = [...fixedSet].map((s) => JSON.parse(s));
    sortPairs(fixed);
    sem.buildVlmGatewayHeaders = { assign_headers: [...assigns].sort(), fixed_values: pairsAny(fixed), ua_workbuddy: vlmBody.includes("WorkBuddy/${"), ua_cli: vlmBody.includes("CLI/${") };
  }
  if (defaults.length) sem.header_defaults = pairsAny(defaults);

  const semH = {};
  for (const [k, v] of Object.entries(sem)) semH[k] = semanticSha(v);
  const rawH = {};
  for (const [k, v] of Object.entries(snippets)) rawH[k] = rawSha(v);

  let upstream = "";
  let c;
  const upList = [];
  while ((c = UPSTREAM_RE.exec(src))) upList.push(c[1]);
  for (const u of upList) upstream = u;

  const parts = order.map((n) => snippets[n]);
  const joined = parts.join(" ") + " " + pyDumps(pairsAny(defaults));
  const uaT = joined.includes("WorkBuddy/${n}") ? "WorkBuddy/${n}" : "";
  return {
    version, snippets: semH, raw_snippets: rawH, semantics: sem,
    // 与 Go Snap.Map() 同口径：snippet_names 取 Snippets（语义哈希表 semH）的键，包含 header_defaults
    snippet_names: Object.keys(semH).sort(), headers: headerNamesFrom(joined),
    upstream, ua_template: uaT, asar: asarPath, asar_mtime: asarMtime,
  };
}

export function snapshotClientContract(asarPath, version = "") {
  const st = fs.statSync(asarPath);
  const buf = readAsarFile(asarPath, CONTRACT_FILE);
  return snapshotFromSource(buf.toString("utf8"), { version, asarPath, asarMtime: Math.floor(st.mtimeMs / 1000) });
}

// ---------- clientver 移植：安装目录/版本探测（注册表 + 多根 + versions 降序 + manifest appVersion） ----------
function verTuple(v) {
  const m = String(v || "").match(/\d+(?:\.\d+){1,3}/);
  if (!m) return [0];
  return m[0].split(".").map((x) => Number(x) || 0);
}
function cmpVer(a, b) {
  const ta = verTuple(a), tb = verTuple(b);
  for (let i = 0; i < Math.max(ta.length, tb.length); i++) {
    const d = (ta[i] || 0) - (tb[i] || 0);
    if (d) return d;
  }
  return 0;
}
function readJsonSafe(p) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; }
}

function registryRoots() {
  const roots = [];
  const keys = [
    "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  ];
  for (const k of keys) {
    try {
      const buf = execFileSync("reg", ["query", k, "/s"], { timeout: 3500, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
      let out;
      try { out = new TextDecoder("gbk").decode(buf); } catch { out = buf.toString("utf8"); }
      let block = [];
      for (const line of out.split(/\r?\n/)) {
        if (/^\S/.test(line) && line.includes("\\")) {
          block = [];
          block.push(line);
        } else block.push(line);
        const chunk = block.join("\n");
        if (/DisplayName.*WorkBuddy/i.test(chunk) && !/DisplayName.*WorkBuddy AI/i.test(chunk)) {
          const il = block.find((l) => /^\s*InstallLocation\s+REG_SZ\s+(.+)$/i.test(l));
          const di = block.find((l) => /^\s*DisplayIcon\s+REG_SZ\s+(.+)$/i.test(l));
          for (const m of [il, di]) {
            if (m) {
              const p = m[1].trim().replace(/^"|"$/g, "").replace(/\\[^\\]*\.exe$/i, "");
              if (p) roots.push(p);
            }
          }
        }
      }
    } catch { /* ignore reg failure */ }
  }
  return roots;
}

function scanResourceDirs(root) {
  const out = [];
  const pushRes = (resDir, verHint, installRoot) => {
    try {
      const asar = path.join(resDir, "app.asar");
      if (!fs.existsSync(asar)) return;
      const man = readJsonSafe(path.join(resDir, "install-manifest.json"));
      const pkg = readJsonSafe(path.join(resDir, "package.json"));
      const version = String(man?.appVersion || pkg?.version || verHint || "");
      let cliVersion = "";
      try {
        const cp = readJsonSafe(path.join(resDir, "app.asar.unpacked", "cli", "package.json"));
        if (cp?.version) cliVersion = String(cp.version);
      } catch { /* ignore */ }
      out.push({ version, asarPath: asar, manifestPath: path.join(resDir, "install-manifest.json"), installDir: installRoot || path.dirname(resDir), cliVersion, source: "filesystem" });
    } catch { /* ignore */ }
  };
  try {
    const vdir = path.join(root, "versions");
    if (fs.existsSync(vdir)) {
      const vers = fs.readdirSync(vdir).filter((d) => /^\d+(\.\d+)+/.test(d)).sort((a, b) => -cmpVer(a, b));
      for (const v of vers) pushRes(path.join(vdir, v, "resources"), v, root);
    }
  } catch { /* ignore */ }
  pushRes(path.join(root, "resources"), "", root);
  // 直接传版本目录的情况：root 本身就是 versions\<ver>
  if (/versions[\\/][^\\/]+[\\/]?$/.test(root)) pushRes(path.join(root, "resources"), "", path.dirname(path.dirname(root)));
  return out;
}

export function detectClientInstall(opts = {}) {
  if (opts.asarOverride && fs.existsSync(opts.asarOverride)) {
    const asarPath = path.resolve(opts.asarOverride);
    return { asarPath, version: opts.version || path.basename(path.dirname(path.dirname(asarPath))) || FALLBACK_VERSION, cliVersion: "", installDir: path.dirname(path.dirname(asarPath)), source: "override" };
  }
  if (process.env.WORKBUDDY_ASAR && fs.existsSync(process.env.WORKBUDDY_ASAR)) {
    const asarPath = process.env.WORKBUDDY_ASAR;
    return { asarPath, version: opts.version || "", cliVersion: "", installDir: path.dirname(path.dirname(asarPath)), source: "env:WORKBUDDY_ASAR" };
  }
  const local = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || process.env.HOME || "", "AppData", "Local");
  const programs = path.join(local, "Programs");
  const base = [
    "C:\\Program Files\\WorkBuddy", "C:\\Program Files\\WorkBuddyAI",
    path.join(programs, "WorkBuddy"), path.join(programs, "WorkBuddyAI"),
    "C:\\AI Agent\\WorkBuddy", "C:\\AI Agent\\WorkBuddyAI",
  ];
  try {
    for (const e of fs.readdirSync(programs)) if (/^workbuddy/i.test(e)) base.push(path.join(programs, e));
  } catch { /* ignore */ }
  try {
    for (const e of fs.readdirSync("C:\\AI Agent")) if (/workbuddy/i.test(e)) base.push(path.join("C:\\AI Agent", e));
  } catch { /* ignore */ }
  base.push(...registryRoots());
  for (const r of opts.extraRoots || []) base.push(r);

  const expanded = [];
  const seen = new Set();
  for (const r of base) {
    for (const x of [r, path.join(r, "app")]) {
      const k = path.resolve(x).toLowerCase();
      if (!seen.has(k)) { seen.add(k); expanded.push(path.resolve(x)); }
    }
  }
  const candidates = [];
  for (const r of expanded) candidates.push(...scanResourceDirs(r));

  // 优先选非国际版（路径不含 WorkBuddyAI / WorkBuddy AI）的最高版本；若只有国际版则如实返回并标记 flavor
  candidates.sort((a, b) => -cmpVer(a.version, b.version));
  if (!candidates.length) return { found: false, asarPath: "", version: "", fallbackVersion: FALLBACK_VERSION, fallbackCliVersion: FALLBACK_CLI };
  const cn = candidates.filter((c) => !/workbuddy\s*ai/i.test(c.asarPath));
  const chosen = (cn.length ? cn : candidates)[0];
  return {
    found: true, asarPath: chosen.asarPath, version: chosen.version || FALLBACK_VERSION, cliVersion: chosen.cliVersion || FALLBACK_CLI,
    installDir: chosen.installDir, source: chosen.source, flavor: cn.length ? "workbuddy-cn" : "workbuddy-ai",
    allVersions: [...new Set(candidates.map((c) => c.version).filter(Boolean))].slice(0, 8),
  };
}

// ---------- 头契约比对（逐条对应 Go check.go Check） ----------
function setOf(arr, def) {
  const s = new Set();
  if (Array.isArray(arr)) for (const x of arr) if (typeof x === "string" && x) s.add(x.toLowerCase());
  if (!s.size) for (const x of def) s.add(x.toLowerCase());
  return s;
}
function strMap(v) {
  const out = {};
  if (v && typeof v === "object" && !Array.isArray(v)) for (const [k, x] of Object.entries(v)) if (typeof x === "string") out[k] = x;
  return out;
}
function semanticDiff(oldObj, newObj) {
  const keys = [...new Set([...Object.keys(oldObj || {}), ...Object.keys(newObj || {})])].sort();
  const changed = keys.filter((k) => pyDumps(oldObj?.[k]) !== pyDumps(newObj?.[k]));
  return changed.slice(0, 6).join("、") + (changed.length > 6 ? ` 等 ${changed.length} 项` : "");
}
function mkItem(key, level, title, detail, action) { return { key, level, title, detail, action }; }

function compareHeaderBaseline(base, snap, ourHeadersArr, install) {
  const items = [];
  const ourHeaders = new Set((ourHeadersArr || []).map((s) => s.toLowerCase()));
  if (!snap) {
    return {
      level: "not_configured", ok: true, items: [mkItem("client_not_detected", "info", "未定位官方客户端 app.asar", "请求结构监控已开启；如需监控官方客户端包指纹，可在 project-adapter.json 配置 clientContract.asarPath 或 extraRoots。", "不影响请求契约监控。")],
      snapshot: null, headline: "请求契约监控已开启（未定位官方客户端包）",
    };
  }
  if (!Object.keys(base || {}).length || !base.version) {
    items.push(mkItem("no_baseline", "warn", "还没有客户端契约基线", "未找到基线文件中的客户端指纹记录。", "核对当前客户端后点「更新契约基线」建立基线。"));
    return { level: "warn", ok: false, items, snapshot: snap, headline: "还没有客户端契约基线" };
  }
  if (base.version && snap.version && base.version !== snap.version) {
    items.push(mkItem("version", "warn", `客户端已升级：${base.version} → ${snap.version}`, "出站 UA / X-IDE-Version 可能已随版本变化，请复核头构造语义是否一致。", "① 查看下方语义/头字段差异；② 确认代码适配后点「更新契约基线」。"));
  }
  const baseSnips = strMap(base.snippets), baseRaw = strMap(base.raw_snippets);
  const names = new Set([...Object.keys(baseSnips), ...Object.keys(snap.snippets)]);
  const baseSem = base.semantics || {};
  for (const name of [...names].sort()) {
    const b = baseSnips[name] || "", s = snap.snippets[name] || "";
    if (!b) items.push(mkItem("snippet_new_" + name, "warn", "新增代码片段：" + name, "官方客户端里出现了基线中没有的头构造代码。", "人工核对它设了哪些头，判断网关是否需要跟随。"));
    else if (!s) items.push(mkItem("snippet_gone_" + name, "error", "代码片段消失：" + name, "官方客户端里找不到这段头构造代码（可能改名或重构）。", "重新定位官方头构造函数并适配网关出站头。"));
    else if (b !== s) {
      const diff = semanticDiff(baseSem[name] || {}, snap.semantics[name] || {});
      items.push(mkItem("snippet_changed_" + name, "error", "头构造语义变了：" + name, `基线 ${b} → 现在 ${s}` + (diff ? `（变化字段：${diff}）` : ""), "逐行对比新旧实现，确认新增/删除的出站头，再适配代码或更新基线。"));
    } else if (baseRaw[name] && snap.raw_snippets[name] && baseRaw[name] !== snap.raw_snippets[name]) {
      items.push(mkItem("snippet_repacked_" + name, "info", "仅打包/变量名变化：" + name, "代码写法变了，但头集合与固定值完全一致，契约未变。", "无需处理；下次更新基线会同步刷新原始哈希。"));
    }
  }
  const official = new Set(snap.headers.map((h) => h.toLowerCase()));
  const knownMissing = setOf(base.known_missing, DEFAULT_KNOWN_MISSING);
  const missingHard = [...official].filter((h) => !ourHeaders.has(h) && !knownMissing.has(h)).sort();
  const missingKnown = [...official].filter((h) => !ourHeaders.has(h) && knownMissing.has(h)).sort();
  if (missingHard.length) items.push(mkItem("missing_headers", "error", `缺 ${missingHard.length} 个官方头`, "官方会发但网关不发：" + missingHard.join(", "), "补齐出站头后复检；若已确认无需发送，登记 known_missing。"));
  if (missingKnown.length) items.push(mkItem("missing_headers_known", "info", `已知差异：${missingKnown.length} 个官方头我们不带`, missingKnown.join(", ") + "（历史定案，非缺陷）", "无需处理。"));
  const knownExtra = setOf(base.known_extra, DEFAULT_KNOWN_EXTRA);
  const extra = [...ourHeaders].filter((h) => !official.has(h) && !knownExtra.has(h)).sort();
  if (extra.length) items.push(mkItem("extra_headers", "warn", `多发 ${extra.length} 个官方没有的头`, "官方 chat 请求不带：" + extra.join(", "), "确认是否有意为之：有意登记 known_extra，无意从头构造删除。"));
  if (base.upstream && snap.upstream && base.upstream !== snap.upstream) {
    items.push(mkItem("upstream", "error", "默认上游地址变了", `${base.upstream} → ${snap.upstream}`, "更新网关上游地址常量，避免打到旧地址。"));
  }
  if (base.ua_template && !snap.ua_template) {
    items.push(mkItem("ua_template", "error", "UA 拼装方式变了", "官方客户端里不再有 WorkBuddy/${n} 形态的 UA 拼装。", "重新核对 UA 构造并适配网关。"));
  }
  let level = "ok";
  for (const it of items) { if (it.level === "error") { level = "error"; break; } if (it.level === "warn") level = "warn"; }
  const hard = items.filter((it) => it.level === "error" || it.level === "warn");
  const headline = level === "ok" ? "客户端契约与基线一致" : makeHeadline(level, hard);
  return { level, ok: level === "ok", items, snapshot: snap, headline };
}

function makeHeadline(level, hard) {
  if (level === "ok") return "客户端契约与基线一致";
  const errs = hard.filter((x) => x.level === "error").map((x) => x.title);
  const warns = hard.filter((x) => x.level === "warn").map((x) => x.title);
  if (errs.length) return "需要处理：" + errs.slice(0, 2).join("；") + (errs.length > 2 ? ` 等 ${errs.length} 项` : "");
  return "留意：" + warns.slice(0, 2).join("；") + (warns.length > 2 ? ` 等 ${warns.length} 项` : "");
}

// ---------- 请求结构指纹（只取键名/头名/角色与类型，不取正文内容、不取密钥值） ----------
const LLM_PATH_RE = /(?:\/v1\/(?:chat\/completions|messages|responses|completions)|\/chat\/completions|\/v1beta\/models\/[^/]+)/i;

export function isLlmRequest(method, p) {
  return String(method || "").toUpperCase() === "POST" && LLM_PATH_RE.test(String(p || "").split("?")[0]);
}

export function fingerprintRequest({ path: reqPath = "", headers = {}, body = null }) {
  const hNames = Object.keys(headers || {}).map((k) => k.toLowerCase()).filter((k) => !HOP_HEADERS.has(k)).sort();
  let b = body;
  if (typeof body === "string") { try { b = JSON.parse(body); } catch { b = null; } }
  if (!b || typeof b !== "object" || Array.isArray(b)) {
    const nonJsonFp = "sha256:" + crypto.createHash("sha256").update(JSON.stringify({ headers: hNames, nonJson: true })).digest("hex").slice(0, 32);
    return { key: String(reqPath).split("?")[0], fingerprint: nonJsonFp, headers: hNames, bodyKeys: [], messageItemKeys: [], roles: [], toolsKeys: [], paramTypes: {} };
  }
  const bodyKeys = Object.keys(b).sort();
  const paramTypes = {};
  for (const k of bodyKeys) {
    const v = b[k];
    paramTypes[k] = v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
  }
  const msgs = Array.isArray(b.messages) ? b.messages : (Array.isArray(b.input) ? b.input : []);
  const miSet = new Set(), roleSet = new Set();
  for (const m of msgs.slice(0, 20)) {
    if (m && typeof m === "object") {
      Object.keys(m).forEach((k) => miSet.add(k));
      if (typeof m.role === "string") roleSet.add(m.role);
    }
  }
  const tools = Array.isArray(b.tools) ? b.tools : [];
  const tkSet = new Set();
  for (const t of tools.slice(0, 10)) {
    if (t && typeof t === "object") {
      Object.keys(t).forEach((k) => tkSet.add(k));
      if (t.function && typeof t.function === "object") Object.keys(t.function).forEach((k) => tkSet.add("fn." + k));
    }
  }
  const shape = {
    headers: hNames, bodyKeys, paramTypes,
    messageItemKeys: [...miSet].sort(), roles: [...roleSet].sort(), toolsKeys: [...tkSet].sort(),
  };
  const fp = "sha256:" + crypto.createHash("sha256").update(JSON.stringify(shape)).digest("hex").slice(0, 32);
  return { key: String(reqPath).split("?")[0], fingerprint: fp, ...shape };
}

function diffVariant(baseV, newV) {
  const setDiff = (a, b) => ({ added: b.filter((x) => !a.includes(x)), removed: a.filter((x) => !b.includes(x)) });
  const bh = setDiff(baseV.headers || [], newV.headers || []);
  const bb = setDiff(baseV.bodyKeys || [], newV.bodyKeys || []);
  const bm = setDiff(baseV.messageItemKeys || [], newV.messageItemKeys || []);
  const bt = setDiff(baseV.toolsKeys || [], newV.toolsKeys || []);
  const parts = [];
  if (bh.added.length) parts.push(`+头 ${bh.added.join(",")}`);
  if (bh.removed.length) parts.push(`-头 ${bh.removed.join(",")}`);
  if (bb.added.length) parts.push(`+字段 ${bb.added.join(",")}`);
  if (bb.removed.length) parts.push(`-字段 ${bb.removed.join(",")}`);
  if (bm.added.length || bm.removed.length) parts.push(`消息字段变化(+${bm.added.join("/")} -${bm.removed.join("/")})`);
  if (bt.added.length || bt.removed.length) parts.push(`工具字段变化(+${bt.added.join("/")} -${bt.removed.join("/")})`);
  return parts.join("；") || "参数类型组合变化";
}

function nowStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function stampCompact() {
  return nowStr().replace(/[- ]/g, "").replace(":", "").replace(":", "");
}

// ---------- 默认我们的出站头集合（与 quota.HeaderNames 对齐） ----------
export const DEFAULT_OUR_HEADERS = [
  "content-type", "accept", "x-requested-with", "authorization", "x-user-id", "x-domain", "x-product",
  "user-agent", "x-enterprise-id", "x-tenant-id", "x-codebuddy-request", "x-ide-type", "x-ide-name", "x-ide-version",
  "x-private-data", "accept-language", "x-agent-intent", "x-agent-purpose", "x-conversation-id",
  "x-conversation-request-id", "x-conversation-message-id", "traceparent", "b3", "x-b3-traceid", "x-b3-parentspanid",
  "x-b3-spanid", "x-b3-sampled", "x-trace-id", "x-machine-id", "x-device-id", "x-session-id", "x-request-id",
];

// ---------- 客户端契约管理器（每项目一个实例，线程/并发安全） ----------
export class ClientContractManager {
  constructor({ rootDir, dataDir, store, config = {}, getBlockSetting }) {
    this.rootDir = rootDir;
    this.dataDir = dataDir;
    this.store = store;
    this.config = config;
    this.getBlockSetting = getBlockSetting || (() => false);
    const cc = config.clientContract || {};
    this.ccCfg = cc;
    // 若根目录存在 client_baseline.json，沿用其基线路径；否则放数据目录内
    this.baselinePath = cc.baselinePath
      ? path.resolve(rootDir, cc.baselinePath)
      : (fs.existsSync(path.join(rootDir, "client_baseline.json"))
          ? path.join(rootDir, "client_baseline.json")
          : path.join(dataDir, "client_contract_baseline.json"));
    this.statePath = path.join(dataDir, "client-request-contract.json");
    this.state = store ? store.readJSON(path.basename(this.statePath), null) : readJsonSafe(this.statePath);
    if (!this.state || typeof this.state !== "object") this.state = { endpoints: {}, samplesTotal: 0, recentChanges: [], lastSampleAt: null };
    if (!Array.isArray(this.state.recentChanges)) this.state.recentChanges = [];
    this._snapshotCache = { key: "", snap: null };
    this._saveTimer = null;
    this._lastAlertSig = "";
  }

  _saveStateSoon() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      try {
        if (this.store) this.store.writeJSON(path.basename(this.statePath), this.state);
        else fs.writeFileSync(this.statePath, JSON.stringify(this.state, null, 2) + "\n");
      } catch { /* ignore */ }
    }, 400);
    this._saveTimer.unref?.();
  }

  flush() {
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    try {
      if (this.store) this.store.writeJSON(path.basename(this.statePath), this.state);
      else fs.writeFileSync(this.statePath, JSON.stringify(this.state, null, 2) + "\n");
    } catch { /* ignore */ }
  }

  _readBaseline() {
    try { return JSON.parse(fs.readFileSync(this.baselinePath, "utf8")); } catch { return {}; }
  }

  _currentSnapshot(force = false) {
    const install = detectClientInstall({ asarOverride: this.ccCfg.asarPath || "", extraRoots: this.ccCfg.extraRoots || [] });
    if (!install.found || !install.asarPath || !fs.existsSync(install.asarPath)) return { install, snap: null };
    const st = fs.statSync(install.asarPath);
    const key = `${install.asarPath}|${st.mtimeMs}|${st.size}|${install.version}`;
    if (!force && this._snapshotCache.key === key) return { install, snap: this._snapshotCache.snap };
    try {
      const snap = snapshotClientContract(install.asarPath, install.version || FALLBACK_VERSION);
      this._snapshotCache = { key, snap };
      return { install, snap };
    } catch (e) {
      return { install, snap: null, error: e.message || String(e) };
    }
  }

  // 观察一次客户端发来的 LLM 请求；返回指纹与是否为未知变体
  observeRequest({ method, path: reqPath, headers, body }) {
    if (!isLlmRequest(method, reqPath)) return null;
    const ep = String(reqPath).split("?")[0];
    const info = fingerprintRequest({ path: ep, headers, body });
    let epState = this.state.endpoints[ep];
    if (!epState) {
      epState = { samples: 0, variants: {} };
      this.state.endpoints[ep] = epState;
    }
    epState.samples += 1;
    this.state.samplesTotal = num(this.state.samplesTotal, 0) + 1;
    this.state.lastSampleAt = new Date().toISOString();
    const isNew = !epState.variants[info.fingerprint];
    if (!epState.variants[info.fingerprint]) {
      epState.variants[info.fingerprint] = { count: 0, firstSeenAt: nowStr(), lastSeenAt: nowStr(), headers: info.headers, bodyKeys: info.bodyKeys, messageItemKeys: info.messageItemKeys, roles: info.roles, toolsKeys: info.toolsKeys };
    }
    const v = epState.variants[info.fingerprint];
    v.count += 1;
    v.lastSeenAt = nowStr();
    // 已知变体缓存上限保护
    const vKeys = Object.keys(epState.variants);
    if (vKeys.length > 80) {
      vKeys.sort((a, b) => (epState.variants[a].lastSeenAt || "").localeCompare(epState.variants[b].lastSeenAt || ""));
      for (const k of vKeys.slice(0, vKeys.length - 80)) delete epState.variants[k];
    }
    const base = this._readBaseline();
    const known = base.request_contract?.endpoints?.[ep]?.variants || {};
    const isKnownByBaseline = Object.keys(known).length ? !!known[info.fingerprint] : true; // 未建基线时全部视为观察期，不刷未知告警
    this._lastFingerprint = info.fingerprint;
    this._saveStateSoon();
    return { ...info, endpoint: ep, isNewVariant: isNew, isKnownByBaseline };
  }

  checkRequestAllowed(reqInfo, { method, path: reqPath, headers, body } = {}) {
    const obs = this.observeRequest({ method, path: reqPath, headers, body });
    if (!obs) return { allowed: true, observed: false };
    const mode = this.getBlockSetting();
    if (!mode) return { allowed: true, observed: true, fingerprint: obs.fingerprint };
    const base = this._readBaseline();
    const known = base.request_contract?.endpoints?.[obs.endpoint]?.variants || {};
    const hasBaselineReq = Object.keys(known).length > 0;
    if (hasBaselineReq && !known[obs.fingerprint]) {
      this._pushEvent("block", `拦截未知请求结构 ${obs.endpoint}`, `指纹 ${obs.fingerprint.slice(0, 18)}… 不在基线已知变体中（共 ${this._blockedCount = (this._blockedCount || 0) + 1} 次拦截）`);
      return {
        allowed: false,
        status: 409,
        body: { error: { message: `客户端请求契约发生未知变化，已按客户端契约策略拦截（${obs.endpoint}）。请到「设置 → 客户端契约」核对差异并确认更新基线，或关闭漂移拦截。`, type: "client_contract_drift", endpoint: obs.endpoint, fingerprint: obs.fingerprint } },
      };
    }
    return { allowed: true, observed: true, fingerprint: obs.fingerprint };
  }

  _pushEvent(kind, title, detail) {
    const last = this.state.recentChanges[0];
    if (last && last.kind === kind && last.title === title && (Date.now() - Date.parse(last.at || 0)) < 60 * 60 * 1000) return;
    this.state.recentChanges.unshift({ id: "cc_" + crypto.randomBytes(4).toString("hex"), kind, title, detail, at: new Date().toISOString() });
    if (this.state.recentChanges.length > 50) this.state.recentChanges.length = 50;
    this._saveStateSoon();
  }

  getReport({ force = false } = {}) {
    const base = this._readBaseline();
    const { install, snap, error } = this._currentSnapshot(force);
    const ourHeaders = Array.isArray(this.ccCfg.ourHeaders) && this.ccCfg.ourHeaders.length ? this.ccCfg.ourHeaders : DEFAULT_OUR_HEADERS;
    const headerCmp = error
      ? { level: "warn", ok: false, items: [mkItem("asar_unreadable", "warn", "读取客户端包失败", error, "客户端可能正在更新，稍后点击「立即检测」复检。")], snapshot: null, headline: "读取客户端包失败：" + error }
      : compareHeaderBaseline(base, snap, ourHeaders, install);

    // 请求契约变体与基线比对
    const reqItems = [];
    const unknownVariants = [];
    const baseReqEps = base.request_contract?.endpoints || {};
    let observedEndpoints = Object.keys(this.state.endpoints).length;
    for (const [ep, epState] of Object.entries(this.state.endpoints)) {
      const baseVariants = baseReqEps[ep]?.variants || {};
      if (!Object.keys(baseVariants).length) continue; // 该端点尚未纳入基线，不误报
      const unknownHere = [];
      for (const [fp, v] of Object.entries(epState.variants || {})) {
        if (baseVariants[fp]) continue;
        // 与最接近的已知变体做字段差异对比（按 header+bodyKeys 重合度）
        let best = null, bestScore = -1;
        for (const bv of Object.values(baseVariants)) {
          const s = new Set([...(bv.headers || []), ...(bv.bodyKeys || [])]);
          let score = 0;
          for (const x of [...(v.headers || []), ...(v.bodyKeys || [])]) if (s.has(x)) score++;
          if (score > bestScore) { bestScore = score; best = bv; }
        }
        const diffText = best ? diffVariant(best, v) : "端点新增请求形态";
        unknownHere.push({ fingerprint: fp, count: v.count, lastSeenAt: v.lastSeenAt, firstSeenAt: v.firstSeenAt, diff: diffText, addedHeaders: (v.headers || []).filter((h) => !(best?.headers || []).includes(h)), removedHeaders: (best?.headers || []).filter((h) => !(v.headers || []).includes(h)), addedBodyKeys: (v.bodyKeys || []).filter((k) => !(best?.bodyKeys || []).includes(k)), removedBodyKeys: (best?.bodyKeys || []).filter((k) => !(v.bodyKeys || []).includes(k)) });
      }
      if (unknownHere.length) {
        unknownVariants.push(...unknownHere.map((u) => ({ endpoint: ep, ...u })));
        reqItems.push(mkItem(`req_shape_${ep}`, "warn", `${ep} 出现 ${unknownHere.length} 种未入基线的请求结构`, unknownHere.slice(0, 2).map((u) => u.diff).join("；"), "核对是否为官方客户端升级后的新请求形态；确认无误后点「更新契约基线」将其纳入基线。"));
      }
    }

    const allItems = [...(headerCmp.items || []), ...reqItems];
    let level = "ok";
    for (const it of allItems) { if (it.level === "error") { level = "error"; break; } if (it.level === "warn") level = "warn"; }
    const ok = level === "ok";
    const headline = level === "ok" ? (snap ? "客户端契约与请求契约均与基线一致" : "请求契约正常（未配置官方客户端包指纹检查）") : makeHeadline(level, allItems.filter((x) => x.level === "error" || x.level === "warn"));

    const drifted = !ok;
    const alertSig = JSON.stringify(allItems.filter((x) => x.level !== "info").map((x) => [x.key, x.detail]));
    if (drifted && alertSig !== this._lastAlertSig) {
      this._lastAlertSig = alertSig;
      this._pushEvent("drift", headline, allItems.filter((x) => x.level === "error" || x.level === "warn").map((x) => x.detail).join(" | ").slice(0, 600));
    } else if (!drifted) this._lastAlertSig = "";

    const knownVariantsCount = Object.values(baseReqEps).reduce((n, e) => n + Object.keys(e?.variants || {}).length, 0);
    return {
      ok,
      drifted,
      level,
      headline,
      summary: headline,
      checkedAt: new Date().toISOString(),
      enforceBlock: this.getBlockSetting() || false,
      client: {
        name: this.ccCfg.clientName || "WorkBuddy",
        detected: !!snap || !!install.found,
        version: install.version || (snap?.version) || "",
        baselineVersion: base.version || "",
        cliVersion: install.cliVersion || "",
        asarPath: install.asarPath || base.asar || "",
        asarExists: !!(install.asarPath && fs.existsSync(install.asarPath)),
        asarMtime: snap?.asar_mtime || null,
        installDir: install.installDir || "",
        installSource: install.source || "",
        flavor: install.flavor || "",
        upstream: snap?.upstream || "",
      },
      baseline: {
        exists: !!base.version || Object.keys(baseReqEps).length > 0,
        version: base.version || "",
        updatedAt: base.updated_at || "",
        upstream: base.upstream || "",
        headerCount: Array.isArray(base.headers) ? base.headers.length : 0,
        knownVariantsCount,
      },
      clientDrift: {
        level: headerCmp.level,
        items: headerCmp.items || [],
        snippetCount: snap ? Object.keys(snap.snippets || {}).length : 0,
        officialHeaderCount: snap?.headers?.length || 0,
        headers: snap?.headers || [],
        snippets: snap?.snippets || {},
      },
      requestContract: {
        samplesTotal: num(this.state.samplesTotal, 0),
        observedEndpoints,
        lastSampleAt: this.state.lastSampleAt || null,
        baselineEndpoints: Object.keys(baseReqEps).length,
        knownVariantsCount,
        unknownCount: unknownVariants.length,
        unknownVariants: unknownVariants.slice(0, 20),
      },
      items: allItems,
      recentChanges: (this.state.recentChanges || []).slice(0, 15),
    };
  }

  async rebaseline({ confirm = false } = {}) {
    if (confirm !== true) {
      return { status: 400, body: { ok: false, error: { message: "更新客户端契约基线必须显式确认（confirm: true）", type: "confirm_required" } } };
    }
    const base = this._readBaseline();
    const { install, snap, error } = this._currentSnapshot(true);
    if (error && !snap) return { status: 400, body: { ok: false, reason: "读取官方客户端包失败：" + error, error: { message: "读取官方客户端包失败：" + error, type: "asar_read_failed" } } };
    const now = nowStr();
    // 组装新基线：与 Go buildBaseline 同结构 + 追加 request_contract 已知变体
    const nb = {};
    if (snap) Object.assign(nb, snap);
    nb.known_extra = Array.isArray(base.known_extra) ? base.known_extra : DEFAULT_KNOWN_EXTRA;
    nb.known_missing = Array.isArray(base.known_missing) ? base.known_missing : DEFAULT_KNOWN_MISSING;
    nb.updated_at = now;
    nb.note = BASELINE_NOTE;
    // 请求契约基线：保留原已知变体 + 并入当前观察到的所有变体（显式确认即接受这些变体）
    const reqEps = {};
    for (const [ep, v] of Object.entries(base.request_contract?.endpoints || {})) reqEps[ep] = { variants: { ...(v?.variants || {}) } };
    for (const [ep, st] of Object.entries(this.state.endpoints)) {
      if (!reqEps[ep]) reqEps[ep] = { variants: {} };
      for (const [fp, v] of Object.entries(st.variants || {})) {
        if (!reqEps[ep].variants[fp]) {
          reqEps[ep].variants[fp] = { count: v.count, headers: v.headers, bodyKeys: v.bodyKeys, messageItemKeys: v.messageItemKeys, roles: v.roles, toolsKeys: v.toolsKeys, addedAt: now };
        }
      }
    }
    nb.request_contract = { endpoints: reqEps, acceptedAt: new Date().toISOString() };

    // 备份旧基线（与源 .bak-YYYYmmdd-HHMMSS 一致）
    let backup = "";
    if (fs.existsSync(this.baselinePath)) {
      backup = `${this.baselinePath}.bak-${stampCompact()}`;
      fs.copyFileSync(this.baselinePath, backup);
    }
    fs.mkdirSync(path.dirname(this.baselinePath), { recursive: true });
    const tmp = this.baselinePath + ".tmp-" + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(nb, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, this.baselinePath);

    this._pushEvent("baseline", `契约基线已更新（${base.version || "未设置"} → ${nb.version || "请求契约基线"}）`, `已备份旧基线到 ${path.basename(backup || "(首次建立)")}，当前观察的请求变体已纳入已知集合。`);
    this.flush();
    const report = this.getReport({ force: true });
    return { status: 200, body: { ...report, rebased: true, ok: true, drifted: report.drifted, old_version: base.version || "", new_version: nb.version || "", backup, reason: "" } };
  }
}

// =====================================================================================
// Go drift 包 1:1 同构移植：GET /api/client-drift、POST /api/client-drift/recheck、POST /api/client-drift/rebaseline
// 返回结构与 目标网关项目 gw/internal/drift 完全一致（badge_level/consistent/reasons/items/remote/snapshot/baseline）
// =====================================================================================

/** 四段安装版本（5.13.2.46730741，末段构建号）→ 三段展示版本 5.13.2；非纯数字后缀保持原样。 */
export function shortVersion(s) {
  const v = String(s == null ? "" : s).trim();
  const parts = v.split(".");
  if (parts.length > 3) {
    const allNum = parts.slice(3).every((p) => p !== "" && /^\d+$/.test(p));
    if (allNum) return parts.slice(0, 3).join(".");
  }
  return v;
}
function verKey(v) {
  return shortVersion(v).split(".").map((p) => { const m = String(p).trim().match(/^\d+/); return m ? Number(m[0]) : 0; });
}
export function newerVersion(a, b) {
  const ka = verKey(a), kb = verKey(b);
  for (let i = 0; i < ka.length && i < kb.length; i++) if (ka[i] !== kb[i]) return ka[i] > kb[i];
  return ka.length > kb.length;
}

/** 解析官网 /v2/update JSON；与 Go ParseRemoteFeed 同口径。 */
export function parseRemoteFeed(body, localVersion, platform, now = nowStr()) {
  const out = { ok: false, platform, local_version: localVersion || "", checked_at: now, has_newer: false };
  let m = body;
  if (typeof body === "string" || Buffer.isBuffer(body)) {
    try { m = JSON.parse(String(body)); } catch { out.error = "官网更新源返回的不是合法 JSON"; return out; }
  }
  if (!m || typeof m !== "object") { out.error = "官网更新源返回的不是合法 JSON"; return out; }
  let build = typeof m.productVersion === "string" ? m.productVersion.trim() : "";
  if (!build && typeof m.version === "string") build = m.version.trim();
  if (!build) { out.error = "官网更新源未返回版本号"; return out; }
  out.ok = true;
  out.latest_build = build;
  out.latest_version = shortVersion(build);
  if (typeof m.url === "string" && m.url) out.url = m.url;
  if (localVersion) out.has_newer = newerVersion(out.latest_version, localVersion);
  return out;
}

function envProxyUrl() {
  return String(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || process.env.all_proxy || "").trim();
}

async function fetchRemoteOnce(endpoint, platform, localVersion) {
  const url = endpoint + "?platform=" + encodeURIComponent(platform) + "&version=0.0.0";
  const headers = { Accept: "application/json", "User-Agent": "WorkBuddy-Gateway-DriftCheck" };
  let lastErr = "";
  // 先直连（Go remoteHTTPClients[0] Proxy: nil），失败再走环境代理
  const tries = [{ proxyUrl: "" }];
  const ep = envProxyUrl();
  if (ep) tries.push({ proxyUrl: ep });
  for (const t of tries) {
    const r = await httpJson(url, { timeoutMs: 6500, headers, proxyUrl: t.proxyUrl });
    if (r.status === 0) { lastErr = r.error || "连接失败"; continue; }
    if (r.status !== 200) { lastErr = "HTTP " + r.status; continue; }
    if (!r.data) { lastErr = "响应不是合法 JSON"; continue; }
    return { ok: true, info: parseRemoteFeed(r.data, localVersion, platform, nowStr()) };
  }
  return { ok: false, error: lastErr || "无可用请求通道" };
}

/** 官网最新客户端版本检查；全部失败返回 ok=false + error，不阻断本地契约结论。 */
export async function fetchRemoteLatest(platform, localVersion) {
  const pf = platform || DEFAULT_PLATFORM;
  const now = nowStr();
  let lastErr = "";
  for (const endpoint of REMOTE_ENDPOINTS) {
    const r = await fetchRemoteOnce(endpoint, pf, localVersion || "");
    if (r.ok) return r.info;
    lastErr = r.error;
  }
  return { ok: false, platform: pf, local_version: localVersion || "", checked_at: now, has_newer: false, error: "官网更新源请求失败：" + (lastErr || "无可用请求通道") };
}

/** 本地契约结论 + 官网版本检查 → 顶栏徽章/设置页共用状态字段（1:1 同构 Go finalizeAlert）。 */
export function finalizeAlert(res, remote) {
  const level = typeof res.level === "string" && res.level ? res.level : "warn";
  let reasons = [];
  for (const it of Array.isArray(res.items) ? res.items : []) {
    if (it && (it.level === "error" || it.level === "warn")) reasons.push(String(it.title || ""));
  }
  const hasNewer = !!(remote && remote.ok && remote.has_newer);
  if (hasNewer) {
    reasons.unshift(`官网已发布新版本 v${remote.latest_version}（本地 v${remote.local_version || ""}）`);
  }
  if (remote) res.remote = remote;
  const bad = level === "error" || level === "warn" || hasNewer;
  const remoteDown = !!(remote && !remote.ok);
  let badgeLevel = "ok", consistent = true;
  if (bad) { badgeLevel = "error"; consistent = false; }
  else if (remoteDown) { badgeLevel = "warn"; consistent = false; }
  if (reasons.length > 4) reasons = reasons.slice(0, 4);
  res.consistent = consistent;
  res.badge_level = badgeLevel;
  res.has_newer_client = hasNewer;
  res.reasons = reasons;
  res.badge_text = badgeLevel === "ok" ? "客户端契约一致" : (badgeLevel === "warn" ? "客户端契约待核对" : "客户端契约不一致");
  return res;
}

function driftHeadline(level, hard) {
  if (level === "ok") return "客户端契约与基线一致";
  const errs = hard.filter((x) => x.level === "error").map((x) => x.title);
  const warns = hard.filter((x) => x.level === "warn").map((x) => x.title);
  if (errs.length) return "需要处理：" + errs.slice(0, 2).join("；") + (errs.length > 2 ? ` 等 ${errs.length} 项` : "");
  return "留意：" + warns.slice(0, 2).join("；") + (warns.length > 2 ? ` 等 ${warns.length} 项` : "");
}

function driftResult(items, snap, base, now) {
  const hard = [];
  let level = "ok";
  for (const it of items) {
    if (it.level === "error") { hard.push(it); level = "error"; }
    else if (it.level === "warn") { hard.push(it); if (level === "ok") level = "warn"; }
  }
  return {
    ok: level === "ok", level, checked_at: now, items,
    snapshot: snap || null,
    baseline: { version: base.version != null ? String(base.version) : "", upstream: base.upstream != null ? String(base.upstream) : "", updated_at: base.updated_at != null ? String(base.updated_at) : "" },
    headline: driftHeadline(level, hard),
  };
}

function loadBaselineFile(p) {
  try {
    const raw = fs.readFileSync(p, "utf8");
    if (!raw.trim()) return {};
    const m = JSON.parse(raw);
    return m && typeof m === "object" && !Array.isArray(m) ? m : {};
  } catch { return {}; }
}

/** 本地客户端契约检查（1:1 同构 Go drift.Check）。 */
export function driftCheck(env) {
  const now = nowStr();
  const items = [];
  const base = loadBaselineFile(env.baselinePath);
  const effectiveBase = Object.keys(base).length ? base : (env.fallbackBaselinePath ? loadBaselineFile(env.fallbackBaselinePath) : {});
  const asarPath = String(env.asarPath || "");
  if (!asarPath || !fs.existsSync(asarPath)) {
    items.push(mkItem("asar_missing", "warn", "找不到官方客户端", "路径不存在：" + asarPath,
      "确认 WorkBuddy 是否已卸载/换了安装目录；也可设 WORKBUDDY_ASAR 指向 app.asar。"));
    return driftResult(items, null, effectiveBase, now);
  }
  let snap = null;
  try {
    snap = snapshotClientContract(asarPath, env.version || "");
  } catch (e) {
    items.push(mkItem("asar_unreadable", "warn", "读不了客户端包", e.message || String(e),
      "客户端可能正在更新（文件被占用）。稍后点「重新检测」；持续失败再人工核查。"));
    return driftResult(items, null, effectiveBase, now);
  }
  if (!Object.keys(effectiveBase).length) {
    items.push(mkItem("no_baseline", "warn", "还没有基线", "client_baseline.json 不存在，无法判断是否漂移。",
      "点页面上的「一键更新基线」按钮建立基线（会记录当前客户端契约）。"));
    return driftResult(items, snap, effectiveBase, now);
  }
  const bv = effectiveBase.version != null ? String(effectiveBase.version) : "";
  if (snap.version && bv && snap.version !== bv) {
    items.push(mkItem("version", "warn", `客户端已升级：${bv} → ${snap.version}`,
      "出站 UA / X-IDE-Version 会自动跟新版本，但兜底常量与契约需要复核。",
      "① 看下面几条是否有 error；② 确认无误后点「一键更新基线」把基线推到新版本；③ 若 client_version.FALLBACK_VERSION 落后，一并改掉。"));
  }
  const baseSnips = strMap(effectiveBase.snippets), baseRaw = strMap(effectiveBase.raw_snippets);
  const names = [...new Set([...Object.keys(baseSnips), ...Object.keys(snap.snippets || {})])].sort();
  const baseSem = effectiveBase.semantics && typeof effectiveBase.semantics === "object" ? effectiveBase.semantics : {};
  for (const name of names) {
    const b = baseSnips[name] || "", s = (snap.snippets || {})[name] || "";
    if (!b) {
      items.push(mkItem("snippet_new_" + name, "warn", "新增代码片段：" + name, "官方客户端里出现了基线中没有的头构造代码。", "人工读一遍它设了哪些头，判断是否需要跟着发。"));
    } else if (!s) {
      items.push(mkItem("snippet_gone_" + name, "error", "代码片段消失：" + name, "官方客户端里找不到这段头构造代码了（改名或重构）。", "重新逆向：tools/asar_extract.py grep <asar> 'GatewayHeaders'，找到新位置后同步本模块的 SNIPPET_ANCHORS。"));
    } else if (b !== s) {
      const om = baseSem[name] && typeof baseSem[name] === "object" ? baseSem[name] : {};
      const nm = snap.semantics && snap.semantics[name] && typeof snap.semantics[name] === "object" ? snap.semantics[name] : {};
      const diff = (Object.keys(om).length || Object.keys(nm).length) ? semanticDiff(om, nm) : "";
      let detail = `基线 ${b} → 现在 ${s}`;
      if (diff) detail += `（变化字段：${diff}）`;
      items.push(mkItem("snippet_changed_" + name, "error", "头构造语义变了：" + name, detail, "这是**最重要**的一条：逐行对比新旧实现，确认新增/删除的头，再决定网关要不要跟着改。"));
    } else if (baseRaw[name] && (snap.raw_snippets || {})[name] && baseRaw[name] !== snap.raw_snippets[name]) {
      items.push(mkItem("snippet_repacked_" + name, "info", "仅打包/变量名变化：" + name, "代码写法变了（压缩器改名/改引用），头集合与固定值完全一致，契约未变。", "无需处理；下次更新基线会把原始哈希一并刷新。"));
    }
  }
  const official = new Set((snap.headers || []).map((h) => String(h).toLowerCase()));
  const ourHeaders = new Set((Array.isArray(env.ourHeaders) ? env.ourHeaders : DEFAULT_OUR_HEADERS).map((h) => String(h).toLowerCase()));
  const knownMissing = setOf(effectiveBase.known_missing, DEFAULT_KNOWN_MISSING);
  const missingHard = [...official].filter((h) => !ourHeaders.has(h) && !knownMissing.has(h)).sort();
  const missingKnown = [...official].filter((h) => !ourHeaders.has(h) && knownMissing.has(h)).sort();
  if (missingHard.length) {
    items.push(mkItem("missing_headers", "error", `缺 ${missingHard.length} 个官方头`, "官方会发但我们不发：" + missingHard.join(", "), "补进 converter._wb_identity_headers() 或 _wb_chat_headers()，然后跑 tools/verify_11140_restriction.py 与 tools/run_all_gates.py。"));
  }
  if (missingKnown.length) {
    items.push(mkItem("missing_headers_known", "info", `已知差异：${missingKnown.length} 个官方头我们不带`, missingKnown.join(", ") + "（历史定案，非缺陷）", "无需处理。若 11128 复发，可先试补上这些头做对照。"));
  }
  const knownExtra = setOf(effectiveBase.known_extra, DEFAULT_KNOWN_EXTRA);
  const extra = [...ourHeaders].filter((h) => !official.has(h) && !knownExtra.has(h)).sort();
  if (extra.length) {
    items.push(mkItem("extra_headers", "warn", `多发 ${extra.length} 个官方没有的头`, "官方 chat 请求不带：" + extra.join(", "), "确认是否有意为之：有意就登记进基线 known_extra；无意就从头构造里删掉。"));
  }
  const bu = effectiveBase.upstream != null ? String(effectiveBase.upstream) : "";
  if (bu && snap.upstream && bu !== snap.upstream) {
    items.push(mkItem("upstream", "error", "默认上游地址变了", bu + " → " + snap.upstream, "改 converter.BACKEND 与相关路径常量，否则我们会打到旧地址。"));
  }
  if (effectiveBase.ua_template && !snap.ua_template) {
    items.push(mkItem("ua_template", "error", "UA 拼装方式变了", "官方客户端里不再有 `WorkBuddy/${n}` 形态的 UA 拼装。", "重新逆向 UA 构造（可能是三段式改成别的形状），同步 converter._wb_user_agent()。"));
  }
  return driftResult(items, snap, effectiveBase, now);
}

function readStateCache(statePath) {
  try {
    const m = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return m && typeof m === "object" ? m : null;
  } catch { return null; }
}
let stateWarnAt = 0;
function writeDriftState(statePath, res) {
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const tmp = `${statePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    fs.writeFileSync(tmp, JSON.stringify(res, null, 2) + "\n", "utf8");
    try { fs.renameSync(tmp, statePath); } catch { try { fs.unlinkSync(tmp); } catch {} fs.writeFileSync(statePath, JSON.stringify(res, null, 2) + "\n", "utf8"); }
  } catch (e) {
    if (Date.now() - stateWarnAt > 600000) { stateWarnAt = Date.now(); console.error(`[drift] 状态缓存写入失败（10 分钟内不再重复提示）：${statePath}：${e.message || e}`); }
  }
}
function cachedFresh(c, env) {
  if (!c || typeof c !== "object") return false;
  const ts = Number(c._ts || 0);
  if (!(ts > 0) || (Date.now() / 1000 - ts) >= STATE_TTL_SECONDS) return false;
  const snap = c.snapshot && typeof c.snapshot === "object" ? c.snapshot : null;
  if (snap) {
    const a = String(snap.asar || "");
    if (a) {
      try {
        const st = fs.statSync(a);
        if (Math.floor(st.mtimeMs / 1000) !== Number(snap.asar_mtime || 0)) return false;
      } catch { return false; }
    }
  }
  if (snap && env.asarPath && snap.asar && String(snap.asar) !== String(env.asarPath)) return false;
  if (snap && env.version && snap.version && String(snap.version) !== String(env.version)) return false;
  return true;
}
async function applyRemote(res, env, force) {
  if (!env.platform) { finalizeAlert(res, null); return; }
  if (!force && res.remote && typeof res.remote === "object") {
    const rts = Number(res._remote_ts || 0);
    if (rts > 0 && (Date.now() / 1000 - rts) < REMOTE_TTL_SECONDS && res.remote.platform === env.platform) {
      finalizeAlert(res, res.remote);
      return;
    }
  }
  const local = env.version || (res.snapshot && res.snapshot.version) || "";
  const info = await fetchRemoteLatest(env.platform, local);
  res._remote_ts = Math.floor(Date.now() / 1000);
  finalizeAlert(res, info);
}

const driftLocks = new Map();
function withDriftLock(key, fn) {
  const prev = driftLocks.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  driftLocks.set(key, next.catch(() => {}));
  return next;
}

/** Run(env, force)：1h 状态缓存 + 6h 官网版本缓存 + 客户端包变化即时穿透。 */
export function runDrift(env, force = false) {
  return withDriftLock("run|" + env.statePath, async () => {
    if (!force) {
      const c = readStateCache(env.statePath);
      if (c && cachedFresh(c, env)) {
        if (!env.platform || c.remote != null) return c;
        await applyRemote(c, env, false);
        c._ts = Date.now() / 1000;
        writeDriftState(env.statePath, c);
        return c;
      }
    }
    const res = driftCheck(env);
    await applyRemote(res, env, force);
    res._ts = Date.now() / 1000;
    writeDriftState(env.statePath, res);
    return res;
  });
}

/** Rebaseline(env)：error 存在时拒绝；旧基线自动备份 .bak-YYYYmmdd-HHMMSS；返回 {ok, reason?, old_version, new_version, backup, result}。 */
export function rebaselineDrift(env) {
  return withDriftLock("rebaseline|" + env.statePath, async () => {
    const res = driftCheck(env);
    const snap = res.snapshot;
    const old = loadBaselineFile(env.baselinePath);
    const oldEffective = Object.keys(old).length ? old : (env.fallbackBaselinePath ? loadBaselineFile(env.fallbackBaselinePath) : {});
    if (!snap) {
      return { ok: false, reason: String(res.headline || "读不到官方客户端"), result: res };
    }
    const errs = (res.items || []).filter((it) => it && it.level === "error").map((it) => String(it.title || ""));
    if (errs.length) {
      return { ok: false, reason: "存在契约变化（error），先改代码再更新基线：" + errs.slice(0, 3).join("；"), result: res };
    }
    let backup = "";
    try {
      if (fs.existsSync(env.baselinePath)) {
        const raw = fs.readFileSync(env.baselinePath);
        backup = `${env.baselinePath}.bak-${stampCompact()}`;
        fs.writeFileSync(backup, raw);
      }
    } catch (e) {
      return { ok: false, reason: "备份旧基线失败：" + (e.message || e), result: res };
    }
    const now = nowStr();
    const nb = { ...snap };
    nb.known_extra = Array.isArray(oldEffective.known_extra) ? oldEffective.known_extra : [...DEFAULT_KNOWN_EXTRA];
    nb.known_missing = Array.isArray(oldEffective.known_missing) ? oldEffective.known_missing : [...DEFAULT_KNOWN_MISSING];
    nb.updated_at = now;
    nb.note = "人工确认过的官方客户端契约基线。客户端升级后若检测到漂移，核对完出站画像再在控制台点「一键更新基线」。";
    try {
      fs.mkdirSync(path.dirname(env.baselinePath), { recursive: true });
      const tmp = `${env.baselinePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
      fs.writeFileSync(tmp, JSON.stringify(nb, null, 2) + "\n", "utf8");
      try { fs.renameSync(tmp, env.baselinePath); } catch { try { fs.unlinkSync(tmp); } catch {} fs.writeFileSync(env.baselinePath, JSON.stringify(nb, null, 2) + "\n", "utf8"); }
    } catch (e) {
      return { ok: false, reason: "写基线失败：" + (e.message || e), result: res };
    }
    try { if (fs.existsSync(env.statePath)) fs.unlinkSync(env.statePath); } catch { /* ignore */ }
    const fresh = await runDrift(env, true);
    return { ok: true, old_version: oldEffective.version != null ? String(oldEffective.version) : "", new_version: nb.version != null ? String(nb.version) : "", backup, result: fresh };
  });
}

/** 为任意项目构造客户端契约服务（local / adapter / proxy 侧车共用）。 */
export function createClientContractService({ rootDir, store = null, config = {}, profile = {}, templateRoot = "" } = {}) {
  const root = path.resolve(rootDir || ".");
  const ccCfg = (profile && profile.clientContract && typeof profile.clientContract === "object") ? profile.clientContract : ((config && config.clientContract && typeof config.clientContract === "object") ? config.clientContract : {});
  const moduleRoot = path.resolve(__dirname, "..");
  const fallbackBaselinePath = ccCfg.fallbackBaselinePath
    ? path.resolve(root, ccCfg.fallbackBaselinePath)
    : path.join(moduleRoot, "defaults", "client_baseline.json");

  function resolveBaselinePath() {
    if (ccCfg.baselinePath) return path.resolve(root, ccCfg.baselinePath);
    const p = path.join(root, "client_baseline.json");
    if (fs.existsSync(p)) return p;
    return p; // 不存在时以根目录 client_baseline.json 为目标（读取回退到 bundled default；rebaseline 写到这里）
  }
  function resolveStatePath() {
    if (ccCfg.statePath) return path.resolve(root, ccCfg.statePath);
    const logsDir = path.join(root, "logs");
    if (fs.existsSync(logsDir) || fs.existsSync(path.join(root, "config.json")) || fs.existsSync(path.join(root, "project.json"))) return path.join(logsDir, "client_drift.json");
    return path.join(root, "data", "console", "client_drift.json");
  }
  function resolveEnv() {
    let asarPath = String(process.env.WORKBUDDY_ASAR || ccCfg.asarPath || "").trim();
    let version = "";
    if (asarPath && fs.existsSync(asarPath)) {
      version = "";
      try {
        const man = JSON.parse(fs.readFileSync(path.join(path.dirname(asarPath), "install-manifest.json"), "utf8"));
        version = String(man.appVersion || "");
      } catch { /* ignore */ }
      if (!version) {
        const m = path.dirname(path.dirname(asarPath)).match(/(\d+(?:\.\d+)+)/);
        version = m ? m[1] : "";
      }
    } else {
      try {
        const inst = detectClientInstall({ asarOverride: ccCfg.asarPath || "", extraRoots: ccCfg.extraRoots || [] });
        if (inst && inst.found && inst.asarPath) { asarPath = inst.asarPath; version = inst.version || ""; }
      } catch { /* ignore */ }
      if (!asarPath) asarPath = "C:\\Program Files\\WorkBuddyAI\\resources\\app.asar";
    }
    return {
      baselinePath: resolveBaselinePath(),
      fallbackBaselinePath,
      statePath: resolveStatePath(),
      asarPath,
      version,
      ourHeaders: Array.isArray(ccCfg.ourHeaders) && ccCfg.ourHeaders.length ? ccCfg.ourHeaders : DEFAULT_OUR_HEADERS,
      platform: ccCfg.platform !== undefined ? String(ccCfg.platform) : DEFAULT_PLATFORM,
    };
  }

  let manager = null;
  return {
    kind: "client-contract",
    async getDrift({ force = false } = {}) { return runDrift(resolveEnv(), !!force); },
    async recheck() { return runDrift(resolveEnv(), true); },
    async rebaseline() { return rebaselineDrift(resolveEnv()); },
    /** 供本地网关观察真实 LLM 请求结构（不存正文/密钥；默认仅观察不拦截，避免无基线时误伤真实流量）。 */
    gatewayHook() {
      if (!manager) {
        try {
          manager = new ClientContractManager({
            rootDir: root, dataDir: store ? store.dir : path.join(root, "data", "console"), store, config,
            getBlockSetting: () => ccCfg.blockOnDrift === true,
          });
        } catch { manager = null; }
      }
      return manager;
    },
  };
}
