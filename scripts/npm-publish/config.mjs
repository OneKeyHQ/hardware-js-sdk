// Repository-specific settings for publish.mjs, check.mjs and trust.mjs.
// Other repositories copy scripts/npm-publish/ and replace only this file.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const release = "(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)";
const hotfixVersion = new RegExp(`^${release}-hotfix(\\.|$)`);

// Vendored Trezor mirrors are bundled into the SDK packages, never published.
const neverPublished = new Set([
  "@onekeyfe/hwk-trezor-protobuf",
  "@onekeyfe/hwk-trezor-protocol",
  "@onekeyfe/hwk-trezor-schema-utils",
  "@onekeyfe/hwk-trezor-transport",
  "@onekeyfe/hwk-trezor-transport-common",
  "@onekeyfe/hwk-trezor-transport-web",
  "@onekeyfe/hwk-trezor-type-utils",
  "@onekeyfe/hwk-trezor-utils",
]);

// Every public package of the root workspaces: `parent/*` patterns and plain
// directories.
async function workspacePackages(root) {
  const { workspaces = [] } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const directories = [];
  for (const pattern of Array.isArray(workspaces) ? workspaces : workspaces.packages ?? []) {
    if (!pattern.endsWith("/*")) {
      if (/[*?{}[\]!]/.test(pattern)) throw new Error(`Unsupported workspace pattern: ${pattern}`);
      directories.push(pattern);
      continue;
    }
    const parent = pattern.slice(0, -2);
    for (const entry of await readdir(join(root, parent), { withFileTypes: true })) {
      if (entry.isDirectory()) directories.push(join(parent, entry.name));
    }
  }
  const packages = [];
  for (const directory of directories) {
    const manifestPath = join(directory, "package.json");
    let manifest;
    try {
      manifest = JSON.parse(await readFile(join(root, manifestPath), "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    if (manifest.private !== true && !neverPublished.has(manifest.name)) {
      packages.push({ name: manifest.name, manifestPath, manifest });
    }
  }
  return packages;
}

// Test tags keep the rules of the former package-publish.yml: a name that
// starts with a letter, is neither latest nor a SemVer range, and hotfix
// exactly for X.Y.Z-hotfix[.N] versions, built on a hotfix/* branch. branch is
// the branch of the run that built the tarballs.
function testTagProblem(tag, version, semver, branch) {
  if (hotfixVersion.test(version)) {
    if (tag !== "hotfix") return `hotfix versions take the dist-tag hotfix, not ${tag}`;
    // hotfix/* is a protected branch pattern, and its * does not match "/", so
    // a name such as hotfix/a/b is not protected. The build job checks the same.
    if (!/^hotfix\/[^/]+$/.test(branch ?? "")) {
      return `hotfix versions come only from hotfix/* branches, not ${String(branch ?? "unknown").replace(/[^\w./-]/g, "?")}`;
    }
    return;
  }
  if (!/^[a-zA-Z][a-zA-Z0-9._-]*$/.test(tag) || semver.validRange(tag) !== null) {
    return `dist-tag ${tag} must start with a letter, use only letters, digits, ".", "_" and "-", and not be a version range`;
  }
  // A Map: an object literal would also match names such as constructor.
  const reserved = new Map([["latest", "release"], ["hotfix", "hotfix"]]).get(tag.toLowerCase());
  if (reserved) return `dist-tag ${tag} is reserved for ${reserved} versions`;
}

export default {
  repository: "OneKeyHQ/hardware-js-sdk",
  defaultBranch: "onekey",
  // The only GitHub environment npm trusts.
  environment: "npm",
  // Rule 10: these tags wait for someone other than the person who started the
  // run to approve it in this environment. hotfix reaches app hot updates.
  approval: { environment: "npm-publish", tags: ["latest", "hotfix"] },
  registry: "https://registry.npmjs.org/",
  // Where check.mjs sends the npm owner to create a new package.
  releaseDoc: "docs/maintenance/npm-release.md (新包)",
  // Rule 5: every published package name matches this in full. Names end up in
  // commands that the npm owner copies, so they may hold no shell syntax.
  packageName: /^@onekeyfe\/[a-z0-9][a-z0-9._-]*$/,
  // trust.mjs publishes this version, with latest, to create a package before
  // its first release. Every later release and preview is higher.
  placeholderVersion: "0.0.0",
  // Test versions: X.Y.Z- and a prerelease that starts with a letter, for
  // example 1.2.12-alpha.10 or 1.2.11-hotfix.1. publish.mjs also requires valid
  // SemVer.
  testVersion: new RegExp(`^${release}-[a-zA-Z][0-9A-Za-z-]*(\\.[0-9A-Za-z-]+)*$`),
  // Parallel test lines and hotfixes of older releases move test tags back;
  // the run summary says so. latest never moves back.
  testTagsMayMoveBack: true,
  // Each caller workflow is the file npm trusts for its packages.
  workflows: {
    "package-publish.yml": {
      stableVersion: new RegExp(`^${release}$`),
      testTagProblem,
      packages: workspacePackages,
    },
  },
};
