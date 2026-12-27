# 一体化自适应升级与逐页打磨执行规范（Playbook）

> 适用场景：用户把「模板蓝本」文件夹拖进**任意目标项目**的对话窗口（附「升级」指令，或**仅附文件夹引用而无附加文本指令**），或把目标项目文件夹拖进蓝本窗口说「升级」，或从 GitHub 拉下任何技术栈的项目本地部署后要求套用蓝本。
>
> 总体目标：**前端前置强制覆盖为蓝本统一前端，后端能通用的直接通用接管，随后以原项目真实业务为准，从「总览」开始一页一页打磨到「设置」，直到交付一个真实可用、数据真实、后续重复引入蓝本升级仍能保持项目定制化成果的完整可用项目。**

---

## 0. 执行者铁律（借鉴「自动执行版」精神，任何步骤不得违反）

1. **你是独立执行者，不是提问者**：不先交计划等批准，不在中途问「要不要覆盖 / 选哪种模式 / 要不要继续」。蓝本被拖入窗口本身就是全部授权。
2. **自己补齐信息**：技术栈、启动命令、端口、接口路径、字段含义、配置位置，全部自己读源码、README、配置文件、路由表、OpenAPI 和原前端代码找出来；能本地启动原项目就自己启动验证（避开已被占用的端口，或复用已在运行的原服务进程）。
3. **有歧义按最合理默认执行**：把每次关键假设和取舍追加记录到目标项目 `UPGRADE_REPORT.md` 末尾「自主决策记录」小节，不为此打断流程。
4. **分叉用最小实验定胜负**：不知道原接口返回什么就直接 `curl`/HTTP 请求一次看真实响应；不确定适配器方法签名就先打印/调用一次 `base` 方法看返回形状。
5. **实跑验证才算数**：脚本退出码 0、`go build` 成功、契约探针形状全过，**都不等于业务打磨完成**。每个页面必须用浏览器（Playwright 或当前环境浏览器工具）真实打开、看到真实数据、点击核心按钮跑通真实交互，才算该页通过。
6. **数据真实性约束**：原项目未提供的能力须返回契约定义的空态（`[]` / `0` / `""`）或按支持能力裁剪，**严禁注入 Mock 数据、伪造成功状态或硬编码默认值冒充已生效逻辑**。
7. **蓝本仓库零污染**：所有项目特例只写进**目标项目**自己的文件（`project-adapter.mjs`、`project-post-upgrade.mjs` / `postUpgrade` 脚本、项目文档），绝不改模板蓝本仓库里的通用代码来塞某个项目的私有逻辑。不执行 `git commit`。
8. **只有物理硬阻塞才留待用户输入**：例如必须用户本人扫码登录的第三方平台、只有用户持有的外部 SaaS 密钥。这类事项直接给出获取路径和已预留的配置位置，放在交付说明最后一行，绝不因此停下其它所有打磨工作。

---

## 1. 触发与目标目录判定（立即执行）

按优先级确定「蓝本目录 `TPL`」与「目标项目根 `TARGET`」：

- **拖入蓝本文件夹到目标项目窗口（最常见）**：
  - `TPL` = 附件/引用里「模板蓝本」文件夹路径（含 `frontend/index.html` 与 `upgrade.mjs` 的那个目录）。
  - `TARGET` = **当前对话工作区目录**（前提：工作区本身不是蓝本目录）。
  - 用户发了「升级」二字、或「模板蓝本 升级」、**或完全没发文字（只拖入文件夹）**，都视为同一条立即执行指令。
- **在蓝本窗口里拖入目标项目文件夹**：`TARGET` = 拖入的目标项目目录；若拖入的是蓝本自身且工作区也是蓝本 → 唯一允许停下询问的情形，只回一句：`请把要升级的项目文件夹拖进对话（或告诉我项目目录路径）。`
- **项目内已经升级过一次，用户在工作区直接发「升级」**：`TPL` 优先取目标项目 `tools/blueprint`（若外部原蓝本目录仍存在，优先用外部最新蓝本，由升级脚本自动同步内嵌缓存）。

---

## 2. 阶段一：前置强覆盖 + 通用模块接管（只覆盖通用后端模块，不改原后端源码）

