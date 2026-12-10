# Changelog

## 0.11.1-preview.1

First public cmccjiang maintenance preview, derived from the locally repaired upstream 0.11.0 source. Upstream attribution and MIT license are retained.

- Calculate Host heap pressure against V8's real heap limit; avoid double-counting ArrayBuffer memory.
- Keep independent bounded crash tails and separate stale system metrics from Host telemetry.
- Admit new model steps under a conservative Host budget, retaining claimed input while waiting.
- Guard physical JSONL cold loads before decode, serialize heavy reads and constrain SessionQuery preparation.
- Recheck diagnostic pressure/lifecycle after asynchronous preflight; reserve a shared lane through export and clean up on failure.
- Integrate daily defaults: periodic sampling off, optional 30-minute/5-second windows, restart and crash resume off.
- Use `@cmccjiang/dsh-memory-watchdog` public package identity and matching Client/config registration; Windows/DSH support stays exact.
- Add public docs, provenance, CI, package/privacy checks and a commit-pinned Market index. Exclude tests and private runtime artifacts from installation packages.

Public Git activation, final authenticated browser rendering and opt-in destructive actions are not established by synthetic tests. See the validation record before installing.
