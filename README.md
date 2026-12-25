<p align="center"><img src="shuttle/icon.png" width="92" alt="织梭 Shuttle"></p>

# 织梭 Shuttle

织梭，织机上往返穿引纬线的木梭：一梭穿梭于众经之间，织合归整，不乱其序。

这个 Cindy 插件面向**同时维护数十个开放 GitHub PR** 的场景：平时由本地 Node 工作进程以**零 Token** 完成单次批量 GraphQL 扫描、稳定指纹防抖与分桶排队；仅当某条 PR 确有可执行的技术阻塞时，才占用固定 **1–2 个可复用 Worktree 热槽位**，按锁文件指纹增量同步依赖并派发一次短生命周期聚焦修复任务。使用过程尽量通过对话工具和后台静默运转完成，减少在 UI 上频繁操作。

[下载安装包](https://github.com/qsoyq/cindy-shuttle-plugin/releases/latest) · [English guide](shuttle/README.md) · [构建记录](https://github.com/qsoyq/cindy-shuttle-plugin/actions/workflows/check.yml)

在 Cindy 桌面版 **0.1.174** 或更高版本中导入 `shuttle-<version>.cindy` 并核对权限，也可以解压 CI 的 **shuttle-cindy** 产物取得安装包。安装本身不会开始扫描或改动任何仓库，也不会产生模型费用。

```mermaid
flowchart LR
  W["织梭 Node 工作进程（零 Token）"] -- "单次批量 GraphQL + 稳定指纹防抖" --> Q["PR 队列分桶（待修 / 等 CI / 等维护者 / 就绪）"]
  Q -- "确有可执行技术项" --> S["固定 1–2 个可复用 Worktree 热槽位"]
  S -- "安全清理 + 锁文件指纹增量安装 + 临时分支切换" --> T["短轮次聚焦修复任务（所选模型 + shuttle-fix 技能）"]
  T -- "结构化回执 + 租约推送" --> W
```

## 设计原则

- **少 UI 交互、对话优先**：一次配好目标仓库、本地工作目录、槽位数（1–2）与模型后全后台静默运行；日常通过 `shuttle_status` / `shuttle_scan` / `shuttle_control` 在对话里一句话查看、插队或暂停，轻量状态面板仅作按需查看。
- **单份策略控制全队列**：等待标签（如 `awaiting-discussion`）、豁免 PR 列表、基线故障退避与验证规则统一放在插件配置里，改一次全仓生效，不再给几十条独立调度逐条打补丁。
- **固定热槽位、拒绝 Worktree 爆炸**：切换 PR 时禁用 `git clean -fdx`，改为 `git reset --hard` + `git clean -fd` + 定向清理构建产物 + 按锁文件指纹按需增量安装，未推送提交先落 `refs/shuttle/held/<pr>` 锚点。
- **物理槽位复用、LLM 上下文隔离**：绝不把 50 个 PR 塞进同一条长对话；每次唤醒只给单条 PR 注入精简结构化状态包，收卷即释放槽位。

## 路线图

- **0.1.0（当前骨架）**：完成插件清单、零 Token Node 工作进程接口（稳定指纹、PR 分桶、Worktree 槽位切换计划）、对话工具、轻量状态面板、随包执行技能、单元测试与 CI 自动打包发布流水线。
- **Phase 1（只读扫描与看板）**：接入单次批量 GraphQL 扫描、12h 稳定指纹防抖（屏蔽主干推进引起的 `mergeable` 瞬态抖动）、同文件/兄弟 PR 碰撞检测与只读队列展示。
- **Phase 2（热槽位串行修复闭环）**：落地 1–2 个 Worktree 热槽位池、短轮次修复派发、`--force-with-lease` 精确租约推送与收卷释放。
- **Phase 3（通用化与多仓配置）**：多仓库/自定义验证命令/平台运行标签配置完善与正式版发布。

## 开发

```sh
npm test         # 单元测试：模拟宿主与纯逻辑校验，不调用模型
npm run package  # 生成 dist/shuttle-<version>.cindy
```

源码在 `shuttle/`，零运行时依赖，无构建步骤。

修改 `shuttle/ghost.json` 的 `version`（严格高于合并前版本，且没有同名 tag 或 Release）并合入 `main` 后，GitHub Actions 会在测试与打包通过后校验产物 SHA-256，并自动发布 `v<version>` Release（附带 `shuttle-<version>.cindy`）。PR 和没有提升版本号的 `main` 提交不会发布。

## 权限与数据

- `node`（`node/worker.cjs`）：零 Token 本地确定性扫描、指纹计算与受控 Worktree 槽位管理。
- `agent.hostTools: ["github"]`：读取宿主共享的 PR 状态与关联任务。
- `agent.tasks`：仅在确有可执行项且用户已配置模型时，按需创建单 PR 短轮次修复任务。
- `skill`（`shuttle-fix`）：仅在被派发的槽位修复任务内约束修复、验证与结构化回执。
- `launch: "resident"` / `panel` / `settingsHtml` / `notify` / `badge` / `confirm`：后台静默轮询、轻量查看、配置与高风险操作确认。
- 插件设置与队列状态保存在插件自有存储中，不保存任何通知或 GitHub 密钥。
