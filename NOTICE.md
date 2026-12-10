# Attribution and provenance

This is a maintained derivative of [elegant01/dsh-memory-watchdog](https://github.com/elegant01/dsh-memory-watchdog), originally distributed under the MIT License, copyright 2026 elegant01. The upstream copyright and full license are retained in LICENSE.

The local development starting point reported upstream version `0.11.0`. The corresponding upstream tag is [v0.11.0](https://github.com/elegant01/dsh-memory-watchdog/tree/86d9a4683be4f24eb4f0452951ef43870a80d2a1). This public repository is a source snapshot of the locally repaired derivative; it does not claim to reproduce the upstream Git history or contain upstream's later releases.

Maintenance by cmccjiang adds real V8 heap-limit accounting, conservative Host admission, guarded JSONL persistence loading, independent bounded crash telemetry, diagnostic lifecycle fixes, current DSH compatibility, localized inventory resources and public-release packaging. This release also integrates conservative daily defaults and a distinct scoped package identity. See CHANGELOG.md for the release scope.

The package is `@cmccjiang/dsh-memory-watchdog`; upstream `dsh-memory-watchdog` remains a separate project. This repository is not an official DSH or upstream release. Publishing a Git installation source does not imply publication or ownership of an npm registry package.

The shield/memory icon was added for the local derivative and is distributed under this repository's MIT License. DSH and other dependencies retain their own licenses.
