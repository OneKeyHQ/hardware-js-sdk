import assert from "node:assert/strict";
import { test } from "node:test";

import { checkApprovalEnvironment, checkWorkflows } from "./check.mjs";

const reusable = { jobs: { publish: { environment: "npm", steps: [] } } };
const caller = (inputs) => ({
  on: { workflow_dispatch: null },
  jobs: { publish: { uses: "./.github/workflows/npm-publish.yml", with: { dist_tag: "latest", ...inputs } } },
});
const result = (results, prefix) => results.find(([name]) => name.startsWith(prefix))?.[1];

test("refuses publishing workflows that run on pull_request", () => {
  const settings = { environment: "npm", defaultBranch: "onekey", workflows: { "package-publish.yml": {} } };
  const workflows = {
    "npm-publish.yml": { jobs: { publish: { environment: "npm", steps: [] } } },
    "package-publish.yml": { on: { pull_request: { types: ["closed"] }, workflow_dispatch: null }, jobs: {} },
  };
  const triggers = checkWorkflows(workflows, settings).find(([name]) => name.startsWith("Publishing workflows run only"));
  assert.deepEqual(triggers[1], ["package-publish.yml runs on pull_request; only push and workflow_dispatch are allowed"]);
});

test("rule 10: callers pass the approval environment and tags of config.mjs", () => {
  const approval = { environment: "npm-publish", tags: ["latest", "hotfix"] };
  const settings = { environment: "npm", approval, defaultBranch: "onekey", workflows: { "package-publish.yml": {} } };
  const gate = (inputs) =>
    result(checkWorkflows({ "npm-publish.yml": reusable, "package-publish.yml": caller(inputs) }, settings), "latest and hotfix wait");
  assert.deepEqual(gate({ approval_environment: "npm-publish", approval_tags: "latest hotfix" }), []);
  assert.deepEqual(gate({ approval_tags: "latest" }), [
    "package-publish.yml job publish must pass approval_environment: npm-publish",
    "package-publish.yml job publish must pass approval_tags: latest hotfix",
  ]);
  // Repositories without approval, such as app-modules, skip it.
  const { approval: _, ...open } = settings;
  assert.equal(result(checkWorkflows({ "npm-publish.yml": reusable, "package-publish.yml": caller({}) }, open), "latest"), undefined);
});

test("rule 10: environment npm-publish requires another reviewer and no administrator bypass", () => {
  const settings = { approval: { environment: "npm-publish", tags: ["latest", "hotfix"] } };
  const reviewers = { type: "required_reviewers", prevent_self_review: true, reviewers: [{ type: "User", reviewer: { login: "reviewer" } }] };
  assert.deepEqual(checkApprovalEnvironment({ can_admins_bypass: false, protection_rules: [reviewers] }, settings), []);
  assert.deepEqual(checkApprovalEnvironment({ can_admins_bypass: true, protection_rules: [{ ...reviewers, prevent_self_review: false }] }, settings), [
    "environment npm-publish must prevent self-review",
    "environment npm-publish must not let administrators bypass it",
  ]);
  assert.deepEqual(checkApprovalEnvironment({ can_admins_bypass: false, protection_rules: [] }, settings), [
    "environment npm-publish must require reviewers",
    "environment npm-publish must prevent self-review",
  ]);
  assert.deepEqual(checkApprovalEnvironment(null, settings), ["environment npm-publish does not exist"]);
});

test("environment npm in any case, environment expressions and code the publish job could load are refused", () => {
  const settings = { environment: "npm", defaultBranch: "onekey", workflows: { "package-publish.yml": {} } };
  const publishStep = {
    run: 'node scripts/npm-publish/publish.mjs "$RUNNER_TEMP/npm-tarballs" --tag "$DIST_TAG" --expect-digest "$EXPECT_DIGEST"',
    env: { DIST_TAG: "${{ inputs.dist_tag }}", SOURCE_RUN_ID: "", EXPECT_DIGEST: "", GITHUB_TOKEN: "${{ github.token }}" },
  };
  const npmPublish = (changes = {}) => ({
    jobs: {
      approve: { environment: "${{ inputs.approval_environment }}", steps: [] },
      publish: { environment: "npm", steps: [publishStep] },
    },
    ...changes,
  });
  const run = (workflows) => {
    const results = checkWorkflows(workflows, settings);
    return [...result(results, "Only npm-publish.yml job publish"), ...result(results, "The publish job runs only")];
  };
  assert.deepEqual(run({ "npm-publish.yml": npmPublish() }), []);
  assert.deepEqual(
    run({
      "npm-publish.yml": npmPublish(),
      "package-publish.yml": { jobs: { chosen: { environment: "${{ inputs.environment }}" } } },
      // npm trusts only the publishing workflows, so others may choose an environment.
      "other.yml": { jobs: { upper: { environment: "NPM" }, object: { environment: { name: "Npm" } }, chosen: { environment: "${{ inputs.environment }}" } } },
    }),
    [
      "package-publish.yml job chosen names its environment with an expression; only npm-publish.yml job approve may, with ${{ inputs.approval_environment }}",
      "other.yml job upper uses environment NPM",
      "other.yml job object uses environment Npm",
    ]
  );
  assert.deepEqual(
    run({ "npm-publish.yml": npmPublish({ jobs: { approve: { environment: "${{ inputs.dist_tag }}" }, publish: { environment: "npm", steps: [] } } }) }),
    ["npm-publish.yml job approve names its environment with an expression; only npm-publish.yml job approve may, with ${{ inputs.approval_environment }}"]
  );
  const loaded = npmPublish({ env: { NODE_OPTIONS: "--require ./x.js" }, defaults: { run: { shell: "bash" } } });
  loaded.jobs.publish = {
    environment: "npm",
    defaults: { run: { shell: "bash" } },
    steps: [{ ...publishStep, shell: "bash {0}", env: { ...publishStep.env, NODE_OPTIONS: "--require ./x.js" } }, { run: publishStep.run, env: "${{ fromJSON(inputs.env) }}" }],
  };
  assert.deepEqual(run({ "npm-publish.yml": loaded }), [
    "npm-publish.yml must not set env for every job",
    "npm-publish.yml must not set defaults for every job",
    "npm-publish.yml publish step 1 sets shell",
    "npm-publish.yml publish step 1 sets env NODE_OPTIONS; only DIST_TAG, SOURCE_RUN_ID, GITHUB_TOKEN, EXPECT_DIGEST, APPROVALS are allowed",
    "npm-publish.yml publish step 2 sets env to something other than a list of variables",
    "npm-publish.yml publish job must not set container, services, env or defaults",
  ]);
});
