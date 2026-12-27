> ## 模板蓝本差异说明（先读）
>
> 本目录随「通用模板蓝本」导出，已针对新项目复用做了裁剪：
>
> - **固定前端页面**：总览、号池、日志、模型、网关 5 页与蓝本 1:1 一致。
> - **设置页**：只固定保留「出口代理」折叠块（跟随系统/手动配置 + 手动地址 + 代理订阅与节点分配）。其它设置放在下层「专项设置」容器 `id="projectSettingsMount"`（`.wb-set-groups`）中（WorkBuddy 母本下层还包含客户端契约 `#settingsDriftSection` 与计划任务 `#wbSetGroupSchedule`，上层通用设置 `#wbSetGroups` 含出口代理、模型与上下文、流式与超时、账号池与请求 4 组），并自行在 `GET/POST /v1/admin/settings` 扩展字段。
> - **settings 必填字段**：`lbStrategy`、`maxInflightPerSlot`（号池页共用）+ `egressProxyMode`、`egressProxyUrl`（固定出口代理）；其余字段在 `api-contract.json` 中均为可选参考。前端保存时会附带旧默认字段，后端忽略不支持的字段即可。
> - **interactions.json**：已移除模板前端不存在的 项目专属设置控件交互；其余页面交互全部保留。
> - **只读校验**：`node backend-contract/check-contract.mjs --base http://127.0.0.1:<端口>` 需 19/19 通过（含 `GET /api/client-drift` 只读探针）。
> - **跨语言实现**：按 `api-contract.json` 路径/字段实现；Go / Node / Python 等语言均按契约移植通用交互语义，或直接使用本仓库 `../generic-backend/`。
>
> ---

# 统一前端 · 后端接口契约（模板蓝本 / 技术栈无关）

这套交付物解决“新项目快速套用同一套前端”：

- **前端 1:1 固定**：`../frontend/`（`index.html`、`ui-shell.css`、`ui-shell.js`、`quick-icon.png`），所有页面/样式/主题/交互完全一致，不随项目改动。
- **后端接口契约固定**：本目录（`api-contract.json` + `interactions.json` + `check-contract.mjs`），规定前端调用的路径、方法、请求体、响应字段、语义与全部页面交互映射。
- **通用部分直接复用，专属部分按项目适配**：
  - 零依赖通用后端：`../generic-backend/`（Node.js，可直接复用或按契约移植）。
  - 其它技术栈（Node/Python/Java/Rust…）：不用照搬源码，按本契约实现 HTTP 接口，或直接用零依赖侧车 `../generic-backend/` + 任意语言 adapter；用 `check-contract.mjs` 校验字段、`../deep-check.mjs` 校验六页形状。
- 所有项目最终只需“放前端文件 + 按契约对接后端”，不需要改前端代码。

---

## 1. 三件套怎么用

| 交付包 | 位置 | 用途 |
|---|---|---|
| 前端蓝本 | `frontend/` | 原样放到目标项目 Web 静态目录；`/`、`/ui-shell.css`、`/ui-shell.js`、`/quick-icon.png` 可访问即可 |
| 后端契约 | `backend-contract/` | 目标项目后端按 `api-contract.json` 实现接口，按 `interactions.json` 对齐每个按钮/菜单/开关；`check-contract.mjs` 只读验收 |
| 通用后端参考 | `generic-backend/` | 零依赖 Node.js 实现，按契约复用或移植 |

### 新项目接入步骤（最快路径）

1. 复制前端：
   ```bash
   cp -r frontend/index.html frontend/ui-shell.css \
         frontend/ui-shell.js frontend/quick-icon.png \
         <新项目>/web/
   ```
   项目名/图标调整：套用脚本已按 `--name`/目标目录名替换品牌名；图标直接替换 `frontend/quick-icon.png`。
2. 后端先做最小只读骨架（全部 GET，无数据返回 `[]` / `null` / `0`）：
   - 静态：`/`、`/ui-shell.css`、`/ui-shell.js`、`/quick-icon.png`
   - 启动：`GET /v1/admin/setup-status`、`GET /v1/admin/session`（必须 200 `{ok:true}`）
   - 六页首屏：`GET /admin/api/nav-stats`、`GET /admin/api/quota-auto-sync`、`GET /v1/usage`、`GET /v1/quota`、`GET /v1/admin/overview?range=today`、`GET /v1/admin/logs`、`GET /v1/admin/settings`、`GET /v1/admin/prompts`、`GET /v1/admin/models`、`GET /v1/admin/client-keys`、`GET /v1/admin/groups`、`GET /v1/admin/version`
3. 运行只读契约校验，直到全绿：
   ```bash
   node backend-contract/check-contract.mjs --base http://127.0.0.1:<端口>
   ```
4. 按页面补写操作接口（先设置/模型/网关密钥/日志，再号池凭证与项目专属能力）。
5. 浏览器打开 6 个 hash 页面 + 三态主题复检：`#/overview`、`#/pool`、`#/logs`、`#/models`、`#/gateway`、`#/settings`。

> 新项目：后端可直接复用 `../generic-backend/` 或按 `api-contract.json` 自行实现；项目静态前端以 `frontend/` 为准。

---

## 2. 通用约定

### 2.1 路径与静态资源

