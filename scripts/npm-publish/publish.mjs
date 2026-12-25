// Checks npm tarballs, publishes them with npm Trusted Publishing and verifies
// the registry afterwards. One failed check publishes nothing.
//
//   node scripts/npm-publish/publish.mjs <tarball-dir> --tag <dist-tag>
//     [--source-run <run-id>] [--dry-run [--workflow <file>]]
//
// --source-run names another run that built the tarballs.
// --dry-run runs every check and publishes nothing. Outside GitHub Actions set
// GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_EVENT_NAME and GITHUB_SHA to describe
// the run and pass --workflow; where a tag needs approval, also GITHUB_ACTOR and
// GITHUB_TRIGGERING_ACTOR.
// Without a GitHub OIDC token only a dry run may skip the Trusted Publishing
// check, and a dry run never reads approvals. In GitHub Actions a dry run writes
// what a reviewer needs to the run summary.
//
// Tarballs are read with the pacote and semver of the npm on PATH, the npm that
// publishes them, so the checks see exactly what npm sends.
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import config from "./config.mjs";

const MIN_NPM = "11.5.1";
// Check immediately, then every 15 seconds for 10 minutes.
const VERIFY_ATTEMPTS = 41;
const VERIFY_INTERVAL_MS = 15_000;

// The first npm on PATH, with the pacote and semver it bundles.
export function locateNpm(env = process.env) {
  for (const directory of (env.PATH ?? "").split(delimiter)) {
    const bin = directory && join(directory, "npm");
    if (!bin || !existsSync(bin)) continue;
    const root = resolve(dirname(realpathSync(bin)), "..");
    const manifest = join(root, "package.json");
    const { name, version } = JSON.parse(readFileSync(manifest, "utf8"));
    if (name !== "npm") throw new Error(`${bin} does not belong to an npm package`);
    const load = createRequire(manifest);
    return {
      bin,
      root,
      cli: join(root, "bin/npm-cli.js"),
      version,
      pacote: load("pacote"),
      semver: load("semver"),
    };
  }
  throw new Error("npm is not on PATH");
}

// Runs fn over items, eight at a time.
export async function inBatches(items, fn) {
  const results = [];
  for (let start = 0; start < items.length; start += 8) {
    results.push(...(await Promise.all(items.slice(start, start + 8).map(fn))));
  }
  return results;
}

