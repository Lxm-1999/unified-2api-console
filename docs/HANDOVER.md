# 交接模型指南（HANDOVER）—— 你只需要写「项目适配层」

> 目标：**前端样式不变、后端不限技术栈、通用部分已做好**。你只按项目对接项目专属能力，其他全部现成。
> 先读本文件（5 分钟），再按 `ADAPTER_SPEC.md` 实现适配层即可。

## 0. 蓝本已经给了什么

| 目录 | 状态 | 说明 |
|---|---|---|
| `frontend/` | 已完成（实装，不要改版） | WorkBuddy 实装前端 4 文件：`index.html`（约 1.1MB 内联版）、`ui-shell.css`、`ui-shell.js`、`quick-icon.png` |
| `backend-contract/` | 已完成 | 78 个端点契约 `api-contract.json` + `interactions.json` + `check-contract.mjs`（18 项只读校验） |
| `generic-backend/` | **已完成（通用后端）** | 零依赖 Node 侧车：静态页、会话、导航统计、总览、日志、设置、网关密钥、分组、模型启停、用量聚合、额度聚合、**账号/凭证 CRUD（无 adapter 时内置账号存储）**、**代理订阅全套（解析/探活/apply/clear）**、**额度自动同步**；项目专属接口转发给 adapter |
| `COVERAGE.md` | 覆盖清单 | 对照 `interactions.json` 52 项逐项标注由谁实现 |
| `install.mjs` / `一键安装.cmd` | 一键安装 | 复制前端/契约/通用后端、生成配置与启动脚本、可选启动并跑 19/19 校验 |

## 1. 三步走（最快路径）

**用法**：把桌面 `<模板蓝本目录>` 复制到项目根 → 在项目根执行下面命令（或运行 `模板蓝本\一键安装.cmd` 并按提示输入项目根目录）→ 适配完成后删除项目里的 `模板蓝本/` 副本（桌面原版保留）。

```bash
# ① 一键安装（前端强制覆盖到 web/，旧前端自动备份到 backup_before_<时间>/web/）
node 模板蓝本/install.mjs . --name "项目名" --port 41790 --start
# 也可以不复制模板、直接指向桌面：node "<模板蓝本目录>\install.mjs" "<项目根目录>" --name "项目名" --port 41790 --start

# ② 启动控制台（安装已自动启动可跳过）
node generic-backend/server.mjs --root .          # 或 start-console.cmd / start-console.sh
# 打开 http://127.0.0.1:41790/  —— 6 页已经可用（无项目数据时是真实空态）

# ③ 只读验收（必须 19/19）
node backend-contract/check-contract.mjs --base http://127.0.0.1:41790
```

> `install.mjs` 会把 `frontend/`（**强制覆盖**）、`backend-contract/`、`generic-backend/` 复制到项目根，并生成 `console.config.json`、`adapter.json`、启动脚本与 `.APPLY_AI_PROMPT.md`。
> 安装后**不写任何 adapter 代码也能先通过 19/19**（通用接口已实现，项目专属只读接口返回合法空态）。
> 接下来只需要做「项目对接」：让号池/日志/模型/网关/总览显示项目真实数据，并让写操作真实生效；**能通用的接口用通用后端，不能通用的按项目自己的技术栈实现 adapter 端点**。

## 2. 职责划分（谁负责什么）

### 通用后端已实现（你不需要写）