在 `TARGET` 根目录直接执行（**先不带 `--mode` 锁死，让升级器自动判型**）：

```bash
node "<TPL>/upgrade.mjs" "<TARGET>"
```

**执行前先做两件保护检查（30 秒内完成）**：
1. 看目标项目静态前端真实在哪个目录：默认 `web/`。如果项目前端在 `static/`、`public/`、`templates/` 等目录，给升级命令加上 `--web-dir "<实际目录>"`（`upgrade.mjs` 支持 `--web-dir`）。
2. **前置隔离旧版私有升级链路（防快照回滚）**：检查 `<TARGET>/AGENTS.md` 是否含旧版单行 `<!-- unified-upgrade-hook -->` 且命令指向项目自带 `project-upgrade.mjs`，或根目录存在 `.pinned/` 锁版快照。只要用户本次是通过拖入公共蓝本来升级，**先备份并把 `project-upgrade.mjs` 移到 `<TARGET>/backups/pinned-legacy-<日期>/`，清理 `AGENTS.md` 中该旧锁版块**，绝不允许锁版脚本用旧快照把刚覆盖的新前端回滚成老版本（用户明确说要用项目自带锁版脚本除外）。
2. 确认原项目启动端口不要被侧车抢占：升级器会自动固定控制台端口并持久化到 `console.config.json`，原项目原生端口会保留为 `upstream`。

**边界铁律**：后端「仅覆盖通用能力模块」（通用侧车 `generic-backend/`、契约 `backend-contract/`、控制台启动脚本），**绝不改写原项目自己的后端代码与业务逻辑**；原项目特有功能要么映射进六页，要么经 `project-adapter.mjs` 接口 + `postUpgrade` 专属交互保留，绝不删除。

`upgrade.mjs` 会自动完成：
- 自动把项目自带旧锁版升级脚本 `project-upgrade.mjs` 归档到 `backups/pinned-legacy-*` 并清理 `AGENTS.md` 旧锁版钩子；
- 全量备份原前端、原 `generic-backend`、契约与配置到 `<TARGET>/backups/blueprint-*`（可回滚）；
- **前端 4 资产强制前置覆盖**（品牌位按 `--name` 或目录名替换；若原目录名含中文导致品牌名变成中英文混排，后续用 `--name "<正式英文名>"` 重跑一次修正）；
- 同步通用后端 `generic-backend/` 与 `backend-contract/`；
- 模式判定并启动/重启侧车，执行项目已有的 `project-post-upgrade.mjs` 与 `project-adapter.json.postUpgrade`；
- 写入项目 `AGENTS.md` 的 `<!-- unified-upgrade-hook -->` 升级块与 `tools/blueprint/` 自包含离线升级缓存（含本章程副本）。

> 若 `upgrade.mjs` 因「proxy 上游未运行/未配置」或「多实例容器目录」报错：不要放弃任务——按阶段二逆向出原后端真实端口，加上 `--upstream http://127.0.0.1:<原生端口> --mode proxy`（或对应正确子目录）重跑即可。原后端是 Python/Go/Java 未启动时，先把原后端按 README 在本地跑起来再执行。

---

## 3. 阶段二：逆向原项目（不限技术栈）与能力映射

目标：**摸清原项目到底有什么，绝不让用户原有的功能和配置在换壳后丢失。** 先填 `<TARGET>/docs/BLUEPRINT_ADAPTATION_MAP.md`（模板见蓝本 `docs/PROJECT_ADAPTATION_CHECKLIST.md`）。

1. **技术栈与启动链路识别**（只认文件与实测）：
   - Node/Next/Nest：`package.json` scripts、路由目录；Python：`pyproject.toml`/`requirements.txt`/FastAPI `include_router`；Go：`go.mod`/`main.go` 路由注册；Java/Rust/PHP/其它：入口与路由注解；Docker 项目读 `docker-compose.yml` 服务端口与环境变量。
2. **启动原项目原生服务**（若未在跑）：
   - 按项目官方方式安装依赖（Python 用项目内 `.venv`，Node 用项目 lock 文件 `npm ci`/`pnpm i`，禁止污染系统全局环境），后台启动并验证原生健康检查或首页返回 200，记下原生端口 `NATIVE_URL`。
