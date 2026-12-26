import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { canonicalJson, sha256Hex } from "../src/canonical.mjs";
import {
  computeWorktreeSnapshot,
  runGit,
  writeReceiptToGitRef,
} from "../src/git-snapshot.mjs";
import { downloadAndCheckAsset } from "../src/installer.mjs";
import { qorhubKeygen, qorhubSign } from "../src/qorhub-cli.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ACTION_INDEX = path.resolve(__dirname, "..", "src", "index.mjs");
const QORHUB_BIN =
  process.env.QORHUB_BIN || path.join(os.homedir(), ".local", "bin", "qorhub");

function createTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qorhub-action-test-"));
  runGit(["init", "-b", "main"], { cwd: dir });
  runGit(["config", "user.name", "Test User"], { cwd: dir });
  runGit(["config", "user.email", "test@example.com"], { cwd: dir });
  return dir;
}

function writePolicy(repoDir, seats) {
  const policyDir = path.join(repoDir, ".qorhub");
  fs.mkdirSync(policyDir, { recursive: true });
  const policy = {
    schema_version: "qorhub-openfactory/sod-policy/v1",
    require_distinct_signers: true,
    seats,
  };
  fs.writeFileSync(
    path.join(policyDir, "sod-policy.json"),
    JSON.stringify(policy, null, 2) + "\n",
    "utf8"
  );
}

function buildSignedEnvelope({ seat, role, keypair, snapshot, verdict, handoverText }) {
  const payload = {
    schema_version: "qorhub-openfactory/receipt/v1",
    run_id: `run-${role}-${Date.now()}`,
    seat,
    role,
    head_sha: snapshot.head_sha,
    tree_sha256: snapshot.tree_sha256,
    handover_sha256: sha256Hex(handoverText),
    signer_thumbprint: keypair.key_thumbprint,
    timestamp_utc: new Date().toISOString(),
    ...(verdict ? { verdict } : {}),
  };
  const payloadBytes = Buffer.from(canonicalJson(payload), "utf8");
  const sig = qorhubSign(payloadBytes, keypair.private_key_b64, { qorhubBin: QORHUB_BIN });
  return {
    payload,
    handover_text: handoverText,
    signature: {
      algorithm: "ml-dsa-65",
      public_key_b64: keypair.public_key_b64,
      key_thumbprint: keypair.key_thumbprint,
      signature_b64: sig.signature_b64,
    },
  };
}

function parseGitHubOutput(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  const out = {};
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const eq = line.indexOf("=");
    if (eq !== -1) {
      out[line.slice(0, eq)] = line.slice(eq + 1);
    }
  }
  return out;
}

function runAction(repoDir, inputs = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qorhub-action-io-"));
  const outputFile = path.join(tmpDir, "github_output.txt");
  const summaryFile = path.join(tmpDir, "github_summary.md");
  fs.writeFileSync(outputFile, "", "utf8");
  fs.writeFileSync(summaryFile, "", "utf8");

  const env = {
    ...process.env,
    GITHUB_WORKSPACE: repoDir,
    GITHUB_OUTPUT: outputFile,
    GITHUB_STEP_SUMMARY: summaryFile,
    "INPUT_QORHUB-BIN": QORHUB_BIN,
    "INPUT_POLICY-REF": inputs.policyRef ?? "origin/main",
    "INPUT_POLICY-PATH": inputs.policyPath ?? ".qorhub/sod-policy.json",
    "INPUT_HEAD-REF": inputs.headRef ?? "HEAD",
    "INPUT_REFS-PREFIX": inputs.refsPrefix ?? "refs/qorhub/outbox",
    "INPUT_WRITE-SUMMARY": inputs.writeSummary ?? "true",
  };

  const res = spawnSync(process.execPath, [ACTION_INDEX], {
    cwd: repoDir,
    env,
    encoding: "utf8",
  });

  const outputs = parseGitHubOutput(outputFile);
  const summary = fs.readFileSync(summaryFile, "utf8");
  let json = null;
  try {
    json = JSON.parse((res.stdout || res.stderr || "").trim());
  } catch {
    json = null;
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, outputs, summary, json };
}