| 接口 | 说明 |
|---|---|
| 静态 `/`、`/ui-shell.css`、`/ui-shell.js`、`/quick-icon.png` | 直接托管 `web/` |
| `GET /v1/admin/session`、`GET /v1/admin/setup-status` | 免登录：`{ok:true}` / `{ok:true,needsSetup:false}` |
| `GET /admin/api/nav-stats` | 由日志/账号/模型/密钥实时计算 |
| `GET/POST /admin/api/quota-auto-sync` | 间隔持久化 + 定时刷新 + `refresh-all`（有 adapter 时调其 `/v1/quota?force=1`） |
| `GET /v1/usage` | 从 `logs.jsonl` + 账号聚合（totals/byAccount/byModel/keyPool/groups） |
| `GET /v1/admin/overview?range=today\|7d\|30d` | 同源日志聚合（趋势/分布/最近请求/内存） |
| `GET /v1/admin/logs`、`GET /v1/admin/logs/:id`、`POST /v1/admin/logs/clear` | 读 `logs.jsonl`（最新 ≤200 条，1s 轮询） |
| `GET/POST /v1/admin/settings` | 局部 patch、校验、持久化到 `settings.json` |
| `GET /v1/admin/models` + `POST /v1/admin/models/batch` | 模型目录来自 adapter 或 `models.json`；启停状态存 `model-state.json`；支持 `callId`（带倍率调用名如 `deepseek-v4.1-flash-0.11`）与 `rate`（如 `x0.11`），只给 `rate` 时自动推导 `callId` |
| `GET/POST/PATCH/DELETE /v1/admin/client-keys*`、`/reveal`、`/batch`、`/purge-expired` | 网关密钥完整 CRUD（本地持久化 `client-keys.json`，token 只创建时返回一次） |
| `GET/POST/PATCH/DELETE /v1/admin/groups*` | 分组 CRUD（持久化 `groups.json`，并同步密钥绑定与账号分组） |
| `GET/POST/PATCH/DELETE /v1/admin/keys*`、`/batch`、`/export`、`/import-json`、`/:slotId/recheck` | **无 adapter 时**内置账号存储 `accounts.json` 的完整凭证 CRUD（新增/启停/备注/分组/代理/批量/重测/导出/导入） |
| `GET/POST/PATCH/DELETE /v1/admin/proxy/subscriptions*`（含 refresh/probe/apply/clear） | **全套通用实现**：订阅解析（URI/Base64/Clash YAML/JSON/`ss://`/简写）、并发探活、定时刷新、一键分配（每节点≤5）/一键取消 |
| `GET/POST /admin/api/quota-auto-sync` | 间隔持久化 + 定时刷新 + `refresh-all`（有 adapter 时调其 `/v1/quota?force=1`） |
| `POST /v1/admin/keys/import-json`、`export` | 支持根数组/credentials/exported_data/Cockpit 备份等导入；导出 credentials + exported_data |

### 项目适配层（**你只需要写这些**，按 `ADAPTER_SPEC.md`）

| 组 | 端点 | 必做？ |
|---|---|---|
| 额度来源 | `GET /v1/quota`（`force=1` 刷新上游额度） | 有真实上游额度时必做；不配则用通用账号存储（额度为空） |
| 模型目录 | `GET /v1/admin/models`（或写 `data/console/models.json`） | 必做（模型页真实目录） |
| 凭证真实登录/校验 | `/v1/admin/keys*`（仅当项目要接管账号存储时实现；不配 adapter 时通用后端已可 CRUD） | 按项目能力；`POST /v1/admin/keys` 可先存 apiKey，真实校验/登录由 adapter 补 |
| OAuth | `/v1/admin/oauth/discovery-url\|start\|status\|complete` | 按项目能力；没有返回 501 |
| 本机导入/智能体/云会话 | `/v1/admin/keys/local-import*`、`sync-agents`、`clear-cloud-sessions`、`/:slotId/agents*` | 按项目能力；没有返回 501 |
| 在线测试 | `POST /v1/admin/playground` | 按项目推理入口实现 |
| 模型目录同步 | `POST /api/models/sync` | 模型页「刷新目录」；同步上游目录到 `data/console/models.json`（无则 501，前端回退本地目录） |
| 计划任务立即执行 | `POST /v1/admin/tasks/run` | `{action:key}`；配置读写由通用后端 `/v1/admin/tasks/schedule` 存储到 `schedule.json` |
| 提示词/版本/更新 | `/v1/admin/prompts`、`/v1/admin/version`、`/v1/admin/update/*` | 无则返回空态/501 |
| 请求日志 | 项目转发链路往 `data/console/logs.jsonl` 追加一行/请求 | 必做（日志/总览数据来源） |
| 出口代理/密钥/模型生效 | 项目转发层读取 `settings.json`、`client-keys.json`、`model-state.json`、`account-proxy-overrides.json`（或调接口） | 必做（让设置在真实请求生效） |

