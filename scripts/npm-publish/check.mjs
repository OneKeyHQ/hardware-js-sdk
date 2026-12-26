// Checks that the repository, GitHub and npm match the npm publishing rules.
// Reads only; changes nothing.
//
//   node scripts/npm-publish/check.mjs [--files-only] [--root <checkout>]
//
// --files-only checks the repository files and that every package exists on
// npm, and skips the GitHub settings and npm publish history.
// GitHub is read with GITHUB_TOKEN when set, otherwise with the gh CLI.
// Needs the repository's dependencies (yaml); the publish job never runs it.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import config from "./config.mjs";
import { githubApi, inBatches, manifestProblems, readPackument } from "./publish.mjs";

const HISTORY_DAYS = 7;

const textOf = (value) => (typeof value === "string" ? value : "");
const allowedCheckoutRefs = new Set(["${{ github.sha }}"]);
// An expression can name any environment. In the publishing workflows only the
// approval job may use one, and rule 10 checks what callers pass into it.
const approvalEnvironment = "${{ inputs.approval_environment }}";
// The only variables the publish step reads; others, such as NODE_OPTIONS,
// could load code into the job that holds the OIDC token.
const publishStepEnv = new Set(["DIST_TAG", "SOURCE_RUN_ID", "GITHUB_TOKEN", "EXPECT_DIGEST", "APPROVALS"]);
const tokenPattern = /NPM_TOKEN|NODE_AUTH_TOKEN|npm whoami/;
// History that may name old tokens, and this checker's own pattern.
const tokenScanExclusions = new Set(["CHANGELOG.md", "scripts/npm-publish/check.mjs"]);

function steps(job) {
  return Array.isArray(job?.steps) ? job.steps : [];
}

function environmentName(job) {
  return typeof job?.environment === "object" ? job.environment?.name : job?.environment;
}

