# 六大页面拆解与分层交付说明

> 生成时间：2026-12-27T14:10:51.664Z（由 `node tools/build-page-map.mjs` 从当前磁盘动态生成，勿手改）
> 统一前端壳：WorkBuddy 实装统一前端壳（index.html 内联完整 CSS/JS + ui-shell.css/js + quick-icon.png）；客户端契约合并：已合并（第一分组客户端契约，出口代理第二）

## 一、交付分层原则

1. **强制前端 1:1、统一前端壳**：模板 `frontend/` 4 资产前置覆盖；`index.html` 只做品牌位替换；旧前端有差异先备份。
2. **通用后端 + 适配接口 + 升级/验收机制**：通用后端拆为六大页模块（`generic-backend/lib/pages/`），薄分发器 `lib/dispatch.mjs` 按页面调度；升级入口 `upgrade.mjs`，六页验收 `deep-check.mjs`。
3. **项目差异归项目自己调试**：登录授权（OAuth / PAT / Token JSON / 手机验证码 / Cookie 导入）、专属面板与字段渲染等，写在项目自己的 `project-adapter.mjs`（后端）与 `postUpgrade` 脚本（前端适配后补丁）里；模板**不内嵌任何项目特例**。

## 二、六大页面（按顺序）

| 顺序 | 页面 | 前端 hash / tab | 后端模块 | 端点数（含共用） | 交互按钮项数 |
|---|---|---|---|---|---|
| 1 | 总览 | `#/overview` / `overview` | `generic-backend/lib/pages/overview.mjs` | 5 | 6 |
| 2 | 号池 | `#/pool` / `credentials` | `generic-backend/lib/pages/pool.mjs` | 28 | 26 |
| 3 | 日志 | `#/logs` / `logs` | `generic-backend/lib/pages/logs.mjs` | 3 | 3 |
| 4 | 模型 | `#/models` / `models` | `generic-backend/lib/pages/models.mjs` | 3 | 2 |
| 5 | 网关 | `#/gateway` / `clientkeys` | `generic-backend/lib/pages/gateway.mjs` | 11 | 5 |
| 6 | 设置 | `#/settings` / `routing` | `generic-backend/lib/pages/settings.mjs` | 22 | 5 |
| - | 全局/顶栏（公共） | 顶栏与各页共用 | `generic-backend/lib/pages/common.mjs` + `server.mjs` | 15 | 7 |

## 1. 总览（#/overview）

- 范围提示：range today|7d|30d、KPI/积分维度、分布 tab、最近请求点击详情抽屉、异常数字跳号池筛选
- 后端模块：`generic-backend/lib/pages/overview.mjs`

### 接口与归属

| 方法 | 路径 | 归属层 | 只读探针 | 说明 |
|---|---|---|---|---|
| GET | `/v1/usage` | common | 是 | （共用 号池） |
| GET | `/v1/admin/overview` | common | 是 | 总览 |
| GET | `/v1/admin/logs` | common | 是 | （主归 日志，跨页共用） |
| GET | `/v1/admin/logs/:id` | common | 否 | （主归 日志，跨页共用） |
| GET | `/admin/api/overview` | optional | 否 | 总览（旧 Unified Overview 挂载兼容） |

### 交互按钮覆盖

| 交互 ID | 按钮/功能 | reuse | 绑定接口 | 验收标准 |
|---|---|---|---|---|
| global-trace-drawer | 点击日志/最近请求行 → 抽屉详情（上一条/下一条/刷新/复制诊断/关闭） | common | `GET /v1/admin/logs/:id` | 点击行发送真实 GET 并渲染详情；错误显示可读消息，不静默空内容。 |
| overview-range | 今天 / 近 7 天 / 近 30 天 分段按钮 | common | `GET /v1/admin/overview` | 三个范围请求参数正确且返回对应聚合数据；旧数据立即刷新。 |
| overview-dist-tabs | 请求模型 / 实际消耗 / 按账号 / 按密钥 / 按 IP 切换 | frontend-only | `GET /v1/admin/overview` | 5 个维度切换正常，空数据有空态。 |
| overview-recent-filters | 最近请求按 IP / 密钥 / 客户端筛选 + 点击行打开诊断 | common | `GET /v1/admin/logs/:id` | 筛选可重置；行点击 GET 日志详情 200。 |
| overview-jumps | 异常/冻结/耗尽数字 → 号池异常筛选；查看全部日志 → 日志页；添加凭证 → 号池添加弹窗；查看调用密钥 → 网关页 | frontend-only | 纯前端 | 跳转后 tab/hash 与筛选状态正确。 |
| global-legacy-overview-api | window.Overview.mount 兼容接口 | optional | `GET /admin/api/overview` | 可选兼容路径；不启用旧 Overview 脚本时可返回空骨架或 404，但已被前端/后端源码引用，契约保留记录。 |

