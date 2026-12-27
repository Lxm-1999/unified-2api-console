# 适配层规格（ADAPTER_SPEC）

通用后端（`generic-backend/server.mjs`）已实现全部 `reuse=common` 接口 + 账号元数据 CRUD（无 adapter 时内置账号存储 `accounts.json`）+ 代理订阅全套 + 额度自动同步；本文件定义 **项目适配层（adapter）** 需要实现的接口、数据文件格式，以及和 WorkBuddy Go 参考实现的对应关系。

> 两种模式：
> - **模式 B（未配置 adapter）**：通用后端自带账号存储（`POST /v1/admin/keys` / `import-json` 写入 `accounts.json`），keys CRUD / 分组 / 代理订阅 / 自动同步 / 日志 / 总览 / 模型启停 / 网关密钥全部可用；无真实上游额度刷新。
> - **模式 A（配置 adapter）**：`/v1/quota`、`/v1/admin/models`、`/v1/admin/keys*` 等按 `reuse=adapter` 转发到 adapter（项目接管账号/额度/登录）；代理订阅、额度自动同步、通用聚合仍由通用后端处理（自动同步会调用 adapter `/v1/quota?force=1`）。

## 1. adapter.json

> **转发开关（重要）**：`adapter.json` 默认只把项目专属只读接口转发到 adapter；`/v1/admin/keys*` 只有在配置中显式声明 `"fullProxy": true`（整站代理，控制台仅做前端壳）或 `"keysOwnedByAdapter": true`（账号存储由 adapter 接管）时才转发；`"proxyPrefixes": ["/v1/admin/keys"]` 可只代理指定前缀。否则 `/v1/admin/keys*` 走通用后端内置 `accounts.json` CRUD。适配层 profile 模式（`adapter.profile.mjs`）的 `contract-proxy` 生成配置会自动写 `fullProxy:true`。


项目根 `adapter.json`（`install.mjs` 会生成）：

```json
{
  "baseUrl": "http://127.0.0.1:40791",
  "timeoutMs": 30000,
  "token": "",
  "capabilities": []
}
```

- `baseUrl` 为空：不转发；项目专属只读探针返回合法空态，写操作返回 501 `adapter_not_configured`；`/v1/admin/keys*` 使用通用后端内置账号存储（模式 B）。
- 配置后：通用后端把下表路径原样转发到 `baseUrl`（方法、查询串、JSON 请求体、`X-Console-CSRF`/`X-Console-Lang` 头），并原样返回状态码与响应体。
- 适配服务可用任何语言/框架；请求/响应字段严格按 `backend-contract/api-contract.json`。
- 错误统一：`{ "error": { "message": "可读中文原因", "type": "snake_case_type" } }`，HTTP 4xx/5xx；不支持的专属能力返回 `501 not_supported`，禁止假成功。

## 2. 适配层端点清单

> 形状以 `backend-contract/api-contract.json` 为准（按 `id` 搜索即可）；下表给用途与必做程度。

### 2.1 额度与账号（必做）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/quota` | 号池唯一数据源。返回 `accounts[]`（`slotId`、`label`、`enabled`、`healthy`、`maskedKey`、`group`、`quota`、`identity`、`proxyUrl`…）与 `keyPool[]`、`groups[]`、`settings`。查询参数：`force=1` 强制刷新上游额度、`slotIds=...` 分片刷新、`includeDisabled=1`。通用后端用它填充 `/v1/usage`、总览、导航统计、分组统计（缓存 3 秒） |
| POST | `/admin/api/quota-auto-sync` | **通用后端已实现**：`{intervalMinutes:N}` 设置间隔（0 关闭，0-1440）或 `{action:"refresh-all"}` 立即刷新；有 adapter 时调 `GET /v1/quota?force=1` 并把额度合并回 `accounts.json`（slotId 匹配时）。无需 adapter 再实现 |

### 2.2 模型目录（必做）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/admin/models` | 返回 `{models:[{id,callId?,rate?,displayName,enabled,pool,...}], disabledModels:[...]}`。`id` 为真实模型 id，`callId` 为带倍率的调用名（如 `deepseek-v4.1-flash-0.11`），`rate` 为倍率原文（如 `x0.11`）；前端模型名列显示 `displayName \|\| id`、下方请求名 chip 显示并复制 `callId \|\| id`、倍率列显示 `rate` 且支持排序与 `callId` 搜索。未给 `callId` 时通用后端会按 `rate`/`credits` 中的 `x<数字>` 自动推导。通用后端把目录与 `model-state.json` 合并后输出给前端；`POST /v1/admin/models/batch` 由通用后端处理并写 `model-state.json`，项目推理入口读取该文件做准入 |

