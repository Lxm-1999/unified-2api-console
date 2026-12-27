// 模板前端品牌位替换（只改品牌展示，不改布局/样式/交互逻辑）。
// install.mjs / upgrade.mjs / unify.mjs 共用同一套替换口径，避免三处哈希核对不一致。
const BRAND_SLOTS = [
  ["<title>WorkBuddy</title>", (n) => `<title>${escapeHtml(n)}</title>`],
  ['id="topbarTitle">WorkBuddy<', (n) => `id="topbarTitle">${escapeHtml(n)}<`],
  ["name:'WorkBuddy'", (n) => `name:${JSON.stringify(n)}`],
  [
    'if ($("topbarTitle")) $("topbarTitle").textContent = tr("WorkBuddy", "WorkBuddy Console");',
    (n) => `if ($("topbarTitle")) $("topbarTitle").textContent = tr(${JSON.stringify(n)}, ${JSON.stringify(n + " Console")});`,
  ],
  ['"WorkBuddy": "WorkBuddy Console",', (n) => `${JSON.stringify(n)}: ${JSON.stringify(n + " Console")},`],
  [
    "if(t&&/WorkBuddy/.test(t.textContent))t.textContent='WorkBuddy';",
    (n) => `if(t&&/${escapeRegExp(n)}/.test(t.textContent))t.textContent=${JSON.stringify(n)};`,
  ],
  ['alt="WorkBuddy"', (n) => `alt="${escapeHtml(n)}"`],
];

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 把母本 index.html 的品牌位替换为目标项目名；name 为空或 WorkBuddy 时原样返回。 */
export function brandIndexHtml(html, projectName) {
  const n = String(projectName || "").trim();
  if (!n || n === "WorkBuddy") return html;
  let out = html;
  for (const [from, to] of BRAND_SLOTS) out = out.replaceAll(from, () => to(n));
  return out;
}
