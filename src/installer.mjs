import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "./canonical.mjs";

const DEFAULT_REPO = "ConWan30/qorhub";

export function parseSha256Sums(text) {
  const map = new Map();
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (match) {
      map.set(match[2].trim(), match[1].toLowerCase());
    }
  }
  return map;
}

export function resolvePlatformAsset(platform = process.platform, arch = process.arch) {
  if (platform === "linux" && arch === "x64") {
    return "qorhub-linux-x86_64.tar.gz";
  }
  if (platform === "darwin" && arch === "arm64") {
    return "qorhub-macos-arm64.tar.gz";
  }
  if (platform === "win32" && arch === "x64") {
    return "qorhub-windows-x86_64.zip";
  }
  throw new Error(`Unsupported platform/arch for automatic qorhub download: ${platform}/${arch}`);
}

function validateSafeToken(value, label) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9._-]+$/.test(value) || value.includes("..")) {
    throw new Error(`Invalid ${label}: ${String(value)}`);
  }
}

async function readResourceBytes(urlStr) {
  if (urlStr.startsWith("file://")) {
    const localPath = fileURLToPath(urlStr);
    return fs.readFileSync(localPath);
  }
  const resp = await fetch(urlStr, {
    redirect: "follow",
    headers: { "User-Agent": "qorhub-action/1.0.0" },
  });
  if (!resp.ok) {
    throw new Error(`Download failed (${resp.status} ${resp.statusText}) for ${urlStr}`);
  }
  const ab = await resp.arrayBuffer();
  return Buffer.from(ab);
}

function assertSafeArchiveEntries(entries) {
  for (const entry of entries) {
    const cleaned = entry.trim();
    if (!cleaned) continue;
    if (cleaned.startsWith("/") || cleaned.startsWith("\\")) {
      throw new Error(`Refusing archive entry with absolute path: ${cleaned}`);
    }
    const parts = cleaned.split(/[\/\\]/);
    if (parts.includes("..")) {
      throw new Error(`Refusing archive entry with path traversal: ${cleaned}`);
    }
  }
}

function findBinaryInDir(rootDir, binaryNames) {
  const resolvedRoot = path.resolve(rootDir);
  const stack = [resolvedRoot];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.resolve(dir, entry.name);
      if (!full.startsWith(resolvedRoot + path.sep)) {
        throw new Error(`Refusing path outside extraction root: ${full}`);
      }
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && binaryNames.includes(entry.name)) {
        return full;
      }
    }
  }
  return null;
}

export async function downloadAndCheckAsset(opts = {}) {
  const version = opts.version || "v2.0.0-rc.3";
  validateSafeToken(version, "qorhub-version");

  const assetName = opts.assetName || resolvePlatformAsset(opts.platform, opts.arch);
  validateSafeToken(assetName, "assetName");

  const baseUrl = (
    opts.downloadBaseUrl ||
    `https://github.com/${opts.repo || DEFAULT_REPO}/releases/download/${version}`
  ).replace(/\/+$/, "");

  const assetUrl = `${baseUrl}/${assetName}`;
  const assetBytes = await readResourceBytes(assetUrl);
  const actualSha256 = sha256Hex(assetBytes);

  let expectedHex = null;
  if (opts.expectedSha256 && String(opts.expectedSha256).trim()) {
    const pinned = String(opts.expectedSha256).trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(pinned)) {
      throw new Error(`Invalid expected-sha256 (must be 64 hex chars): ${pinned}`);
    }
    expectedHex = pinned;
  } else {
    const sumsUrl = `${baseUrl}/SHA256SUMS.txt`;
    const sumsBytes = await readResourceBytes(sumsUrl);
    const sumsMap = parseSha256Sums(sumsBytes.toString("utf8"));
    expectedHex = sumsMap.get(assetName) || null;
    if (!expectedHex) {
      throw new Error(`SHA256SUMS.txt does not contain an entry for ${assetName}`);
    }
  }

  if (actualSha256 !== expectedHex) {
    throw new Error(
      `SHA-256 mismatch for ${assetName}: expected ${expectedHex}, got ${actualSha256}`
    );
  }

  const workRoot =
    opts.cacheDir ||
    fs.mkdtempSync(path.join(os.tmpdir(), `qorhub-action-${crypto.randomUUID().slice(0, 8)}-`));
  fs.mkdirSync(workRoot, { recursive: true });

  const archivePath = path.join(workRoot, assetName);
  fs.writeFileSync(archivePath, assetBytes);

  const extractDir = path.join(workRoot, "extract");
  fs.mkdirSync(extractDir, { recursive: true });

  let binPath;
  if (assetName.endsWith(".tar.gz") || assetName.endsWith(".tgz")) {
    const listing = execFileSync("tar", ["-tzf", archivePath], {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    });
    assertSafeArchiveEntries(listing.split(/\r?\n/));
    execFileSync("tar", ["-xzf", archivePath, "-C", extractDir], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    binPath = findBinaryInDir(extractDir, ["qorhub", "qorhub.exe"]);
    if (!binPath) {
      throw new Error(`Extracted archive ${assetName} did not contain a qorhub binary`);
    }
  } else if (assetName.endsWith(".zip")) {
    const listing = execFileSync("unzip", ["-Z1", archivePath], {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    });
    assertSafeArchiveEntries(listing.split(/\r?\n/));
    execFileSync("unzip", ["-q", archivePath, "-d", extractDir], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    binPath = findBinaryInDir(extractDir, ["qorhub", "qorhub.exe"]);
    if (!binPath) {
      throw new Error(`Extracted archive ${assetName} did not contain a qorhub binary`);
    }
  } else {
    binPath = path.join(extractDir, process.platform === "win32" ? "qorhub.exe" : "qorhub");
    fs.copyFileSync(archivePath, binPath);
  }

  if (process.platform !== "win32") {
    fs.chmodSync(binPath, 0o755);
  }

  return {
    binPath,
    sha256: actualSha256,
    assetName,
    version,
  };
}

function canExecuteBin(binPath) {
  try {
    execFileSync(binPath, ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return true;
  } catch {
    return false;
  }
}

export async function ensureQorhubBin(opts = {}) {
  if (opts.qorhubBin && String(opts.qorhubBin).trim()) {
    const explicit = String(opts.qorhubBin).trim();
    if (!canExecuteBin(explicit)) {
      throw new Error(`Configured qorhub-bin is not executable: ${explicit}`);
    }
    return { binPath: explicit, source: "input" };
  }

  if (process.env.QORHUB_BIN && process.env.QORHUB_BIN.trim()) {
    const envBin = process.env.QORHUB_BIN.trim();
    if (canExecuteBin(envBin)) {
      return { binPath: envBin, source: "env" };
    }
  }

  const homeBin = path.join(os.homedir(), ".local", "bin", "qorhub");
  if (fs.existsSync(homeBin) && canExecuteBin(homeBin)) {
    return { binPath: homeBin, source: "local" };
  }

  if (canExecuteBin("qorhub")) {
    return { binPath: "qorhub", source: "path" };
  }

  const downloaded = await downloadAndCheckAsset({
    version: opts.version || "v2.0.0-rc.3",
    expectedSha256: opts.expectedSha256,
    downloadBaseUrl: opts.downloadBaseUrl,
    assetName: opts.assetName,
    cacheDir: opts.cacheDir,
  });

  return {
    binPath: downloaded.binPath,
    source: "download",
    sha256: downloaded.sha256,
  };
}