### 2.3 凭证/账号写操作（**未配 adapter 时通用后端内置实现**；配 adapter 后转发给 adapter）

> 未配 adapter：通用后端用 `accounts.json` 实现 `keys-add/patch/delete/batch/export/import-json/recheck`，`apiKey` 明文只存本地数据目录、不出现在任何响应；`local-import*`、`sync-agents`、`clear-cloud-sessions`、`agents*`、`oauth/*` 返回 501。
> 配 adapter：以下路径全部转发给 adapter（由项目接管账号存储与真实登录/校验）。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/admin/keys` | 添加凭证（OAuth/Cookie/JSON/本地导入后的落库）；返回更新后的 `keyPool` 等快照 |
| PATCH | `/v1/admin/keys/:slotId` | 编辑备注、启停、独立代理、分组、绑定智能体等 |
| DELETE | `/v1/admin/keys/:slotId` | 删除凭证 |
| POST | `/v1/admin/keys/batch` | 批量启用/停用/删除/分组/代理/重测等（按 `action`） |
| POST | `/v1/admin/keys/:slotId/recheck` | 立即重测/解封冷却 |
| POST | `/v1/admin/keys/export` | 导出凭证（裸账号数组） |
| POST | `/v1/admin/keys/import-json` | JSON 导入 |
| GET/POST | `/v1/admin/keys/local-import/preview`、`/v1/admin/keys/local-import` | 本地客户端导入预览/执行 |
| POST | `/v1/admin/keys/clear-cloud-sessions` | 清理云会话（无能力返回 501） |
| POST | `/v1/admin/keys/sync-agents` | 同步智能体（无能力返回 501） |
| GET/POST | `/v1/admin/keys/:slotId/agents`、`/agents/ensure`、`/agents/update` | 自定义智能体（无能力返回 501） |

### 2.4 OAuth / 在线测试 / 代理订阅 / 其他

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/admin/oauth/discovery-url`、`/start` | 发起授权（返回授权 URL/设备码等） |
| GET | `/v1/admin/oauth/status` | 轮询授权状态 |
| POST | `/v1/admin/oauth/complete` | 完成授权并落库 |
| POST | `/v1/admin/playground` | 用项目真实推理入口做在线测试（项目专属） |
| GET/POST/PATCH/DELETE | `/v1/admin/proxy/subscriptions`、`/:id` | **通用后端已实现全套**（不转发 adapter）：CRUD、URL 拉取（2MB/15s）、Base64/Clash YAML（简化解析，仅顶层 proxies 平铺字段）/JSON/`ss://`/`host:port` 简写解析、并发 TCP 探活（默认 6s/并发 8）、refresh（失败保留旧节点+lastError 502）、probe、apply（仅健康节点、每节点≤5、轮询、scope/slotIds）、clear（只清本订阅分配/节点 URL）、后台定时刷新（`PROXY_SUB_REFRESH_MINUTES`，默认 30 分钟，最小 5，0 关闭） |
| GET | `/v1/admin/prompts` | 提示词列表；无则 `{ok:true,totalCount:0,items:[]}` |
| GET | `/v1/admin/version` | 版本；非自更新返回 `hasUpdate:false`、`selfUpdate.canApply/canRollback:false` |
| POST | `/v1/admin/update/apply\|rollback` | 自更新；不支持返回 501 |
| POST | `/v1/admin/affinity/clear` | 清空会话亲和映射；无则 `{ok:true}` |
| POST | `/__adapter/group-event`（可选钩子） | 通用后端重命名/删除分组时回调 `{action:"rename"|"delete",oldName,newName}`，项目可在此同步账号里的 `group` 字段 |
| POST | `/__adapter/proxy-assign`（可选钩子） | 代理订阅一键添加到账号后回调 `{subscriptionId, assignments:[{slotId,proxyUrl}]}`；项目可同步自身账号代理（通用后端同时写 `account-proxy-overrides.json` 供读取） |
| POST | `/__adapter/proxy-clear`（可选钩子） | 一键取消代理后回调 `{subscriptionId, slotIds}`；项目可清除自身账号代理 |
| GET/POST | `/v1/admin/tasks/schedule` | **通用后端已实现配置存储**（`schedule.json`）：`GET → {ok,tasks[],scheduler}`；`POST` 支持 `{key,enabled,times,jitter_minutes}` 或 `{tasks:{key:{...}}}`。真实定时执行/签到等由项目侧调度器读取该文件实现 |
| POST | `/v1/admin/tasks/run` | 立即执行某任务 `{action:key}` → `{ok,summary}`；项目专属，无 adapter 返回 501 |
| POST | `/api/models/sync` | 模型页「刷新目录」：项目同步上游模型目录（可更新 `data/console/models.json`）；有 adapter 转发，无 adapter 返回 501（前端提示后回退本地目录） |

