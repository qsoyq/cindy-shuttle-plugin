# Shuttle

Built for contributors maintaining dozens of open GitHub pull requests at once. A zero-token Node worker handles batched GraphQL scanning (100 contexts/threads with on-demand overflow pagination), stable fingerprinting and `allowPush`/outcome-aware debounce, sibling PR file-collision detection, and 6-bucket queuing, dispatching focused short fix turns into 1–2 reusable worktree slots only when actionable technical work exists.

Designed for minimal UI interaction: configure once and inspect, configure, scan, batch-dispatch, or control the queue directly from chat.

## Getting started

1. Open plugin settings once after installation (or call `shuttle_configure` in chat):
   - Set **Target repository** (`owner/repo`) and **PR author**.
   - Set **Local git clone path**, **Worktree slot root**, **Slot count** (1–2), and **Session mode** (`unattended` or `debug`).
   - Pick an **Execution model** (direct model or smart routing group) and **Permission mode**, and optionally configure `holdLabels` (defaults to `do-not-merge`, `wip`, `on-hold`), `holdPatterns`, `policyPrompt`, **Auto-dispatch**, or **--force-with-lease push**.
2. Use chat tools anytime: `shuttle_status`, `shuttle_scan`, `shuttle_configure`, `shuttle_control`, and `shuttle_dispatch` (supports `dryRun: true` and `batchCount: 0` for unlimited queue draining).
3. Open the lightweight status panel whenever you want a quick bucket, slot, recent runs, and fingerprint overview.

## Updates via GitHub Releases

Shuttle declares `githubRelease: "qsoyq/cindy-shuttle-plugin"`. After importing the `.cindy` package once in Cindy Desktop, you can check for and install newer tagged releases directly from the plugin settings page.

## Queue health and recovery

With automatic dispatch or an active batch and complete settings, Shuttle times continuously eligible PRs. Paused, excluded, cooling, active and waiting PRs are omitted. All slots idle for 30 minutes with eligible work triggers a dispatch warning. A backlog without completion warns at 45 minutes and becomes critical at 90. A PR waiting 90 minutes while other runs finish is listed in starvedPrs without changing dispatch order. Timers start at first observation and resume for saved queue entries.

Automatic retries wait 1, 2, 5, 10 and then 15 minutes, with a notification on the second consecutive failure. Restart reconciles known runs (including `interrupted` terminal runs). After 10 minutes an unclaimed preparation can be recovered only with a matching worker receipt and no evidence of task creation. When a host run enters `reconciling`, Shuttle surfaces its status and enters a 5-minute observation grace period: it automatically reclaims the slot only after verifying a matching `pr`/`expectedHeadSha` receipt, a clean worktree, and idle task confirmation (respecting `TASK_BUSY`); without a receipt, it cross-checks task messages, run progress, preview, and task activity metadata, continuing to observe while new activity arrives, clearing timers if the run returns to `running`, and escalating to manual review only after 5 continuous minutes with no new activity (while preserving the 15-minute runtime stall warning). Otherwise it keeps the slot for review and supports explicit `shuttle_control(action="release_slot", force: true)` with unpushed-commit anchoring.

## Optional base sync

Enable **Sync base after 72h** in Settings or set `baseSync` with `shuttle_configure`. Off by default. For dispatched CI-only failures, Shuttle compares the live target branch and PR head via GitHub. If behind and the merge base is at least 72 hours old, only confirmed unrelated baseline or environment failures qualify. Paused PRs and pending discussions are skipped. A sync requires push permission, a clean merge and targeted tests, then a fast-forward push to the PR branch. Three matching waits or a repeat after sync extend the recheck interval to 12 hours, capped at eligibility. A changed fingerprint resets the wait.
