# QorHub Separation-of-Duties Gate (`qorhub-action`)

A zero-dependency GitHub Action (`node20`) that enforces fail-closed FIPS 204 ML-DSA-65 separation-of-duties receipts on pull requests.

Every coding-agent workflow (OpenFactory, Claude Code, Codex, Aider, or custom bots) merges through GitHub pull requests. `ConWan30/qorhub-action` checks out-of-diff ML-DSA-65 receipts stored under `refs/qorhub/outbox/<seat>` against a base-branch `sod-policy.json` and blocks merges whenever a review is skipped, self-signed, or invalidated by post-review edits.

- **Zero external npm dependencies** (`"dependencies": {}`)
- **Zero cloud service or external API calls** during gate evaluation
- **100% protocol-compatible** with [`ConWan30/qorhub-openfactory`](https://github.com/ConWan30/qorhub-openfactory) and `qorhub 2.0.0-rc.3` (FIPS 204 ML-DSA-65)

---

## 60-Second Quickstart

Add `.github/workflows/qorhub-gate.yml` to your repository (see [`examples/qorhub-gate.yml`](examples/qorhub-gate.yml)):

```yaml
name: QorHub Separation-of-Duties Gate

on:
  pull_request:
    branches: [main]

permissions:
  contents: read

jobs:
  qorhub-gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
          submodules: false
      - run: |
          git fetch origin main:refs/remotes/origin/main
          git fetch origin 'refs/qorhub/outbox/*:refs/qorhub/outbox/*' || true
      - uses: ConWan30/qorhub-action@v1
        with:
          policy-ref: origin/main
```

> **Zero-config `qorhub` CLI binary:** Out of the box, `uses: ConWan30/qorhub-action@v1` automatically downloads the pinned `qorhub` CLI release archive for `qorhub-version` (default `v2.0.0-rc.3`, available for Linux `x86_64`, macOS `arm64`, and Windows `x86_64`) and checks its SHA-256 against `expected-sha256` or `SHA256SUMS.txt`. If `qorhub` is already preinstalled on the runner (or passed via `qorhub-bin`), the action skips downloading and runs completely offline.

---

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `policy-path` | `.qorhub/sod-policy.json` | Repository-relative path to the separation-of-duties policy JSON. |
| `policy-ref` | `origin/main` | Git ref from which `sod-policy.json` is loaded (`git show <policy-ref>:<policy-path>`). Fails closed so a PR branch cannot weaken its own policy. |
| `head-ref` | `HEAD` | Git ref evaluated against builder and reviewer receipts. |
| `refs-prefix` | `refs/qorhub/outbox` | Git ref prefix holding out-of-diff receipt envelopes (`<refs-prefix>/<seat>`). |
| `qorhub-version` | `v2.0.0-rc.3` | Pinned release tag used when auto-downloading the `qorhub` binary. |
| `qorhub-bin` | `""` | Optional path to a preinstalled `qorhub` CLI binary (skips download). |
| `expected-sha256` | `""` | Optional 64-character hex SHA-256 pin for the downloaded release archive. |
| `write-summary` | `"true"` | Append a Markdown gate report table to `$GITHUB_STEP_SUMMARY`. |

## Outputs

| Output | Description |
| --- | --- |
| `verdict` | `ready` or `not ready` |
| `status-code` | `CRYPTOGRAPHIC_CHAIN_VALID_UNANCHORED` (pass) or `FAIL_CLOSED_BLOCK` (block) |
| `head-sha` | Evaluated commit SHA |
| `tree-hash` | Deterministic SHA-256 of the evaluated worktree manifest |
| `builder-seat` | Selected builder seat name, or empty string if absent |
| `reviewer-seat` | Selected reviewer seat name, or empty string if absent |

---

## Failure Codes

All checks are deterministic and fail closed (exit code `1`):

| Reason Code | Cause |
| --- | --- |
| `FAIL_POLICY_MISSING_OR_INVALID` | `sod-policy.json` missing at `policy-ref:policy-path` or schema invalid. |
| `FAIL_MISSING_BUILDER_RECEIPT` | No `role: "builder"` receipt found under `refs/qorhub/outbox/*`. |
| `FAIL_MISSING_REVIEWER_RECEIPT` | No `role: "reviewer"` receipt found (skipped review). |
| `FAIL_INVALID_SIGNATURE` | ML-DSA-65 signature invalid or key thumbprint mismatch. |
| `FAIL_BUILDER_HEAD_MISMATCH` | Builder receipt `head_sha` does not match evaluated `head-ref`. |
| `FAIL_TREE_DRIFT_AFTER_BUILD` | Worktree files changed after builder signed its receipt. |
| `FAIL_REVIEWER_HEAD_MISMATCH` | Reviewer receipt `head_sha` does not match evaluated `head-ref`. |
| `FAIL_TREE_DRIFT_AFTER_REVIEW` | Worktree files changed after reviewer signed its receipt. |
| `FAIL_REVIEWER_VERDICT_NOT_READY` | Reviewer receipt `verdict` is not `"ready"`. |
| `FAIL_SELF_APPROVAL_SAME_SIGNER` | Builder and reviewer receipts share the same signer key thumbprint. |
| `FAIL_HANDOVER_MISMATCH` | Envelope `handover_text` digest does not match `payload.handover_sha256`. |
| `FAIL_POLICY_SEAT_OR_KEY_NOT_ALLOWED` | Seat name, role, or key thumbprint is not authorized by base-branch `sod-policy.json`. |
| `FAIL_ACTION_EXECUTION_ERROR` | Binary resolution, SHA-256 check, or runtime setup failed. |

---

## Compatibility with `qorhub-openfactory`

`qorhub-action` reads the exact same:
- Out-of-diff Git refs (`refs/qorhub/outbox/<seat>`)
- Canonical JSON receipt envelope and ML-DSA-65 signature format
- Dual-pinned `head_sha` + `tree_sha256` worktree digest algorithm
- `qorhub-openfactory/sod-policy/v1` (and `qorhub/sod-policy/v1`) policy schema

You can generate receipts locally with `qorhub-openfactory`, push `refs/qorhub/outbox/*`, and enforce the gate in CI with `ConWan30/qorhub-action@v1`.

---

## Explicit Non-Goals

- Does **not** judge code quality, security correctness, or whether a reviewer made the right engineering call.
- Does **not** confirm human identity or bind keys to a hardware root of trust (local/CI runs emit `CRYPTOGRAPHIC_CHAIN_VALID_UNANCHORED`).
- Does **not** replace GitHub branch protection rules or CODEOWNERS; it adds a cryptographic check on agent-signed handoffs.

## License

Apache-2.0. See [`LICENSE`](LICENSE).