> 代理订阅语义以 `api-contract.json` 为准，通用后端 `generic-backend/lib/subscriptions.mjs` 已内置实现。
> 通用后端在 adapter 模式下会给 `/v1/quota` 返回的账号叠加 `account-proxy-overrides.json` 的 `proxyUrl/maskedProxy`，所以代理订阅分配/取消在界面上即时生效；实际出站请让项目读取该文件或实现上述钩子。

## 3. 数据文件（`console.config.json` 的 `dataDir`，默认 `data/console/`）

通用后端读写这些文件；项目可直接读写（简单、跨语言）。

### 3.1 `logs.jsonl`（必接：一行一个请求）

项目真实请求链路每完成一次请求追加一行 JSON（append-only），字段按 `logSummary`（`api-contract.json` → `sharedShapes.logSummary`）：

```json
{"id":"req_abc123","startedAt":"2026-12-23T02:00:00.000Z","status":"ok","httpStatus":200,"protocol":"openai","stream":true,"requestedModel":"my-model","resolvedModel":"my-model","ttftMs":320,"durationMs":1500,"toolCount":1,"emittedToolCallsCount":1,"hasThinking":false,"upstreamSentChars":1200,"transcriptTotalChars":1200,"outputChars":400,"inputTokens":120,"outputTokens":80,"cacheReadTokens":300,"cacheWriteTokens":0,"reasoningTokens":0,"credit":2,"client":"MyClient","clientIp":"127.0.0.1","clientKeyName":"默认密钥","slotId":"s1","accountLabel":"账号A","accountGroup":"g1","isError":false,"errorMessage":""}
```

- 必填最少：`id`、`startedAt`、`status`、`httpStatus`、`requestedModel`、`inputTokens`、`outputTokens`、`cacheReadTokens`；其余可选（通用后端会补默认值）。
- 详情可选字段：`messageCount`、`imageCount`、`toolNames`、`fingerprint`、`attempts`、`errorMessage`、`stopReason`；`GET /v1/admin/logs/:id` 原样返回。
- 轮转：文件可自行轮转；通用后端只读尾部 4MB（最新 ≤200 条）。
- 清空日志：`POST /v1/admin/logs/clear` 会 truncate 该文件，项目需按需重新打开/追加。

### 3.2 `accounts.json`（通用账号存储；未接 adapter 时为号池数据源）

```json
[{"slotId":"s1","label":"账号A","enabled":true,"healthy":true,"maskedKey":"a***","apiKey":"原始凭证（仅本地存储，不对外返回）","group":"g1","proxyUrl":"","quota":{"credits":[{"kind":"base","remain":100,"total":200}]}}]
```

- 未接 adapter：由 `POST /v1/admin/keys` / `import-json` / `PATCH` / `DELETE` / `batch` / `export` 读写；`apiKey` 只落本地文件，任何接口响应不含明文（`export` 除外，需显式导出）。
- 接 adapter：以 `GET /v1/quota` 为准；通用后端仍会把 adapter 返回账号与 `account-proxy-overrides.json` 合并（显示代理订阅分配结果），并在额度自动刷新时把 quota 合并回匹配 slotId 的记录。
- 字段同 `keyPoolSlot`（`api-contract.json` → `sharedShapes.keyPoolSlot`）。

### 3.3 `models.json`（未接 adapter 时的模型目录）

```json
{"models":[{"id":"deepseek-v4.1-flash","callId":"deepseek-v4.1-flash-0.11","rate":"x0.11","displayName":"DeepSeek-V4.1-Flash","enabled":true,"pool":"cn"}],"disabledModels":[]}
```