- 接口路径相对前端页面所在 `basePath`；部署在站点根时即 `/v1/...`、`/admin/api/...`。
- 子路径部署（如 `/console/`）：导出前端时传 `--base /console/`；后端接口仍按前端 `basePath` 拼接。
- 响应：`Content-Type: application/json; charset=utf-8`；静态 HTML 为 `text/html`。

### 2.2 请求头与免登录

前端 `api()` 固定发送：

```http
Content-Type: application/json
X-Console-CSRF: 1
X-Console-Lang: zh | en
Authorization: Bearer <sessionBearer>   # 仅当页面存在会话令牌时
credentials: same-origin
```

当前 3456 已删除管理台登录校验，`GET /v1/admin/session` 固定 `200 {"ok":true}`。新项目建议沿用免登录（或在内网/反代层做鉴权）；若恢复登录，必须让 `session` 在已登录时返回 200，否则前端会停在登录遮罩。

### 2.3 错误格式

非 2xx 返回：

```json
{ "error": { "message": "可读错误信息", "type": "invalid_request_error" } }
```

前端优先显示 `error.message`；401 会触发登录遮罩，因此免登录项目不要对管理接口返回 401。

### 2.4 实时与全量约定（前端蓝本已固定，后端必须配合）

前端按以下节奏轮询，后端每次必须返回**当前完整列表**，不要做分页/延迟缓存：

| 数据 | 轮询间隔 | 说明 |
|---|---|---|
| 日志 | 1s | `GET /v1/admin/logs` 最新 200 条，前端全量渲染不折叠 |
| 号池额度/状态 | 8s | `GET /v1/usage` 或 `GET /v1/quota` |
| 总览 | 5s | `GET /v1/admin/overview?range=...` |
| 顶栏计数 | 15s | `GET /admin/api/nav-stats` |
| 额度自动同步进度 | 2s | `GET /admin/api/quota-auto-sync` |

### 2.5 字段形状记号

`api-contract.json` 的 `response` 使用轻量形状描述：

- 基本类型：`string` / `number` / `boolean` / `array` / `object` / `any` / `null`
- 联合：`number|null`
- 对象：`{ "field": "string" }`
- 数组元素：`{ "$items": { ... } }`
- 键值映射：`{ "$map": shape }`
- 键名以 `?` 结尾表示可选字段；其余字段必须存在（无数据用 `[]` / `null` / `0` / `""`，不要省略字段）。

---

## 3. 页面 → 接口总表

`common` = 通用语义，可直接复用实现/状态模型；`adapter` = 接口形状固定，但数据源/业务能力必须按项目适配。

### 全局 / 顶栏

| 方法 | 路径 | 复用 | 说明 |
|---|---|---|---|
| GET | `/` `/ui-shell.css` `/ui-shell.js` `/quick-icon.png` | common | 前端静态文件 |
| GET | `/v1/admin/setup-status` | common | `{ok,needsSetup}`；免登录项目固定 `needsSetup:false` |
| GET | `/v1/admin/session` | common | `{ok:true}`；前端启动探测 |
| GET | `/admin/api/nav-stats` | common | `{pool:[启用,总数], logs, models:[启用,总数], gateway, version, runtime?}` |
| GET | `/admin/api/quota-auto-sync` | common | `{ok,intervalMinutes,running,lastRunAt?,completedAt?,total?,done?}` |
| POST | `/admin/api/quota-auto-sync` | adapter | `{intervalMinutes}` 或 `{action:"refresh-all"}` |

### 总览 `#/overview`

| 方法 | 路径 | 复用 | 说明 |
|---|---|---|---|
| GET | `/v1/admin/overview?range=today\|7d\|30d` | common | `totals`、`trend[]`（today 4h×6 / 7d 24h×7 / 30d 24h×30 自然日桶）、`earliestLogAt`（最早日志毫秒时间戳，用于提示历史覆盖范围）、`byModel/byRoutedModel/byAccount/byAccountCredit`（requests 为全量已完成请求数，含 tokens/totalTokens/credit）`/byKey/byIp`、`recent[]`（status 为正整数 HTTP 码，运行中 state='running' 且 ok=false）`、runtime`、`runtimeMemory`、`upstreamAnomalies`、`groups`、`keyPool` |
| GET | `/v1/admin/logs` | common | 默认返回最新 ≤200 条 `{logs[]}`；支持可选 `?range=today\|7d\|30d&status=error&limit=500` 返回该范围内日志（最多 1000 条）及 `totalMatched`（供总览「错误 N」跳转与按范围查看最近请求） |
| GET | `/v1/admin/logs/:id` | common | 日志详情（`req_<hex>`），含 `messageCount/imageCount/toolNames/fingerprint/attempts` |

### 号池 `#/pool`

