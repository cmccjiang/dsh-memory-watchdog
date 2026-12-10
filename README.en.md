# DSH memory guard — cmccjiang maintenance preview

**`@cmccjiang/dsh-memory-watchdog` · `0.11.1-preview.1` · Windows x64 / DSH `0.2.2-rc.3` / Node 24+**

[中文说明](README.md) · [Attribution](NOTICE.md) · [Validation](docs/VALIDATION.md)

A maintained MIT derivative of [elegant01/dsh-memory-watchdog](https://github.com/elegant01/dsh-memory-watchdog). It monitors Windows commit memory and the Host's actual V8 heap limit, backs off heavy heap diagnostics under pressure, waits before new model steps, and checks cold JSONL history before the official backend decodes it. It is a preview, not an official DSH/upstream release or a guarantee against every OOM.

## Install

Add this custom source in Plugin Manager → Discover → Manage index sources:

```text
https://raw.githubusercontent.com/cmccjiang/dsh-memory-watchdog/main/market/index.json
```

Inspect the item and install through Plugin Manager. The index pins a real Git commit; use its Git specification when a custom-index UI is unavailable. The Client and PowerShell resources are included. No build scripts, compiler or npm publication are required.

Save active work first. Disable both the old `dsh-memory-watchdog` **bundle** and local `@local/dsh-memory-daily-settings` before enabling this fork. Shared persistence, HTTP routes, panel and data directory prevent concurrent use. Disabling an individual Host row does not remove the old bundle's persistence/query patches. This fork already contains the daily settings. Follow Plugin Manager's restart feedback; a page refresh cannot reload the Host. Do not edit a profile or run npm/pnpm inside it.

This bundle disables the ordinary JSONL provider, mounts its guarded public facade, and overrides four SessionQuery settings. It supports only the named Windows/DSH version and physical persistence format. A clean-profile Git activation and final browser rendering have not completed acceptance; see validation.

## Defaults and behavior

- Monitoring, Host admission, pressure backoff and structural plugin radar are enabled. The radar has registration-tracing overhead; it is not a zero-cost probe.
- Automatic heap sampling is **off**. If explicitly enabled, the interval is 30 minutes and the window is 5 seconds. Automatic restart and crash resume are **off**.
- Host soft budget: `min(1024 MiB, real V8 heap limit × 70%)`. Heavy heap diagnostics stop at 80% of budget; new model steps wait at the budget and retain claimed ordinary/steering input. Cancellation and unload end the wait. This cannot cover allocations before the hook or cap native memory/RSS.
- Cold-history cap: 64 MiB physical bytes. Estimated admission cost: file bytes × 6 plus 128 MiB reserve. Unknown size/essential memory metrics fail closed. One heavy-operation lane has at most eight pending jobs; ordinary writes/flush/close remain independent.
- SessionQuery: `path: ':memory:'`, `openAt: never`, persisted-read concurrency 1 and prepared-session cache size 1.
- System warning/critical thresholds are 80%/90%, with available-commit and absolute-critical checks and three-sample confirmation. Host telemetry independently records bounded run tails; stale system metrics stay unknown.

`heapTotal` is allocated capacity, not the heap limit. `arrayBuffers` is already included in `external`. Diagnostics show these separately. Plugin allocation windows and structural trends do not measure per-plugin RSS or prove a leak.

Open Settings → Plugins → DSH memory guard (cmccjiang preview) for status, events and controls. A status overlay is included. The scoped fork's live UI is still unverified.

## Large archives

Refused history stays intact. Pair with [Oversized session archive](https://github.com/cmccjiang/dsh-session-archive) for bounded browsing/search and an editable handoff in a new unsent session. This bundle does not install that companion automatically.

## Data and optional actions

Local performance/process/crash observations and bounded events/trends are stored under `DSH_HOME/memory-watchdog`. The plugin does not automatically upload them. Exported diagnostics redact home-directory roots and shorten session IDs, but can retain other sensitive data. Heap profiles/snapshots contain raw memory; review any export before sharing.

Upstream manual process termination, orphan checks, dump-header inspection and opt-in restart/resume remain available. Default monitoring does not automatically terminate other processes or change pagefile/system settings. Restart affects the entire Desktop and can discard unsent drafts. Crash resume automatically submits continuation tasks with the original session's tools/permissions. Read the settings disclosure before enabling either.

The supported DSH connection service checks Host/Origin and browser/API authentication before bridging, then permits only the owner principal to dispatch these exact-fetch routes. This was checked in installed rc.3 source; it is not an authenticated browser transport test. The validation record describes the evidence. There is no isolated security boundary against a hostile plugin or process running as the same user.

## Development and rollback

```sh
node scripts/check-release.mjs
node --test tests/*.test.js
npm pack --ignore-scripts --dry-run --json
```

Installed integration: set `DSH_NODE_EXECUTABLE` to the matching Electron and `DSH_INSTALL_DIR` to its installed `@deepseek-ai/dsh` package, then run `node scripts/run-installed-tests.mjs`. Synthetic tests do not start a real watchdog/restart helper. Ordinary Node explicitly skips installed-only cases.

Disable/remove this bundle through Plugin Manager and follow restart feedback to withdraw its patches. It does not delete history, drafts or existing diagnostics. Disable this fork before re-enabling an older bundle/settings layer. See [release process](docs/RELEASING.md), [validation](docs/VALIDATION.md) and [MIT license](LICENSE).
