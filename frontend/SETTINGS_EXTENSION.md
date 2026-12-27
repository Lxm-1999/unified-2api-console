# 设置页项目专属扩展指南（WorkBuddy 实装版）

WorkBuddy 设置页（`#/settings`，`#pane-routing`）采用**上下两层**手风琴结构：上层「通用设置」放跨项目通用能力，下层「专项设置」放项目/客户端契约专属能力。项目扩展设置统一放在下层容器 `#projectSettingsMount` 内。

## 1. DOM 结构（实装样式，与 `index.html` 逐字对应）

```html
<!-- 上层：通用设置（出口代理、模型与上下文、流式与超时、账号池与请求） -->
<section class="wb-set-tier" id="wbSetTierCommon" data-wb-tier="common">
  <!-- 标题/说明 -->
  <div class="wb-set-groups" id="wbSetGroups">
    <section class="settings-section wb-set-group egress-proxy-collapse" data-wb-group="proxy" id="settingsProxySection">
      <!-- 出口代理与代理订阅（固定保留） -->
    </section>
    <section class="wb-set-group" data-wb-group="model" id="wbSetGroupModel">…</section>
    <section class="wb-set-group" data-wb-group="stream" id="wbSetGroupStream">…</section>
    <section class="wb-set-group" data-wb-group="pool" id="wbSetGroupPool">…</section>
  </div>
</section>

<!-- 下层：专项设置（客户端契约第一组、计划任务第二组） -->
<section class="wb-set-tier" id="wbSetTierProject" data-wb-tier="project">
  <!-- 标题/说明 -->
  <div class="wb-set-groups" id="projectSettingsMount">
    <section class="settings-section wb-set-group" data-wb-group="drift" id="settingsDriftSection">…</section>
    <section class="wb-set-group" data-wb-group="schedule" id="wbSetGroupSchedule">…</section>
    <!-- 项目自定义分组追加在这里（.wb-set-group 结构） -->
  </div>
</section>
```

新增一个项目专属分组的模板：

```html
<section class="wb-set-group" data-wb-group="myFeature" id="wbSetGroupMyFeature">
  <button type="button" class="wb-set-head" aria-expanded="false" aria-controls="wbSetGroupMyFeatureBody">
    <span class="wb-set-ico">…</span>
    <span class="wb-set-main">
      <span class="wb-set-title">分组标题</span>
      <span class="wb-set-desc">分组说明（写清真实作用）</span>
    </span>
    <span class="wb-set-chev">›</span>
  </button>
  <div class="wb-set-body" id="wbSetGroupMyFeatureBody">
    <div class="setting-row">
      <div class="setting-info">
        <h3>设置项标题</h3>
        <p>设置项说明（真实作用、取值范围、是否热生效、0 的语义）。</p>
      </div>
      <label class="switch">
        <input type="checkbox" id="cfgWbXxx" onchange="saveProjectSetting('xxxKey', this.checked)" />
        <span class="slider"></span>
      </label>
    </div>
  </div>
</section>
```

- 分组展开/收起：`.wb-set-group.is-open`；展开态统一记录在 `localStorage.wb_set_open_groups`（JSON map，键为分组 key）。
- **固定保留不要改名/移动**：`#settingsProxySection`（`proxy`）、`#settingsDriftSection`（`drift`）、`#wbSetGroups`（上层容器）、`#projectSettingsMount`（下层容器，本身带 `.wb-set-groups`）、`.page-head`（页头条）。

## 2. 保存、回填与输入校验（实装 JS）

- 通用开关/下拉/文本：`saveProjectSetting(field, value)`（局部 patch → `POST /v1/admin/settings`），保存失败自动回滚界面到服务端真实值。
- 流式秒数（首字节/停顿/SSE 心跳）：必须用 `saveStreamSeconds(field, raw, min, max)` —— 保留最多 3 位小数、空字符串/负数/超界**零写入**并提示还原，仅显式 `0` 表示关闭。禁止直接 `parseInt`/`Number||0`（会把非法输入静默变 0 关掉超时死线）。
- 号池数值（TTL/换号/重发等）：必须用 `savePoolValue(field, raw, min, max, integer)` —— 空值/0 陷阱值拦截并还原；`syncPoolDeps()` 负责开关与子项联动置灰。粘性 TTL 后端强校验 `60-86400`（`0` 会被旧代码回退为 1800），`maxRotateCount`/`maxUpstreamSends` 强校验 `1-100`。
- 计划任务：读写 `GET/POST /v1/admin/tasks/schedule` 与 `POST /v1/admin/tasks/run`；时点用 `HH:MM` 严格校验、0 时点自动关任务；状态文案来自真实执行结果统计（完成/跳过/失败分开），不能用「积分 +0」冒充成功。
- 订阅全局设置：`PATCH /v1/admin/proxy/subscriptions/all`（body 子集：`{autoAssign?: boolean, maxPerNode?: 1..100 整数, refreshMinutes?: 0..1440 整数}`），响应顶层含 `autoAssign` / `maxPerNode` / `autoRefreshMinutes` / `autoAssigned` / `subscriptions`。

## 3. 后端接口与字段约定

- 后端 `POST /v1/admin/settings` 只更新传入的合法字段，未知字段忽略；带非法值时整批返回 `400` 且不写盘（原子校验）。
- WorkBuddy 当前 `settings` 返回字段包含：`egressProxyMode`、`egressProxyUrl`、`lbStrategy`、`maxInflightPerSlot`、`autoCheckin`、`scheduleTasks`、`autoCompact`（后端兼容，面板已移除）、`autoCompactThreshold`（兼容）、`autoCompactKeep`（面板保留，标注 8MB 兜底）、`autoCompact` 同组面板只显示 4 项、`hideDegradedModels`、`reasoningPolicy`、`contextPolicy`、`contextLengthFixed`（兼容）、`maxMode`/`maxModeSkipCompact`（后端兼容保留）、`upstreamTtfbTimeout`、`upstreamStallTimeout`、`sseHeartbeatSec`、`newAccountWarmupSec`、`sessionAffinityEnabled`、`sessionAffinityTtlSeconds`、`maxUpstreamSends`、`maxRotateCount`、`dailyCreditLimit` 等。
- 项目新增设置字段必须满足三处一致：**load 读取 → save 持久化 → GET 回显**，并在 `README.md` 配置表登记。

## 4. 新项目适配要求

1. 盘点新项目真实设置（配置、`.env`、schema、管理页、上游选项），通用项放上层 `#wbSetGroups`，项目专属项放下层 `#projectSettingsMount` 内的 `.wb-set-group`；每项可读取回填、保存持久化、热生效（或注明「重启生效」）。
2. 文案当前固定简体中文；`tr("中文", "English")` 第二参数可继续传英文作兼容参数，但不依赖英文切换开关。
3. 敏感值（key/密码/token/订阅完整 URL token）只回显掩码（如 `maskUrl` 遮长路径 token 与 query），不回显明文、不写日志。
4. 交付附映射表：`设置项 → 控件 id → GET/POST 字段 → 后端配置键 → 生效位置`，并附边界值与异常输入实测证据。