| 方法 | 路径 | 复用 | 说明 |
|---|---|---|---|
| GET | `/v1/usage` | common | 设置、号池快照、分组、亲和、运行时、用量总计 |
| GET | `/v1/quota?force=1&slotIds=a,b` | adapter | 刷新/读取上游额度并映射为 `accounts[].quota`；同时返回 `keyPool/groups/settings/gatewaySessionUsage` |
| POST | `/v1/admin/keys` | adapter | 新增凭证 `{apiKey,enabled?,label?,proxyUrl?,chatAgentId?,group?}`（apiKey 支持账号 JSON / `workbuddy:uid|access|refresh|domain` / 纯 WorkBuddy access token） |
| PATCH/DELETE | `/v1/admin/keys/:slotId` | adapter | 启用/停用/备注/分组/代理/Agent/清冷却/删除 |
| POST | `/v1/admin/keys/batch` | adapter | `action: enable\|disable\|delete\|recheck\|set-group\|set-proxy` |
| POST | `/v1/admin/keys/:slotId/recheck` | adapter | 重新检测恢复调度 |
| POST | `/v1/admin/keys/export` | adapter | 导出 `{ok,exportedAt,version,credentials:[...]}`（兼容旧版）+ `account_count`、`exported_data:[...]`（Cockpit Tools 兼容格式） |
| POST | `/v1/admin/keys/import-json` | adapter | 导入凭证数组/`{credentials}`/`{exported_data}`/`{account_count,exported_data}`/`{accounts}`/Cockpit Tools 整份自动备份/单对象 |
| GET/POST | `/v1/admin/keys/local-import/preview`、`/v1/admin/keys/local-import` | adapter | 项目专属：本机客户端登录态导入 |
| POST | `/v1/admin/keys/clear-cloud-sessions` | adapter | 批量清理云会话（前端批量操作） |
| POST | `/v1/admin/keys/sync-agents` | adapter | 批量同步 Agent |
| GET | `/v1/admin/keys/:slotId/agents` | adapter | 该凭证可用 Agent 列表与绑定 |
| POST | `/v1/admin/keys/:slotId/agents/ensure`、`/agents/update` | adapter | 确保/更新绑定 Agent |
| POST | `/v1/admin/oauth/discovery-url`、`/oauth/start`、`/oauth/complete` | adapter | OAuth PKCE 授权导入（项目专属） |
| GET | `/v1/admin/oauth/status?flowId=` | adapter | OAuth 流程状态轮询 |
| GET/POST | `/v1/admin/groups`、`PATCH/DELETE /v1/admin/groups/:name` | common | 分组增删改查；重命名同步更新凭证/密钥分组 |

### 日志 `#/logs`

| 方法 | 路径 | 复用 | 说明 |
|---|---|---|---|
| GET | `/v1/admin/logs` | common | 1s 轮询，全量最新 200 条 |
| GET | `/v1/admin/logs/:id` | common | 追踪详情抽屉 |
| POST | `/v1/admin/logs/clear` | common | 清空日志 |

### 模型 `#/models`

| 方法 | 路径 | 复用 | 说明 |
|---|---|---|---|
| GET | `/v1/admin/models` | adapter | `{models:[{id,callId?,rate?,displayName,enabled,pool,parameters?,parameterSpecs?}], disabledModels:[...]}`（`callId` 为带倍率的调用名如 `deepseek-v4.1-flash-0.11`，`rate` 为倍率如 `x0.11`；只给 `rate` 时通用后端自动推导 `callId`） |
| POST | `/v1/admin/models/batch` | common | `{action: enable\|disable\|enable_all\|set_only_enabled, models?, allCatalogIds?}` |

### 网关 `#/gateway`

| 方法 | 路径 | 复用 | 说明 |
|---|---|---|---|
| GET | `/v1/admin/client-keys` | common | `{clientKeys:[...], groups:[...]}` |
| POST | `/v1/admin/client-keys` | common | 创建密钥，响应含一次性 `rawToken` |
| PATCH/DELETE | `/v1/admin/client-keys/:id` | common | 修改（含 `resetRequests`）/删除 |
| GET | `/v1/admin/client-keys/:id/reveal` | common | 返回明文 `{ok,token}` |
| POST | `/v1/admin/client-keys/batch` | common | `{action:enable\|disable\|delete, ids}` |
| POST | `/v1/admin/client-keys/purge-expired` | common | 清理已过期密钥 |

### 设置 `#/settings`（单页，无二级 tab）

| 方法 | 路径 | 复用 | 说明 |
|---|---|---|---|
| GET/POST | `/v1/admin/settings` | common | 读取/局部 patch 设置；写后立即热生效 |
| GET | `/v1/admin/prompts` | adapter | 内置/当前生效提示词巡检；无提示词体系返回 `items:[]` |
| POST | `/v1/admin/affinity/clear` | adapter | 清空会话亲和绑定 |
| POST | `/v1/admin/playground` | adapter | 在线拨测，返回 OpenAI Chat Completions 兼容 JSON |
| GET | `/v1/admin/version`（可 `?force=1` 或 POST） | adapter | 版本与自更新能力 |
| POST | `/v1/admin/update/apply`、`/v1/admin/update/rollback` | adapter | 自更新/回滚；非自更新项目返回不可用即可 |

完整逐字段形状见 [`api-contract.json`](./api-contract.json)（`sharedShapes` 定义了 `keyPoolSlot`、`settings`、`logSummary`、`clientGatewayKey`、`groupSummary` 等复用形状）。每个页面控件/菜单/弹窗的逐项交互映射见 [`interactions.json`](./interactions.json)。

---

## 4.5 全量交互矩阵（`interactions.json`）与“不做假功能”细则

`interactions.json` 把蓝本前端每个可交互元素映射到接口与要求，字段：

- `reuse`：`common`（通用逻辑，换项目基本照搬）/ `adapter`（接口形状固定，数据源或上游能力按项目适配）/ `frontend-only`（纯前端本地交互）/ `optional`（旧登录等可选能力）。
- `endpoints`：该交互会调用的 `METHOD /path`（与 `api-contract.json` 一致，校验器会检查引用完整性）。
- `behavior` / `acceptance`：必须发生的真实后端行为与验收口径。

