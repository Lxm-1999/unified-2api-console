# 交互/真实按键覆盖清单（COVERAGE）

> 对照 `backend-contract/interactions.json` 全部 52 项交互，逐项标注当前由谁实现。
> 结论：**前端 6 页/主题/语言/弹窗全部定稿不改；通用后端已实现所有 `reuse=common` 交互 + 账号元数据 CRUD、代理订阅全套、额度自动同步；剩余仅“项目上游专属”能力需要 adapter 或项目侧接线**（契约与示例已给）。

图例：
- **前端**：交互在 `frontend/index.html` 内已成（样式定稿，不改）。
- **通用**：`generic-backend/` 已实现，开箱可用。
- **通用+项目数据**：动作由通用后端处理，数据来源/上游调用由项目提供（写 `logs.jsonl` / `accounts.json` / `models.json` 或 adapter）。
- **项目适配**：必须由项目 adapter（或项目自身推理入口）实现，契约/501 可读错误已就绪。

## 1. 全局（9 项）

| 交互 id | 状态 | 说明 |
|---|---|---|
| `global-hash-nav` | 前端 | hash 路由含别名 `#/credentials` `#/clientkeys` `#/routing` |
| `global-theme` | 前端 | 三态主题 `localStorage.theme` |
| `global-lang` | 前端 | 中英文切换 + `EN_STATIC` |
| `global-nav-stats` | **通用** | `GET /admin/api/nav-stats` 实时计算（账号/日志/模型/密钥/版本/运行时） |
| `global-session-boot` | **通用** | `session`/`setup-status` 免登录返回 ok |
| `global-trace-drawer` | **通用** | `GET /v1/admin/logs/:id`（404 可读） |
| `global-dialogs` | 前端 | toast/confirm/input 等弹窗 |
| `global-auth-optional` | **通用** | `/v1/admin/password|setup|login|logout`、`/admin/api/auth/*` 返回 ok（可选登录项目可覆盖） |
| `global-legacy-overview-api` | **通用** | `GET /admin/api/overview` 等同 `/v1/admin/overview` |
| `global-version` | 项目适配 | 未配 adapter 返回 `hasUpdate:false` 空态；有版本/自更新能力时 adapter 实现 `/v1/admin/version`、`update/apply|rollback` |

## 2. 总览（4 项）

| 交互 id | 状态 | 说明 |
|---|---|---|
| `overview-range` | **通用** | `GET /v1/admin/overview?range=today|7d|30d`，非法 range 400 |
| `overview-dist-tabs` | 前端 | 分布维度切换（数据来自 overview 的 byModel/byAccount/byKey/byIp/byAccountCredit） |
| `overview-recent-filters` | **通用** | 最近请求数据来自 overview.recent；点击行走日志详情 |
| `overview-jumps` | 前端 | 跳日志/号池/网关页签 |

## 3. 号池（29 项）