## 3. 项目对接的最小动作（按顺序）

> **三条原则**：① 前端 4 文件与蓝本 1:1 一致，不改版；② 后端不限技术栈，通用能力由 `generic-backend/` 侧车提供，项目专属能力经 HTTP adapter / 数据文件自动接入；③ 逐页深度适配并验收，顺序固定为 **号池 → 日志 → 模型 → 网关 → 总览 → 设置**。

先选接入模式：

- **模式 B（零 adapter，最快跑通）**：不配 `adapter.json`，直接用通用后端内置账号存储——`POST /v1/admin/keys`（apiKey）或 `import-json` 添加账号；写 `data/console/logs.jsonl`、`models.json`；凭证/分组/代理/密钥/日志/总览/代理订阅/自动同步全部开箱可用（真实上游登录/额度/模型来源再逐步接 adapter）。
- **模式 A（推荐，接真实上游）**：启动 adapter 并配 `adapter.json`，通用后端把 `/v1/quota`、`/v1/admin/models`、`/v1/admin/keys*`（若实现）等转发给项目 adapter；其余通用能力不变。

最小步骤：

1. **（模式 A）启动 adapter**（任意语言/框架，HTTP 即可；Node 示例：`node generic-backend/adapter.example.mjs --port 40791`），在项目根 `adapter.json` 写 `{"baseUrl":"http://127.0.0.1:40791","timeoutMs":30000}`。
2. 实现 `GET /v1/quota`（项目真实账号+额度，`force=1` 刷新）与 `GET /v1/admin/models`（或写 `data/console/models.json`）。
3. 在项目真实请求链路末尾追加日志行到 `data/console/logs.jsonl`（字段见 `ADAPTER_SPEC.md`），日志页/总览/用量立即有真实数据。
4. 账号写入：模式 B 用 `POST /v1/admin/keys` / `import-json`；模式 A 由 adapter 的 `/v1/admin/keys*` 接管（或复用通用 CRUD 后再由 adapter 补真实校验）。
5. 按需实现项目专属能力：`/v1/admin/oauth/*`、`/v1/admin/playground`、`/v1/admin/keys/local-import*`、`sync-agents`、`clear-cloud-sessions`、`/:slotId/agents*`、`/v1/admin/version`、`/v1/admin/update/*`（不支持的返回 501 可读错误）。
6. 前端设置页：把项目真实设置按 `#projectSettingsMount` 的 `.wb-set-group` 分组改写/新增，字段加入 `console.config.json` 的 `settingsDefaults`，`POST /v1/admin/settings` 自动持久化到 `settings.json`。
7. 项目推理入口读取并热生效：`settings.json`（策略/出口代理）、`client-keys.json`（密钥鉴权/白名单/限额/过期）、`model-state.json`（禁用模型）、`account-proxy-overrides.json`（代理订阅分配的独立代理，或实现 `/__adapter/proxy-assign|proxy-clear` 钩子）。若上游/目录带积分倍率，对外模型名用 `callId`（如 `deepseek-v4.1-flash-0.11`），转发前按真实模型 id 白名单剥离倍率后缀还原为 `id`（`StripKnownRateSuffix`，勿盲剥数字后缀误伤 `glm-5.0`/`kimi-k2.5`）。
8. 运行 `check-contract` 19/19，再打开 6 页做浏览器验收。

> 三种数据接入方式任选（可混用）：
> - **A. adapter HTTP（推荐）**：实现上表接口；
> - **B. 数据文件**：写 `data/console/accounts.json`、`logs.jsonl`、`models.json`、`proxy-subscriptions.json`；
>
> 逐项交互由谁实现见 `COVERAGE.md`（52 项全覆盖标注）。

