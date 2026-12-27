# generic-backend —— 通用统一后端（零依赖 Node.js · v2 三模式）

不限制项目技术栈。`generic-backend` 按 `console.config.json` 的 `mode` 以三种方式之一工作，并统一提供前端 78 端点契约（含客户端契约）：

| 模式 | 适用项目 | 行为 |
|---|---|---|
| `local` | 任意空目录 / 非契约后端项目（默认兜底） | 本身就是项目真实后端：`data/console/*.json` 是唯一权威存储，并内置真实 OpenAI / Anthropic / Responses 转发网关（密钥鉴权、模型启停、模型白名单、限额/并发、账号选号、HTTP/HTTPS/SOCKS5/SS 出站代理、SSE 透传与真实日志全部生效） |
| `proxy` | 已有原生契约后端（Go/Node/任意语言） | 本地托管统一前端 `web/`；所有 `/v1/*`、`/admin/*`、`/api/*` 默认原样流式转发给原生后端（自动修正 Origin/Referer/CSRF/Cookie），只对只读 JSON 做形状补齐；原生缺失的个别只读端点（groups/prompts/nav-stats/quota-auto-sync/version）与客户端契约接口用原生真实数据即时派生，不建本地影子状态；若存在 `project-adapter.mjs`，先调用其 `handleCustom`（返回 `null` 或 `{__passThrough:true}` 放行原生，坏语法 fail-closed 500）；客户端断开 SSE/流式响应立即关闭上游 socket |
| `adapter` | 多平台引擎/外部网关项目 | 进程内直接调用内置适配桥（`buddy-switch` / `magpie` / `cockpit`），全部读写直达真实引擎并回读；项目根 `project-adapter.mjs` 提供项目级微调（按 mtime 热加载，未覆盖方法委托 `base`，升级永不覆盖该文件） |

> `native-direct` 不是运行模式而是升级判定结果：原生后端已直出本项目品牌化统一前端且自带 `/api/client-drift` 时，`upgrade.mjs` 不另起侧车、不重启原生，直接以原生端口作为入口。

## 运行

```bash
node generic-backend/server.mjs --root <项目根> [--port 41790] [--host 127.0.0.1]
```

- 读取 `<root>/console.config.json`：`mode`（`local|proxy|adapter`）、`upstream`、`port`、`host`、`name`、`webDir`、`dataDir`、`passwordAuth`、`settingsDefaults`。
- 读取 `<root>/project-adapter.json`：适配器配置（`kind` / `upstream` / `scope` / `provider` / `variant` / `gatewayUrl` / `dataDir` / `clientContract` 等）。
- 健康检查：`GET /health` 返回 `{ok:true, consoleMarker:"workbuddy-unified-console", pid, mode, root, port, upstream}`，用于升级脚本识别自有侧车并安全重启（三重核对 `consoleMarker + root + pid`）。

## 安全

- Host 防 DNS 重绑定（拒绝公网域名 Host）。
- 写操作 Origin / `Sec-Fetch-Site: cross-site` / `X-Console-CSRF: 1` 校验；管理 API 的 GET 也拦截 `Sec-Fetch-Site: cross-site`。
- 返回给浏览器的对象一律剥离 `token / jwt / apiKey / accessToken / refreshToken / cookie / password / proxyUrl` 明文（代理仅给 `maskedProxy`；仅 `reveal` 显式操作返回网关密钥明文）。
- 可选管理员密码（`passwordAuth: true`，scrypt 哈希 + HMAC 会话 Cookie，`/login` 页面）。

## 客户端契约（与 目标网关项目 Go `gw/internal/drift` 1:1 同构）

三模式统一提供：

- `GET /api/client-drift[?force=1]`：本地官方客户端 `app.asar` 语义指纹 / 头集合 / 上游地址 / UA 模板 vs `client_baseline.json`，叠加官网最新版本核对（6h 缓存，1h 状态缓存，客户端包变化即时穿透），返回 `badge_level(ok|warn|error)`、`consistent`、`reasons`、`headline`、`items[{key,level,title,detail,action}]`、`snapshot`、`baseline`、`remote`。
- `POST /api/client-drift/recheck`：强制重检。
- `POST /api/client-drift/rebaseline`：存在 error 级漂移时拒绝；允许时备份旧基线为 `client_baseline.json.bak-YYYYmmdd-HHMMSS` 后写入新基线，返回 `{ok, old_version, new_version, backup, result}`。

`proxy` 模式先请求原生 `/api/client-drift*`（已原生实现的项目直接透传真实结果），原生 404/非 JSON 时由本模块本地同构实现；`local` / `adapter` 模式直接本地实现。默认基线随模板附带 `generic-backend/defaults/client_baseline.json`，项目根存在 `client_baseline.json` 时优先使用项目自己的基线；可用 `project-adapter.json.clientContract`（`asarPath` / `baselinePath` / `platform` / `blockOnDrift`）微调。本地网关同时会观察真实 LLM 请求的头/体结构变体（`data/console/client-request-contract.json`，不存正文与密钥），`blockOnDrift:true` 时可按请求契约拦截未知变体（默认仅观察）。

## 内置适配器

