# Security Model & Hardening

`qorhub-action` delegates all FIPS 204 ML-DSA-65 cryptographic checks to the native Rust `qorhub` binary (`2.0.0-rc.2`) and runs with zero external npm dependencies.

## 1. Workflow Hardening

- **Always use `pull_request`, never `pull_request_target`:** The gate only needs read access to repository contents and outbox refs (`permissions: contents: read`).
- **Base-branch policy pinning (`policy-ref: origin/main`):** By default, `sod-policy.json` is read via `git show origin/main:.qorhub/sod-policy.json`. Any modification to `.qorhub/sod-policy.json` on the pull request branch is ignored during evaluation.
- **No submodule execution:** Workflows should pass `submodules: false` to `actions/checkout@v4`.

## 2. Hardened Git Subprocess Execution

Every `git` subprocess invoked by `qorhub-action` passes:
- `-c core.hooksPath=/dev/null`
- `-c core.fsmonitor=false`
- `-c submodule.recurse=false`
- `-c safe.directory=*`
- `GIT_CONFIG_NOSYSTEM=1` and `GIT_TERMINAL_PROMPT=0`

All subprocess invocations use `execFileSync` with argument arrays and zero shell interpolation.

## 3. Binary Download & SHA-256 Pinning

When `qorhub-bin` is not provided and no local `qorhub` binary is present:
- `src/installer.mjs` downloads the pinned archive for `qorhub-version` and checks its SHA-256 digest against `expected-sha256` (if supplied) or `SHA256SUMS.txt` from the same release.
- Any digest mismatch or missing checksum entry aborts immediately (fail-closed, exit `1`).
- Before extraction, archive entries are inspected and any absolute path or `..` path-traversal component is rejected.

## 4. Honest Limits

- Gate passes emit `CRYPTOGRAPHIC_CHAIN_VALID_UNANCHORED` because receipts are checked offline without an external transparency log.
- Private key isolation on the signing side is the responsibility of the worker environment (see `qorhub-openfactory` `SECURITY.md` for OS UID and `bwrap` isolation).