### 4.5.1 必须遵守的通用规则

1. **禁止假功能**：任何按钮/菜单/开关/弹窗确认都必须调用真实接口并改变后端状态或实际请求链路；后端不得硬编码 `ok:true` 而不执行动作，不得返回 mock 的额度/模型/Agent/会话/探测结果。
2. **项目不具备的专属能力**：接口返回可读错误 `{error:{message,type}}`（4xx/501），前端 toast 会展示 `error.message`；只读列表可返回空数组 + 明确空态。禁止静默假成功。
3. **写后刷新**：写接口返回更新后的完整快照字段（`keyPool` / `clientKeys` / `groups` / `settings` 等），并且紧接的 GET 必须反映最新状态。
4. **实时全量**：日志 1s 返回最新 ≤200 条全量；号池 8s、总览 5s、顶栏 15s、自动同步进度 2s；不做分页/延迟。
5. **出口代理必须真实**：`proxyUrl` 必须持久化、格式校验（非法 400 `invalid_proxy_url`）、掩码回显（`maskedProxy`），并作用于该凭证的**全部上游出站流量**（推理 WS/HTTP、OAuth 刷新、额度同步、Agent 列表/创建/更新、云会话清理、附件上传等）；修改/清空后淘汰该账号亲和、预热与待命缓存并重建；留空即恢复直连。**禁止只存字段展示不用于连接。**
6. **设置项必须真实生效**：设置页每个控件调用 `POST /v1/admin/settings` 局部 patch，保存后立即热更新对应行为；项目适配层把字段映射到自身等价配置。若项目确实不支持某字段，必须返回明确错误并说明，不得返回成功却无效果。
7. **凭证三栏齐全**：添加凭证弹窗固定保留 OAuth 授权 / Token·JSON / 本地导入 三栏（Token·JSON 栏同时支持纯 access token 逐行导入与账号 JSON/文件导入）；导出/导入兼容 Cockpit Tools 格式（`account_count`/`exported_data[]`）；各项目可替换各栏的上游实现，但接口路径、字段与前端交互保持一致。

### 4.5.2 截图重点区域逐项对照

#### A. 添加凭证弹窗（三栏都必须有、都必须接真实后端）

| 栏 | 前端交互 | 后端接口 | 复用 | 新项目适配要点 |
|---|---|---|---|---|
| OAuth 授权 | 打开该栏自动生成授权链接（形如 `https://www.workbuddy.cn/login?platform=workbuddy&state=...`，600s 有效）→ 展示链接/复制按钮/“在浏览器中打开”（普通·无痕·复制三选）→ 每 2s 轮询状态 → 完成后自动入池并关闭弹窗刷新 | `POST /v1/admin/oauth/start`、`GET /v1/admin/oauth/status?flowId=` | adapter | 可换成项目自身 OAuth/设备码流程，但需返回 `flowId/authUrl`，并在 `status=completed` 时真实写入账号池；不支持时必须报错，不能假成功 |
| Token / JSON | 同一栏内：textarea 粘贴纯 WorkBuddy access token（每行一个）、账号 JSON 或 `workbuddy:<uid>\|<accessToken>\|<refreshToken>\|<domain>`；也可选择/拖入 JSON 文件（支持 Cockpit Tools 导出格式）；确认导入 | 纯 token/字符串逐行 `POST /v1/admin/keys`（`apiKey` 传该行）；JSON（对象/数组/文件）`POST /v1/admin/keys/import-json` | adapter | 纯 access token 由后端调 WorkBuddy `GET {AuthBase}/v2/plugin/accounts`（`X-Client-Platform: workbuddy`）换取 uid/nickname 等信息后写入，取不到过期时间时 `expiresAt=0`；JSON 导入支持数组 / `{credentials:[...]}` / `{exported_data:[...]}` / `{account_count,exported_data}` / `{accounts:[...]}` / Cockpit Tools 整份自动备份 / 单对象，去重合并已有凭证、返回 `imported/added/updated/skipped/errors`、同步额度；非法输入 400 |
| 本地导入 | 点击扫描本机账号 → 列表勾选（默认勾选未在池中且未过期）→ 导入并同步 | `GET /v1/admin/keys/local-import/preview`、`POST /v1/admin/keys/local-import` | adapter | 预览只返回非敏感元数据，绝不返回 token/cookie；不支持本机发现时返回 `supported:false,accounts:[]` 可读说明 |
| 更多选项 | 备注 / 分组 / 初始状态 / 独立代理 / 自定义 Agent | 随对应创建接口传入 `label/group/enabled/proxyUrl/chatAgentId` | common/adapter | 这些字段必须真实写入账号 slot，其中代理见下方强制要求 |

#### B. 行内“管理”菜单（`配置出口代理` 必须前后端真实）

| 菜单项 | 接口 | 复用 | 必须真实发生的行为 |
|---|---|---|---|
| 编辑备注 | `PATCH /v1/admin/keys/:slotId` `{label}` | adapter | 持久化备注，空串清除；号池/日志账号显示同步更新 |
| 配置出口代理 | `PATCH /v1/admin/keys/:slotId` `{proxyUrl}` | adapter | 校验 http/https/socks5/socks5h/ss 及简写（SS 仅允许 aes-128-gcm / aes-256-gcm / chacha20-ietf-poly1305）；持久化；`statusSnapshot` 返回 `maskedProxy`；作用于该凭证全部上游出站流量（优先于设置页全局出口代理）；留空清除该账号独立代理并跟随设置页全局出口代理；淘汰预热/亲和缓存并重建 |
| 立即解封冷却 | `PATCH /v1/admin/keys/:slotId` `{clearCooldown:true}` | adapter | 清零冷却与连续失败计数并恢复调度 |
| 移除凭证 / 删除冻结凭证 | `DELETE /v1/admin/keys/:slotId` | adapter | 二次确认后删除并持久化 |