export function checkWorkflows(workflows, settings = config) {
  const results = [];
  // The callers, npm-publish.yml and the local workflows they call.
  const publishing = new Set(["npm-publish.yml", ...Object.keys(settings.workflows)]);
  for (const file of [...publishing]) {
    for (const job of Object.values(workflows[file]?.jobs ?? {})) {
      const called = /^\.\/\.github\/workflows\/([^/]+)$/.exec(textOf(job.uses))?.[1];
      if (called) publishing.add(called);
    }
  }
  const environment = [];
  // GitHub matches environment names without case.
  const npmEnvironment = settings.environment.toLowerCase();
  for (const [file, workflow] of Object.entries(workflows)) {
    for (const [id, job] of Object.entries(workflow?.jobs ?? {})) {
      const name = environmentName(job);
      const isPublish = file === "npm-publish.yml" && id === "publish";
      const isApprove = file === "npm-publish.yml" && id === "approve";
      // npm trusts only the callers, so other workflows may choose theirs.
      if (publishing.has(file) && textOf(name).includes("${{") && !(isApprove && name === approvalEnvironment)) {
        environment.push(`${file} job ${id} names its environment with an expression; only npm-publish.yml job approve may, with ${approvalEnvironment}`);
      }
      if (textOf(name).toLowerCase() === npmEnvironment && !isPublish) {
        environment.push(`${file} job ${id} uses environment ${name}`);
      }
      if (isPublish && name !== settings.environment) {
        environment.push(`npm-publish.yml job publish must use environment ${settings.environment}`);
      }
    }
  }
  if (!workflows["npm-publish.yml"]?.jobs?.publish) environment.push("npm-publish.yml has no publish job");
  results.push(["Only npm-publish.yml job publish uses environment npm", environment]);

  const publish = workflows["npm-publish.yml"]?.jobs?.publish;
  const rule3 = publish ? [] : ["npm-publish.yml has no publish job"];
  for (const key of ["env", "defaults"]) {
    if (workflows["npm-publish.yml"]?.[key] !== undefined) rule3.push(`npm-publish.yml must not set ${key} for every job`);
  }
  for (const [index, step] of steps(publish).entries()) {
    const where = `npm-publish.yml publish step ${index + 1}`;
    if (step.uses !== undefined && !/^actions\/[\w.-]+@[0-9a-f]{40}$/.test(textOf(step.uses))) {
      rule3.push(`${where} uses ${step.uses}; only GitHub actions pinned to a full SHA are allowed`);
    }
    // Arguments may only be flags and quoted environment variables.
    if (step.run !== undefined && !/^node scripts\/npm-publish\/publish\.mjs( (--[a-z-]+|"\$[A-Z_]+(\/[\w-]+)?"))*$/.test(textOf(step.run).trim())) {
      rule3.push(`${where} runs something other than scripts/npm-publish/publish.mjs`);
    }
    if (step.with?.["registry-url"] !== undefined) rule3.push(`${where} sets registry-url, which adds an npm token`);
    if (step.shell !== undefined) rule3.push(`${where} sets shell`);
    const stepEnv = step.env ?? {};
    if (typeof stepEnv !== "object" || Array.isArray(stepEnv)) {
      rule3.push(`${where} sets env to something other than a list of variables`);
    } else {
      for (const key of Object.keys(stepEnv).filter((key) => !publishStepEnv.has(key))) {
        rule3.push(`${where} sets env ${key}; only ${[...publishStepEnv].join(", ")} are allowed`);
      }
    }
    if (/^actions\/checkout@/.test(textOf(step.uses)) && (step.with?.ref !== undefined || step.with?.["persist-credentials"] !== false)) {
      rule3.push(`${where} must check out this run's commit without credentials`);
    }
  }
  if (publish && Object.keys(publish).some((key) => ["container", "services", "env", "defaults"].includes(key))) {
    rule3.push("npm-publish.yml publish job must not set container, services, env or defaults");
  }
  results.push(["The publish job runs only the publish script with pinned GitHub actions (rule 3)", rule3]);

  // GitHub checks environment branch rules for pull_request runs, merged ones
  // included, against refs/pull/<n>/merge, so environment npm refuses them.
  const triggers = [];
  for (const file of Object.keys(settings.workflows)) {
    if (!workflows[file]) continue;
    const on = workflows[file].on;
    const events = typeof on === "string" ? { [on]: null } : Array.isArray(on) ? Object.fromEntries(on.map((event) => [event, null])) : on ?? {};
    for (const [event, filters] of Object.entries(events)) {
      if (event === "workflow_dispatch") continue;
      if (event !== "push") {
        triggers.push(`${file} runs on ${event}; only push and workflow_dispatch are allowed`);
      } else if (JSON.stringify(filters) !== JSON.stringify({ branches: [settings.defaultBranch] })) {
        triggers.push(`${file} push must set only branches: [${settings.defaultBranch}]`);
      }
    }
  }
  results.push([`Publishing workflows run only on workflow_dispatch or a push to ${settings.defaultBranch}`, triggers]);

  const rule5 = [];
  for (const file of publishing) {
    if (!workflows[file]) {
      rule5.push(`${file} is missing`);
      continue;
    }
    for (const [id, job] of Object.entries(workflows[file].jobs ?? {})) {
      for (const [index, step] of steps(job).entries()) {
        const where = `${file} job ${id} step ${index + 1}`;
        if (textOf(step.run).includes("${{")) {
          rule5.push(`${where} puts an expression in run; pass it through env`);
        }
        if (/^actions\/checkout@/.test(textOf(step.uses))) {
          if (step.with?.repository !== undefined) rule5.push(`${where} checks out another repository`);
          if (step.with?.ref !== undefined && !allowedCheckoutRefs.has(step.with.ref)) {
            rule5.push(`${where} checks out ${step.with.ref}; only the run's own commit is allowed`);
          }
        }
      }
    }
  }
  results.push(["Publishing workflows build only the run's commit and keep inputs out of run (rule 5)", rule5]);

  // Rule 10, where configured: callers pass the approval environment and tags
  // of config.mjs. publish.mjs checks the approval itself, so a mistake in the
  // jobs refuses a release instead of letting it through.
  const approval = settings.approval;
  if (approval) {
    const problems = [];
    const tags = (value) => [...new Set(textOf(value).split(/\s+/).filter(Boolean))].sort().join(" ");
    for (const file of Object.keys(settings.workflows)) {
      const callers = Object.entries(workflows[file]?.jobs ?? {}).filter(
        ([, job]) => textOf(job.uses) === "./.github/workflows/npm-publish.yml"
      );
      if (!callers.length) problems.push(`${file} does not call npm-publish.yml`);
      for (const [id, job] of callers) {
        if (job.with?.approval_environment !== approval.environment) {
          problems.push(`${file} job ${id} must pass approval_environment: ${approval.environment}`);
        }
        if (tags(job.with?.approval_tags) !== tags(approval.tags.join(" "))) {
          problems.push(`${file} job ${id} must pass approval_tags: ${approval.tags.join(" ")}`);
        }
      }
    }
    results.push([`${approval.tags.join(" and ")} wait for approval in environment ${approval.environment} (rule 10)`, problems]);
  }
  return results;
}

