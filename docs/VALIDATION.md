# Validation — 0.11.1-preview.1

This public fork targets Windows x64, DSH 0.2.2-rc.3 and Node 24+. Local release checks used bundled Node 24.21.0 and the matching installed ASAR-aware Electron/DSH APIs.

## Recorded checks

- Ordinary Node: **54 tests, 52 passed, 2 installed-only cases explicitly skipped, zero failures**.
- Installed ASAR-aware runtime: **54/54 passed, zero failures and zero skips**. This includes real base/web bundle composition and the isolated official JSONL backend mounted through the guarded facade. Synthetic writes, events, independent read handles, close/error semantics, teardown/remount and pending empty-log sequences passed.
- `scripts/check-release.mjs`: public package identity/engine/platform metadata, locale metadata and **57 JavaScript syntax checks** passed. Client factory/config-slot checks use VM and React element/service doubles; they do not mount a browser DOM.
- **14 PowerShell resource scripts** passed parser syntax checks without executing probes or process actions.
- Actual npm tarball verification passed: **70 regular files**, exact expected runtime/documentation set, every file matching reviewed source bytes, preserved upstream MIT attribution and valid icon SVG XML. No tests, developer scripts, logs, private diagnostics or dependency directory are installed. Archive parsing does not establish visual rendering or live activation.

## Scope

Tests use synthetic memory readings, fake services, temporary generated session events and the installed DSH APIs where explicitly opted in. They do not inspect real conversation content, launch a live watchdog, enable restart/crash resume, or terminate processes.

A read-only review of the installed DSH connection implementation confirmed that `/api/` admission validates Host/Origin and browser/API authentication before the bridge, and the Host's exact-fetch dispatch requires the owner principal (non-owner returns 403). Relevant installed sources are `@deepseek-ai/dsh-client-connection/src/index.ts` and `src/rpc-host.ts`. This is source evidence, not an authenticated browser transport test or a complete security audit.

The publication review found and verified fixes for two pending-session regressions: closing a read handle could discard the creator's unmaterialized-session exemption, and empty append could discard it without writing a file. The marker now follows the actual creator handle, ends when valid physical size is observed, and cannot be removed by another reader or an obsolete creator. Seven synthetic backend regression cases cover these sequences, invalid/unknown sizes and close/stat races across recreation. Real installed JSONL integration also covers reader close and empty append/flush before materialization.

## Remaining acceptance

The original local derivative was installed during earlier repair work. That does not prove the scoped public package installs/activates on a clean profile. Final authenticated browser status/config/overlay rendering, focus/themes, long-duration monitoring and real system probe behavior remain unverified for this public release. Optional restart, automatic crash continuation and process termination have not been executed as publication tests. A preview label is retained.

## Limits

The admission budget and expansion factor are conservative estimates, not measurements of each session's retained heap or a cap on process RSS/native allocations. The guard cannot cover allocations before the model-step hook. Structural/plugin sampling data is heuristic. No test establishes that all OOM causes are eliminated. Diagnostic redaction does not remove every possible sensitive value; raw heap exports can contain secrets and are excluded from the public repository/package.
