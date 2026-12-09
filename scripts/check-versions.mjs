import { readFileSync } from "node:fs";
import { join } from "node:path";

const repoRoot = process.cwd();

function readText(relativePath) {
  return readFileSync(join(repoRoot, relativePath), "utf8");
}

function readJsonAt(relativePath, pickVersion) {
  return pickVersion(JSON.parse(readText(relativePath)));
}

function readCargoTomlPackageVersion() {
  const lines = readText("src-tauri/Cargo.toml").split(/\r?\n/);
  let insidePackageSection = false;
  for (const line of lines) {
    const sectionHeader = line.match(/^\[([^\]]+)\]/);
    if (sectionHeader) {
      insidePackageSection = sectionHeader[1].trim() === "package";
    }
    if (insidePackageSection) {
      const versionMatch = line.match(/^version\s*=\s*"([^"]+)"/);
      if (versionMatch) {
        return versionMatch[1];
      }
    }
  }
  const fallbackMatch = readText("src-tauri/Cargo.toml").match(/^version\s*=\s*"([^"]+)"/m);
  return fallbackMatch ? fallbackMatch[1] : null;
}

function readCargoLockPackageVersion(packageName) {
  const packageBlocks = readText("src-tauri/Cargo.lock").split("[[package]]");
  for (const block of packageBlocks) {
    const nameMatch = block.match(/^name\s*=\s*"([^"]+)"/m);
    if (nameMatch && nameMatch[1] === packageName) {
      const versionMatch = block.match(/^version\s*=\s*"([^"]+)"/m);
      return versionMatch ? versionMatch[1] : null;
    }
  }
  return null;
}

function collectSourceVersions() {
  return [
    { label: "package.json", version: readJsonAt("package.json", (pkg) => pkg.version) },
    {
      label: "package-lock.json",
      version: readJsonAt("package-lock.json", (lockfile) => lockfile.version),
    },
    {
      label: 'package-lock.json packages[""]',
      version: readJsonAt("package-lock.json", (lockfile) => lockfile.packages?.[""]?.version),
    },
    {
      label: "src-tauri/tauri.conf.json",
      version: readJsonAt("src-tauri/tauri.conf.json", (config) => config.version),
    },
    { label: "src-tauri/Cargo.toml", version: readCargoTomlPackageVersion() },
    {
      label: "src-tauri/Cargo.lock (snapify-overlay)",
      version: readCargoLockPackageVersion("snapify-overlay"),
    },
  ];
}

function normalizeExpectedVersion(rawArgument) {
  if (rawArgument === undefined) {
    return null;
  }
  return rawArgument.startsWith("v") ? rawArgument.slice(1) : rawArgument;
}

const sources = collectSourceVersions();
for (const source of sources) {
  console.log(`${source.label}: ${source.version ?? "<missing>"}`);
}

const expectedVersion = normalizeExpectedVersion(process.argv[2]);
const referenceVersion = expectedVersion ?? sources[0].version;
const mismatchedSources = sources.filter((source) => source.version !== referenceVersion);

if (mismatchedSources.length > 0) {
  console.error(
    expectedVersion === null
      ? `Version mismatch: sources disagree with ${sources[0].label} (${referenceVersion ?? "<missing>"}).`
      : `Version mismatch: expected ${expectedVersion}.`,
  );
  for (const source of mismatchedSources) {
    console.error(`  ${source.label}: ${source.version ?? "<missing>"}`);
  }
  process.exit(1);
}

console.log(`all versions ${referenceVersion}`);
