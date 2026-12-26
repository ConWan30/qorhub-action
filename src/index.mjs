import crypto from "node:crypto";
import fs from "node:fs";
import { evaluateGate, STATUS_BLOCK } from "./gate.mjs";
import { ensureQorhubBin } from "./installer.mjs";

export function getInput(name, defaultValue = "") {
  const hyphenKey = `INPUT_${name.toUpperCase()}`;
  const underscoreKey = `INPUT_${name.toUpperCase().replace(/-/g, "_")}`;
  const raw =
    process.env[hyphenKey] !== undefined
      ? process.env[hyphenKey]
      : process.env[underscoreKey];
  if (raw === undefined || raw === "") return defaultValue;
  return String(raw).trim();
}

function writeGitHubOutputs(outputFile, outputs) {
  if (!outputFile) return;
  const lines = [];
  for (const [key, value] of Object.entries(outputs)) {
    const str = value === undefined || value === null ? "" : String(value);
    if (str.includes("\n") || str.includes("\r")) {
      const delim = `ghadelimiter_${crypto.randomUUID()}`;
      lines.push(`${key}<<${delim}\n${str}\n${delim}\n`);
    } else {
      lines.push(`${key}=${str}\n`);
    }
  }
  fs.appendFileSync(outputFile, lines.join(""), "utf8");
}

function renderSummaryMarkdown(result) {
  const icon = result.verdict === "ready" ? "PASS" : "BLOCK";
  const rows = [
    "| Field | Value |",
    "| --- | --- |",
    `| Verdict | **${result.verdict}** (${icon}) |`,
    `| Status Code | \`${result.status}\` |`,
    `| Head SHA | \`${result.head_sha || "n/a"}\` |`,
    `| Tree Hash | \`${result.tree_sha256 || "n/a"}\` |`,
    `| Policy Source | \`${result.policy_source || "n/a"}\` |`,
    `| Builder Seat | \`${result.builder?.seat || "none"}\` |`,
    `| Reviewer Seat | \`${result.reviewer?.seat || "none"}\` |`,
  ];

  const checkRows = [
    "",
    "### Gate Checks",
    "",
    "| Check | Result |",
    "| --- | --- |",
    ...Object.entries(result.checks || {}).map(
      ([k, v]) => `| \`${k}\` | ${v ? "pass" : "fail"} |`
    ),
  ];

  const reasonsSection =
    result.reason_codes && result.reason_codes.length > 0
      ? [
          "",
          "### Reason Codes",
          "",
          ...result.reason_codes.map((code) => `- \`${code}\``),
        ]
      : [];

  return [
    "## QorHub Separation-of-Duties Gate",
    "",
    ...rows,
    ...checkRows,
    ...reasonsSection,
    "",
  ].join("\n");
}

async function main() {
  const policyPath = getInput("policy-path", ".qorhub/sod-policy.json");
  const policyRef = getInput("policy-ref", "origin/main");
  const headRef = getInput("head-ref", "HEAD");
  const refsPrefix = getInput("refs-prefix", "refs/qorhub/outbox");
  const qorhubVersion = getInput("qorhub-version", "v2.0.0-rc.2");
  const qorhubBinInput = getInput("qorhub-bin", "");
  const expectedSha256 = getInput("expected-sha256", "");
  const writeSummary = getInput("write-summary", "true").toLowerCase() !== "false";

  const outputFile = process.env.GITHUB_OUTPUT || "";
  const summaryFile = process.env.GITHUB_STEP_SUMMARY || "";
  const cwd = process.env.GITHUB_WORKSPACE || process.cwd();

  try {
    const binInfo = await ensureQorhubBin({
      qorhubBin: qorhubBinInput,
      version: qorhubVersion,
      expectedSha256,
    });

    const result = evaluateGate({
      cwd,
      policyRelPath: policyPath,
      policyRef,
      headRef,
      refsPrefix,
      qorhubBin: binInfo.binPath,
    });

    writeGitHubOutputs(outputFile, {
      verdict: result.verdict,
      "status-code": result.status,
      "head-sha": result.head_sha,
      "tree-hash": result.tree_sha256,
      "builder-seat": result.builder?.seat || "",
      "reviewer-seat": result.reviewer?.seat || "",
    });

    if (writeSummary && summaryFile) {
      fs.appendFileSync(summaryFile, renderSummaryMarkdown(result), "utf8");
    }

    console.log(JSON.stringify(result, null, 2));
    process.exit(result.exit_code);
  } catch (err) {
    const fallback = {
      status: STATUS_BLOCK,
      verdict: "not ready",
      exit_code: 1,
      reason_codes: ["FAIL_ACTION_EXECUTION_ERROR"],
      error: err instanceof Error ? err.message : String(err),
      head_sha: "",
      tree_sha256: "",
      policy_source: policyRef ? `${policyRef}:${policyPath}` : policyPath,
      checks: {},
      builder: null,
      reviewer: null,
    };

    writeGitHubOutputs(outputFile, {
      verdict: fallback.verdict,
      "status-code": fallback.status,
      "head-sha": "",
      "tree-hash": "",
      "builder-seat": "",
      "reviewer-seat": "",
    });

    if (writeSummary && summaryFile) {
      fs.appendFileSync(summaryFile, renderSummaryMarkdown(fallback), "utf8");
    }

    console.error(JSON.stringify(fallback, null, 2));
    process.exit(1);
  }
}

main();