| 交互 id | 状态 | 说明 |
|---|---|---|
| `pool-poll` | **通用** | `GET /v1/usage`（通用聚合）+ `GET /v1/quota`（通用账号存储或 adapter） |
| `pool-add-open` | 前端 | 添加凭证弹窗四 tab |
| `add-credential-oauth` | 项目适配 | 无 adapter 返回 501；实现 `/v1/admin/oauth/discovery-url|start|status|complete` |
| `add-credential-token-json` | **通用**（无 adapter 时） | `POST /v1/admin/keys`、`POST /v1/admin/keys/import-json`（支持根数组/credentials/exported_data/Cockpit 备份等）；配 adapter 时转发 |
| `add-credential-local` | 项目适配 | `/v1/admin/keys/local-import/preview|local-import`；无本机导入能力返回 501 |
| `pool-filters-sort` | 前端 | 筛选/排序（基于 `/v1/usage` 返回字段） |
| `pool-lb-strategy` | **通用** | `POST /v1/admin/settings` 校验/持久化 `lbStrategy`（含别名 credits/lru） |
| `pool-concurrency-limit` | **通用** | `POST /v1/admin/settings` 校验/持久化 `maxInflightPerSlot` |
| `pool-auto-refresh` | **通用** | `GET/POST /admin/api/quota-auto-sync`：间隔持久化、定时刷新、`refresh-all`；有 adapter 时调其 `/v1/quota?force=1` |
| `pool-refresh-quota` | **通用+项目数据** | `GET /v1/quota` 通用返回本地账号；真实上游额度刷新由 adapter `/v1/quota?force=1` 提供 |
| `pool-more-export` | **通用**（无 adapter 时） | `POST /v1/admin/keys/export`（裸数组 credentials + export_data） |
| `pool-more-groups` | **通用** | `GET/POST/PATCH/DELETE /v1/admin/groups*`；重命名/删除同步账号与密钥分组 |
| `pool-more-sync-agents` | 项目适配 | `/v1/admin/keys/sync-agents`；无能力返回 501 |
| `pool-more-recheck` | **通用**（无 adapter 时） | `/v1/admin/keys/batch`(recheck) / `/:slotId/recheck` 清冷却、标记健康 |
| `pool-more-clear-sessions` | 项目适配 | `/v1/admin/keys/clear-cloud-sessions`；无能力返回 501 |
| `pool-more-purge-suspended` | **通用**（无 adapter 时） | `POST /v1/admin/keys/batch`(delete 等) |
| `pool-bulk-enable-disable-delete` | **通用**（无 adapter 时） | `POST /v1/admin/keys/batch`(enable/disable/delete) |
| `pool-bulk-group` | **通用**（无 adapter 时） | `POST /v1/admin/keys/batch`(set-group，自动建组) |
| `pool-bulk-proxy` | **通用**（无 adapter 时） | `POST /v1/admin/keys/batch`(set-proxy，支持多行轮询/direct 清除) |
| `pool-row-toggle` | **通用**（无 adapter 时） | `PATCH /v1/admin/keys/:slotId`(enabled) |
| `pool-row-group` | **通用**（无 adapter 时） | `PATCH /v1/admin/keys/:slotId`(group) |
| `pool-row-label` | **通用**（无 adapter 时） | `PATCH /v1/admin/keys/:slotId`(label) |
| `pool-row-proxy` | **通用**（无 adapter 时） | `PATCH /v1/admin/keys/:slotId`(proxyUrl，校验/清除) |
| `pool-row-agent` | 项目适配 | `/v1/admin/keys/:slotId/agents*`；无能力返回 501 |
| `pool-row-clear-cooldown` | **通用**（无 adapter 时） | `PATCH /v1/admin/keys/:slotId`(clearCooldown:true) |
| `pool-row-delete` | **通用**（无 adapter 时） | `DELETE /v1/admin/keys/:slotId` |

> 说明：上述“**通用**（无 adapter 时）”在配置了 `adapter.json` 后，`/v1/admin/keys*` 会原样转发给 adapter（由项目接管账号存储）；不配 adapter 时由通用后端内置账号存储 `accounts.json` 全部处理。

## 4. 日志（2 项）

| 交互 id | 状态 | 说明 |
|---|---|---|
| `logs-poll` | **通用+项目数据** | `GET /v1/admin/logs`（1s 轮询，≤200 全量）、`POST /v1/admin/logs/clear`；项目每请求往 `data/console/logs.jsonl` 追加一行 |
| `logs-filters` | 前端 | 状态/模型/密钥/搜索等筛选基于日志字段 |

## 5. 模型（2 项）

| 交互 id | 状态 | 说明 |
|---|---|---|
| `models-catalog` | **通用+项目数据** | `GET /v1/admin/models`：读 `models.json` 或 adapter `/v1/admin/models`（项目真实模型目录） |
| `models-toggle-batch` | **通用** | `POST /v1/admin/models/batch`（enable/disable/enable_all/set_only_enabled）→ `model-state.json`，推理入口读取生效 |

## 6. 网关（4 项）