## 2. 号池（#/pool）

- 范围提示：8s 轮询、添加凭证(OAuth/Token·JSON/本地导入)、筛选/搜索/排序、分配方式/并发/自动刷新、刷新额度、导出、分组管理、同步智能体、重测、清理云会话、清理冻结、批量启停/删/分组/代理、行内启停/分组/备注/代理/智能体/解封/删除
- 后端模块：`generic-backend/lib/pages/pool.mjs`

### 接口与归属

| 方法 | 路径 | 归属层 | 只读探针 | 说明 |
|---|---|---|---|---|
| GET | `/admin/api/quota-auto-sync` | common | 是 | 号池 |
| POST | `/admin/api/quota-auto-sync` | adapter | 否 | 号池 |
| GET | `/v1/usage` | common | 是 | （主归 总览，跨页共用） |
| GET | `/v1/quota` | adapter | 否 | 号池 |
| GET | `/v1/admin/settings` | common | 是 | （主归 设置，跨页共用） |
| POST | `/v1/admin/settings` | common | 否 | （主归 设置，跨页共用） |
| GET | `/v1/admin/groups` | common | 是 | （共用 网关） |
| POST | `/v1/admin/groups` | common | 否 | （共用 网关） |
| PATCH | `/v1/admin/groups/:name` | common | 否 | （共用 网关） |
| DELETE | `/v1/admin/groups/:name` | common | 否 | （共用 网关） |
| POST | `/v1/admin/keys` | adapter | 否 | 号池 |
| PATCH | `/v1/admin/keys/:slotId` | adapter | 否 | 号池 |
| DELETE | `/v1/admin/keys/:slotId` | adapter | 否 | 号池 |
| POST | `/v1/admin/keys/batch` | adapter | 否 | 号池 |
| POST | `/v1/admin/keys/:slotId/recheck` | adapter | 否 | 号池 |
| POST | `/v1/admin/keys/export` | adapter | 否 | 号池 |
| POST | `/v1/admin/keys/import-json` | adapter | 否 | 号池 |
| GET | `/v1/admin/keys/local-import/preview` | adapter | 否 | 号池 |
| POST | `/v1/admin/keys/local-import` | adapter | 否 | 号池 |
| POST | `/v1/admin/keys/clear-cloud-sessions` | adapter | 否 | 号池 |
| POST | `/v1/admin/keys/sync-agents` | adapter | 否 | 号池 |
| GET | `/v1/admin/keys/:slotId/agents` | adapter | 否 | 号池 |
| POST | `/v1/admin/keys/:slotId/agents/ensure` | adapter | 否 | 号池 |
| POST | `/v1/admin/keys/:slotId/agents/update` | adapter | 否 | 号池 |
| POST | `/v1/admin/oauth/discovery-url` | adapter | 否 | 号池 |
| POST | `/v1/admin/oauth/start` | adapter | 否 | 号池 |
| GET | `/v1/admin/oauth/status` | adapter | 否 | 号池 |
| POST | `/v1/admin/oauth/complete` | adapter | 否 | 号池 |

### 交互按钮覆盖