- **带倍率调用名约定（与 WorkBuddy 实装一致）**：`callId = "<id>-<倍率数字>"`（由 `rate`/`credits` 的 `x0.11` 提取 `0.11` 拼接；免费模型 `x0.00` → `<id>-0.00`；无倍率则不拼）。只写 `rate` 不写 `callId` 也可以，通用后端会自动补出 `callId`。
- **推理链路必须配套**：
  1. 项目 `/v1/models` 对外暴露可直接调用的 `id = callId`（同时给 `base_id` 指向真实 `id`），请求带不带后缀都接受；
  2. 收到请求模型名后，先用**真实模型 id 白名单**安全剥离倍率后缀（`StripKnownRateSuffix`：仅当 `m["<prefix>"]` 不存在、且后缀形如 `-<数字>` 或 `-<数字>X`、去掉后的 `<prefix>` 在真实模型目录里时才剥离），再用于白名单校验、选号与上游请求。切勿用纯数字正则盲剥，否则 `glm-5.0`、`kimi-k2.5` 会被截断。

- `settings.json` 同时允许项目专属扩展字段（首次 `POST /v1/admin/settings` 即持久化；`apiKey`/`token`/`password`等敏感字段拒绝 400；`__proto__`/`constructor`/`prototype` 忽略）。`maxInflightPerSlot` 支持 0（前端语义：0 = 不限制）。

### 3.4 通用后端维护的文件（项目读取用于热生效）

| 文件 | 写入方 | 项目用途 |
|---|---|---|
| `settings.json` | 通用后端 `POST /v1/admin/settings` | 读取策略/出口代理/项目设置（含 `settingsDefaults` 扩展字段） |
| `client-keys.json` | 通用后端 client-keys CRUD | 推理入口鉴权：`token`（明文，注意文件权限）、`enabled`、`allowAllModels`/`allowedModels`、`accountGroup`、`maxRequests`、`maxConcurrent`、`perIpMaxConcurrent`、`expiresAt`；`id` 形如 `gk_*`，token 形如 `wbk_*` |
| `model-state.json` | 通用后端 models/batch | `{"disabled":["modelId"],"updatedAt":"..."}`：推理入口拒绝已禁用模型 |
| `groups.json` | 通用后端 groups CRUD | 已定义分组名数组 |
| `accounts.json` | 通用后端 keys CRUD / 额度刷新 | 未接 adapter 时的账号存储（含 `apiKey` 明文，注意文件权限） |
| `account-proxy-overrides.json` | 通用后端代理订阅 apply/clear | `{slotId:{url,subscriptionId,nodeId}}`：adapter 模式下代理订阅分配给账号的独立代理，项目出站读取或实现 `/__adapter/proxy-assign|proxy-clear` 钩子 |
| `proxy-subscriptions.json` | 通用后端代理订阅全套 | 订阅与节点（含原始 url/凭据，不对外返回；接口只返回 `maskedUrl`/`maskedProxy`） |
| `quota-sync.json` | 通用后端自动同步 | `{intervalMinutes,running,lastRunAt,completedAt,total,done,lastError}`；重启后按 `intervalMinutes` 恢复定时器 |

> 热生效建议：项目按文件 mtime 缓存加载（每 1~2 秒检查一次），或每次请求读小文件；改设置/密钥后无需重启。

## 4. 最小对接示例（Node，可直接改成任意语言）
## 5. 最小对接示例（Node，可直接改成任意语言）

```js
// 仅演示 GET /v1/quota 与 GET /v1/admin/models；完整骨架见 generic-backend/adapter.example.mjs
import http from "node:http";
http.createServer((req, res) => {
  const send = (code, obj) => { res.writeHead(code, {"Content-Type":"application/json"}); res.end(JSON.stringify(obj)); };
  if (req.url.startsWith("/v1/quota")) return send(200, {
    object: "list", accounts: await listAccountsFromProject(), settings: { lbStrategy: "quota-first" },
    runtime: { standbyWs: 0 }, groups: [], keyPool: [], affinities: [], gatewaySessionUsage: {},
  });
  if (req.url.startsWith("/v1/admin/models")) return send(200, { models: await listModelsFromProject(), disabledModels: [] });
  send(501, { error: { message: "未实现", type: "not_supported" } });
}).listen(40791, "127.0.0.1");
```

## 5. 自检清单

- [ ] `node backend-contract/check-contract.mjs --base http://127.0.0.1:<端口>` → 19/19
- [ ] `/v1/quota` 返回项目真实账号；号池页显示真实账号/额度
- [ ] `logs.jsonl` 追加后 1~2 秒日志页出现新记录，总览/用量同步变化
- [ ] `/v1/admin/models` 返回项目真实模型；模型页开关后 `model-state.json` 更新且推理入口生效
- [ ] 网关页创建密钥后 `client-keys.json` 出现记录，推理入口可用该 token 鉴权
- [ ] 不支持的专属能力返回 501 可读错误，不返回 `ok:true`