function setupRepoWithPolicy(builderKey, reviewerKey) {
  const repoDir = createTempRepo();
  fs.writeFileSync(path.join(repoDir, "app.js"), "export const x = 1;\n", "utf8");
  writePolicy(repoDir, {
    "claude-builder": {
      roles: ["builder"],
      key_thumbprint: builderKey.key_thumbprint,
    },
    "codex-reviewer": {
      roles: ["reviewer"],
      key_thumbprint: reviewerKey.key_thumbprint,
    },
  });
  runGit(["add", "."], { cwd: repoDir });
  runGit(["commit", "-m", "initial commit with policy"], { cwd: repoDir });
  // Simulate origin/main at base commit
  const mainSha = runGit(["rev-parse", "HEAD"], { cwd: repoDir }).trim();
  runGit(["update-ref", "refs/remotes/origin/main", mainSha], { cwd: repoDir });

  // Switch to PR feature branch and commit code change
  runGit(["checkout", "-b", "feat/pr-change"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "app.js"), "export const x = 2;\n", "utf8");
  runGit(["add", "app.js"], { cwd: repoDir });
  runGit(["commit", "-m", "feat: update x"], { cwd: repoDir });

  return repoDir;
}

const builderKey = qorhubKeygen({ qorhubBin: QORHUB_BIN });
const reviewerKey = qorhubKeygen({ qorhubBin: QORHUB_BIN });
const rogueKey = qorhubKeygen({ qorhubBin: QORHUB_BIN });

