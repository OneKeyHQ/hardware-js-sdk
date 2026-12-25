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