| 交互 ID | 按钮/功能 | reuse | 绑定接口 | 验收标准 |
|---|---|---|---|---|
| pool-poll | 进入号池加载 /v1/usage；每 8s 刷新或带 force 刷新 /v1/quota | adapter | `GET /v1/usage`<br>`GET /v1/quota` | 号池 127 条全量渲染不截断；数据源为真实账号状态与额度。 |
| pool-add-open | + 添加凭证 打开弹窗（三个页签：OAuth 授权 / Token·JSON / 本地导入） | frontend-only | 纯前端 | 三个页签均可切换且不丢失输入；每栏的确认按钮都调用真实后端接口（见下三条）。 |
| add-credential-oauth | OAuth 授权（打开自动生成授权链接 + 每 2s 轮询） | adapter | `POST /v1/admin/oauth/start`<br>`GET /v1/admin/oauth/status` | 不支持 OAuth 的项目也必须保留该栏：接口返回明确错误或提供自身真实授权流程，禁止返回假成功；成功后账号出现在号池并触发额度同步。 |
| add-credential-token-json | Token / JSON（粘贴纯 access token 或账号 JSON；也可选择/拖入 JSON 文件） | adapter | `POST /v1/admin/keys`<br>`POST /v1/admin/keys/import-json` | 粘贴内容或文件不合法时返回可读 400 错误并 toast；合法凭证真实写入并在号池可见；按 uid 去重合并，重复导入不会产生重复账号。 |
| add-credential-local | 本地导入（扫描本机客户端登录态，支持加密凭据本地解密；勾选导入，覆盖更新保留原启停/分组/代理） | adapter | `GET /v1/admin/keys/local-import/preview`<br>`POST /v1/admin/keys/local-import` | 本机客户端不可用/非 Windows 时返回 supported:false 与可读说明；导入只传非敏感元数据 id；其他项目可替换为本机/其他客户端凭据发现，但保持预览与导入两接口。 |
| pool-filters-sort | 状态胶囊（全部/可用/停用/冷却/耗尽/失效/授权）+ 状态多选 + 搜索 + 分组筛选 + 排序 + 重置筛选 | frontend-only | 纯前端 | 筛选/排序后行数与状态胶囊计数一致，重置恢复全量；无隐藏行截断。 |
| pool-lb-strategy | 账号分配方式下拉（智能余量/额度优先/空闲优先/依次轮询） | common | `POST /v1/admin/settings` | 保存后 GET settings 返回新值且实际调度使用该策略；失败回滚 UI 并提示。 |
| pool-concurrency-limit | 账号并发下拉（0/1/2/3/自定义） | common | `POST /v1/admin/settings` | 值持久化并影响实际并发准入控制。 |
| pool-auto-refresh | 自动刷新下拉：一键刷新 / 1/10/30 分钟 / 自定义 / 关闭 | adapter | `GET /admin/api/quota-auto-sync`<br>`POST /admin/api/quota-auto-sync` | intervalMinutes/running/done/total 为真实状态；0 关闭后不再自动刷新；无额度体系的项目可固定返回 intervalMinutes:0,running:false 且一键刷新执行自身同步。 |
| pool-refresh-quota | 行内“刷新”按钮 / 批量同步额度（若启用） | adapter | `GET /v1/quota` | 实际请求上游刷新额度并将结果写回 keyPool 快照；错误真实回传，不假成功。 |
| pool-more-export | 导出凭证 (JSON) | adapter | `POST /v1/admin/keys/export` | 仅导出请求范围；下载文件内容为真实数据，可直接被 Cockpit Tools 或本接口的 /v1/admin/keys/import-json 再导入。 |
| pool-more-groups | 分组管理弹窗（创建/重命名/删除分组） | common | `GET /v1/admin/groups`<br>`POST /v1/admin/groups`<br>`PATCH /v1/admin/groups/:name`<br>`DELETE /v1/admin/groups/:name` | 分组变更持久化并级联到账号/密钥；重名/非法名返回 400 可读错误；删除后引用密钥按 defined:false 仍可见。 |
| pool-more-sync-agents | 同步云端智能体弹窗（名称/描述/升级或新建/设为默认/高级系统提示词） | adapter | `POST /v1/admin/keys/sync-agents` | 仅在项目支持云端 Agent 时返回真实结果；不支持时明确报错不伪造；部分失败如实返回 failedCount。 |
| pool-more-recheck | 重测异常凭证（勾选>筛选>异常范围；按 5 个一批） | adapter | `POST /v1/admin/keys/batch`<br>`POST /v1/admin/keys/:slotId/recheck` | 真实检测上游/本地状态并更新账号启停与冷却；失败项如实计数。 |
| pool-more-clear-sessions | 清理云端会话（勾选>筛选>全部可清理账号；按 5 个一批） | adapter | `POST /v1/admin/keys/clear-cloud-sessions` | 调用实际云端清理能力并更新 keyPool 的 cloudSessionCount；不支持时返回可读错误。 |
| pool-more-purge-suspended | 清理冻结凭证 (N)（一键移除风控冻结账号） | adapter | `POST /v1/admin/keys/batch` | 仅删除被分类为冻结的账号；结果计数真实。 |
| pool-bulk-enable-disable-delete | 勾选/全选 → 启用 / 停用 / 删除 / 取消选择 | adapter | `POST /v1/admin/keys/batch` | 批量操作持久化并真实影响调度；删除不可恢复需确认。 |
| pool-bulk-group | 分配分组（选择已有/未分组/新建分组并分配） | common | `POST /v1/admin/keys/batch` | 分组写入并持久化，账号列表分组列/筛选立即更新；新分组出现在分组列表。 |
| pool-bulk-proxy | 设置代理（单代理统一 / 多行轮询 / 清空为直连） | adapter | `POST /v1/admin/keys/batch` | 非法代理 400 且不部分生效；变更真实作用于账号出站连接；清空独立代理后 maskedProxy 消失并回落到全局出口代理。 |
| pool-row-toggle | 账号启停开关 | adapter | `PATCH /v1/admin/keys/:slotId` | 状态持久化；启用/停用立即生效；响应含 groups/keyPool。 |
| pool-row-group | 账号分组标签 / + 号 → 设置账号分组 | common | `PATCH /v1/admin/keys/:slotId` | 分组持久化并级联刷新筛选与密钥分组统计。 |
| pool-row-label | 编辑备注 | adapter | `PATCH /v1/admin/keys/:slotId` | 备注持久化并在号池/日志账号显示中生效。 |
| pool-row-proxy | 配置出口代理（独立代理，优先于设置页全局代理；留空清除=跟随全局） | adapter | `PATCH /v1/admin/keys/:slotId` | 配置后真实网络流量经代理，刷新页面后 maskedProxy 保留；清空后变为跟随全局出口代理（不再固定直连）；禁止只做展示。 |
| pool-row-agent | 绑定自定义智能体弹窗（拉取 Agent 列表/点击绑定/自动查找创建/编辑并发布/手动输入或清空） | adapter | `GET /v1/admin/keys/:slotId/agents`<br>`PATCH /v1/admin/keys/:slotId`<br>`POST /v1/admin/keys/:slotId/agents/ensure`<br>`POST /v1/admin/keys/:slotId/agents/update` | 绑定与更新真实写入项目上游/本地 Agent 配置；清空恢复默认；不支持 Agent 的项目接口返回可读错误，不伪造列表。 |
| pool-row-clear-cooldown | 立即解封冷却（仅冷却账号显示） | adapter | `PATCH /v1/admin/keys/:slotId` | cooldownRemainingMs 归零，账号恢复可用状态。 |
| pool-row-delete | 移除凭证 / 删除冻结凭证 | adapter | `DELETE /v1/admin/keys/:slotId` | 删除持久化，相关密钥分组统计更新。 |