test("1. Clean builder + distinct reviewer passes with exit 0, valid GITHUB_OUTPUT and GITHUB_STEP_SUMMARY", () => {
  const repoDir = setupRepoWithPolicy(builderKey, reviewerKey);
  try {
    const snap = computeWorktreeSnapshot(repoDir);
    const bEnv = buildSignedEnvelope({
      seat: "claude-builder",
      role: "builder",
      keypair: builderKey,
      snapshot: snap,
      handoverText: "Built feat/pr-change and ran unit checks.",
    });
    const rEnv = buildSignedEnvelope({
      seat: "codex-reviewer",
      role: "reviewer",
      keypair: reviewerKey,
      snapshot: snap,
      verdict: "ready",
      handoverText: "Reviewed diff on feat/pr-change; ready.",
    });

    writeReceiptToGitRef(repoDir, "claude-builder", "builder.json", bEnv);
    writeReceiptToGitRef(repoDir, "codex-reviewer", "reviewer.json", rEnv);

    const res = runAction(repoDir);
    assert.equal(res.status, 0);
    assert.equal(res.outputs.verdict, "ready");
    assert.equal(res.outputs["status-code"], "CRYPTOGRAPHIC_CHAIN_VALID_UNANCHORED");
    assert.equal(res.outputs["head-sha"], snap.head_sha);
    assert.equal(res.outputs["tree-hash"], snap.tree_sha256);
    assert.equal(res.outputs["builder-seat"], "claude-builder");
    assert.equal(res.outputs["reviewer-seat"], "codex-reviewer");
    assert.match(res.summary, /## QorHub Separation-of-Duties Gate/);
    assert.match(res.summary, /\*\*ready\*\* \(PASS\)/);
    assert.match(res.summary, /claude-builder/);
    assert.match(res.summary, /codex-reviewer/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("2. Skipped reviewer fails closed with exit 1 and FAIL_MISSING_REVIEWER_RECEIPT", () => {
  const repoDir = setupRepoWithPolicy(builderKey, reviewerKey);
  try {
    const snap = computeWorktreeSnapshot(repoDir);
    const bEnv = buildSignedEnvelope({
      seat: "claude-builder",
      role: "builder",
      keypair: builderKey,
      snapshot: snap,
      handoverText: "Built feature without review.",
    });
    writeReceiptToGitRef(repoDir, "claude-builder", "builder.json", bEnv);

    const res = runAction(repoDir);
    assert.equal(res.status, 1);
    assert.equal(res.outputs.verdict, "not ready");
    assert.equal(res.outputs["status-code"], "FAIL_CLOSED_BLOCK");
    assert.ok(res.json.reason_codes.includes("FAIL_MISSING_REVIEWER_RECEIPT"));
    assert.match(res.summary, /FAIL_MISSING_REVIEWER_RECEIPT/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("3. Same-signer self-approval fails closed with exit 1 and FAIL_SELF_APPROVAL_SAME_SIGNER", () => {
  const repoDir = setupRepoWithPolicy(builderKey, reviewerKey);
  try {
    const snap = computeWorktreeSnapshot(repoDir);
    const bEnv = buildSignedEnvelope({
      seat: "claude-builder",
      role: "builder",
      keypair: builderKey,
      snapshot: snap,
      handoverText: "Built feature.",
    });
    const selfRevEnv = buildSignedEnvelope({
      seat: "codex-reviewer",
      role: "reviewer",
      keypair: builderKey,
      snapshot: snap,
      verdict: "ready",
      handoverText: "Self-signed review.",
    });
    writeReceiptToGitRef(repoDir, "claude-builder", "builder.json", bEnv);
    writeReceiptToGitRef(repoDir, "codex-reviewer", "reviewer.json", selfRevEnv);

    const res = runAction(repoDir);
    assert.equal(res.status, 1);
    assert.equal(res.outputs.verdict, "not ready");
    assert.ok(res.json.reason_codes.includes("FAIL_SELF_APPROVAL_SAME_SIGNER"));
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("4. Post-review file edit (tree drift) fails closed with exit 1 and FAIL_TREE_DRIFT_AFTER_REVIEW", () => {
  const repoDir = setupRepoWithPolicy(builderKey, reviewerKey);
  try {
    const snap = computeWorktreeSnapshot(repoDir);
    const bEnv = buildSignedEnvelope({
      seat: "claude-builder",
      role: "builder",
      keypair: builderKey,
      snapshot: snap,
      handoverText: "Built feature.",
    });
    const rEnv = buildSignedEnvelope({
      seat: "codex-reviewer",
      role: "reviewer",
      keypair: reviewerKey,
      snapshot: snap,
      verdict: "ready",
      handoverText: "Reviewed feature.",
    });
    writeReceiptToGitRef(repoDir, "claude-builder", "builder.json", bEnv);
    writeReceiptToGitRef(repoDir, "codex-reviewer", "reviewer.json", rEnv);

    // Mutate file after review without re-signing
    fs.writeFileSync(path.join(repoDir, "app.js"), "export const x = 999;\n", "utf8");

    const res = runAction(repoDir);
    assert.equal(res.status, 1);
    assert.equal(res.outputs.verdict, "not ready");
    assert.ok(res.json.reason_codes.includes("FAIL_TREE_DRIFT_AFTER_REVIEW"));
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("5. Invalid signature fails closed with exit 1 and FAIL_INVALID_SIGNATURE", () => {
  const repoDir = setupRepoWithPolicy(builderKey, reviewerKey);
  try {
    const snap = computeWorktreeSnapshot(repoDir);
    const bEnv = buildSignedEnvelope({
      seat: "claude-builder",
      role: "builder",
      keypair: builderKey,
      snapshot: snap,
      handoverText: "Built feature.",
    });
    const rEnv = buildSignedEnvelope({
      seat: "codex-reviewer",
      role: "reviewer",
      keypair: reviewerKey,
      snapshot: snap,
      verdict: "ready",
      handoverText: "Reviewed feature.",
    });

    // Flip bytes inside reviewer signature
    const rawSig = Buffer.from(rEnv.signature.signature_b64, "base64");
    rawSig[0] ^= 0xff;
    rEnv.signature.signature_b64 = rawSig.toString("base64");

    writeReceiptToGitRef(repoDir, "claude-builder", "builder.json", bEnv);
    writeReceiptToGitRef(repoDir, "codex-reviewer", "reviewer.json", rEnv);

    const res = runAction(repoDir);
    assert.equal(res.status, 1);
    assert.equal(res.outputs.verdict, "not ready");
    assert.ok(res.json.reason_codes.includes("FAIL_INVALID_SIGNATURE"));
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("6. PR-head policy edit is blocked when policy-ref is pinned to origin/main", () => {
  const repoDir = setupRepoWithPolicy(builderKey, reviewerKey);
  try {
    // PR branch tries to weaken .qorhub/sod-policy.json by authorizing rogueKey as reviewer
    writePolicy(repoDir, {
      "claude-builder": {
        roles: ["builder"],
        key_thumbprint: builderKey.key_thumbprint,
      },
      "rogue-reviewer": {
        roles: ["reviewer"],
        key_thumbprint: rogueKey.key_thumbprint,
      },
    });
    runGit(["add", ".qorhub/sod-policy.json"], { cwd: repoDir });
    runGit(["commit", "-m", "pr tries to add rogue reviewer key to policy"], { cwd: repoDir });

    const snap = computeWorktreeSnapshot(repoDir);
    const bEnv = buildSignedEnvelope({
      seat: "claude-builder",
      role: "builder",
      keypair: builderKey,
      snapshot: snap,
      handoverText: "Built feature.",
    });
    const rogueRevEnv = buildSignedEnvelope({
      seat: "rogue-reviewer",
      role: "reviewer",
      keypair: rogueKey,
      snapshot: snap,
      verdict: "ready",
      handoverText: "Rogue approval.",
    });
    writeReceiptToGitRef(repoDir, "claude-builder", "builder.json", bEnv);
    writeReceiptToGitRef(repoDir, "rogue-reviewer", "reviewer.json", rogueRevEnv);

    const res = runAction(repoDir, { policyRef: "origin/main" });
    assert.equal(res.status, 1);
    assert.equal(res.outputs.verdict, "not ready");
    assert.ok(res.json.reason_codes.includes("FAIL_POLICY_SEAT_OR_KEY_NOT_ALLOWED"));
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("7. Installer rejects SHA-256 mismatch from SHA256SUMS.txt and expected-sha256", async () => {
  const payloadBytes = Buffer.from("fake-archive-content-for-sha-test", "utf8");
  const wrongSha = "0".repeat(64);
  const sumsText = `${wrongSha}  qorhub-linux-x86_64.tar.gz\n`;

  const server = http.createServer((req, res) => {
    if (req.url === "/qorhub-linux-x86_64.tar.gz") {
      res.writeHead(200, { "Content-Type": "application/gzip" });
      res.end(payloadBytes);
      return;
    }
    if (req.url === "/SHA256SUMS.txt") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(sumsText);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await assert.rejects(
      () =>
        downloadAndCheckAsset({
          version: "v2.0.0-rc.2",
          assetName: "qorhub-linux-x86_64.tar.gz",
          downloadBaseUrl: baseUrl,
        }),
      /SHA-256 mismatch/
    );

    await assert.rejects(
      () =>
        downloadAndCheckAsset({
          version: "v2.0.0-rc.2",
          assetName: "qorhub-linux-x86_64.tar.gz",
          downloadBaseUrl: baseUrl,
          expectedSha256: "f".repeat(64),
        }),
      /SHA-256 mismatch/
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("8. Installer accepts matching SHA-256 archive and extracts executable binary", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "qorhub-installer-ok-"));
  const stagingDir = path.join(workDir, "stage");
  fs.mkdirSync(stagingDir, { recursive: true });
  const fakeBin = path.join(stagingDir, "qorhub");
  fs.writeFileSync(fakeBin, "#!/bin/sh\necho qorhub-mock\n", { mode: 0o755 });

  const tarPath = path.join(workDir, "qorhub-linux-x86_64.tar.gz");
  execFileSync("tar", ["-czf", tarPath, "-C", stagingDir, "qorhub"]);
  const tarBytes = fs.readFileSync(tarPath);
  const validSha = sha256Hex(tarBytes);
  const sumsText = `${validSha}  qorhub-linux-x86_64.tar.gz\n`;

  const server = http.createServer((req, res) => {
    if (req.url === "/qorhub-linux-x86_64.tar.gz") {
      res.writeHead(200, { "Content-Type": "application/gzip" });
      res.end(tarBytes);
      return;
    }
    if (req.url === "/SHA256SUMS.txt") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(sumsText);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const out = await downloadAndCheckAsset({
      version: "v2.0.0-rc.2",
      assetName: "qorhub-linux-x86_64.tar.gz",
      downloadBaseUrl: baseUrl,
      cacheDir: path.join(workDir, "cache"),
    });
    assert.equal(out.sha256, validSha);
    assert.ok(fs.existsSync(out.binPath));
    const versionOut = execFileSync(out.binPath, ["--version"], { encoding: "utf8" }).trim();
    assert.equal(versionOut, "qorhub-mock");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