> 2026-12-21：行内管理菜单「绑定自定义智能体」入口已收敛；当前前端仍保留 `sync-agents` 批量同步调用与相关文案（见 interactions 对应条目），以实际前端与 `/v1/admin/keys/sync-agents` 契约为准。
>
> 代理真实性相关字段与交互口径见 `api-contract.json` 与 `interactions.json`。

#### C. “更多”菜单与批量栏

| 入口 | 接口 | 复用 | 行为 |
|---|---|---|---|
| 导出凭证 (JSON) | `POST /v1/admin/keys/export` | adapter | 按 勾选>筛选>全部 导出；响应含旧版 `credentials[]` 与新版 `account_count`/`exported_data[]`（Cockpit Tools 兼容），前端下载文件为裸账号对象数组 `[exported_data...]`（与 Cockpit Tools 自身导出格式一致，可直导），文件名 `workbuddy_accounts_YYYY-MM-DD.json` |
| 分组管理 | `GET/POST /v1/admin/groups`、`PATCH/DELETE /v1/admin/groups/:name` | common | 分组增删改查；重命名级联账号与网关密钥绑定 |
| 重测异常凭证 | `POST /v1/admin/keys/batch` `{action:"recheck",slotIds}` 或单条 `POST /v1/admin/keys/:slotId/recheck` | adapter | 真实清冷却/探活/重拉额度，返回 `okCount/failedCount/reports` |
| 清理冻结凭证 (N) | `POST /v1/admin/keys/batch` `{action:"delete",slotIds}` | adapter | N 为真实冻结数量，0 时按钮禁用；只删冻结账号 |
| 批量栏 启用/停用/删除 | `POST /v1/admin/keys/batch` `{action:enable\|disable\|delete,slotIds}` | adapter | 二次确认后批量生效 |
| 批量栏 分配分组 | `POST /v1/admin/keys/batch` `{action:"set-group",slotIds,group}` | common | 新建或复用分组并批量归组；`group:null` 移回全局池 |
| 批量栏 设置代理 | `POST /v1/admin/keys/batch` `{action:"set-proxy",slotIds,proxyUrls}` | adapter | 单条统一/多行轮询分配；`""`/`direct`/`直连` 清除独立代理并跟随设置页全局出口代理；非法代理 400 不部分生效 |
| 批量栏 重测/导出 | 同上对应接口 | adapter | 与“更多”菜单共用实现 |
| 行内 刷新 | `GET /v1/quota?force=1&slotIds=<id>` | adapter | 真实刷新该账号额度/云端会话，失败显示 `accounts[0].error` |
| 账号启停 / 分组标签 / 全选 / 搜索 / 状态多选 / 排序 | `PATCH /v1/admin/keys/:slotId` / 本地筛选 | adapter/frontend-only | 启停即时持久化并刷新额度；筛选全量本地执行不丢行 |

> 2026-12-21：前端仍保留 `sync-agents` 调用与相关文案（见 interactions 对应条目），接口 `/v1/admin/keys/sync-agents` 需按 adapter 实现，不支持返回 501 可读错误。

#### D. 设置页控件 → 字段 → 真实效果（模板蓝本）

模板设置页固定只保留「出口代理」折叠块（默认收起为一行，点击标题展开/收起）；其余设置属于项目专属，由项目追加到 `#projectSettingsMount` 并自行扩展 `GET/POST /v1/admin/settings` 字段。

| 控件 | 请求字段（`POST /v1/admin/settings`） | 复用 | 期望真实效果 |
|---|---|---|---|
| 出口代理折叠标题行 | 纯前端交互（`aria-expanded` 同步，默认收起） | frontend-only | 默认只显示一行「出口代理」+ 当前模式摘要 + 箭头，点击展开/收起，不平铺显示一堆设置行 |
| 出口代理模式 | `egressProxyMode` (`system\|manual`) | adapter | 跟随系统：使用环境代理（HTTPS_PROXY / HTTP_PROXY / ALL_PROXY，遵循 NO_PROXY）；手动配置：未设独立代理的账号走 `egressProxyUrl`；单账号独立代理始终优先 |
| 手动出口代理地址 | `egressProxyUrl` | adapter | 校验后持久化；手动模式下留空=直连（不回退系统代理）；修改后清额度缓存并丢弃预热/待命/亲和连接热重建 |
| 代理订阅与节点分配 | `GET/POST /v1/admin/proxy/subscriptions`、`PATCH/DELETE /v1/admin/proxy/subscriptions/:id`、`POST .../refresh`、`POST .../probe`、`POST .../apply`、`POST .../clear` | adapter | 添加/刷新/删除订阅并解析节点（HTTP/HTTPS/SOCKS5/SS 列表、Base64、Clash YAML http/socks5/ss）；添加/刷新及后台定时刷新自动检测节点可用性；一键添加仅用可用节点且每节点最多 5 账号、一账号一节点；支持一键取消 |
| 项目专属设置（由项目添加到 `#projectSettingsMount`） | 项目自定义字段（如 `fooEnabled` / `fooMode`） | common/adapter | 项目按需要在 `GET/POST /v1/admin/settings` 扩展、持久化并热生效；不得删除固定出口代理区块；保存失败不显示成功 |
| 号池页共用设置（非设置页固定行） | `lbStrategy`、`maxInflightPerSlot` | common/adapter | 号池页下拉即时局部 patch `POST /v1/admin/settings` 并热生效，刷新后回填 |