## 3. 日志（#/logs）

- 范围提示：1s 轮询/暂停/手动刷新/清空、状态筛选 chips、账号筛选、搜索、重置、聚合视图、点击行诊断抽屉
- 后端模块：`generic-backend/lib/pages/logs.mjs`

### 接口与归属

| 方法 | 路径 | 归属层 | 只读探针 | 说明 |
|---|---|---|---|---|
| GET | `/v1/admin/logs` | common | 是 | （共用 总览） |
| GET | `/v1/admin/logs/:id` | common | 否 | （共用 总览） |
| POST | `/v1/admin/logs/clear` | common | 否 | 日志 |

### 交互按钮覆盖

| 交互 ID | 按钮/功能 | reuse | 绑定接口 | 验收标准 |
|---|---|---|---|---|
| global-trace-drawer | 点击日志/最近请求行 → 抽屉详情（上一条/下一条/刷新/复制诊断/关闭） | common | `GET /v1/admin/logs/:id` | 点击行发送真实 GET 并渲染详情；错误显示可读消息，不静默空内容。 |
| logs-poll | 进入日志页 1s 轮询 GET /v1/admin/logs；实时日志按钮暂停/恢复轮询；手动刷新，清空日志 | common | `GET /v1/admin/logs`<br>`POST /v1/admin/logs/clear` | 日志 1s 实时更新、全量渲染不折叠；清空真实清空内存日志。 |
| logs-filters | 快捷状态 chips（全部/生成中/报错/断连499/自愈/工具/思考）+ 账号筛选 + 搜索 + 重置 + 聚合视图 | common | 纯前端 | 筛选结果与 chips 计数一致，重置恢复全量。 |

