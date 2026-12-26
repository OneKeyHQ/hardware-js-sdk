// Checks npm tarballs, publishes them with npm Trusted Publishing and verifies
// the registry afterwards. One failed check publishes nothing.
//
//   node scripts/npm-publish/publish.mjs <tarball-dir> --tag <dist-tag>
//     [--source-run <run-id>] [--dry-run [--workflow <file>] | --expect-digest <digest> --approvals <json>]
//
// --source-run names another run that built the tarballs.
// --dry-run runs every check and publishes nothing. Outside GitHub Actions set
// GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_EVENT_NAME and GITHUB_SHA to describe
// the run and pass --workflow; where a tag needs approval, also GITHUB_ACTOR and
// GITHUB_TRIGGERING_ACTOR.
// --expect-digest is the digest of the tarballs that the dry run before the
// approval checked; tags that need approval publish only those tarballs.
// --approvals is the JSON list of approvals that the approve job recorded.
// GitHub lists only the approvals of the current attempt, so a real run takes
// them from there and not from the API.
// Without a GitHub OIDC token only a dry run may skip the Trusted Publishing
// check. Without GITHUB_TOKEN a dry run does not read approvals. In GitHub
// Actions a dry run writes what a reviewer needs to the run summary and the
// digest to the step outputs.
//
// Tarballs are read with the pacote and semver of the npm on PATH, the npm that
// publishes them, so the checks see exactly what npm sends.
//
// It connects only to config.registry, the GitHub API (api.github.com, or the
// gh CLI) and the OIDC endpoint of the GitHub runner; npm publish itself also
// uses Sigstore for provenance.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
const REGISTRY_TIMEOUT_MS = 30_000;
// The fields npm installs dependencies from.
const DEPENDENCY_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies"];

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

// Rule 10: what preflight checked and the reviewer approved: one line
// name@version integrity per tarball, sorted, as SHA-256. GitHub records an
// approval without the tarballs it was for, and until the run that built them
// ends, another of its jobs can replace the artifact npm-tarballs.
export function batchDigest(tarballs) {
  const lines = tarballs
    .map(({ file, name, version, integrity }) => (name ? `${name}@${version} ${integrity}` : `${file} unreadable`))
    .sort();
  return createHash("sha256").update(`${lines.join("\n")}\n`).digest("hex");
}