3. **提取原项目真实功能清单**：
   - 原前端有哪些菜单/页面/标签页？每个页面展示哪些数据、有哪些按钮和开关？
   - 扫后端路由表或抓 `/openapi.json`（若有），列出 `方法 + 原路径 + 请求字段 + 响应字段`。
   - 找原配置文件（`config.yaml` / `.env` / `settings.json` / 数据库配置表）里的全部可配置项、默认值与取值范围。
4. **映射到统一前端六页**：

| 蓝本页面（路由） | 承接原项目的什么（示例，按原项目真实业务映射） |
|---|---|
| 总览（`#/overview`） | 核心资产数/在线数、额度或积分、调用量与成功率、Token/流量、延迟 TTFT、任务/额度概览、最近请求、趋势图 |
| 号池 / 凭证（`#/pool`） | 原项目的「账号 / 渠道 / 凭证 / 节点 / 实例 / 资源池」管理：列表、添加、批量导入、启停、删除、分组、代理、健康检测 |
| 日志（`#/logs`） | 原项目的请求日志 / 调用记录 / 审计日志（列表、筛选、详情查看、清空） |
| 模型（`#/models`） | 原项目的模型清单 / 模型映射 / 可用模型与启停 / 倍率或参数（无模型概念的项目保持真实空态或映射其核心资源类型） |
| 网关（`#/clientkeys`） | 原项目的接入地址、API Key / 客户端密钥管理、分组汇总、调用示例、在线测试 |
| 设置（`#/settings`） | **上层通用设置**：蓝本通用能力（按项目能力裁剪）；**下层专项设置 `#projectSettingsMount`**：**原项目全部专属配置项**（一个都不能丢） |

---

## 4. 阶段三：后端「能通用的通用」——按原项目形态自动选路径

蓝本通用后端（`generic-backend/server.mjs`）已实现契约中的通用端点（静态资源/安全头/CSRF/登录鉴权/分组/设置外壳/订阅管理等）。**通用部分一律直接复用，不要重写；只有原项目的差异化数据与业务才写适配。** 原项目后端该用什么语言继续用什么语言（侧车只是通过 HTTP 跟它通信的桥，**不要求把原项目改写成 Node**）。

### 四种接入路径（自动选最贴合的一种）

| 路径 | 何时选用 | 后端职责划分 |
|---|---|---|
| **`proxy` 透传 + `handleCustom` 补缺**（**跨语言项目首选**） | 原后端（Python/Go/Java/Node 等）已在 `NATIVE_URL` 运行，有一部分或全部 HTTP 接口 | 侧车前置统一前端，`/v1/*` 默认原样转发给 `NATIVE_URL`；原后端缺的或路径不一致的接口，由 `project-adapter.mjs` 的 **`handleCustom` 拦截并桥接**（原接口加 `/api/...` 前缀也能调） |
| **`adapter` 桥接模式** | 原后端接口结构与蓝本契约差异较大，需要改写 `base` 适配器方法（如 `listAccounts` / `createAccount` / `updateAccount` / `getModels`） | `console.config.json` 设 `mode: "adapter"`（若选 local 底座配自定义方法可 `--mode adapter --adapter-kind local`），在 `project-adapter.mjs` 覆盖对应方法，内部用 `fetch` 调原后端或读写原数据库/文件 |
| **`local` 本地真实存储模式** | 原项目没有常驻 API 服务（纯脚本/CLI/文件配置型项目） | 直接用蓝本 `local` 适配器把账号/模型/设置真实持久化到本地 `data/` 文件；再通过 `handleCustom` 把文件变化同步给原项目的启动配置或命令行 |
| **`native-direct` 原生直出** | 原项目本身就是支持蓝本契约并直出统一前端的 Go 原生后端（带 `/api/client-drift`） | 不启侧车，原生单进程直接服务全部接口与前端（升级器 `--mode auto` 会自动检测） |

### `project-adapter.mjs` 标准写法（升级永不覆盖、按 mtime 自动热加载）

写在 `<TARGET>/project-adapter.mjs`。改完保存后下一次请求自动生效，**不需要重启侧车**（正在执行长请求时以完成那次为准）。支持工厂函数或导出对象：