## 4. 前端与设置页（不要改版）

- 6 页：`#/overview`、`#/pool`（`#/credentials`）、`#/logs`、`#/models`、`#/gateway`（`#/clientkeys`）、`#/settings`（`#/routing`）。
- 设置页固定保留「出口代理」折叠块 `#settingsProxySection`；项目设置全部在 `#projectSettingsMount` 内的 `.wb-set-group` 手风琴分组。
- WorkBuddy 实装自带 4 个分组（`schedule` / `model` / `stream` / `pool`），字段见 `frontend/README.md` 与 `frontend/SETTINGS_EXTENSION.md`；新项目按自身真实能力改编，**不要保留项目不存在的开关**。
- 页面里仍有大量 WorkBuddy 业务文案（用 `grep -n WorkBuddy frontend/index.html` 全量核对；添加账号弹窗、本地导入、积分说明、`EN_STATIC` 等），必须按新项目名称/业务逐处改写；静态文案进 `EN_STATIC`（英文模式要正常）。

## 5. 验收命令

```bash
# 只读契约（必须 18 通过 / 0 失败）
node backend-contract/check-contract.mjs --base http://127.0.0.1:<端口>

# 通用后端健康
curl --noproxy "*" http://127.0.0.1:<端口>/health

```

浏览器验收：6 个 hash 页面无 404/401/console error、无横向溢出；三态主题/语言切换正常；总览/号池/日志/模型/网关按钮/弹窗/批量操作调用真实接口并改变后端状态；设置页展开/收起与回显/保存正常。

## 6. 常见问题

- **端口被占用**：`console.config.json` 改 `port`，或 `--port` 启动；`/health` 可判断是否已启动。
- **数据在哪**：`console.config.json` 的 `dataDir`（默认 `data/console/`）：`settings.json`、`client-keys.json`、`groups.json`、`model-state.json`、`logs.jsonl`、`accounts.json`、`models.json`、`proxy-subscriptions.json`、`account-proxy-overrides.json`、`quota-sync.json`、`schedule.json`。
- **改了 `logs.jsonl` 不刷新**：通用后端按文件 mtime/size 自动重载，无需重启。
- **adapter 返回 501/404**：说明该项目专属能力尚未实现；前端会 toast 可读错误，这是预期行为（不是 bug）。
- **`adapter.json` 没配**：通用接口照常工作；项目专属只读探针返回合法空态，写操作返回 501 `adapter_not_configured`。
- **改完 `web/` 不生效**：确认改的是项目根 `web/`；若用 Go 参考实现需 `sh gw/sync_web.sh` 同步到 embedweb。

## 7. 禁止事项

- 禁止假功能/mock/假成功：按钮必须调用真实接口并改变后端状态；不支持的专属能力返回 `{error:{message,type}}`（4xx/501）。
- 禁止明文回显密钥/密码/token；`GET /v1/admin/settings` 敏感项只回显掩码或已设置状态。
- 禁止覆盖原项目已有路由/接口/数据库；冲突时把控制台挂到独立子路径或端口。
- 禁止为了「完整」重写已有业务；通用层直接用，改动集中在 adapter 与项目专属模块。
- 前端以蓝本 `frontend/` 为基底强制覆盖；项目专属的页面、布局、交互与业务文案适配必须通过 `project-post-upgrade.mjs` / `postUpgrade` 脚本幂等实现（保持 `ui-shell.css`/`ui-shell.js` 与蓝本一致，遵循模板设计令牌），保证每次强覆盖后可自动恢复，详见 `AUTONOMOUS_UPGRADE_PLAYBOOK.md`。

## 8. 交接文件清单

- `HANDOVER.md`（本文件）：交接总纲
- `ADAPTER_SPEC.md`：适配层端点、数据文件格式、WorkBuddy Go 参考模块映射
- `frontend/README.md`、`frontend/SETTINGS_EXTENSION.md`：前端与设置页实装结构
- `backend-contract/README.md`、`api-contract.json`、`interactions.json`：逐接口契约
