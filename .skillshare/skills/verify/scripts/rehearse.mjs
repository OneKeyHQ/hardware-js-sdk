// /verify step 2 in one command. Builds and packs HEAD as the package-publish
// build job does, in a temporary worktree, compares every public package with
// npm, and dry-runs the publish script with the npm of CI on a latest release,
// relayed test releases and refusals, and checks that a real latest takes only
// the tarballs whose digest the dry run returned. Reads npm and GitHub; writes
// only to a temporary directory and the evidence directory.
//
//   node .skillshare/skills/verify/scripts/rehearse.mjs [--evidence <dir>]
//   node .skillshare/skills/verify/scripts/rehearse.mjs --versions <state.json>
//
// --versions only prints the versions the dry runs would use for a state of
// @onekeyfe/hd-core given as {"current", "tags", "published"}, and builds nothing.
// The build uses the node on PATH; CI builds with Node 22. Prints a
// PASS / FAIL / NOT RUN table and exits 1 unless everything passed.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

const NPM_VERSION = "11.19.0";
// Besides the package directory and its workspace dependencies, these change
// what the build packs.
const BUILD_INPUTS = [
  "yarn.lock", "package.json", "lerna.json", "patches/", "build/", "babel.config.js",
  "tsconfig.base.json", "tsconfig.json", "tsconfig.lib.json", "tsconfig.webpack.json",
  "scripts/build-npm-tarballs.mjs",
];
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const WORKFLOW = "package-publish.yml";
const repo = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const { default: config } = await import(join(repo, "scripts/npm-publish/config.mjs"));
const { githubApi, locateNpm, onRegistry, readPackument } = await import(join(repo, "scripts/npm-publish/publish.mjs"));

const started = Date.now();
const { values } = parseArgs({ options: { evidence: { type: "string" }, versions: { type: "string" } } });
if (values.versions) {
  const { current, tags, published } = JSON.parse(readFileSync(values.versions, "utf8"));
  console.log(JSON.stringify(rehearsalVersions(current, tags, published, locateNpm().semver)));
  process.exit(0);
}
const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
const evidence = resolve(values.evidence ?? join(repo, ".tmp/verify", stamp));
mkdirSync(evidence, { recursive: true });
const results = [];
const record = (step, status, file, note = "") => results.push({ step, status, file, note });