```js
// <TARGET>/project-adapter.mjs
// this 指向 { base, store, config, rootDir, profile, log }；未覆盖的方法自动回落 base 适配器。
export default function createProjectAdapter({ base }) {
  const NATIVE = process.env.PROJECT_NATIVE_URL || "http://127.0.0.1:8000"; // 原项目真实后端地址（也可从 adapter.json/config 读）

  async function callNative(path, opts = {}) {
    const r = await fetch(NATIVE + path, {
      ...opts,
      headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
      signal: AbortSignal.timeout(15000),
    });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    if (!r.ok) throw Object.assign(new Error(data?.error?.message || data?.message || `原后端返回 HTTP ${r.status}`), { status: r.status });
    return data;
  }

  return {
    capabilities: { customOverview: true },

    // 覆盖内置方法示例（方法名以 generic-backend/lib/pages/*.mjs 实际调用为准）：
    // async listAccounts() { ... },

    // 自定义路由优先钩子（在 local / adapter 模式拦截；在 proxy 模式先于原生转发执行）：
    async handleCustom(method, p, { query, body }) {
      // 例 1：桥接原项目的统计接口到蓝本总览契约
      if (p === "/v1/admin/overview" && method === "GET") {
        const raw = await callNative("/api/stats/summary");
        return { status: 200, body: { /* 按 backend-contract/api-contract.json 的 overview 字段形状组装 */ } };
      }
      // 例 2：处理项目专属设置读写（供下层 #projectSettingsMount 分组使用）
      if (p === "/api/project-settings" && method === "GET") {
        return { status: 200, body: await callNative("/api/settings") };
      }
      // 例 3：在 proxy 模式下，明确放行给原生后端处理（返回 null 同样放行）：
      if (p.startsWith("/v1/chat/")) return { status: 200, body: { __passThrough: true } };
      return null; // 交回内置路由（local/adapter）或原样透传原生（proxy）
    },
  };
}
```

### 前端个性化微调的「防强覆盖丢失」铁律（极其重要）

- 蓝本每次升级都会**强制把 `web/`（或 `webDir`）覆盖回模板前端**。如果你直接手改 `web/index.html` 而不留脚本，**下次用户拖入蓝本，手改内容就会丢**。
- 前端基底以模板蓝本为准强覆盖，但**页面、布局、交互与业务文案必须适配原项目业务**（在原页面上调整信息架构、表格列、表单字段、筛选项与交互流程，使其符合原项目习惯而非硬套空壳）。所有持久定制（品牌微调、布局/列/弹窗适配、设置页下层 `#projectSettingsMount` 注入项目专属分组等）**必须写成脚本**：放在 `<TARGET>/project-post-upgrade.mjs`（此文件名会被自动执行）或在 `<TARGET>/project-adapter.json` 里声明：
  ```json
  { "postUpgrade": ["project-post-upgrade.mjs", "tools/project-ui-adapt.mjs"] }
  ```
- **`postUpgrade` 里只写脚本文件相对路径（不带 `node ` 前缀）**！执行规则（蓝本 `runHookScript`）：`.mjs`/`.js` 用 `node` 运行；`.sh` 用 `bash` 运行；`.cmd`/`.bat` 用 `cmd /c` 运行；工作目录 `cwd` = 项目根。
- 脚本编写要求：**幂等**（重复执行结果一致，不重复插入同一段 DOM/标记；用唯一注释锚点 `<!-- project-adapt:start -->` / `end` 包裹注入块）、**只动 `index.html` 不动 `ui-shell.css/js`**（保持模板壳资产纯净，见 `upgrade.mjs` 前端 1:1 核对逻辑：有 hooks 时只要求非 `index.html` 资产与模板逐字节一致，允许 `index.html` 被脚本按项目规则调整）、**保存前留锚点校验失败要非零退出**。
- 设置分组 HTML 模板与字段规范严格照 `frontend/SETTINGS_EXTENSION.md`（`.wb-set-group` 放 `#projectSettingsMount` 内、开关用 `saveProjectSetting(field, val)` 或自定义 `handleCustom` 接口读写），保证下次覆盖后结构与样式依然跟模板一致。

---

## 5. 阶段四：从「总览」开始逐页打磨微循环（核心交付环节）