## 4. 模型（#/models）

- 范围提示：目录加载/刷新(/api/models/sync)、单模型启停/全部启用/勾选启用·禁用·白名单、搜索、全选、别名折叠
- 后端模块：`generic-backend/lib/pages/models.mjs`

### 接口与归属

| 方法 | 路径 | 归属层 | 只读探针 | 说明 |
|---|---|---|---|---|
| GET | `/v1/admin/models` | adapter | 是 | 模型 |
| POST | `/v1/admin/models/batch` | common | 否 | 模型 |
| POST | `/api/models/sync` | adapter | 否 | 模型 |

### 交互按钮覆盖

| 交互 ID | 按钮/功能 | reuse | 绑定接口 | 验收标准 |
|---|---|---|---|---|
| models-catalog | 模型页加载/刷新目录；网关页测试模型下拉同步 | adapter | `GET /v1/admin/models` | 目录来自项目真实可用模型源；空目录有明确空态。 |
| models-toggle-batch | 单模型启停开关 / 全部启用 / 勾选后启用、禁用、设为白名单 / 搜索 / 全选 / 取消选择 / 别名折叠 | common | `POST /v1/admin/models/batch` | 权限持久化并在实际请求准入时拒绝未启用模型；白名单仅保留勾选模型启用。 |

## 5. 网关（#/gateway）

- 范围提示：创建/编辑密钥、复制明文(reveal)、启停、重置次数、删除、清理过期、批量启停删、接入示例、在线测试 playground
- 后端模块：`generic-backend/lib/pages/gateway.mjs`

### 接口与归属

| 方法 | 路径 | 归属层 | 只读探针 | 说明 |
|---|---|---|---|---|
| GET | `/v1/admin/client-keys` | common | 是 | 网关 |
| POST | `/v1/admin/client-keys` | common | 否 | 网关 |
| GET | `/v1/admin/client-keys/:id/reveal` | common | 否 | 网关 |
| PATCH | `/v1/admin/client-keys/:id` | common | 否 | 网关 |
| DELETE | `/v1/admin/client-keys/:id` | common | 否 | 网关 |
| POST | `/v1/admin/client-keys/batch` | common | 否 | 网关 |
| POST | `/v1/admin/client-keys/purge-expired` | common | 否 | 网关 |
| GET | `/v1/admin/groups` | common | 是 | （主归 号池，跨页共用） |
| POST | `/v1/admin/groups` | common | 否 | （主归 号池，跨页共用） |
| PATCH | `/v1/admin/groups/:name` | common | 否 | （主归 号池，跨页共用） |
| DELETE | `/v1/admin/groups/:name` | common | 否 | （主归 号池，跨页共用） |

### 交互按钮覆盖