// The rehearsal builds HEAD; uncommitted work would be left out silently.
const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: repo, encoding: "utf8" })
  .split("\n")
  .filter((line) => line && (!line.startsWith("??") || /^(packages|scripts|\.github)\//.test(line.slice(3))));
if (dirty.length) {
  console.error(`Commit these changes first; the rehearsal builds HEAD:\n${dirty.join("\n")}`);
  process.exit(2);
}
const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();

// The directory of every workspace, private ones included.
const workspaces = new Map();
const rootManifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
for (const pattern of rootManifest.workspaces.packages ?? rootManifest.workspaces) {
  const dirs = pattern.endsWith("/*")
    ? readdirSync(join(repo, pattern.slice(0, -2))).map((entry) => join(pattern.slice(0, -2), entry))
    : [pattern];
  for (const dir of dirs) {
    const manifest = join(repo, dir, "package.json");
    if (existsSync(manifest)) workspaces.set(JSON.parse(readFileSync(manifest, "utf8")).name, dir);
  }
}

// Runs a command and saves its output as <evidence>/<name>.txt.
function run(name, command, args, options = {}) {
  return new Promise((done) => {
    const child = spawn(command, args, { cwd: repo, ...options });
    let output = `$ ${command} ${args.join(" ")}\n`;
    child.stdout.on("data", (data) => (output += data));
    child.stderr.on("data", (data) => (output += data));
    child.on("error", (error) => (output += `${error.message}\n`));
    child.on("close", (code) => {
      writeFileSync(join(evidence, `${name}.txt`), `${output}\n[exit ${code}]\n`);
      done({ code, output });
    });
  });
}

const temp = mkdtempSync(join(tmpdir(), "verify-"));
const dir = (...parts) => {
  const path = join(temp, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
};
// The build keeps the npm on PATH, as CI builds with the npm of its Node; the
// dry runs use the npm of the publish job.
const buildEnv = { ...process.env };
const env = { ...process.env, PATH: `${join(temp, "npm/node_modules/.bin")}${delimiter}${process.env.PATH}` };
// Without GITHUB_TOKEN a dry run skips the older-code check of rule 7.
for (const target of [buildEnv, env]) {
  for (const key of ["GITHUB_STEP_SUMMARY", "GITHUB_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"]) {
    delete target[key];
  }
}
let npm;
let tar;

async function setup() {
  const installed = await run("setup-npm", "npm", ["install", "--prefix", join(temp, "npm"), "--no-audit", "--no-fund", `npm@${NPM_VERSION}`]);
  if (installed.code !== 0) throw new Error("npm install failed");
  npm = locateNpm(env);
  if (npm.version !== NPM_VERSION) throw new Error(`PATH resolves npm ${npm.version}, not ${NPM_VERSION}`);
  tar = createRequire(join(npm.root, "package.json"))("tar");
  execFileSync("git", ["worktree", "add", "--detach", join(temp, "build"), "HEAD"], { cwd: repo, stdio: "ignore" });
}

// Downloads name@version and checks npm's integrity. A package that is not on
// npm, or whose latest is still the placeholder, is new.
async function download(name, wanted, into) {
  const document = await readPackument(name);
  const latest = document?.["dist-tags"]?.latest;
  if (!latest || latest === config.placeholderVersion) return { isNew: true };
  const version = document.versions[wanted] ? wanted : latest;
  const meta = document.versions[version];
  if (!onRegistry(meta.dist.tarball)) throw new Error(`${name}@${version}: npm lists the tarball outside ${config.registry}`);
  const response = await fetch(meta.dist.tarball, { redirect: "error", signal: AbortSignal.timeout(60_000) });
  const bytes = Buffer.from(await response.arrayBuffer());
  if (`sha512-${createHash("sha512").update(bytes).digest("base64")}` !== meta.dist.integrity) {
    throw new Error(`${name}@${version}: download does not match npm's integrity`);
  }
  const file = join(into, `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`);
  writeFileSync(file, bytes);
  return { version, gitHead: meta.gitHead, file };
}

// Versions for the dry runs that npm does not have, from the version in
// packages/core and the dist-tags and versions of @onekeyfe/hd-core, so the
// rehearsal passes in a release PR and after a release too. stable is this
// version when it is a release above latest, otherwise the first unpublished
// patch above latest. older is below any next, so next moves back; undefined
// without a next.
function rehearsalVersions(current, tags, published, semver) {
  const next = (prefix) =>
    `${prefix}${Math.max(0, ...published.filter((v) => v.startsWith(prefix)).map((v) => Number(v.slice(prefix.length)) || 0)) + 1}`;
  let stable = semver.coerce(current).version;
  if (published.includes(stable) || (tags.latest && semver.lte(stable, tags.latest))) {
    if (tags.latest && semver.gt(tags.latest, stable)) stable = tags.latest;
    do stable = semver.inc(stable, "patch");
    while (published.includes(stable));
  }
  const older = next("0.0.1-rehearsal.");
  return {
    stable,
    alpha: next(`${semver.coerce(current).version}-alpha.`),
    hotfix: next(`${tags.latest}-hotfix.`),
    older: tags.next && semver.gt(tags.next, older) ? older : undefined,
  };
}

// The package-publish build job, then the same packages versioned as a release
// with the repository's version command and built again.
function build(stable) {
  const script = [
    "set -euo pipefail",
    "node --version",
    "yarn install --frozen-lockfile",
    "yarn bootstrap",
    "yarn check-versions",
    "node --test 'scripts/npm-publish/*.test.mjs'",
    'node scripts/build-npm-tarballs.mjs "$OUT/current"',
    "git checkout -q -- .",
    // A release PR already has the release version.
    'if [ "$(node -p "require(\'./packages/core/package.json\').version")" != "$STABLE" ]; then yarn update-version "$STABLE" --yes; fi',
    "yarn check-versions",
    // A full build: hd-web-sdk embeds the version in its bundle.
    'node scripts/build-npm-tarballs.mjs "$OUT/latest"',
    "git checkout -q -- .",
  ].join("\n");
  return run("build", "bash", ["-c", script], {
    cwd: join(temp, "build"),
    env: { ...buildEnv, OUT: temp, STABLE: stable },
  });
}

function extract(file, into) {
  mkdirSync(into, { recursive: true });
  tar.x({ file, cwd: into, sync: true });
  return join(into, "package");
}

const listFiles = (root) => readdirSync(root, { recursive: true }).filter((path) => statSync(join(root, path)).isFile()).sort();

// The published package.json with this build's version, gitHead and versions
// of workspace dependencies, as the build sets them.
function asBuilt(published, built, workspaceNames) {
  const updated = { ...published, version: built.version, gitHead: built.gitHead };
  for (const field of DEPENDENCY_FIELDS) {
    if (!published[field]) continue;
    updated[field] = Object.fromEntries(
      Object.entries(published[field]).map(([name, range]) => [
        name,
        workspaceNames.has(name) && range === published.version ? built.version : range,
      ])
    );
  }
  return updated;
}

// Some source maps name files by absolute path; CI checks out to this path.
const repositoryName = config.repository.split("/")[1];
const checkouts = () => [realpathSync(join(temp, "build")), join(temp, "build"), `/home/runner/work/${repositoryName}/${repositoryName}`];
const withoutCheckout = (buffer) => checkouts().reduce((text, path) => text.replaceAll(path, "<checkout>"), buffer.toString("utf8"));

function differences(ours, theirs, workspaceNames) {
  const [a, b] = [listFiles(ours), listFiles(theirs)];
  return [...new Set([...a, ...b])].sort().flatMap((path) => {
    if (!a.includes(path) || !b.includes(path)) return [`${path} (only in ${a.includes(path) ? "the build" : "npm"})`];
    const [x, y] = [readFileSync(join(ours, path)), readFileSync(join(theirs, path))];
    if (path.endsWith(".map")) return x.equals(y) || withoutCheckout(x) === withoutCheckout(y) ? [] : [path];
    if (path !== "package.json") return x.equals(y) ? [] : [path];
    const built = JSON.parse(x);
    return isDeepStrictEqual(built, asBuilt(JSON.parse(y), built, workspaceNames)) ? [] : [path];
  });
}

// The directories of the workspace packages a package depends on, and of
// theirs: bundles contain dependencies of dependencies.
function workspaceDependencies(manifest, seen = new Set()) {
  for (const field of DEPENDENCY_FIELDS) {
    for (const dependency of Object.keys(manifest[field] ?? {})) {
      if (!workspaces.has(dependency) || seen.has(dependency)) continue;
      seen.add(dependency);
      workspaceDependencies(JSON.parse(readFileSync(join(repo, workspaces.get(dependency), "package.json"), "utf8")), seen);
    }
  }
  return [...seen].map((dependency) => workspaces.get(dependency));
}

// SAME: every file matches npm. CHANGED: files differ and the package, a
// workspace dependency or a build input changed since npm's gitHead. NEW: not
// on npm yet. Anything else fails.
function compareOne({ name, manifestPath, manifest }, ours, theirs, workspaceNames) {
  if (!ours) return `FAIL    ${name}: not built`;
  if (theirs instanceof Error) return `FAIL    ${name}: download failed: ${theirs.message}`;
  if (theirs.isNew) return `NEW     ${name}: ${listFiles(ours).length} files, not on npm yet`;
  const found = differences(ours, extract(theirs.file, join(temp, "compare/npm", name)), workspaceNames);
  const since = `${theirs.version} (${theirs.gitHead?.slice(0, 9) ?? "no gitHead"})`;
  if (!found.length) return `SAME    ${name}: ${listFiles(ours).length} files identical to ${theirs.version}`;
  if (!/^[0-9a-f]{40}$/.test(theirs.gitHead ?? "")) return `FAIL    ${name}: differs from ${since}: ${found.join(", ")}`;
  const inputs = [...new Set([dirname(manifestPath), ...workspaceDependencies(manifest), ...BUILD_INPUTS])];
  const diff = spawnSync("git", ["diff", "--name-only", "-z", theirs.gitHead, head, "--", ...inputs], { cwd: repo, encoding: "utf8" });
  if (diff.status !== 0) return `FAIL    ${name}: commit ${theirs.gitHead} is not in this clone; run git fetch origin`;
  const files = diff.stdout.split("\0").filter(Boolean);
  const changed = inputs.filter((input) => files.some((file) => file === input || file.startsWith(input.replace(/\/?$/, "/"))));
  if (!changed.length) return `FAIL    ${name}: nothing it is built from changed since ${since}, but differs: ${found.join(", ")}`;
  return `CHANGED ${name} since ${since}: ${changed.join(", ")} changed; differs: ${found.join(", ")}`;
}

function builtPackages(set) {
  const built = new Map();
  for (const file of readdirSync(join(temp, set)).filter((item) => item.endsWith(".tgz"))) {
    const root = extract(join(temp, set, file), join(temp, "compare", set, file));
    built.set(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).name, root);
  }
  return built;
}

function compare(packages, published) {
  const built = builtPackages("current");
  const workspaceNames = new Set(packages.map(({ name }) => name));
  const lines = [
    `${packages.length} public packages in config.mjs, ${built.size} tarballs built; source maps compared without the checkout path`,
  ];
  lines.push(...[...built.keys()].filter((name) => !workspaceNames.has(name)).map((name) => `FAIL    ${name}: built but not a public package`));
  for (const item of packages) lines.push(compareOne(item, built.get(item.name), published.get(item.name), workspaceNames));
  if (!lines.some((line) => /^(SAME|CHANGED)/.test(line))) lines.push("FAIL    nothing was compared");
  writeFileSync(join(evidence, "compare.txt"), `${lines.join("\n")}\n`);
  return !lines.some((line) => line.startsWith("FAIL"));
}

// Tarballs as another run would have built them: a new version and gitHead,
// with workspace dependencies on the new version.
function retag(set, name, { version, gitHead }) {
  const out = dir("sets", name);
  for (const file of readdirSync(join(temp, set)).filter((item) => item.endsWith(".tgz"))) {
    const work = dir("retag", name, file);
    const root = extract(join(temp, set, file), work);
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const names = new Set([...workspaces.keys()]);
    const updated = { ...manifest, version, gitHead };
    for (const field of DEPENDENCY_FIELDS) {
      if (!manifest[field]) continue;
      updated[field] = Object.fromEntries(
        Object.entries(manifest[field]).map(([dependency, range]) => [dependency, names.has(dependency) && range === manifest.version ? version : range])
      );
    }
    writeFileSync(join(root, "package.json"), `${JSON.stringify(updated, null, 2)}\n`);
    tar.c({ gzip: true, file: join(out, file), cwd: work, portable: true, sync: true }, ["package"]);
  }
  return out;
}

// Recent manual runs that relayed tarballs name: one on a development branch
// and one on a hotfix/* branch, the only branches hotfix versions come from.
async function developmentRuns() {
  const runs = await githubApi(
    `repos/${config.repository}/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&status=success&per_page=100`
  );
  const found = runs?.workflow_runs ?? [];
  const hotfixBranch = (branch) => /^hotfix\//.test(branch ?? "");
  return {
    source: found.find(({ head_branch: branch }) => branch !== config.defaultBranch && !hotfixBranch(branch)),
    hotfixSource: found.find(({ head_branch: branch }) => hotfixBranch(branch)),
  };
}

// Rule 10 needs the approvals of this run, and a local run has none. Loaded
// into publish.mjs with --import: answers the approvals of run 1 from
// REHEARSAL_APPROVALS and reads the rest of the GitHub API with the gh CLI,
// without the placeholder GITHUB_TOKEN. It answers every commit comparison
// with "ahead": the rehearsal plays a release from the default branch, while
// a local commit is unknown to GitHub or lacks the commit of latest, and rule 7
// has its own unit tests.
const approvalsPreload = `import { execFileSync } from "node:child_process";
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  const { origin, pathname, search } = new URL(String(url));
  if (origin !== "https://api.github.com") return realFetch(url, options);
  if (/^\\/repos\\/[^/]+\\/[^/]+\\/compare\\//.test(pathname)) return Response.json({ status: "ahead" });
  if (/^\\/repos\\/[^/]+\\/[^/]+\\/actions\\/runs\\/1\\/approvals$/.test(pathname)) {
    return Response.json(JSON.parse(process.env.REHEARSAL_APPROVALS));
  }
  const env = { ...process.env };
  delete env.GITHUB_TOKEN;
  delete env.NODE_OPTIONS;
  try {
    const body = execFileSync("gh", ["api", pathname.slice(1) + search], { encoding: "utf8", env, stdio: "pipe", maxBuffer: 1 << 26 });
    return new Response(body, { headers: { "content-type": "application/json" } });
  } catch (error) {
    return new Response("{}", { status: /HTTP 404/.test(String(error.stderr)) ? 404 : 502 });
  }
};
`;

// One package of set with an extra file: same name and version, other content.
function replaceOne(set, name) {
  const out = dir("sets", name);
  const files = readdirSync(join(temp, set)).filter((item) => item.endsWith(".tgz")).sort();
  for (const [index, file] of files.entries()) {
    if (index > 0) {
      writeFileSync(join(out, file), readFileSync(join(temp, set, file)));
      continue;
    }
    const work = dir("replace", name);
    const root = extract(join(temp, set, file), work);
    writeFileSync(join(root, "rehearsal-replaced.txt"), "replaced after preflight\n");
    tar.c({ gzip: true, file: join(out, file), cwd: work, portable: true, sync: true }, ["package"]);
  }
  return files[0];
}

async function dryRuns(tags, { stable, alpha, hotfix, older }) {
  const script = join(repo, "scripts/npm-publish/publish.mjs");
  const base = {
    ...env, GITHUB_REPOSITORY: config.repository, GITHUB_RUN_ID: "1", GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: `refs/heads/${config.defaultBranch}`, GITHUB_SHA: head,
    // Rule 10: a person starts latest and hotfix.
    GITHUB_ACTOR: "rehearsal", GITHUB_TRIGGERING_ACTOR: "rehearsal",
  };
  const dryRun = ["--workflow", WORKFLOW, "--dry-run"];
  // A real (not dry) run without credentials or OIDC: rule 8 must stop it first.
  const empty = join(dir("no-credentials"), "npmrc");
  writeFileSync(empty, "");
  const real = { ...base, HOME: dirname(empty), NPM_CONFIG_USERCONFIG: empty, NPM_CONFIG_GLOBALCONFIG: empty,
    GITHUB_WORKFLOW_REF: `${config.repository}/.github/workflows/${WORKFLOW}@refs/heads/${config.defaultBranch}` };
  retag("current", "alpha-here", { version: alpha, gitHead: head });

  const cases = [
    [`latest ${stable}`, "latest", ["--tag", "latest", ...dryRun], base],
    ["refused-alpha-on-latest", "sets/alpha-here", ["--tag", "latest", ...dryRun], base, /rule 2: latest needs a release version/],
    ["real-publish-without-oidc", "sets/alpha-here", ["--tag", "next"], real, /rule 8: no GitHub OIDC token/],
  ];

  // Rule 10 in order: preflight returns the digest, then the real run takes
  // only those tarballs, with the approvals the approve job recorded
  // (--approvals). The API list comes from the preload; GitHub empties it on a
  // re-run. GITHUB_TOKEN is a placeholder that never leaves this machine.
  const preload = join(temp, "approvals-preload.mjs");
  writeFileSync(preload, approvalsPreload);
  const withApprovals = (caseEnv, approvals) => ({
    ...caseEnv, GITHUB_TOKEN: "rehearsal-placeholder", NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    REHEARSAL_APPROVALS: JSON.stringify(approvals),
  });
  const reviewer = [{ state: "approved", environments: [{ name: "npm-publish" }], user: { login: "rehearsal-reviewer" } }];
  const outputs = join(temp, "preflight-outputs");
  writeFileSync(outputs, "");
  const preflight = await run("dry-run-preflight-latest", "node", [script, join(temp, "latest"), "--tag", "latest", ...dryRun], {
    env: { ...withApprovals(base, []), GITHUB_OUTPUT: outputs },
  });
  const digest = /^digest=([0-9a-f]{64})$/m.exec(readFileSync(outputs, "utf8"))?.[1];
  const preflightOk = preflight.code === 0 && /Dry run passed/.test(preflight.output) && digest;
  record(`dry run preflight latest ${stable} writes the digest`, preflightOk ? "PASS" : "FAIL", "dry-run-preflight-latest.txt", digest ? `digest ${digest.slice(0, 12)}` : "no digest");
  if (digest) {
    const replaced = replaceOne("latest", "replaced");
    const expect = ["--tag", "latest", "--expect-digest", digest];
    const recorded = [...expect, "--approvals", JSON.stringify(reviewer)];
    cases.push(
      ["refused-preflight-after-approval", "latest", ["--tag", "latest", ...dryRun], withApprovals(base, reviewer), /rule 10: this run was already approved in environment npm-publish/],
      // Every check but rule 8 passes: nothing else refuses the approved tarballs.
      ["real-latest-with-the-preflight-digest", "latest", recorded, withApprovals(real, reviewer), /rule 8: no GitHub OIDC token/, null, /rule (?!8:)\d+:/],
      // Re-run failed jobs: the API lists no approval, the recorded one counts.
      ["real-latest-re-run-with-the-recorded-approval", "latest", recorded, withApprovals(real, []), /rule 8: no GitHub OIDC token/, null, /rule (?!8:)\d+:/],
      ["refused-real-latest-without-recorded-approvals", "latest", expect, withApprovals(real, reviewer), /rule 10: could not read the approvals of this run: the approve job recorded no approvals/],
      [`refused-real-latest-re-run-with-${replaced}-replaced`, "sets/replaced", recorded, withApprovals(real, []), /rule 10: these tarballs \(digest [0-9a-f]{12}\) are not the ones preflight checked/],
    );
  }

  const found = await developmentRuns().catch((error) => error);
  const { source, hotfixSource } = found instanceof Error ? {} : found;
  if (source) {
    const relayed = ["--source-run", String(source.id)];
    const headSha = source.head_sha;
    retag("current", "alpha", { version: alpha, gitHead: headSha });
    retag("current", "hotfix-elsewhere", { version: hotfix, gitHead: headSha });
    if (older) retag("current", "older", { version: older, gitHead: headSha });
    const label = `${source.head_branch} run ${source.id}`;
    cases.push(
      [`relayed next ${alpha} from ${label}`, "sets/alpha", ["--tag", "next", ...relayed, ...dryRun], base],
      ["refused-latest-from-another-run", "latest", ["--tag", "latest", ...relayed, ...dryRun], base, /rule 1: .*latest only takes tarballs built in the same run/],
      ["refused-hotfix-tag-on-alpha", "sets/alpha", ["--tag", "hotfix", ...relayed, ...dryRun], base, /rule 2: dist-tag hotfix is reserved for hotfix versions/],
      ["refused-hotfix-from-a-development-branch", "sets/hotfix-elsewhere", ["--tag", "hotfix", ...relayed, ...dryRun], base, /rule 2: hotfix versions come only from hotfix\/\* branches/],
      ["refused-hotfix-on-next", "sets/hotfix-elsewhere", ["--tag", "next", ...relayed, ...dryRun], base, /rule 2: hotfix versions take the dist-tag hotfix, not next/],
    );
    if (older) {
      cases.push([`relayed next moves back from ${tags.next} to ${older}`, "sets/older", ["--tag", "next", ...relayed, ...dryRun], base, null, /Note: dist-tag next moves back/]);
    } else {
      record("dry run relayed next moves back", "NOT RUN", "", "npm has no next tag above 0.0.1");
    }
  } else {
    record("relayed dry runs", "NOT RUN", "", `no development run read from GitHub${found instanceof Error ? `: ${found.message}` : ""}`);
  }
  if (hotfixSource) {
    retag("current", "hotfix", { version: hotfix, gitHead: hotfixSource.head_sha });
    const label = `${hotfixSource.head_branch} run ${hotfixSource.id}`;
    cases.push([`relayed hotfix ${hotfix} from ${label}`, "sets/hotfix", ["--tag", "hotfix", "--source-run", String(hotfixSource.id), ...dryRun], base]);
  } else {
    record("dry run relayed hotfix", "NOT RUN", "", "no successful hotfix/* run read from GitHub");
  }
  const fileName = (name) => `dry-run-${name.replace(/[^\w.-]+/g, "-")}`;
  const [unit, ...outcomes] = await Promise.all([
    run("unit-tests", "node", ["--test", ...readdirSync(join(repo, "scripts/npm-publish")).filter((file) => file.endsWith(".test.mjs")).map((file) => join(repo, "scripts/npm-publish", file))], { env }),
    ...cases.map(([name, set, args, caseEnv]) => run(fileName(name), "node", [script, join(temp, set), ...args], { env: caseEnv })),
  ]);
  // forbidden: a refusal that must not appear besides the expected one.
  cases.forEach(([name, , , , refusal, note, forbidden], index) => {
    const { code, output } = outcomes[index];
    let ok = !refusal && code === 0 && /Dry run passed/.test(output) && (!note || note.test(output));
    let status = code === 0 ? "passes" : "refused";
    if (note) status += note.test(output) ? " with a note" : " without the expected note";
    if (refusal) {
      ok = code !== 0 && refusal.test(output) && /Nothing was published/.test(output) && !forbidden?.test(output);
      status = ok ? "refused as expected" : code === 0 ? "passed, expected a refusal" : "refused for another reason";
    }
    if (/Older-code check \(rule 7\) not run/.test(output)) status += "; rule 7 older-code check not run";
    record(`dry run ${name}`, ok ? "PASS" : "FAIL", `${fileName(name)}.txt`, status);
  });
  record("unit tests, one bad example per refusal rule", unit.code === 0 ? "PASS" : "FAIL", "unit-tests.txt");
}

const packages = await config.workflows[WORKFLOW].packages(repo);
try {
  try {
    await setup();
    record(`setup: npm ${NPM_VERSION}, worktree of HEAD ${head.slice(0, 9)}`, "PASS", "setup-npm.txt");
  } catch (error) {
    record("setup", "FAIL", "setup-npm.txt", error.message);
    throw error;
  }
  const version = JSON.parse(readFileSync(join(repo, "packages/core/package.json"), "utf8")).version;
  const core = await readPackument("@onekeyfe/hd-core");
  const tags = core?.["dist-tags"] ?? {};
  const versions = rehearsalVersions(version, tags, Object.keys(core?.versions ?? {}), npm.semver);
  const { stable } = versions;
  const publishedPromise = Promise.all(packages.map(({ name }) => download(name, version, dir("published")).catch((error) => error)));
  const [built, published] = await Promise.all([build(stable), publishedPromise]);
  const buildStep = `build: install, tests, build and pack ${version}; update-version ${stable}, build and pack`;
  if (built.code !== 0) {
    record(buildStep, "FAIL", "build.txt");
    throw new Error("build failed");
  }
  record(buildStep, "PASS", "build.txt");
  const byName = new Map(published.map((item, index) => [packages[index].name, item]));
  record(`compare ${packages.length} public packages with npm ${version} (or latest)`, compare(packages, byName) ? "PASS" : "FAIL", "compare.txt");
  const stableBuilt = builtPackages("latest");
  const builtVersions = new Set([...stableBuilt.values()].map((root) => JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version));
  record(`update-version ${stable} versions every public package`, stableBuilt.size === packages.length && builtVersions.size === 1 && builtVersions.has(stable) ? "PASS" : "FAIL", "build.txt", `${stableBuilt.size} tarballs at ${[...builtVersions].join(", ")}`);
  await dryRuns(tags, versions);
} catch (error) {
  // A step that throws after earlier rows passed must still fail the rehearsal.
  record("rehearsal stopped", "FAIL", "", error.message);
  console.error(error.message);
} finally {
  spawnSync("git", ["worktree", "remove", "--force", join(temp, "build")], { cwd: repo });
  rmSync(temp, { recursive: true, force: true });
}

if (!results.some(({ step }) => step.startsWith("dry run"))) record("dry runs", "NOT RUN", "", "an earlier step failed");
const width = Math.max(...results.map(({ step }) => step.length));
const table = [
  `/verify step 2 for ${head} in ${((Date.now() - started) / 60_000).toFixed(1)} min; evidence ${relative(repo, evidence)}`,
  ...results.map(({ step, status, file, note }) => `${status.padEnd(8)} ${step.padEnd(width)}  ${note.padEnd(26)} ${file}`),
].join("\n");
writeFileSync(join(evidence, "summary.txt"), `${table}\n`);
console.log(table);
process.exitCode = results.some(({ status }) => status !== "PASS") ? 1 : 0;
