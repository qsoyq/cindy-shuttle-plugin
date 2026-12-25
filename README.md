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

- **少 UI 交互、对话优先**：一次配好目标仓库、本地路径、槽位数（1–2）与模型后全后台静默运行；日常通过 `shuttle_status` / `shuttle_scan` / `shuttle_control` / `shuttle_dispatch` 在对话里一句话查看、扫描、派发、插队或暂停，轻量状态面板仅作按需查看。
- **单份策略控制全队列**：等待标签（如 `awaiting-discussion`）、豁免 PR 列表、12 小时防抖窗口、自动派发与推送授权统一放在插件配置里，改一次全仓生效。
- **固定热槽位、拒绝 Worktree 爆炸**：切换 PR 时禁用 `git clean -fdx`，改为 `git reset --hard` + `git clean -fd` + 定向清理构建产物 + 按锁文件指纹按需增量安装，未推送提交先落 `refs/shuttle/held/<pr>` 锚点。
- **物理槽位复用、LLM 上下文隔离**：绝不把几十个 PR 塞进同一条长对话；每次唤醒只给单条 PR 注入精简结构化状态包，收卷即释放槽位。

## 路线图

- **0.1.0**：完成插件清单、最小权限声明、基础 Node 工作进程协议、随包技能、单元测试与 CI 自动打包发布流水线。
- **0.2.0（当前版本 — Phase 1 & Phase 2）**：
  - **Phase 1**：落地零 Token 批量 GraphQL 扫描（自适应分页与 502/504 重试）、12 小时稳定指纹防抖（屏蔽主干推进引起的 `mergeable: UNKNOWN` 瞬态抖动）、同文件兄弟 PR 碰撞检测与 6 桶队列排序。
  - **Phase 2**：落地 1–2 个可复用 Worktree 热槽位池（`shuttle/prepare-slot` / `release-slot` / `push-lease`）、`shuttle_dispatch` 单 PR 短轮次修复派发（支持 `dryRun` 预演）、结构化回执解析与槽位回收。
  - **宿主与发布加固**：对齐 Cindy `/kv`、`pickModel`、`/app-context`、`notify`/`badge` 契约，并加强 GitHub Release 自动更新字段与跨平台打包校验。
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