- `buddy-switch`：按 Rust 源码逐接口对齐，支持 `wb-cn/wb-global`、`trae-cn/trae-global`、`qoder-cn/qoder-global` 与外部额度网关 `doubao/loomy/raccoon`；账号读写、启停/备注/分组、模型目录与 `disabled-models`（三平台共享作用域键）、引擎 Key 台账（创建/明文保存/策略/吊销/恢复/删除/限额）、日志、设置、计划任务、OAuth、在线测试全部直连引擎；外部网关只有单一固定 Key，绝不误调 WB Key 台账。
- `magpie`：供应商 CRUD/启停/代理/模型列表、网关密钥（创建带 ttl、吊销删除、明文仅创建返回一次）、模型禁用（真实过滤 `/v1/models`）、设置局部 patch 且强制回读校验、日志来自 `/v1/magpie/usage/requests`、可选 `magpie serve --web` 单进程无头拉起（`MAGPIE_ADDR` 指定网关端口）。
- `cockpit`：只读合并 `~/.antigravity_cockpit` 多平台 SQLite 账号（24 平台）、真实请求日志 `request_logs`、模型缓存；写操作在桌面在线时走官方 `cockpit-cli-bundled.exe --json`，离线如实返回 503/501，绝不改加密库、绝不假成功。

## 按六大页面拆分的后端模块（`lib/pages/`）

与前端六大导航页一一对应，`lib/dispatch.mjs` 是薄分发器（按 `common → overview → pool → logs → models → gateway → settings` 顺序调用各模块）：

| 页面 | hash / tab | 后端模块 | 职责 |
|---|---|---|---|
| 总览 | `#/overview` / `overview` | `lib/pages/overview.mjs` | `/v1/admin/overview`、聚合用量 `/v1/usage` |
| 号池 | `#/pool` / `credentials` | `lib/pages/pool.mjs` | `/v1/quota`、分组、凭证 CRUD/批量/导入导出/本地导入/云会话/智能体、OAuth 接口契约 |
| 日志 | `#/logs` / `logs` | `lib/pages/logs.mjs` | 日志列表、详情抽屉、清空 |
| 模型 | `#/models` / `models` | `lib/pages/models.mjs` | 模型目录、批量启停、目录同步 |
| 网关 | `#/gateway` / `clientkeys` | `lib/pages/gateway.mjs` | 网关密钥 CRUD/reveal/批量/清理过期、在线测试 playground |
| 设置 | `#/settings` / `routing` | `lib/pages/settings.mjs` | 设置与出口代理、代理订阅全套、计划任务、会话粘性、版本/更新 |
| 公共/顶栏 | 全局共用 | `lib/pages/common.mjs` | session/setup-status、nav-stats、quota-auto-sync |

映射机器可读文件：`backend-contract/page-map.json`（由 `node tools/build-page-map.mjs` 动态生成），人读说明：`../docs/PAGE_MAP.md`。

## 项目前端适配脚本（postUpgrade，项目自己调试）

模板只负责覆盖通用前端壳；登录授权、专属面板/字段等差异写在**项目自己的**前端适配脚本里：

- 在目标项目 `project-adapter.json` 声明 `"postUpgrade": "tools/你的脚本.mjs"`（或放约定文件 `project-post-upgrade.mjs`），`upgrade.mjs` 在覆盖模板前端后自动执行（支持数组多条）；
- 执行过 `postUpgrade` 的项目，升级会自动给 `deep-check.mjs` 加 `--allow-customized-html`：前端 `index.html` 允许与纯模板哈希不同，但必须保留统一壳与客户端契约核心标记（`tbDriftBadge` / `settingsDriftSection` / `ui-shell.js` / `ui-shell.css`）；`ui-shell.css` / `ui-shell.js` / `quick-icon.png` 字节始终必须与模板一致（不接受自定义覆盖）。`postUpgrade` 支持 `.mjs/.js`、`.cmd/.bat`、`.sh`；
- 脚本必须幂等（可重复执行且结果一致）。例如 AutoClaw 的 `tools/restore-model-adaptation.mjs` 就是项目自己的适配脚本（它属于 AutoClaw 项目目录，不在模板里）。

## 项目微调（`project-adapter.mjs`）

```js
// <项目根>/project-adapter.mjs（upgrade/install 永不覆盖）
export default function createProjectAdapter({ base, store, config, rootDir, profile }) {
  return {
    async updateAccount(slotId, { body }) {
      // 自定义逻辑；可调用 this.base.updateAccount(slotId, { body })
    },
    async handleCustom(method, p, { query, body }) {
      if (method === "GET" && p === "/v1/admin/my-extra") return { status: 200, body: { ok: true } };
      return null; // 返回 null（或 { body: { __passThrough: true } }）继续走内置路由 / proxy 模式下放行原生后端
    },
    capabilities: { myFlag: true },
  };
}
```

## 数据文件（`local` 模式 / 通用存储）

`<root>/data/console/`：`settings.json`、`client-keys.json`、`groups.json`、`model-state.json`、`models.json`、`accounts.json`、`logs.jsonl`、`proxy-subscriptions.json`、`quota-sync.json`、`schedule.json`、`client-request-contract.json`。

## 验证

```bash
node backend-contract/check-contract.mjs --base http://127.0.0.1:<端口>     # 期望 19/19
node deep-check.mjs --base http://127.0.0.1:<端口> --template-root "<模板根>" --project-name <项目名>
node upgrade.mjs "<项目目录>" --write-check                                  # 升级 + 只读+非破坏性写往返全检
node tests/self-test.mjs                                                    # 模板自测试集（六大页按钮级接口 + 五种模式 + 客户端契约，约 45 秒）
node tests/scale-audit-test.mjs                                             # 规模/并发/断电恢复/故障注入/写安全审查测试集（10 组，全部在 OS Temp 隔离）
node tools/build-page-map.mjs                                               # 重新生成 backend-contract/page-map.json 与 docs/PAGE_MAP.md
```