| 交互 ID | 按钮/功能 | reuse | 绑定接口 | 验收标准 |
|---|---|---|---|---|
| pool-more-groups | 分组管理弹窗（创建/重命名/删除分组） | common | `GET /v1/admin/groups`<br>`POST /v1/admin/groups`<br>`PATCH /v1/admin/groups/:name`<br>`DELETE /v1/admin/groups/:name` | 分组变更持久化并级联到账号/密钥；重名/非法名返回 400 可读错误；删除后引用密钥按 defined:false 仍可见。 |
| gateway-keys-crud | 创建网关密钥 / 编辑密钥（预设、名称、自定义 Token、单 IP 并发、总并发、有效期、分组、模型白名单） | common | `GET /v1/admin/client-keys`<br>`POST /v1/admin/client-keys`<br>`PATCH /v1/admin/client-keys/:id` | 密钥真实生效：外部请求携带 Token 可调网关，白名单/并发/有效期/分组限制实际执行；重置次数/删除/启停同步持久化。 |
| gateway-keys-row-ops | 点击 Token 或“接入”回显示例 / 复制完整 Token / 启停开关 / 重置次数 / 编辑 / 删除 / 清理过期密钥 | common | `GET /v1/admin/client-keys/:id/reveal`<br>`PATCH /v1/admin/client-keys/:id`<br>`DELETE /v1/admin/client-keys/:id`<br>`POST /v1/admin/client-keys/purge-expired` | 明文仅管理员接口可读；删除/重置/启停真实生效。 |
| gateway-keys-batch | 搜索 / 分组 / 状态 / 排序 / 重置 / 全选 / 批量启用、停用、删除 | common | `POST /v1/admin/client-keys/batch` | 只影响所选密钥；affectedCount 真实反映变化数。 |
| gateway-connect-playground | 一键分享 / OpenAI 接入 / Anthropic 接入 / 在线测试 四个 tab；复制代码；发送测试 | adapter | `GET /v1/admin/client-keys/:id/reveal`<br>`GET /v1/admin/models`<br>`POST /v1/admin/playground` | 示例中的 URL 和 Token 为当前真实地址/密钥；测试请求真实经过网关上游并返回结果或可读错误。 |

## 6. 设置（#/settings）

- 范围提示：第一分组客户端契约(/api/client-drift*)、第二分组出口代理与设置保存、代理订阅全套、计划任务 schedule/run、版本弹窗与自更新(项目不支持时返回 501 可读说明)
- 后端模块：`generic-backend/lib/pages/settings.mjs`

### 接口与归属

| 方法 | 路径 | 归属层 | 只读探针 | 说明 |
|---|---|---|---|---|
| GET | `/v1/admin/settings` | common | 是 | （共用 号池） |
| POST | `/v1/admin/settings` | common | 否 | （共用 号池） |
| GET | `/v1/admin/prompts` | adapter | 是 | 设置 |
| POST | `/v1/admin/affinity/clear` | adapter | 否 | 设置 |
| POST | `/v1/admin/playground` | adapter | 否 | 设置 |
| GET | `/v1/admin/version` | adapter | 是 | 设置 |
| POST | `/v1/admin/update/apply` | adapter | 否 | 设置 |
| POST | `/v1/admin/update/rollback` | adapter | 否 | 设置 |
| GET | `/v1/admin/proxy/subscriptions` | adapter | 是 | 设置 |
| POST | `/v1/admin/proxy/subscriptions` | adapter | 否 | 设置 |
| PATCH | `/v1/admin/proxy/subscriptions/:id` | adapter | 否 | 设置 |
| DELETE | `/v1/admin/proxy/subscriptions/:id` | adapter | 否 | 设置 |
| POST | `/v1/admin/proxy/subscriptions/:id/refresh` | adapter | 否 | 设置 |
| POST | `/v1/admin/proxy/subscriptions/:id/apply` | adapter | 否 | 设置 |
| POST | `/v1/admin/proxy/subscriptions/:id/probe` | adapter | 否 | 设置 |
| POST | `/v1/admin/proxy/subscriptions/:id/clear` | adapter | 否 | 设置 |
| GET | `/v1/admin/tasks/schedule` | common | 否 | 设置 |
| POST | `/v1/admin/tasks/schedule` | common | 否 | 设置 |
| POST | `/v1/admin/tasks/run` | adapter | 否 | 设置 |
| GET | `/api/client-drift` | common | 是 | 设置 |
| POST | `/api/client-drift/recheck` | common | 否 | 设置 |
| POST | `/api/client-drift/rebaseline` | common | 否 | 设置 |

### 交互按钮覆盖