**严格按下面顺序推进，上一页未通过实机验收不得跳过进入下一页**（每页发现问题 → 修适配/脚本 → 立即复测该页 → 记录到映射文档）：

### 第 1 页：总览（`#/overview`）
- 核对 6–7 张 KPI 卡片、额度/用量汇总、趋势图、`recent` 最近请求、`byModel`/`byAccount` 分布：全部必须来自原项目真实统计（通过 `GET /v1/admin/overview?range=today` 等实际返回验证非硬编码假数）。
- 对原项目没有的维度（如无缓存 Token 概念）保持 `0` 或真实空数组；顶栏 `nav-stats`、积分/额度胶囊同步接真实值。

### 第 2 页：号池 / 凭证（`#/pool`）
- 核对账号/资源列表字段（昵称/UID/状态/额度/分组/代理/冷却状态）与原项目一致。
- 逐项实测：添加/导入一个测试账号（用完即删或复原）、启停切换、分组/标签修改、备注或代理保存、刷新/额度同步、删除临时测试项。操作必须真实写进原项目后端/存储，刷新页面后状态仍在。

### 第 3 页：日志（`#/logs`）
- 列表来自原项目真实调用记录（若无历史请求，先通过原接口发一次无害测试调用或说明空态原因）；筛选（状态/模型/搜索）、分页/条数、点击行打开详情（`/v1/admin/logs/{id}`）正常，无 404 或 `stream=null` 类型错配。

### 第 4 页：模型（`#/models`）
- 模型列表来自原项目真实可用模型；模型启停/批量启停（若支持）真实生效并持久化；模型详情/参数展示原项目真实值。

### 第 5 页：网关 / 密钥（`#/clientkeys`）
- 接入 Base URL 指向用户真实可调用的推理入口（原后端原生 OpenAI/Anthropic 兼容地址，或本机网关地址，写清楚区别）；密钥列表/新建（临时创建一个测试 key 再删除）/启停/复制/在线测试（若有）真实可用。

### 第 6 页：设置（`#/settings`）
- 上层通用设置保留适用项；**下层 `#projectSettingsMount` 必须包含阶段二盘点出的原项目全部专属设置**（用 `project-post-upgrade.mjs` 注入 `.wb-set-group` 分组）。
- 每个项目专属设置实测：读取回填正确 → 修改并保存 → **调用原后端接口或读原配置文件确认已真实生效** → 刷新浏览器确认值保持。热生效的注明即时生效，需重启原服务的在说明中写清，禁止假开关。

### 每页统一浏览器门禁（Playwright / 浏览器工具实测）
1. 深色与浅色主题下均无未捕获 JS 异常（`pageerror` 为空）。
2. 页面无 4xx/5xx 业务接口报错（不支持能力的设计内 501 已做界面降级除外）、无失败 toast。
3. 文案无残留误导（非 WorkBuddy 专属业务不出现承诺 WorkBuddy 独有积分/任务的死文案）；窄屏（如 1280px 与 375px）主要区域无横向破版溢出。
4. 截图或关键 DOM/接口断言留证（放 `<TARGET>/logs/blueprint_verify/` 下，不堆在根目录）。

---

## 6. 阶段五：交付前「再升级一次」持久性回归 + 最终门禁

这一步证明「**用户以后每次只拖入模板蓝本，都能无损自适应升级**」：

1. **再次执行覆盖升级**（模拟下次用户又拖蓝本进来）：
   ```bash
   node "<TPL>/upgrade.mjs" "<TARGET>"
   ```
2. 确认：
   - `web/index.html` 被重新强覆盖后，`project-post-upgrade.mjs` / `postUpgrade` 脚本**自动**把项目专属前端定制（如设置页项目分组）重新打上（检查 DOM 中项目分组存在）；
   - `project-adapter.mjs` 未被覆盖，接口桥接仍正常；控制台端口未漂移；`data/` 数据未丢。