| 交互 id | 状态 | 说明 |
|---|---|---|
| `gateway-keys-crud` | **通用** | `GET/POST/PATCH /v1/admin/client-keys*`（token 仅创建返回一次、掩码、过期/限额字段） |
| `gateway-keys-row-ops` | **通用** | `reveal`、`PATCH`、`DELETE`、`purge-expired` |
| `gateway-keys-batch` | **通用** | `POST /v1/admin/client-keys/batch`（enable/disable/delete） |
| `gateway-connect-playground` | 项目适配 | 接入示例/密钥 reveal 通用；`POST /v1/admin/playground` 需项目 adapter 走真实推理入口 |

## 7. 设置（3 项）

| 交互 id | 状态 | 说明 |
|---|---|---|
| `settings-load-save` | **通用** | `GET/POST /v1/admin/settings` 局部 patch、校验、持久化到 `settings.json`；项目读取热生效 |
| `settings-version-selfupdate` | 项目适配 | 同 `global-version` |
| `settings-egress-proxy` | **通用+项目数据** | 模式/URL 校验与持久化通用；**实际出站走代理由项目转发层读取 `settings.json` 落实**（优先级：单账号 > manual 全局 > system > 直连） |
| `settings-proxy-subscriptions` | **通用** | 全套已实现：CRUD、URL 拉取（2MB/15s）、Base64/Clash YAML/JSON/`ss://`/简写解析、并发探活（TCP，6s 默认）、刷新（失败保留旧节点+lastError 502）、probe、apply（仅健康节点、每节点≤5、轮询、scope/slotIds）、clear（只清本订阅分配/节点 URL）、后台定时刷新（`PROXY_SUB_REFRESH_MINUTES`，默认 30 分钟） |

## 8. 仍需项目侧提供的最小清单（无法通用）

| 能力 | 落点 |
|---|---|
| 真实请求转发/推理路由/会话粘性/上游协议 | 项目自身推理入口（或按项目自身协议层改写） |
| 请求日志写入 | 项目转发链路追加 `data/console/logs.jsonl`（字段见 `ADAPTER_SPEC.md`） |
| 真实模型目录 | `data/console/models.json` 或 adapter `GET /v1/admin/models` |
| 真实账号来源/额度刷新 | 无 adapter：`POST /v1/admin/keys` / `import-json` + 自填 `accounts.json`；有 adapter：`/v1/quota`、keys* |
| OAuth 登录、本机导入、智能体、云会话、在线测试、版本自更新 | adapter 对应端点（不支持的返回 501 可读错误） |
| 出口代理真实出站、密钥/模型禁用在推理入口生效 | 项目读取 `settings.json`、`client-keys.json`、`model-state.json`（含 `account-proxy-overrides.json`） |

## 9. 补充：前端额外调用的接口（不在 interactions.json 52 项内）

| 前端调用 | 状态 | 说明 |
|---|---|---|
| `GET/POST /v1/admin/tasks/schedule` | **通用** | 计划任务配置存储（`schedule.json`），返回 `{ok,tasks[],scheduler}`；`POST` 支持 `{key,enabled,times,jitter_minutes}` 或 `{tasks:{key:{...}}}` |
| `POST /v1/admin/tasks/run` | 项目适配 | 立即执行某任务（`{action:key}`）；需 adapter 实现，无则 501 可读错误 |
| `POST /api/models/sync` | 项目适配 | 模型页「刷新目录」按钮；有 adapter 转发，无 adapter 返回 501（前端提示后回退显示本地 `models.json` 目录） |
| `POST /v1/chat/completions`、`POST /v1/messages` | 项目侧 | 项目自身推理入口（网关页接入示例/在线测试用），通用后端不实现 |

## 10. 验证方式

```bash
node generic-backend/server.mjs --root . --port 41790
node backend-contract/check-contract.mjs --base http://127.0.0.1:41790   # 18/18
```

交互实测（本蓝本已验证）：总览 range/分布/最近、日志轮询/清空/详情/404、设置校验（代理/lb/并发）、模型批量启停、网关密钥 CRUD/reveal/batch/purge、分组 CRUD 同步账号、通用凭证 CRUD/batch/export/import、代理订阅解析（URI/Base64/Clash/SS）/探活/apply/clear/delete、额度自动同步设置与刷新、adapter 模式转发与 501 错误。