// Reads every .tgz in directory as npm publish will read it.
export async function readTarballs(directory, npm) {
  const cache = mkdtempSync(join(tmpdir(), "npm-publish-cache-"));
  try {
    const files = readdirSync(directory).filter((file) => file.endsWith(".tgz")).sort();
    return await inBatches(files, async (file) => {
      const path = resolve(directory, file);
      if (!/^[\w.-]+\.tgz$/.test(file)) return { file, path, problems: ["unexpected file name"] };
      try {
        const manifest = await npm.pacote.manifest(path, {
          fullMetadata: true,
          fullReadJson: true,
          cache,
        });
        const { name, version, gitHead, _integrity: integrity } = manifest;
        return { file, path, manifest, name, version, gitHead, integrity, problems: [] };
      } catch (error) {
        return { file, path, problems: [`npm cannot read it: ${error.message}`] };
      }
    });
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
}

export function repositoryOf(manifest) {
  const url =
    typeof manifest.repository === "string" ? manifest.repository : manifest.repository?.url;
  const match = /^(?:git\+)?https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(url ?? "");
  return match?.[1].toLowerCase();
}

// Rules 4 and 5 for one package.json; check.mjs applies them to the repository.
export function manifestProblems(manifest, settings = config) {
  const problems = [];
  if (Object.hasOwn(manifest, "tag")) problems.push("rule 4: package.json sets tag, which overrides --tag");
  if (manifest.private) problems.push("rule 4: package.json sets private");
  const publishConfig = manifest.publishConfig ?? {};
  if (typeof publishConfig !== "object" || Array.isArray(publishConfig)) {
    problems.push("rule 4: publishConfig must be an object");
  } else {
    for (const [key, value] of Object.entries(publishConfig)) {
      const allowed = key === "access" ? value === "public" : key === "registry" && value === settings.registry;
      if (!allowed) {
        problems.push(
          `rule 4: publishConfig.${key} is not allowed; only access public and registry ${settings.registry}`
        );
      }
    }
  }
  if (repositoryOf(manifest) !== settings.repository.toLowerCase()) {
    problems.push(`rule 5: repository.url must be https://github.com/${settings.repository}`);
  }
  if (typeof manifest.name !== "string" || !settings.packageName.test(manifest.name)) {
    problems.push(`rule 5: the name must match ${settings.packageName}`);
  }
  return problems;
}

// Rule 3: a manual run in this repository, or for tarballs built in this run,
// a push to the default branch.
export function runProblem(run, settings = config) {
  if (run.repository !== settings.repository) {
    return `rule 3: the run belongs to ${run.repository}, not ${settings.repository}`;
  }
  if (run.event === "workflow_dispatch" && run.headRepository === settings.repository) return;
  if (!run.otherRun && run.event === "push" && run.ref === `refs/heads/${settings.defaultBranch}`) {
    return;
  }
  return `rule 3: run ${run.id} was not started manually in ${settings.repository} (event ${run.event}, ref ${run.ref ?? "unknown"})`;
}

// Rule 10: a tag in settings.approval.tags needs a run started by a person and
// an approval in settings.approval.environment by someone else. GitHub only
// stops the person who started a run from approving it, and the run that
// publishes a relayed release, like one started with GITHUB_TOKEN, is started
// by github-actions[bot]. run is the run that built the tarballs; whoever
// re-ran it counts as a starter too. Approvals by bots do not count. Adds
// errors; returns a note when approvals were not read (a dry run).
export function approvalProblem({ tag, run, approvals, workflow, settings = config, errors }) {
  const approval = settings.approval;
  if (!approval?.tags.includes(tag)) return;
  const person = (login) => typeof login === "string" && login !== "" && !login.endsWith("[bot]");
  const starters = [...new Set([run.actor, run.triggeringActor])];
  const by = starters.map((login) => login || "unknown").join(" and ");
  if (!starters.every(person)) {
    errors.push(
      `all packages: rule 10: ${tag} needs a run started by a person; run ${run.id} was started by ${by}. ` +
        `Start ${workflow} again with Run workflow; a re-run keeps who started it.`
    );
    return;
  }
  if (!approvals) return `approval (rule 10) not checked: a dry run does not read approvals`;
  const approvers = approvals
    .filter(({ state, environments }) => state === "approved" && environments?.some(({ name }) => name === approval.environment))
    .map(({ user }) => user?.login);
  if (!approvers.some((login) => person(login) && !starters.includes(login))) {
    const next = run.otherRun
      ? `Re-run the failed jobs of run ${run.id}, which asks for a new approval,`
      : `Start ${workflow} again`;
    errors.push(
      `all packages: rule 10: ${tag} needs approval in environment ${approval.environment} by someone other than ${by}, ` +
        `who started run ${run.id}; approved by ${approvers.join(", ") || "nobody"}. ${next} and ask another reviewer to approve it. ` +
        "Whoever re-runs a run also counts as its starter, so ask the person who started it to re-run it."
    );
  }
}

// Rules 1 to 7, 9 and 10. Returns every failure and, without failures, the plan.
// notes describe test tags that this release moves back, where allowed, latest
// versions whose commit was not compared and approvals that were not read.
// ancestry maps the commits of the current latest versions to the GitHub
// comparison status of this run's commit; null when it was not read.
// approvals are the approvals of this run; undefined when they were not read.
export function checkRelease({ tarballs, tag, workflow, run, packuments, ancestry, approvals, semver, settings = config }) {
  const errors = [];
  const plan = [];
  const profile = settings.workflows[workflow];
  if (!profile) {
    return { errors: [`${workflow} is not a publishing workflow in config.mjs`], plan };
  }
  if (tarballs.length === 0) errors.push("no tarballs to publish");
  const problem = runProblem(run, settings);
  if (problem) errors.push(`all packages: ${problem}`);
  const approvalNote = approvalProblem({ tag, run, approvals, workflow, settings, errors });
  if (run.otherRun && tag === "latest") {
    errors.push(
      `all packages: rule 1: the tarballs come from run ${run.id}; latest only takes tarballs built in the same run`
    );
  }
  const names = new Set();
  const movesBack = new Map();
  let unchecked = 0;
  for (const tarball of tarballs) {
    const { manifest, version } = tarball;
    const label = manifest ? `${tarball.name}@${version}` : tarball.file;
    const before = errors.length;
    const fail = (reason) => errors.push(`${label}: ${reason}`);
    tarball.problems.forEach(fail);
    if (!manifest) continue;
    if (names.has(tarball.name)) fail("more than one tarball for this package");
    names.add(tarball.name);

    if (semver.valid(version) !== version) {
      fail(`rule 2: ${version} is not a valid SemVer version`);
    } else if (tag === "latest") {
      if (!profile.stableVersion.test(version)) {
        fail(`rule 2: latest needs a release version matching ${profile.stableVersion}`);
      }
    } else {
      // A repository either lists its test tags or decides with testTagProblem.
      const tagProblem = profile.testTagProblem
        ? profile.testTagProblem(tag, version, semver)
        : !profile.testTags.includes(tag) && `dist-tag ${tag} is not allowed; use latest or ${profile.testTags.join(", ")}`;
      if (tagProblem) fail(`rule 2: ${tagProblem}`);
      else if (!settings.testVersion.test(version)) fail(`rule 2: ${tag} needs a test version matching ${settings.testVersion}`);
    }
    manifestProblems(manifest, settings).forEach(fail);

    const document = packuments.get(tarball.name);
    const existing = document?.versions?.[version];
    if (existing && existing.dist?.integrity !== tarball.integrity) {
      fail("rule 6: this version is already on npm with different content");
    }
    const current = document?.["dist-tags"]?.[tag];
    // CI cannot move a tag, so a version npm already has is skipped only while
    // the tag still points at it. Otherwise part of the release would land
    // under the tag and the rest would not.
    if (existing) {
      if (current !== version) {
        fail(
          `rule 7: this version is already on npm but ${tag} points at ${current ?? "nothing"}; ` +
            "CI cannot move a tag, so publish the whole release again with a new version"
        );
      }
    } else if (current && semver.valid(version) && semver.valid(current) && semver.gt(current, version)) {
      if (tag !== "latest" && settings.testTagsMayMoveBack) {
        const move = `from ${current} to ${version}`;
        movesBack.set(move, (movesBack.get(move) ?? 0) + 1);
      } else {
        fail(`rule 7: ${tag} points at ${current}, which is higher`);
      }
    }
    if (tag === "latest") {
      const { head, untrusted } = latestCommit(document);
      if (untrusted) unchecked += 1;
      const status = head && head !== run.headSha && ancestry?.get(head);
      if (status && status !== "ahead" && status !== "identical") {
        fail(`rule 7: latest ${current} was built from ${head}; this commit is not newer (${status})`);
      }
    }
    if (!/^[0-9a-f]{40}$/.test(run.headSha ?? "") || tarball.gitHead !== run.headSha) {
      fail(`rule 9: gitHead ${tarball.gitHead ?? "is missing"}; the run that built it checked out ${run.headSha ?? "an unknown commit"}`);
    }
    if (errors.length === before) plan.push({ ...tarball, action: existing ? "skip" : "publish" });
  }
  const notes = [...movesBack].map(
    ([move, count]) => `dist-tag ${tag} moves back ${move} for ${count} package(s); test tags may move back`
  );
  if (unchecked) {
    notes.push(
      `older-code check (rule 7) not run for ${unchecked} package(s): their latest was not published with Trusted Publishing, so its gitHead may come from any branch`
    );
  }
  if (approvalNote) notes.push(approvalNote);
  // Any failure stops the whole release.
  return { errors, plan: errors.length ? [] : dependencyOrder(plan), notes };
}

// Puts each package after the packages of the same release it depends on, so
// no version on npm waits for a dependency that is not there yet. Other
// packages keep their order; a cycle is broken where it is first entered.
function dependencyOrder(items) {
  const byName = new Map(items.map((item) => [item.name, item]));
  const seen = new Set();
  const ordered = [];
  const visit = (item) => {
    if (seen.has(item.name)) return;
    seen.add(item.name);
    for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
      for (const dependency of Object.keys(item.manifest?.[field] ?? {})) {
        if (byName.has(dependency)) visit(byName.get(dependency));
      }
    }
    ordered.push(item);
  };
  items.forEach(visit);
  return ordered;
}

