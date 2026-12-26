import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { sha256Hex } from "./canonical.mjs";

const HARDENED_GIT_FLAGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "submodule.recurse=false",
  "-c",
  "safe.directory=*",
];

function hardenedGitEnv(extra = {}) {
  return {
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.HOME || "",
    USER: process.env.USER || "",
    TMPDIR: process.env.TMPDIR || "/tmp",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || "qorhub-action",
    GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || "qorhub-action@local",
    GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || "qorhub-action",
    GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || "qorhub-action@local",
    ...extra,
  };
}

export function validateSeatName(seat) {
  if (typeof seat !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/.test(seat)) {
    throw new Error(`Invalid seat name: ${String(seat)}`);
  }
}

export function normalizeRefsPrefix(prefix = "refs/qorhub/outbox") {
  const cleaned = String(prefix || "refs/qorhub/outbox").trim().replace(/\/+$/, "");
  if (!cleaned.startsWith("refs/")) {
    throw new Error(`Invalid refs-prefix (must start with refs/): ${cleaned}`);
  }
  if (/\s|\.\.|[~^:?*[\\]/.test(cleaned)) {
    throw new Error(`Invalid refs-prefix characters: ${cleaned}`);
  }
  return cleaned;
}

export function runGit(args, opts = {}) {
  const cwd = opts.cwd || process.cwd();
  try {
    return execFileSync("git", [...HARDENED_GIT_FLAGS, ...args], {
      cwd,
      input: opts.input,
      encoding: opts.buffer ? undefined : "utf8",
      env: hardenedGitEnv(opts.env),
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    if (opts.allowFail) return null;
    const stderr = err.stderr ? String(err.stderr).trim() : err.message;
    throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  }
}

/**
 * Computes a dual-pinned snapshot for headRef (default HEAD):
 * - head_sha: exact commit SHA at headRef
 * - tree_sha256: deterministic SHA-256 of all tracked + untracked non-ignored files
 *   (path, mode, and content digest in sorted order) when evaluating HEAD,
 *   or commit tree files when evaluating a non-HEAD ref.
 * Never mutates .git/index.
 */
export function computeWorktreeSnapshot(cwd = process.cwd(), headRef = "HEAD") {
  const targetRef = headRef || "HEAD";
  const headSha = runGit(["rev-parse", targetRef], { cwd }).trim();
  const gitTreeOid = runGit(["rev-parse", `${targetRef}^{tree}`], { cwd }).trim();
  const currentHead = runGit(["rev-parse", "HEAD"], { cwd, allowFail: true })?.trim();

  if (targetRef === "HEAD" || headSha === currentHead) {
    const rawList = runGit(
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { cwd, buffer: true }
    );
    const paths = Array.from(
      new Set(
        rawList
          .toString("utf8")
          .split("\0")
          .filter((p) => p.length > 0)
      )
    ).sort();

    const manifestLines = [];
    for (const relPath of paths) {
      const fullPath = path.join(cwd, relPath);
      let stat;
      try {
        stat = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) {
        const target = fs.readlinkSync(fullPath);
        manifestLines.push(`120000\t${relPath}\t${sha256Hex(target)}`);
      } else if (stat.isFile()) {
        const mode = (stat.mode & 0o111) !== 0 ? "100755" : "100644";
        const content = fs.readFileSync(fullPath);
        manifestLines.push(`${mode}\t${relPath}\t${sha256Hex(content)}`);
      }
    }

    const treeSha256 = sha256Hex(manifestLines.join("\n") + "\n");
    return {
      head_sha: headSha,
      tree_sha256: treeSha256,
      git_tree_oid: gitTreeOid,
      file_count: manifestLines.length,
    };
  }

  // Non-HEAD ref: hash committed blobs from ls-tree -r -z
  const rawTree = runGit(["ls-tree", "-r", "-z", headSha], { cwd, buffer: true });
  const records = rawTree.toString("utf8").split("\0").filter(Boolean);
  const items = [];
  for (const rec of records) {
    const tabIdx = rec.indexOf("\t");
    if (tabIdx === -1) continue;
    const meta = rec.slice(0, tabIdx).split(" ");
    const mode = meta[0];
    const type = meta[1];
    const oid = meta[2];
    const relPath = rec.slice(tabIdx + 1);
    if (type !== "blob") continue;
    items.push({ mode, oid, relPath });
  }
  items.sort((a, b) => a.relPath.localeCompare(b.relPath));

  const manifestLines = [];
  for (const item of items) {
    const content = runGit(["cat-file", "blob", item.oid], { cwd, buffer: true });
    manifestLines.push(`${item.mode}\t${item.relPath}\t${sha256Hex(content)}`);
  }
  const treeSha256 = sha256Hex(manifestLines.join("\n") + "\n");
  return {
    head_sha: headSha,
    tree_sha256: treeSha256,
    git_tree_oid: gitTreeOid,
    file_count: manifestLines.length,
  };
}

export function readFileFromGitRef(cwd, gitRef, relPath) {
  const out = runGit(["show", `${gitRef}:${relPath}`], { cwd, allowFail: true });
  return out === null ? null : out;
}

/**
 * Reads all JSON receipt envelopes stored under <refsPrefix>/* (default refs/qorhub/outbox/*).
 */
export function readReceiptsFromGitRefs(cwd, refsPrefix = "refs/qorhub/outbox") {
  const normalized = normalizeRefsPrefix(refsPrefix);
  const refsRaw =
    runGit(["for-each-ref", "--format=%(refname)", `${normalized}/`], {
      cwd,
      allowFail: true,
    }) || "";
  const refs = refsRaw
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);

  const receipts = [];
  for (const refName of refs) {
    const filesRaw =
      runGit(["ls-tree", "--name-only", refName], { cwd, allowFail: true }) || "";
    const files = filesRaw
      .split("\n")
      .map((s) => s.trim())
      .filter((f) => f.endsWith(".json"));
    for (const file of files) {
      const content = runGit(["show", `${refName}:${file}`], {
        cwd,
        allowFail: true,
      });
      if (!content) continue;
      try {
        receipts.push({
          source: `${refName}:${file}`,
          envelope: JSON.parse(content),
        });
      } catch {
        receipts.push({
          source: `${refName}:${file}`,
          envelope: null,
          parseError: true,
        });
      }
    }
  }
  return receipts;
}

/**
 * Stores a signed receipt envelope out-of-diff on an isolated per-sender Git ref:
 *   <refsPrefix>/<seat> (default refs/qorhub/outbox/<seat>)
 */
export function writeReceiptToGitRef(
  cwd,
  seat,
  filename,
  envelope,
  refsPrefix = "refs/qorhub/outbox"
) {
  validateSeatName(seat);
  const normalized = normalizeRefsPrefix(refsPrefix);
  const refName = `${normalized}/${seat}`;
  const parentCommit = runGit(["rev-parse", "--quiet", refName], {
    cwd,
    allowFail: true,
  });
  const parentOid = parentCommit ? parentCommit.trim() : null;

  const existingEntries = new Map();
  if (parentOid) {
    const lsTree = runGit(["ls-tree", parentOid], { cwd, allowFail: true }) || "";
    for (const line of lsTree.split("\n")) {
      if (!line.trim()) continue;
      const tabIdx = line.indexOf("\t");
      if (tabIdx === -1) continue;
      const meta = line.slice(0, tabIdx);
      const name = line.slice(tabIdx + 1);
      existingEntries.set(name, `${meta}\t${name}`);
    }
  }

  const jsonBytes = JSON.stringify(envelope, null, 2) + "\n";
  const blobOid = runGit(["hash-object", "-w", "--stdin"], {
    cwd,
    input: jsonBytes,
  }).trim();

  existingEntries.set(filename, `100644 blob ${blobOid}\t${filename}`);

  const sortedTreeInput =
    Array.from(existingEntries.keys())
      .sort()
      .map((name) => existingEntries.get(name))
      .join("\n") + "\n";

  const treeOid = runGit(["mktree"], {
    cwd,
    input: sortedTreeInput,
  }).trim();

  const commitArgs = ["commit-tree", treeOid];
  if (parentOid) {
    commitArgs.push("-p", parentOid);
  }
  commitArgs.push(
    "-m",
    `qorhub receipt: seat=${seat} role=${envelope.payload?.role || "unknown"} run=${envelope.payload?.run_id || "unknown"}`
  );
  const commitOid = runGit(commitArgs, { cwd }).trim();

  const updateArgs = ["update-ref", refName, commitOid];
  if (parentOid) {
    updateArgs.push(parentOid);
  }
  runGit(updateArgs, { cwd });

  return { refName, commitOid, blobOid, filename };
}