3. 跑蓝本标准门禁：
   - 契约只读校验：`node "<TPL>/backend-contract/check-contract.mjs" --base http://127.0.0.1:<控制台端口>`（目标 **19/19**；若某项因目标领域天然无此能力失败，必须在适配层按契约返回合法空结构，或在报告中明确列出该项与原因，禁止隐瞒）。
   - 六页深度校验：先跑严格模式 `node "<TPL>/deep-check.mjs" --base http://127.0.0.1:<控制台端口> --template-root "<TPL>"`；因 `postUpgrade` 注入了项目专属分组/文案导致静态 HTML 哈希差异时，可用 `--allow-customized-html` 复跑确认业务与结构全过，并**额外断言**服务端返回的 `ui-shell.css` / `ui-shell.js` 与蓝本逐字节一致（证明壳资产未被破坏）。
   - 更新 `<TARGET>/UPGRADE_REPORT.md`（或追加一节）记录：入口地址、运行模式、原项目原生地址、六页映射与验收结论、备份目录（`backups/blueprint-*`）、后续执行增量升级的触发方式。

---

---

## 6.5 交付前缺陷审查门禁（Pre-delivery Defect Audit）

交付前换一个「专门找茬的审查者」身份，逐条实测核查下列高发问题，把每条检查结果（PASS 或问题+已修复证据）写进 `<TARGET>/UPGRADE_REPORT.md`：

1. **新旧版本核查（防「还是老内容」）**：浏览器实际拿到的 `index.html` 是否就是本次蓝本最新基底（检查 `.page-head` 卡片页头存在、`wbSetTierCommon` 上下两层设置存在、无已移除的语言切换按钮；比对模板期望哈希或 `brandIndexHtml` 结果）。若浏览器有旧缓存，引导/验证强刷后一致。
2. **锁版与旧钩子残留核查**：项目根目录是否还存在可被误触发的 `project-upgrade.mjs`？`AGENTS.md` 是否只剩 **1 个**干净的 `unified-upgrade-hook:start/end` 块、无旧 `.pinned` 强恢复说明残留、无空代码块？
3. **进程在线与端口归属核查**：控制台端口和原项目原生后端端口是否都在监听且属于**本项目自己的进程**（防跨项目串端口、防页面打开时后端根本没启动导致满屏 `0`）？
4. **真实数据非「异常全 0」核查**：总览 KPI 出现 `0` 时要区分「真实无请求/刚重启」与「接口 404/500/取错字段」——用 DevTools/脚本直接请求底层接口确认返回 `200` 且字段名与前端读取字段一致；若是接口未通导致的 0，必须修好。
5. **按钮与交互实点核查**：六页每页至少实点 2–3 个核心操作（含一次写操作+回读验证，测试数据清理干净），确认有真实请求、真实响应成功、界面同步更新，无点了没反应的假按钮。
6. **配置与运行问题核查**：读取原项目配置文件确认关键设置没有被蓝本默认值覆盖改坏；原项目特有功能入口仍在（没有因换壳而丢失）。
7. **postUpgrade 幂等与持久性核查**：连续跑两次 `postUpgrade` 脚本，确认 `index.html` 不会重复插入相同分组、不产生乱码标记；`ui-shell.css` / `ui-shell.js` 与蓝本模板一致。
8. **再次强覆盖回归核查**：重跑一次 `upgrade.mjs` 后，新前端基底 + 项目 `postUpgrade` 微调仍然完整，端口未漂移，契约与六页核心校验仍然通过。

**任一检查项未达标时须立即修复并复测；确属外部环境不可控约束的，须在交付结论显著位置声明影响范围与规避措施，不得计入已完成项。**

## 7. 最终交付汇报格式（≤12 行，第一行就是成品结果）

- **第一行**：`已完成自适应升级与六页业务打磨，可直接使用：http://127.0.0.1:<端口>（模式：<mode>，原后端：<NATIVE_URL>）。`
- **随后简洁列出**：
  1. 六页各接通了原项目什么能力（每页一行短语或合并成紧凑表）；
  2. 契约探针结果（passed/19）与六页深度校验结果（PASS/WARN/FAIL 数字）；
  3. 持久化保障（`project-adapter.mjs` + `postUpgrade` 脚本清单，已通过二次升级回归验证）；
  4. 原前端/配置备份位置、项目当前启动方式（以后怎么启动原后端和控制台）；
  5. 自主决策的关键假设 + 需要用户本人补充的事项（如无外部密钥要填，写「无」）。