> 模板前端不包含 项目专属设置控件（无痕隐私、任务流、提示词集、粘性亲和、恢复默认等）；如目标项目需要同类能力，请作为项目专属设置添加到 `#projectSettingsMount` 并自行对接后端字段。

#### F. 全局出口代理与代理订阅（设置页固定区块）

**出口代理优先级（必须严格按此实现）：**

1. 单账号「管理 → 配置出口代理」/ 批量设置 / 订阅分配写入的 `proxyUrl`（走单账号，始终优先）。
2. 设置页 `egressProxyMode = manual` 时的全局 `egressProxyUrl`；手动模式留空 = 直连（不回退系统代理）。
3. 设置页 `egressProxyMode = system` 时跟随系统环境代理 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`（遵循 `NO_PROXY`、回环直连）。
4. 以上都没有则直连。

> 说明：所有模式对回环目标（localhost / 127.0.0.1 / ::1）都直连跳过代理；`NO_PROXY` / `no_proxy` 命中同时作用于 `system` 与 `manual` 全局代理（单账号显式 `proxyUrl` 不绕过）。

- 设置持久化到 `pool-state.json` 并可镜像到 `.env`（`EGRESS_PROXY_MODE`、`EGRESS_PROXY_URL`）；修改全局代理立即清空额度缓存并丢弃预热/待命/亲和会话热重建连接。
- 设置页固定区块：默认折叠为一行「出口代理」标题行（显示当前模式摘要与展开箭头，`aria-expanded` 同步，点击展开/收起下拉配置，避免把一堆设置行平铺出来）；展开后包含出口代理模式下拉（跟随系统 / 手动配置）、手动地址输入（失焦/回车自动保存，系统模式禁用并置灰）、代理订阅“管理订阅”按钮与订阅/节点计数。
- **订阅管理弹窗**：粘贴订阅 URL（或直接粘贴节点列表/Base64/Clash 内容）+ 可选名称 → `+ 添加订阅`；后端拉取解析（单订阅 2MB / 15s 超时，经全局/系统代理），视图只返回 `maskedUrl/maskedProxy`，不返回明文凭据。支持：
  - 纯文本节点列表：`http/https/socks5/socks5h://...`、`host:port`、`host:port:user:pass`、`user:pass@host:port`，支持 `#节点名` 或 `节点名 | URL`；
  - Base64 订阅正文（自动解码后再解析）；
  - Clash YAML `proxies:` 中的 `http/https/socks5/socks5h/ss`（含 `cipher`/`password`）节点（含 inline/block map）；
  - `ss://` SIP002 链接（Base64 或明文 `method:password`，支持 AES-128-GCM / AES-256-GCM / ChaCha20-IETF-Poly1305）；
  - JSON 数组/对象。
  - 不支持的协议（`vmess/vless/trojan/ssr/hysteria*` 或不受支持的 SS 加密方式）记入 `skipped` 并展示原因；无可用节点返回 400 `no_proxy_nodes`。
- **节点可用性检测与定时刷新**：添加/更新/刷新订阅后立即探测全部节点（经节点 `HEAD/GET https://quick.aws.com/`，默认 6s 超时、并发 8，可用 `PROXY_PROBE_URL` / `PROXY_PROBE_TIMEOUT_MS` / `PROXY_PROBE_CONCURRENCY` 调整）；节点返回 `healthy` / `latencyMs` / `checkedAt` / `healthError`，订阅返回 `healthyCount/unhealthyCount/unprobedCount/lastProbedAt`。后台定时器按 `PROXY_SUB_REFRESH_MINUTES`（默认 30 分钟，≥5 分钟，0 关闭）自动重新拉取订阅并重新检测节点；启动时自动检测尚无健康状态的旧节点。也可手动 `POST /v1/admin/proxy/subscriptions/:id/probe`。
- **一键添加节点到账号弹窗**：只允许选择可用节点（`healthy=true`；不可用节点禁用跳过；健康状态未知时后端先自动探测）；目标范围支持全部已启用 / 仅未设置独立代理的已启用 / 全部账号。一键 `POST /v1/admin/proxy/subscriptions/:id/apply`：
  - 每个节点最多分配 **5 个账号**（`maxPerNode=5`），每个账号仅分配 1 个节点；
  - 按节点列表顺序轮询（账号少于节点时一账号一节点）；
  - 目标账号超过 `可用节点数 × 5` 时仅前 `maxAccounts` 个账号被分配，其余在 `unassigned` 返回，不覆盖也不删除其代理；
  - 后端真实写入独立 `proxyUrl`、淘汰缓存/预热并持久化，返回 `affected/changed/nodeCount/unhealthySkipped/maxPerNode/maxAccounts/requestedTargets/unassigned/assignments`；无目标返回 400 `no_target_accounts`，选中节点全部不可用返回 400 `no_healthy_proxy_nodes`。
