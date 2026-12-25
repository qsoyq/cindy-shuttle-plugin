# Shuttle

Built for contributors maintaining dozens of open GitHub pull requests at once. A zero-token Node worker handles batched GraphQL scanning, 12-hour stable fingerprinting and debounce, sibling PR file-collision detection, and 6-bucket queuing, dispatching focused short fix turns into 1–2 reusable worktree slots only when actionable technical work exists.

Designed for minimal UI interaction: configure once and inspect, scan, dispatch, or control the queue directly from chat.

## Getting started

1. Open plugin settings once after installation:
   - Set **Target repository** (`owner/repo`) and **PR author**.
   - Set **Local git clone path**, **Worktree slot root**, **Slot count** (1–2), and **Debounce window** (default: 12h).
   - Pick an **Execution model** and optionally enable **Auto-dispatch** or **--force-with-lease push**.
2. Use chat tools anytime: `shuttle_status`, `shuttle_scan`, `shuttle_control`, and `shuttle_dispatch` (supports `dryRun: true`).
3. Open the lightweight status panel whenever you want a quick bucket, slot, and fingerprint overview.

## Updates via GitHub Releases

Shuttle declares `githubRelease: "qsoyq/cindy-shuttle-plugin"`. After importing the `.cindy` package once in Cindy Desktop, you can check for and install newer tagged releases directly from the plugin settings page.