// Rule 10: a tag in settings.approval.tags needs a run started by a person and
// an approval in settings.approval.environment by someone else. GitHub only
// stops the person who started a run from approving it, and the run that
// publishes a relayed release, like one started with GITHUB_TOKEN, is started
// by github-actions[bot]. run is the run that built the tarballs; whoever
// re-ran it counts as a starter too. Approvals by bots do not count.
// The dry run before the approval (preflight) refuses a run that was already
// approved, since publish would reuse that approval for whatever preflight
// checks now. The publish job then takes only tarballs with preflight's digest.
// Adds errors; returns a note when a dry run did not read the approvals.
// GitHub may keep or drop the approvals of earlier attempts; either way a
// tarball counts only with preflight's digest and an approval recorded with it.
export function approvalProblem({ tag, run, approvals, unread, dryRun, digest, expectDigest, workflow, settings = config, errors }) {
  const approval = settings.approval;
  if (!approval?.tags.includes(tag)) return;
  const fail = (reason) => errors.push(`all packages: rule 10: ${reason}`);
  const person = (login) => typeof login === "string" && login !== "" && !login.endsWith("[bot]");
  const starters = [...new Set([run.actor, run.triggeringActor])];
  const by = starters.map((login) => login || "unknown").join(" and ");
  if (!starters.every(person)) {
    fail(`${tag} needs a run started by a person; run ${run.id} was started by ${by}. Start ${workflow} again with Run workflow; a re-run keeps who started it.`);
    return;
  }
  // GitHub matches environment names without case.
  const environment = approval.environment.toLowerCase();
  const approvers = (approvals ?? [])
    .filter(({ state, environments }) => state === "approved" && environments?.some(({ name }) => String(name).toLowerCase() === environment))
    .map(({ user }) => user?.login);
  if (!approvals) {
    if (dryRun && !unread) return "earlier approvals of this run (rule 10) not checked: a dry run without GITHUB_TOKEN does not read them";
    fail(`could not read the approvals of this run: ${unread ?? "not read"}`);
    return;
  }
  if (dryRun) {
    if (approvers.length) {
      const again = run.otherRun ? `re-run the failed jobs of run ${run.id}, which starts a new publishing run` : `start ${workflow} again`;
      fail(
        `this run was already approved in environment ${approval.environment} by ${approvers.map((login) => login || "unknown").join(", ")}, ` +
          "and an approval does not record which tarballs it was for. To retry publishing the approved tarballs, use Re-run failed jobs; " +
          `for other tarballs or a new approval, ${again}.`
      );
    }
    return;
  }
  if (!/^[0-9a-f]{64}$/.test(expectDigest ?? "")) {
    fail(`${tag} publishes only the tarballs that preflight checked, and preflight passed no digest. Start ${workflow} again and ask for a new approval.`);
  } else if (expectDigest !== digest) {
    fail(
      `these tarballs (digest ${digest.slice(0, 12)}) are not the ones preflight checked and the reviewer approved (${expectDigest.slice(0, 12)}); ` +
        `the artifact npm-tarballs of run ${run.id} changed after preflight. Start ${workflow} again, which builds new tarballs, and ask for a new approval.`
    );
  }
  if (!approvers.some((login) => person(login) && !starters.includes(login))) {
    const next = run.otherRun
      ? `Re-run the failed jobs of run ${run.id}, which asks for a new approval,`
      : `Start ${workflow} again`;
    fail(
      `${tag} needs approval in environment ${approval.environment} by someone other than ${by}, ` +
        `who started run ${run.id}; approved by ${approvers.join(", ") || "nobody"}. ${next} and ask another reviewer to approve it. ` +
        "Whoever re-runs a run also counts as its starter, so ask the person who started it to re-run it."
    );
  }
}

// Pins to the version of the declaring package that this release does not
// contain. `other` is the version this release has of that package, if any.
export function missingPins(tarballs, settings = config) {
  const released = new Map(tarballs.filter(({ manifest }) => manifest).map(({ name, version }) => [name, version]));
  const pins = [];
  for (const { manifest, name, version } of tarballs.filter((tarball) => tarball.manifest)) {
    for (const field of DEPENDENCY_FIELDS) {
      for (const [dependency, spec] of Object.entries(manifest[field] ?? {})) {
        if (spec !== version || !settings.packageName.test(dependency) || released.get(dependency) === spec) continue;
        pins.push({ name, version, field, dependency, spec, other: released.get(dependency) });
      }
    }
  }
  return pins;
}