- **一键取消**：`POST /v1/admin/proxy/subscriptions/:id/clear` 清除分配给该订阅的账号独立代理（后端用 `assignedProxies` 跟踪 账号→节点 URL，即使订阅刷新/节点轮换后仍能清掉旧节点代理；也兼容匹配当前节点 URL；可选 `slotIds` 限定范围），清空后跟随设置页全局出口代理；手动改过的代理或其他订阅代理不触碰，返回 `cleared/affected/assignments`。
- 刷新订阅：`POST .../refresh` 重新拉取解析并返回最新节点列表（含健康检测）；拉取失败保留旧节点、记录 `lastError` 并返回 502。删除订阅不会自动清除已分配到账号的独立代理（需先一键取消）。

#### E. 其他页面交互

- **总览**：时间范围 `GET /v1/admin/overview?range=today|7d|30d`（5s 轮询）；分布 5 维度切换本地；最近请求筛选本地 + 点击行 `GET /v1/admin/logs/:id`；异常跳转号池、查看全部日志、引导“添加凭证/查看调用密钥”均为真实 tab/hash 切换；`storageWarning` 等横幅来自接口。
- **日志**：1s 全量 `GET /v1/admin/logs`；快捷 chips/筛选/搜索/聚合基于返回字段；清空 `POST /v1/admin/logs/clear`；抽屉 `GET /v1/admin/logs/:id`。
- **模型**：`GET /v1/admin/models` 真实目录；单开关/批量启用禁用/全部启用/设为白名单 `POST /v1/admin/models/batch`；别名折叠为本地展示。
- **网关**：密钥 CRUD + reveal + 批量 + 清理过期（`/v1/admin/client-keys*`）；接入示例/复制/在线测试用 `GET reveal` + `GET models` + `POST /v1/admin/playground`，测试响应来自真实推理上游。
- **全局**：hash 路由、主题三态（localStorage）、语言切换（localStorage + `X-Console-Lang`）、顶栏计数 `GET /admin/api/nav-stats`（15s）、版本更新 `GET /v1/admin/version` + `POST /v1/admin/update/apply|rollback`、启动探测 `setup-status` + `session`。
- **可选旧鉴权**：`POST /v1/admin/setup`、`POST /v1/admin/login`、`POST /v1/admin/logout`、`POST /v1/admin/password`、`/admin/api/auth/*` 已列入契约 `optional`；免登录项目只需保证 `GET /v1/admin/session` 返回 200 `{ok:true}`。

### 4.5.3 新项目后端适配顺序建议

1. 先按 `api-contract.json` 做全套只读 GET 骨架并跑 `check-contract.mjs` 通过。
2. 按 `interactions.json` 的 `reuse=common` 项实现通用交互：设置存储、网关密钥、分组、模型权限、日志、总览聚合、导航统计。
3. 再按 `interactions.json` 的 `reuse=adapter` 逐项替换：凭证四入口、出口代理、Agent/云会话、额度、模型目录、拨测、提示词、自更新。
4. 每完成一组，用 `interactions.json` 的 `acceptance` 对照页面实际点击验证；不支持的专属能力返回明确错误，不做假成功。

---

## 4. 通用层 vs 项目适配层

### 4.1 可直接通用的后端职责（换项目基本不改语义）

1. **静态资源托管**：4 个前端文件与 SPA 入口（hash 路由无需后端回退）。
2. **接口外壳**：JSON 解析/输出、错误包络 `{error:{message,type}}`、同源校验、免登录 `session`。
3. **设置存储**：`GET/POST /v1/admin/settings` 的字段模型与局部 patch、持久化、热生效回调。
4. **网关密钥管理**：`client-keys` CRUD、批量启停/删除、过期清理、明文 reveal、请求统计 `stats`、模型白名单、分组绑定、并发/配额限制字段。
5. **账号分组**：分组增删改查、凭证/密钥绑定计数、重命名级联。
6. **日志存储与查询**：环形/上限 200 条摘要、详情、清空；字段口径见 `logSummary` / `logDetail`。
7. **模型权限存储**：模型启停白名单持久化（目录来源由适配层提供）。
8. **总览聚合与账本**：按时间范围聚合请求/Token/错误/缓存命中、趋势分桶、最近请求、运行时内存快照；异常统计无数据返回零值结构。
9. **号池状态模型**：`keyPoolSlot`、`groupSummary`、`usageTotals`、`runtimeStats` 的字段结构（数据由项目适配层填充）。
10. **额度自动同步状态机**：间隔配置、进度轮询、立即刷新触发。
11. **契约校验工具**：`check-contract.mjs`。

> 这些职责已在零依赖侧车 `../generic-backend/` 中实现；其它技术栈可直接按契约对接。

### 4.2 必须按项目适配的部分