| 交互 ID | 按钮/功能 | reuse | 绑定接口 | 验收标准 |
|---|---|---|---|---|
| global-version | 版本角标/侧栏版本点击 → 版本信息与更新弹窗（重新检查更新 / 立即更新 / 回滚） | adapter | `GET /v1/admin/version`<br>`POST /v1/admin/update/apply`<br>`POST /v1/admin/update/rollback` | 点击版本打开弹窗并触发真实 GET；apply/rollback 仅在 canApply/canRollback 为 true 时显示并调用后端；无更新源不伪造版本。 |
| settings-load-save | 设置页上下两层（通用设置：出口代理/模型与上下文4项/流式与超时3项/账号池与请求7项；专项设置：客户端契约/计划任务6类；项目专属分组挂 #projectSettingsMount） | common | `GET /v1/admin/settings`<br>`POST /v1/admin/settings` | 设置页默认仅显示出口代理折叠标题行，点击展开/收起正常；固定出口代理与项目新增设置均真实读写后端并热生效；失败不显示成功。前端可能附带旧默认字段，后端忽略未知字段。 |
| settings-version-selfupdate | 版本弹窗：重新检查更新 / 立即更新 / 回滚 / 复制升级命令 / 发布页链接 | adapter | `GET /v1/admin/version`<br>`POST /v1/admin/update/apply`<br>`POST /v1/admin/update/rollback` | 不支持自动更新的项目返回 canApply/canRollback=false 并隐藏按钮；支持时真实执行并重启。 |
| settings-egress-proxy | 出口代理折叠块（点击展开下拉配置：跟随系统 / 手动配置 + 手动出口代理地址） | adapter | `POST /v1/admin/settings` | 点击标题行可展开/收起且 aria-expanded 同步；模式切换与手动地址保存真实持久化并立即清额度缓存/淘汰热连接；非法地址 400 invalid_proxy_url。 |
| settings-proxy-subscriptions | 代理订阅管理（全部订阅公共控制：分配账号/取消分配/检测/刷新/删除 + 自动分配/节点支持默认3可自定义/定时刷新下拉；跨订阅合并去重、最快延迟优先、每节点上限、账号少于节点一账号一节点、手动独立代理保留） | adapter | `GET /v1/admin/proxy/subscriptions`<br>`POST /v1/admin/proxy/subscriptions`<br>`PATCH /v1/admin/proxy/subscriptions/:id`<br>`DELETE /v1/admin/proxy/subscriptions/:id`<br>`POST /v1/admin/proxy/subscriptions/:id/refresh`<br>`POST /v1/admin/proxy/subscriptions/:id/probe`<br>`POST /v1/admin/proxy/subscriptions/:id/apply`<br>`POST /v1/admin/proxy/subscriptions/:id/clear` | 订阅可添加/刷新/检测/定时刷新/删除并持久化；不可用节点被标记并跳过；一键添加满足每节点 ≤5 账号与一账号一节点，超出上限的账号不被改动并如实回报；一键取消只清订阅匹配代理并回落全局；无实例数据时不伪造结果。 |

## 全局 / 顶栏共用

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` | 全局 |
| GET | `/ui-shell.css` | 全局 |
| GET | `/ui-shell.js` | 全局 |
| GET | `/quick-icon.png` | 全局 |
| GET | `/v1/admin/setup-status` | 全局 |
| GET | `/v1/admin/session` | 全局 |
| GET | `/admin/api/nav-stats` | 顶栏 |
| POST | `/v1/admin/password` | 顶栏（已隐藏） |
| POST | `/v1/admin/setup` | 全局 |
| POST | `/v1/admin/login` | 全局 |
| POST | `/v1/admin/logout` | 全局 |
| GET | `/admin/api/auth/check` | 全局 |
| POST | `/admin/api/auth/login` | 全局 |
| POST | `/admin/api/auth/logout` | 全局 |
| POST | `/admin/api/auth/password` | 全局 |

## 验收命令

```bash
node "<模板蓝本>/upgrade.mjs" "<目标项目目录>" [--write-check]
node "<模板蓝本>/deep-check.mjs" --base "http://127.0.0.1:<port>" --template-root "<模板蓝本>" --project-name "<品牌名>"
node "<模板蓝本>/tests/self-test.mjs"
```