// Rules 1 to 7, 9 and 10. Returns every failure and, without failures, the plan.
// notes describe test tags that this release moves back, where allowed, latest
// versions whose commit was not compared and approvals that were not read.
// ancestry maps the commits of the current latest versions to the GitHub
// comparison status of this run's commit; null when it was not read.
// approvals are the approvals of this run; undefined when they were not read,
// with the reason in unread when reading failed. dryRun is the check before
// the approval; otherwise expectDigest is the digest that check returned.
export function checkRelease({
  tarballs, tag, workflow, run, packuments, ancestry, approvals, unread, dryRun = false, expectDigest, semver, settings = config,
}) {
  const errors = [];
  const plan = [];
  const profile = settings.workflows[workflow];
  if (!profile) {
    return { errors: [`${workflow} is not a publishing workflow in config.mjs`], plan };
  }
  if (tarballs.length === 0) errors.push("no tarballs to publish");
  const problem = runProblem(run, settings);
  if (problem) errors.push(`all packages: ${problem}`);
  const digest = batchDigest(tarballs);
  if (expectDigest && expectDigest !== digest && !settings.approval?.tags.includes(tag)) {
    errors.push(`all packages: these tarballs are not the ones the dry run checked (digest ${digest.slice(0, 12)}, expected ${expectDigest.slice(0, 12)})`);
  }
  const approvalNote = approvalProblem({ tag, run, approvals, unread, dryRun, digest, expectDigest, workflow, settings, errors });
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
        ? profile.testTagProblem(tag, version, semver, run.branch)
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
  // A pinned version must be installable: in this release or already on npm.
  for (const { name, version, field, dependency, spec, other } of missingPins(tarballs, settings)) {
    if (packuments.get(dependency)?.versions?.[spec]) continue;
    const found = other ? `this release has ${dependency}@${other} and npm does not have ${dependency}@${spec}` : "neither this release nor npm has it";
    errors.push(`${name}@${version}: ${field} pins ${dependency}@${spec}, but ${found}`);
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
  return { errors, plan: errors.length ? [] : dependencyOrder(plan), notes, digest };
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
    for (const field of DEPENDENCY_FIELDS) {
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

// npm lists the address of each tarball; only addresses on the registry are
// requested. config.registry ends in a slash, so a prefix check is enough.
export const onRegistry = (url, registry = config.registry) => typeof url === "string" && url.startsWith(registry);

// npm can list a version minutes before its tarball can be downloaded.
export async function tarballProblem(document, item, request = fetch) {
  const url = document?.versions?.[item.version]?.dist?.tarball;
  if (!url) return "npm lists no tarball";
  if (!onRegistry(url)) return `npm lists the tarball outside ${config.registry}`;
  const response = await request(url, {
    method: "HEAD",
    redirect: "manual",
    signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
  });
  if (response.status !== 200) return `the tarball cannot be downloaded yet (HTTP ${response.status})`;
}

// Rule 10: the approvals the approve job recorded, as GitHub lists them.
// Missing, empty or invalid counts as not read.
export function parseApprovals(text) {
  let approvals;
  try {
    approvals = JSON.parse(text || "null");
  } catch {
    return { unread: "the approve job recorded invalid JSON" };
  }
  if (!Array.isArray(approvals) || approvals.length === 0) return { unread: "the approve job recorded no approvals" };
  return { approvals };
}

// `?write=true` skips npm's CDN, which can serve hours-old documents.
export async function readPackument(name, registry = config.registry) {
  const response = await fetch(`${registry.replace(/\/?$/, "/")}${encodeURIComponent(name)}?write=true`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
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
// behind the tarballs, and every change from the release they replace: the
// current latest, or for X.Y.Z-hotfix.N the release X.Y.Z it fixes. Two-dot
// compares also show code that a branch cut from an older commit drops.
export function reviewSummary({ tag, run, plan, packuments, notes, settings = config, server = "https://github.com" }) {
  const repo = `${server}/${settings.repository}`;
  const versions = [...new Set(plan.map(({ version }) => plain(version)))].join(", ");
  const commit = (sha) => /^[0-9a-f]{40}$/.test(sha ?? "");
  const head = commit(run.headSha) ? run.headSha : undefined;
  const starters = [...new Set([run.actor, run.triggeringActor])].map(plain);
  const lines = [
    `### npm ${plain(tag)} ${versions}: checks passed, nothing published yet`,
    "",
    `- Packages: ${plan.length} (${plan.filter(({ action }) => action === "publish").length} to publish, the rest already on npm)`,
    `- Built by [run ${plain(run.id)}](${repo}/actions/runs/${plain(run.id)}) on branch \`${plain(run.branch)}\`, started by ${starters.join(" and ")}`,
    `- Source commit: ${head ? `[${head.slice(0, 12)}](${repo}/commit/${head})` : "unknown"}`,
  ];
  const bases = new Map();
  for (const { name, version } of plan) {
    const document = packuments.get(name);
    const latest = document?.["dist-tags"]?.latest;
    let base = { gitHead: document?.versions?.[latest]?.gitHead, label: `latest ${plain(latest)}` };
    const fixes = /^(\d+\.\d+\.\d+)-hotfix(\.|$)/.exec(version ?? "")?.[1];
    if (fixes) {
      const fixed = document?.versions?.[fixes];
      if (commit(fixed?.gitHead)) base = { gitHead: fixed.gitHead, label: `${fixes} (the release this hotfix fixes)` };
      else base.reason = fixed ? `${fixes} on npm has no gitHead` : `npm has no ${fixes}`;
    }
    if (commit(base.gitHead)) bases.set(`${base.gitHead} ${base.label} ${base.reason}`, base);
  }
  for (const { gitHead, label, reason } of bases.values()) {
    const range = `${gitHead.slice(0, 12)}..${head?.slice(0, 12) ?? "unknown"}`;
    const link = head ? `[${range}](${repo}/compare/${gitHead}..${head})` : range;
    lines.push(`- Changes from ${label} to this commit: ${link}${reason ? `; compared with latest because ${reason}` : ""}`);
  }
  if (!bases.size) lines.push("- Changes: no release with a gitHead to compare with");
  if (settings.approval?.tags.includes(tag)) {
    lines.push(
      `- Needs approval in environment ${settings.approval.environment} by someone other than ${starters.join(" and ")}. ` +
        "Read the changes above before approving."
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
      "expect-digest": { type: "string", default: "" },
      approvals: { type: "string", default: "" },
    },
  });
  const [directory] = positionals;
  const { tag } = values;
  const dryRun = values["dry-run"];
  if (!directory || !tag) {
    throw new Error("Usage: publish.mjs <tarball-dir> --tag <dist-tag> [--source-run <id>] [--dry-run | --expect-digest <digest> --approvals <json>]");
  }
  const expectDigest = values["expect-digest"];
  if ((expectDigest || values.approvals) && dryRun) {
    throw new Error("--expect-digest and --approvals are only for a real run; a dry run reads approvals from GitHub");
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
  // Packages pinned but not in this release; a normal release has none.
  const pinned = missingPins(tarballs).map(({ dependency }) => dependency).filter((name) => !names.includes(name));
  const read = [...names, ...new Set(pinned)];
  const documents = await inBatches(read, (name) => readPackument(name));
  const packuments = new Map(read.map((name, index) => [name, documents[index]]));
  const skipAncestry = tag !== "latest" || (dryRun && !env.GITHUB_TOKEN);
  const released = new Map(names.map((name) => [name, packuments.get(name)]));
  const ancestry = skipAncestry ? null : await latestAncestry(released, run.headSha);
  // Rule 10: the approvals of this run. Preflight reads them from GitHub and
  // refuses a run approved before; a local dry run needs GITHUB_TOKEN for
  // that. Publish checks who approved, as the approve job recorded it.
  let { approvals, unread } = dryRun ? {} : parseApprovals(values.approvals);
  if (config.approval?.tags.includes(tag) && dryRun && env.GITHUB_TOKEN) {
    try {
      approvals = await githubApi(`repos/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}/approvals`);
      if (!Array.isArray(approvals)) throw new Error(`run ${env.GITHUB_RUN_ID} has no approvals list`);
    } catch (error) {
      approvals = undefined;
      unread = error.message;
    }
  }
  const checked = checkRelease({
    tarballs, tag, workflow, run, packuments, ancestry, approvals, unread, dryRun, expectDigest, semver: npm.semver,
  });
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
    // The publish job passes it back with --expect-digest.
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `digest=${checked.digest}\n`);
    console.log(`Tarball digest: ${checked.digest}`);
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
        const document = await readPackument(item.name);
        return publishedProblem(document, item, tag) ?? (await tarballProblem(document, item));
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