| 能力 | WorkBuddy Go 参考实现 | 新项目要做什么 |
|---|---|---|
| 凭证/账号来源 | `gw/internal/server/contract_keys.go`、`accounts_import.go`、`accounts_export.go`、`account_edit_api.go` | 映射项目自己的账号/凭证；保留 `slotId/label/enabled/healthy/maskedKey/quota` 字段 |
| 上游额度刷新 | `gw/internal/server/quota_sync.go`、`internal/quota/` | 实现 `GET /v1/quota`（`force=1` 刷新上游）并填 `accounts[].quota`；没有额度体系返回空或全 0 |
| OAuth / 本机导入 / Agent / 云会话 | `gw/internal/server/contract_oauth.go`、`contract_agents.go`、`contract_cloudsessions.go` | 有则对接；无则返回 501 `{error:{message,type}}` 可读错误，前端 toast 提示但不影响其它页面 |
| 模型目录来源 | `gw/internal/server/contract_gateway.go`、`internal/models/` | 返回项目实际可用模型列表，字段按 `modelEntry` |
| 推理请求 / 拨测 | `gw/internal/forward/`、`internal/quota/modelshape.go` | `POST /v1/admin/playground` 调项目自己的推理入口，返回 OpenAI Chat 兼容 JSON |
| 提示词内容 | `gw/internal/server/contract_prompts.go` | 按项目提示词体系填 `items`；没有就空数组 |
| 用量账本/日志写入 | `gw/internal/server/contract_data.go`、`internal/logs/`、`internal/usage/` | 在请求链路追加 `data/console/logs.jsonl` 行；字段按 `logSummary` |
| 版本与自更新 | `gw/internal/server/admin_sys.go`、`admin_ops.go` | 换成项目发布源；不支持就返回 `hasUpdate:false, selfUpdate:{enabled:false,canApply:false,canRollback:false}` |

### 4.3 前端 1:1 的边界

- 不修改 `index.html` / `ui-shell.css` / `ui-shell.js` 的交互、布局、样式与轮询节奏。
- 项目名/图标通过导出参数 `--name` / `--icon` 生成；版本号由后端 `/admin/api/nav-stats`、`/v1/admin/version` 返回。
- 任何页面缺失字段都通过后端补字段解决，不在前端做项目分支。

---

## 5. 契约校验器

```bash
node backend-contract/check-contract.mjs --base http://127.0.0.1:3456
node backend-contract/check-contract.mjs --base http://127.0.0.1:8080 --json > report.json
```

- 启动时同时校验 `interactions.json` 中引用的每个 `METHOD /path` 都存在于 `api-contract.json`（契约自洽检查）。
- 只发送 `GET` 与静态资源请求；不会调用写接口，也不会触发 `GET /v1/quota?force=1` 强制刷新。
- 检查项：HTTP 200、`Content-Type`、JSON 合法性、契约顶层/嵌套必填字段与类型、静态资源非空。
- 输出 `PASS/FAIL` 与失败路径（如 `$.items[2].id: 缺少字段`）；退出码 `0` 全通过、`1` 有失败。
- 对任意语言后端都适用（Go/Python/Java/… 只要 HTTP 接口可访问）。

### 最小只读响应示例

```json
// GET /v1/admin/session
{ "ok": true }

// GET /admin/api/nav-stats
{ "pool": [0, 0], "logs": 0, "models": [0, 0], "gateway": 0, "version": "1.0.0",
  "runtime": { "status": "运行中", "uptimeSec": 0, "cpuPct": 0, "memPct": 0 } }

// GET /v1/admin/settings
{ "ok": true, "settings": { "lbStrategy": "quota-aware", "maxInflightPerSlot": 2,
  "egressProxyMode": "system", "egressProxyUrl": "" } }
```

（示例仅列模板必填字段：`lbStrategy`、`maxInflightPerSlot`、`egressProxyMode`、`egressProxyUrl`；其余字段均为可选/项目专属，完整字段见 `api-contract.json`。）

---

## 5.1 客户端契约接口（v1.1.0 新增，对应前端顶栏徽章与设置页第一分组）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/client-drift[?force=1]` | 返回本地客户端 `app.asar` 语义指纹 vs `client_baseline.json` 结论 + 官网最新版本核对，字段含 `badge_level(ok\|warn\|error)`、`consistent`、`reasons`、`headline`、`items[{key,level,title,detail,action}]`、`snapshot`、`baseline`、`remote`。**已设 `probe: true`**（只读探针共 19 项） |
| POST | `/api/client-drift/recheck` | 「重新检测」：强制穿透缓存重检，响应同 GET |
| POST | `/api/client-drift/rebaseline` | 「一键更新基线」：存在 error 级漂移必须拒绝（`ok:false + reason`）；允许时旧基线自动备份为 `client_baseline.json.bak-YYYYmmdd-HHMMSS`，返回 `{ok, old_version, new_version, backup, result}` |

参考实现：`generic-backend/lib/client-contract.mjs`（与 目标网关项目 Go `gw/internal/drift` 同构，已对线上 40790 逐字段核对一致）。

---

## 6. 交付检查清单

- [ ] 前端 4 个文件可由目标后端在 `/`、`/ui-shell.css`、`/ui-shell.js`、`/quick-icon.png` 访问。
- [ ] `node backend-contract/check-contract.mjs --base <地址>` 19/19 通过（含 `/api/client-drift` 探针）。
- [ ] 打开 `#/overview`、`#/pool`、`#/logs`、`#/models`、`#/gateway`、`#/settings` 无 404/401/控制台报错。
- [ ] 三态主题（跟随系统 / 浅色 / 深色）切换正常，浅色/深色无横向溢出。
- [ ] 每个页面按钮的写接口按 `api-contract.json` 返回 `{ok:true,...}`，写后刷新数据一致。
- [ ] 日志 1s、号池 8s、总览 5s、顶栏 15s 实时刷新，列表全量展示（日志最多 200 条）。
- [ ] 项目专属能力（OAuth/本机导入/Agent/云会话/自更新）不可用时，对应接口给出可读错误，不影响其它页面。
