<p align="center"><img src="shuttle/icon.png" width="92" alt="织梭 Shuttle"></p>

# 织梭 Shuttle

织梭，织机上往返穿引纬线的木梭：一梭穿梭于众经之间，织合归整，不乱其序。

这个 Cindy 插件面向**同时维护数十个开放 GitHub PR** 的场景：平时由本地 Node 工作进程以**零 Token** 完成批量 GraphQL 扫描、12 小时稳定指纹防抖、同文件兄弟 PR 碰撞检测与分桶排队；仅当某条 PR 确有可执行的技术阻塞时，才占用固定 **1–2 个可复用 Worktree 热槽位**，按锁文件指纹增量同步依赖并派发一次短生命周期聚焦修复任务。使用过程尽量通过对话工具和后台静默运转完成，减少在 UI 上频繁操作。

[下载安装包](https://github.com/qsoyq/cindy-shuttle-plugin/releases/latest) · [English guide](shuttle/README.md) · [构建记录](https://github.com/qsoyq/cindy-shuttle-plugin/actions/workflows/check.yml)

在 Cindy 桌面版 **0.1.174** 或更高版本中导入 `shuttle-<version>.cindy` 并核对权限，也可以解压 CI 的 **shuttle-cindy** 产物取得安装包。清单已声明 `githubRelease: "qsoyq/cindy-shuttle-plugin"`，首次导入后可直接在 Cindy 插件设置页检查并通过 GitHub Release 自动更新。安装本身不会开始扫描或改动任何仓库，也不会产生模型费用。

```mermaid
flowchart LR
  W["织梭 Node 工作进程（零 Token）"] -- "批量 GraphQL + 12h 稳定指纹防抖 + 碰撞检测" --> Q["PR 队列分桶（待修 / 等 CI / 等维护者 / 就绪）"]
  Q -- "确有可执行技术项" --> S["固定 1–2 个可复用 Worktree 热槽位"]
  S -- "安全清理 + 锁文件指纹增量安装 + 临时分支切换" --> T["短轮次聚焦修复任务（所选模型 + shuttle-fix 技能）"]
  T -- "结构化回执 + 租约推送 + 槽位释放" --> W
```

## 设计原则

- **少 UI 交互、对话优先**：一次配好目标仓库、本地路径、槽位数（1–2）、执行模型（支持智能路由）与权限后全后台静默运行；日常通过 `shuttle_status` / `shuttle_scan` / `shuttle_configure` / `shuttle_control` / `shuttle_dispatch` 在对话里一句话查看、配置、扫描、批量派发（`batchCount: 0` 不限数量全仓清空）、插队或暂停，轻量状态面板仅作按需查看。
- **通用无仓库特化、单份策略控制全队列**：默认 `holdLabels` 仅含通用等待标签（`do-not-merge` / `wip` / `on-hold`），可选配置 `holdPatterns`、`policyPrompt`、白名单 `managedPrs`、排除列表 `excludedPrs`、自动避让本机活跃外部 `prTrigger`、12 小时稳定指纹防抖与分层冷却（`baseline_wait` 2h、异常失败 15/30/60/120m 指数退避），改一次全仓生效。
- **固定热槽位、拒绝 Worktree 爆炸**：切换 PR 时禁用 `git clean -fdx`，改为 `git reset --hard` + `git clean -fd` + 定向清理构建产物 + 按锁文件指纹按需增量安装，未推送提交先落 `refs/shuttle/held/<pr>` 锚点。
- **物理槽位复用、LLM 上下文隔离**：绝不把几十个 PR 塞进同一条长对话；每次唤醒只给单条 PR 注入精简结构化状态包，支持 `unattended`（无人值守后台隐藏、异常自动浮出）与 `debug`（侧边栏可见、正常完结自动归档）两种会话模式，收卷即释放槽位。

## 路线图

- **0.1.0**：完成插件清单、最小权限声明、基础 Node 工作进程协议、随包技能、单元测试与 CI 自动打包发布流水线。
- **0.2.0 – 0.2.1**：落地零 Token 批量 GraphQL 扫描、12 小时稳定指纹防抖、同文件兄弟 PR 碰撞检测、1–2 个复用 Worktree 热槽位池与宿主协议对齐。
- **0.2.23（当前版本）** 恢复隔离损坏工作树、切换空闲槽位和复用已验证替代目录的能力。保留独立主干同步，并防止未加载的设置表单覆盖运行配置。
- **0.2.22** 新增可选的 72 小时主干同步与重复基线失败冷却。
- **0.2.21**：为 `reconciling` 增加 5 分钟观察期与执行活动二次核实——首次出现 `reconciling` 先进入观察期不告警；持续核对任务消息、`progressForRun`、流式预览与任务活跃元数据，有新活动继续观察，恢复 `running` 自动清除异常计时，拿到有效回执仍按原有安全规则回收槽位；仅在连续 5 分钟状态不明且无新活动时提醒人工核实，完整保留 15 分钟超时告警与原有防误释放边界。
- **0.2.20**：修复 Cindy 重启续跑后原运行记录进入 `reconciling` 导致槽位滞留的问题——补充 `interrupted` 终态识别、透出宿主运行态与错误、在校验匹配回执+干净工作区+任务已空闲（`TASK_BUSY` 保护）后自动安全对账回收并锚定本地未推送提交，并为 `shuttle_control(action="release_slot")` 增加先对账与 `force: true` 安全释放逃生口。
- **0.2.19**：增加[队列健康检查与安全恢复](shuttle/README.zh-CN.md#队列健康检查与安全恢复)。连续派发失败时退避重试，重启时核对任务状态，保护可能仍有任务的槽位。
- **0.2.14**：
  - **并发批处理与对话配置**：新增 `shuttle_configure`，支持 2 槽位并发续派、`batchCount: 0` 不限数量全仓批处理、白名单 `managedPrs`、自动避让外部活跃 `prTrigger` 与标题长度安全截断。
  - **智能路由与会话管理**：支持 Cindy 智能路由（`modelGroup`）透传与真实名称展示、`reasoning effort` 快捷切换、`unattended` / `debug` 双会话模式，以及通用 `holdPatterns` / `policyPrompt` 策略。
  - **指纹与防抖可靠性加固**：GraphQL 批量采样提至 `contexts(first: 100)` / `reviewThreads(first: 100)` 并支持超限按需分页补拉；指纹纳入未解决线程评论数、线程/评论最新 `updatedAt` 与描述哈希（避免引入顶层 `updatedAt` 抖动）；`dispatchedPrs` 感知 `allowPush` 切换与终态结果，区分 `baseline_wait`（2h）与异常失败（15/30/60/120m 指数退避）冷却。
- **Phase 3（后续）**：多仓库配置、自定义验证矩阵与平台运行标签扩展。

## 开发

```sh
npm test         # 单元测试（含临时 Git 仓库真实 Worktree 槽位切换与模拟宿主闭环，不调用模型）
npm run package  # 生成 dist/shuttle-<version>.cindy（跨平台支持 zip / Python zipfile）
```

源码在 `shuttle/`，零运行时依赖，无构建步骤。

修改 `shuttle/ghost.json` 的 `version`（严格高于合并前版本，且没有同名 tag 或 Release）并合入 `main` 后，GitHub Actions 会在测试与打包通过后校验产物 SHA-256 及 `githubRelease` 字段一致性，并自动发布 `v<version>` Release（附带 `shuttle-<version>.cindy`）。PR 和没有提升版本号的 `main` 提交不会发布。

## 权限与数据

- `node`（`node/worker.cjs`）：零 Token 本地批量扫描、稳定指纹计算与受控 Worktree 槽位管理。
- `agent.hostTools: ["github"]`：读取宿主共享的 PR 状态与关联任务。
- `agent.tasks`：仅在用户显式调用 `shuttle_dispatch` 或主动开启 `autoDispatch` 且已配置模型时，按需创建单 PR 短轮次修复任务。
- `skill`（`shuttle-fix`）：仅在被派发的槽位修复任务内约束修复、验证与结构化回执。
- `githubRelease: "qsoyq/cindy-shuttle-plugin"` + `settingsHtml`：支持 Cindy 桌面版在插件设置页通过 GitHub Release 检查并自动更新。
- `launch: "resident"` / `panel` / `settingsHtml` / `notify` / `badge` / `confirm`：后台静默轮询、轻量查看、配置与高风险操作确认。
- 插件设置与队列状态保存在插件自有 `/kv` 存储中，不保存任何通知或 GitHub 密钥。