export function checkManifests(packages, settings = config) {
  return packages
    .filter(({ manifest }) => manifest)
    .flatMap(({ name, manifestPath, manifest }) => [
      ...manifestProblems(manifest, settings),
      ...(name === manifest.name ? [] : [`unexpected name ${manifest.name}`]),
    ].map((problem) => `${manifestPath}: ${problem}`));
}

export function checkEnvironment(environment, policies, settings = config) {
  if (!environment) return [`environment ${settings.environment} does not exist`];
  const problems = [];
  const policy = environment.deployment_branch_policy;
  const names = (policies?.branch_policies ?? []).map(({ name, type }) => `${type ?? "branch"}:${name}`);
  if (!policy?.custom_branch_policies || policy.protected_branches) {
    problems.push(`environment ${settings.environment} must allow selected branches only`);
  } else if (names.length !== 1 || names[0] !== `branch:${settings.defaultBranch}`) {
    problems.push(
      `environment ${settings.environment} must allow only ${settings.defaultBranch}; it allows ${names.join(", ") || "nothing"}`
    );
  }
  for (const rule of environment.protection_rules ?? []) {
    if (rule.type === "required_reviewers") {
      problems.push(`environment ${settings.environment} must not require reviewers`);
    }
  }
  return problems;
}

// Rule 10: someone other than the person who started the run approves.
export function checkApprovalEnvironment(environment, settings = config) {
  const name = settings.approval?.environment;
  if (!environment) return [`environment ${name} does not exist`];
  const problems = [];
  const reviewers = (environment.protection_rules ?? []).find(({ type }) => type === "required_reviewers");
  if (!reviewers?.reviewers?.length) problems.push(`environment ${name} must require reviewers`);
  if (reviewers?.prevent_self_review !== true) problems.push(`environment ${name} must prevent self-review`);
  if (environment.can_admins_bypass !== false) problems.push(`environment ${name} must not let administrators bypass it`);
  return problems;
}

export function checkBranchRules(rules, settings = config) {
  const ok = (rules ?? []).some(
    ({ type, parameters }) =>
      type === "pull_request" &&
      parameters?.require_last_push_approval === true &&
      parameters?.required_approving_review_count >= 1
  );
  return ok
    ? []
    : [
        `${settings.defaultBranch} needs a pull request rule that requires approval of the most recent push by someone else`,
      ];
}

// From the first Trusted Publishing version on, every version of the last
// HISTORY_DAYS days must come from Trusted Publishing.
export function checkPublishHistory(name, packument, now = Date.now(), settings = config) {
  const times = packument?.time ?? {};
  const versions = Object.entries(packument?.versions ?? {})
    .filter(([version]) => version !== settings.placeholderVersion)
    .map(([version, meta]) => ({ version, meta, time: Date.parse(times[version]) }));
  const trusted = versions.filter(({ meta }) => meta._npmUser?.trustedPublisher?.id === "github");
  if (!trusted.length) return [`${name}: nothing published with Trusted Publishing yet`];
  const since = Math.max(Math.min(...trusted.map(({ time }) => time)), now - HISTORY_DAYS * 86_400_000);
  return versions
    .filter(({ meta, time }) => time >= since && meta._npmUser?.trustedPublisher?.id !== "github")
    .map(({ version, meta }) => `${name}@${version}: published by ${meta._npmUser?.name ?? "unknown"}, not Trusted Publishing`);
}

function trackedFiles(root) {
  return execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
}

