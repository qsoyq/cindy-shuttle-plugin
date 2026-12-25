# Shuttle

Built for contributors maintaining dozens of open GitHub pull requests at once. A zero-token Node worker handles batch GraphQL scanning, stable fingerprinting, and bucketed queuing, dispatching focused short fix turns into 1–2 reusable worktree slots only when actionable technical work exists.

Designed for minimal UI interaction: configure once and inspect or control the queue directly from chat.

## Getting started

1. Open plugin settings once after installation:
   - Set **Target repository** (`owner/repo`), **PR author**, **Worktree slot root**, and **Slot count** (1–2).
   - Pick an **Execution model** and review shared hold labels (default: `awaiting-discussion`).
2. Check status, pause, resume, prioritize, or exclude PRs directly in chat via Shuttle's tools.
3. Open the lightweight status panel whenever you want a quick bucket overview.

## Current status (0.1.0 scaffold)

Establishes the manifest, zero-token Node worker protocol (stable fingerprint, PR bucket classifier, reusable worktree slot switch planner), chat tools, bundled `shuttle-fix` skill, tests, and CI release pipeline ahead of Phase 1/2 implementation.
