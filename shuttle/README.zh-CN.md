# 织梭 Shuttle

面向高频提交、同时维护数十个开放 GitHub PR 的场景：平时由本地 Node 工作进程零 Token 执行批量 GraphQL 扫描（支持 100 项 check/thread 与超限按需分页补拉）、稳定指纹与 `allowPush`/终态感知防抖、同文件兄弟 PR 碰撞检测，仅在确有可执行技术项时复用固定 1–2 个 Worktree 热槽位并发派发短轮次修复任务。

使用过程尽量通过对话工具和后台静默运行完成，减少在界面上反复点击。

## 开始使用

1. 安装后在插件设置页一次性填写（或在对话里调用 `shuttle_configure`）：
   - **目标仓库**（如 `owner/repo`）与 **PR 作者**
   - **本地主仓库路径**、**工作树槽位目录**、**槽位数**（1–2）与 **会话模式**（`unattended` 无人值守 / `debug` 调试可见）
   - **执行模型**（支持直选模型与智能路由）与 **权限档位**，按需配置通用等待标签（默认 `do-not-merge` / `wip` / `on-hold`）、`holdPatterns`、`policyPrompt`、自动派发或 `--force-with-lease` 推送授权
2. 日常在对话里直接让 Cindy 查看队列状态、立即只读扫描、预演或批量派发（`batchCount: 0` 可持续清空全部待修 PR），或暂停/恢复/插队/排除/白名单/释放槽位。
3. 需要总览分桶、槽位与近期运行记录时，在插件页点「使用」打开轻量状态面板。

## 通过 GitHub Release 自动更新

本插件已声明 `githubRelease: "qsoyq/cindy-shuttle-plugin"`。在 Cindy 桌面版首次导入安装包后，可直接在插件设置页的更新区检查并安装最新 Release。