// Rule 8: npm must hand this job a publish credential for every package.
// The credential is discarded unread; npm publish fetches its own.
export async function checkTrustedPublishing(
  names,
  { env = process.env, request = fetch, registry = config.registry, dryRun = false } = {}
) {
  const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!requestUrl || !requestToken) {
    const reason = "no GitHub OIDC token here (needs id-token: write)";
    return dryRun ? { errors: [], skipped: reason } : { errors: [`all packages: rule 8: ${reason}`] };
  }
  const url = new URL(requestUrl);
  url.searchParams.append("audience", `npm:${new URL(registry).hostname}`);
  const response = await request(url, {
    headers: { Accept: "application/json", Authorization: `Bearer ${requestToken}` },
  });
  const idToken = response.ok ? (await response.json())?.value : undefined;
  if (!idToken) {
    return { errors: [`all packages: rule 8: GitHub did not issue an OIDC token (HTTP ${response.status})`] };
  }
  const errors = [];
  for (const name of names) {
    const exchange = await request(
      new URL(`/-/npm/v1/oidc/token/exchange/package/${name.replaceAll("/", "%2f")}`, registry),
      { method: "POST", headers: { Accept: "application/json", Authorization: `Bearer ${idToken}` } }
    );
    const body = await exchange.json().catch(() => undefined);
    if (!exchange.ok || typeof body?.token !== "string") {
      const reason = typeof body?.message === "string" ? `: ${body.message}` : "";
      errors.push(
        `${name}: rule 8: npm refused Trusted Publishing (HTTP ${exchange.status}${reason}); ` +
          "configure it with scripts/npm-publish/trust.mjs"
      );
    }
  }
  return { errors };
}