async function main() {
  // Imported here so tests of checkWorkflows run before yarn install.
  const { parse } = await import("yaml");
  const { values } = parseArgs({
    options: {
      "files-only": { type: "boolean", default: false },
      root: { type: "string", default: resolve(fileURLToPath(import.meta.url), "../../..") },
    },
  });
  const root = resolve(values.root);
  const results = [];
  const record = (name, run) => {
    try {
      results.push([name, run()]);
    } catch (error) {
      results.push([name, [error.message]]);
    }
  };

  const workflows = {};
  const workflowDir = join(root, ".github/workflows");
  const parseErrors = [];
  for (const file of readdirSync(workflowDir).filter((name) => /\.ya?ml$/.test(name))) {
    try {
      workflows[file] = parse(readFileSync(join(workflowDir, file), "utf8"));
    } catch (error) {
      parseErrors.push(`${file}: ${error.message}`);
    }
  }
  results.push(["Workflow files can be read", parseErrors]);
  results.push(...checkWorkflows(workflows));

  record("No npm token or npm whoami in the repository", () =>
    trackedFiles(root)
      .filter((file) => !tokenScanExclusions.has(file))
      .flatMap((file) => {
        let text;
        try {
          text = readFileSync(join(root, file), "utf8");
        } catch {
          return [];
        }
        return text
          .split("\n")
          .flatMap((content, index) => (tokenPattern.test(content) ? [`${file}:${index + 1}: ${content.trim().slice(0, 120)}`] : []));
      })
  );

  const packages = [];
  for (const [workflow, profile] of Object.entries(config.workflows)) {
    for (const item of await profile.packages(root)) packages.push({ ...item, workflow });
  }
  record("Public packages point at this repository and leave publishing to the script (rules 4 and 5)", () => checkManifests(packages));

  const documents = await inBatches(packages, ({ name }) => (config.packageName.test(name) ? readPackument(name) : null));
  const packuments = new Map(packages.map(({ name }, index) => [name, documents[index]]));
  const missing = packages.filter(({ name }) => !packuments.get(name));
  results.push([
    "Every package exists on npm",
    // No command: a pull request can change this script and print anything.
    missing.map(
      ({ name, workflow }) =>
        `${JSON.stringify(name)} is not on npm; it publishes from ${workflow}. ` +
        `The npm owner creates it as ${config.releaseDoc ?? "docs/RELEASE.md (New packages)"} describes.`
    ),
  ]);

  if (values["files-only"]) {
    const remote = ["GitHub environment npm", "Default branch approval rule", "npm publish history"];
    if (config.approval) remote.splice(1, 0, `GitHub environment ${config.approval.environment}`);
    for (const name of remote) {
      results.push([name, null]);
    }
  } else {
    const repo = config.repository;
    const environment = await githubApi(`repos/${repo}/environments/${config.environment}`);
    const policies = environment?.deployment_branch_policy?.custom_branch_policies
      ? await githubApi(`repos/${repo}/environments/${config.environment}/deployment-branch-policies`)
      : undefined;
    results.push(["GitHub environment npm allows only the default branch, without reviewers", checkEnvironment(environment, policies)]);
    if (config.approval) {
      results.push([
        `GitHub environment ${config.approval.environment} requires a reviewer other than the runner, with no administrator bypass`,
        checkApprovalEnvironment(await githubApi(`repos/${repo}/environments/${config.approval.environment}`)),
      ]);
    }
    results.push([
      "Default branch approval rule",
      checkBranchRules(await githubApi(`repos/${repo}/rules/branches/${config.defaultBranch}`)),
    ]);
    results.push([
      `npm publish history: versions of the last ${HISTORY_DAYS} days came from Trusted Publishing`,
      packages.filter(({ name }) => packuments.get(name)).flatMap(({ name }) => checkPublishHistory(name, packuments.get(name))),
    ]);
  }

  let failed = false;
  for (const [name, problems] of results) {
    const status = problems === null ? "NOT RUN" : problems.length ? "FAIL" : "PASS";
    failed ||= status === "FAIL";
    console.log(`${status.padEnd(7)} ${name}`);
    for (const problem of problems ?? []) console.log(`        - ${problem}`);
  }
  if (failed) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