export function publishedProblem(document, item, tag) {
  const published = document?.versions?.[item.version];
  if (!published) return "not visible on npm";
  if (published.dist?.integrity !== item.integrity) return "npm content differs from the tarball";
  if (published._npmUser?.trustedPublisher?.id !== "github") {
    return `published by ${published._npmUser?.name ?? "unknown"}, not Trusted Publishing`;
  }
  if (!published.dist?.attestations?.provenance) return "npm has no provenance attestation";
  const tags = document["dist-tags"] ?? {};
  if (tags[tag] !== item.version) return `dist-tag ${tag} points at ${tags[tag] ?? "nothing"}`;
  if (tag !== "latest" && tags.latest === item.version) return "latest points at this test version";
}

// `?write=true` skips npm's CDN, which can serve hours-old documents.
export async function readPackument(name, registry = config.registry) {
  const response = await fetch(`${registry.replace(/\/?$/, "/")}${encodeURIComponent(name)}?write=true`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`npm returned HTTP ${response.status} for ${name}`);
  return response.json();
}

// Reads the GitHub API with GITHUB_TOKEN, or with the gh CLI. Null for 404.
export async function githubApi(path) {
  const token = process.env.GITHUB_TOKEN;
  if (token) {
    const response = await fetch(`https://api.github.com/${path}`, {
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status} for ${path}`);
    return response.json();
  }
  try {
    return JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8", stdio: "pipe", maxBuffer: 1 << 26 }));
  } catch (error) {
    if (/HTTP 404/.test(String(error.stderr))) return null;
    throw new Error(`gh api ${path} failed: ${String(error.stderr ?? error.message).trim()}`);
  }
}

// Rule 7: the commit of the current latest that this commit must not be older
// than. None without a gitHead. None either when that latest was not published
// with Trusted Publishing (untrusted): before the switch any branch could
// publish, and the new workflow only exists in commits after the switch.
export function latestCommit(document) {
  const published = document?.versions?.[document?.["dist-tags"]?.latest];
  if (!published?.gitHead) return {};
  if (published._npmUser?.trustedPublisher?.id !== "github") return { untrusted: true };
  return { head: published.gitHead };
}

// Rule 7 for latest: how this commit compares with the commit of each current
// latest version. Only "ahead" and "identical" mean it is not older code.
export async function latestAncestry(packuments, headSha, repository = config.repository) {
  const heads = new Set();
  for (const document of packuments.values()) {
    const { head } = latestCommit(document);
    if (head && head !== headSha) heads.add(head);
  }
  const ancestry = new Map();
  for (const head of heads) {
    const path = `repos/${repository}/compare/${encodeURIComponent(head)}...${encodeURIComponent(headSha)}?per_page=1`;
    ancestry.set(head, (await githubApi(path))?.status || "not found");
  }
  return ancestry;
}

async function describeRun(sourceRun, env) {
  const repository = env.GITHUB_REPOSITORY;
  if (sourceRun) {
    if (!/^\d+$/.test(sourceRun)) throw new Error(`Invalid run ID ${sourceRun}`);
    const run = await githubApi(`repos/${repository}/actions/runs/${sourceRun}`);
    if (!run) throw new Error(`Run ${sourceRun} does not exist in ${repository}`);
    return {
      id: sourceRun,
      otherRun: true,
      repository: run.repository?.full_name,
      event: run.event,
      headRepository: run.head_repository?.full_name,
      headSha: run.head_sha,
      branch: run.head_branch,
      actor: run.actor?.login,
      triggeringActor: run.triggering_actor?.login,
    };
  }
  const run = {
    id: env.GITHUB_RUN_ID,
    otherRun: false,
    repository,
    event: env.GITHUB_EVENT_NAME,
    ref: env.GITHUB_REF,
    headSha: env.GITHUB_SHA,
    branch: env.GITHUB_REF_NAME ?? env.GITHUB_REF?.replace(/^refs\/heads\//, ""),
    actor: env.GITHUB_ACTOR,
    triggeringActor: env.GITHUB_TRIGGERING_ACTOR,
  };
  if (run.event === "workflow_dispatch") run.headRepository = repository;
  return run;
}

// Developers name branches, and a summary renders Markdown.
const plain = (text) => String(text ?? "unknown").replace(/[^\w./-]/g, "?");

// What a reviewer reads before approving: the run, branch, people and commit
// behind the tarballs, and the code change since each current latest.
export function reviewSummary({ tag, run, plan, packuments, notes, settings = config, server = "https://github.com" }) {
  const repo = `${server}/${settings.repository}`;
  const versions = [...new Set(plan.map(({ version }) => version))].join(", ");
  const head = /^[0-9a-f]{40}$/.test(run.headSha ?? "") ? run.headSha : undefined;
  const starters = [...new Set([run.actor, run.triggeringActor])].map(plain);
  const lines = [
    `### npm ${plain(tag)} ${plain(versions)}: checks passed, nothing published yet`,
    "",
    `- Packages: ${plan.length} (${plan.filter(({ action }) => action === "publish").length} to publish, the rest already on npm)`,
    `- Built by [run ${plain(run.id)}](${repo}/actions/runs/${plain(run.id)}) on branch \`${plain(run.branch)}\`, started by ${starters.join(" and ")}`,
    `- Source commit: ${head ? `[${head.slice(0, 12)}](${repo}/commit/${head})` : "unknown"}`,
  ];
  const latest = new Map();
  for (const { name } of plan) {
    const document = packuments.get(name);
    const current = document?.["dist-tags"]?.latest;
    const gitHead = document?.versions?.[current]?.gitHead;
    if (/^[0-9a-f]{40}$/.test(gitHead ?? "")) latest.set(gitHead, current);
  }
  for (const [gitHead, version] of latest) {
    const range = `${gitHead.slice(0, 12)}...${head?.slice(0, 12) ?? "unknown"}`;
    lines.push(`- Code since latest ${plain(version)}: ${head ? `[${range}](${repo}/compare/${gitHead}...${head})` : range}`);
  }
  if (!latest.size) lines.push("- Code since latest: no latest with a gitHead");
  if (settings.approval?.tags.includes(tag)) {
    lines.push(
      `- Needs approval in environment ${settings.approval.environment} by someone other than ${starters.join(" and ")}. ` +
        "Read the code change above before approving."
    );
  }
  return [...lines, ...notes.map((note) => `- Note: ${note}.`)];
}

const workflowFile = (ref) => /\/\.github\/workflows\/([^/@]+)@/.exec(ref ?? "")?.[1];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function summary(lines) {
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      tag: { type: "string" },
      "source-run": { type: "string", default: "" },
      "dry-run": { type: "boolean", default: false },
      workflow: { type: "string" },
    },
  });
  const [directory] = positionals;
  const { tag } = values;
  const dryRun = values["dry-run"];
  if (!directory || !tag) {
    throw new Error("Usage: publish.mjs <tarball-dir> --tag <dist-tag> [--source-run <id>] [--dry-run]");
  }
  if (values.workflow && !dryRun) {
    throw new Error("--workflow is only for --dry-run; a real run uses GITHUB_WORKFLOW_REF");
  }
  const env = process.env;
  const workflow = values.workflow ?? workflowFile(env.GITHUB_WORKFLOW_REF);
  const errors = [];
  const tokens = Object.keys(env).filter((key) => /^(node_auth_token|npm_token)$|_authtoken$/i.test(key));
  if (tokens.length) errors.push(`remove npm tokens from this job: ${tokens.join(", ")}`);
  const npm = locateNpm(env);
  if (!dryRun && npm.semver.lt(npm.version, MIN_NPM)) {
    errors.push(`npm ${npm.version} cannot use Trusted Publishing; use Node 24's npm ${MIN_NPM}+`);
  }

  const tarballs = await readTarballs(directory, npm);
  const run = await describeRun(values["source-run"], env);
  const names = [...new Set(tarballs.map(({ name }) => name).filter(Boolean))];
  const documents = await inBatches(names, (name) => readPackument(name));
  const packuments = new Map(names.map((name, index) => [name, documents[index]]));
  const skipAncestry = tag !== "latest" || (dryRun && !env.GITHUB_TOKEN);
  const ancestry = skipAncestry ? null : await latestAncestry(packuments, run.headSha);
  // Rule 10: the approvals of this run, which waited for them.
  let approvals;
  if (!dryRun && config.approval?.tags.includes(tag)) {
    const path = `repos/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}/approvals`;
    try {
      approvals = await githubApi(path);
      if (!Array.isArray(approvals)) throw new Error("no approvals found");
    } catch (error) {
      approvals = undefined;
      errors.push(`all packages: rule 10: could not read the approvals of run ${env.GITHUB_RUN_ID}: ${error.message}`);
    }
  }
  const checked = checkRelease({ tarballs, tag, workflow, run, packuments, ancestry, approvals, semver: npm.semver });
  errors.push(...checked.errors);
  const toPublish = checked.plan.filter(({ action }) => action === "publish");
  const trusted = await checkTrustedPublishing(toPublish.map(({ name }) => name), { dryRun });
  errors.push(...trusted.errors);

  const source = run.otherRun ? `run ${run.id}` : "this run";
  console.log(`${workflow}: ${tarballs.length} tarball(s) from ${source}, dist-tag ${tag}, npm ${npm.version}`);
  for (const item of checked.plan) {
    console.log(`  ${item.action.padEnd(8)} ${item.name}@${item.version} gitHead ${item.gitHead ?? "none"}`);
  }
  if (errors.length) {
    summary(["### npm publish refused", "", ...errors.map((error) => `- ${error}`)]);
    throw new Error(["Nothing was published:", ...errors.map((error) => `  - ${error}`)].join("\n"));
  }
  const notes = checked.notes ?? [];
  notes.forEach((note) => console.log(`Note: ${note}`));
  if (trusted.skipped) console.log(`Trusted Publishing check not run: ${trusted.skipped}`);
  if (tag === "latest" && !ancestry) console.log("Older-code check (rule 7) not run: dry run without GITHUB_TOKEN");
  if (dryRun) {
    summary(reviewSummary({ tag, run, plan: checked.plan, packuments, notes, server: env.GITHUB_SERVER_URL }));
    console.log(`Dry run passed for ${checked.plan.length} package(s); nothing was published.`);
    return;
  }

  for (const item of toPublish) {
    const result = spawnSync(
      process.execPath,
      [npm.cli, "publish", item.path, "--tag", tag, "--access", "public",
        "--provenance", "--ignore-scripts", "--registry", config.registry],
      { stdio: "inherit" }
    );
    if (result.status !== 0) {
      throw new Error(
        `npm publish failed for ${item.name}@${item.version}. Re-run the failed job: ` +
          "versions already on npm with the same content are skipped."
      );
    }
  }

  let pending = checked.plan;
  const reasons = new Map();
  for (let attempt = 1; attempt <= VERIFY_ATTEMPTS && pending.length; attempt += 1) {
    if (attempt > 1) await sleep(VERIFY_INTERVAL_MS);
    const found = await inBatches(pending, async (item) => {
      try {
        return publishedProblem(await readPackument(item.name), item, tag);
      } catch (error) {
        return error.message;
      }
    });
    found.forEach((reason, index) => reason && reasons.set(pending[index].name, reason));
    pending = pending.filter((_, index) => found[index]);
  }
  const rows = checked.plan.map(
    (item) =>
      `| ${item.name} | ${item.version} | ${tag} | ${item.action === "skip" ? "already published" : "published"} | ${
        pending.includes(item) ? `failed: ${reasons.get(item.name)}` : "verified"
      } |`
  );
  summary([
    `### npm ${tag} from ${source}`,
    "",
    `Source commit (gitHead): ${[...new Set(checked.plan.map(({ gitHead }) => gitHead ?? "none"))].join(", ")}`,
    "",
    ...notes.flatMap((note) => [`Note: ${note}.`, ""]),
    "| Package | Version | Tag | Publish | Registry check |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
  ]);
  if (pending.length) {
    throw new Error(
      `Registry check failed after publishing:\n${pending
        .map((item) => `  - ${item.name}@${item.version}: ${reasons.get(item.name)}`)
        .join("\n")}`
    );
  }
  console.log(`Published and verified ${checked.plan.length} package(s).`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
