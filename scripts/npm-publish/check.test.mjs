import assert from "node:assert/strict";
import { test } from "node:test";

import { checkApprovalEnvironment, checkWorkflows } from "./check.mjs";

const gated = "(needs.approve.result == 'skipped' && !(inputs.approval_environment && inputs.dist_tag == 'latest'))";
const reusable = {
  jobs: {
    approve: { environment: "${{ inputs.approval_environment }}", steps: [] },
    publish: { needs: "approve", if: `!cancelled() && (needs.approve.result == 'success' || ${gated})`, environment: "npm", steps: [] },
  },
};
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

test("rule 7: latest must wait for approval where an approval environment is configured", () => {
  const settings = { environment: "npm", approvalEnvironment: "npm-publish", defaultBranch: "onekey", workflows: { "package-publish.yml": {} } };
  const gate = (workflows) => result(checkWorkflows(workflows, settings), "latest waits for approval");
  assert.deepEqual(gate({ "npm-publish.yml": reusable, "package-publish.yml": caller({ approval_environment: "npm-publish" }) }), []);
  assert.deepEqual(gate({ "npm-publish.yml": reusable, "package-publish.yml": caller({}) }), [
    "package-publish.yml job publish must pass approval_environment: npm-publish",
  ]);
  const ungated = { jobs: { ...reusable.jobs, publish: { ...reusable.jobs.publish, if: "!cancelled()" } } };
  assert.match(gate({ "npm-publish.yml": ungated, "package-publish.yml": caller({ approval_environment: "npm-publish" }) }).join("\n"), /job publish must need job approve/);
  // Repositories without an approval environment, such as app-modules, skip it.
  const { approvalEnvironment, ...open } = settings;
  assert.equal(approvalEnvironment, "npm-publish");
  assert.equal(result(checkWorkflows({ "npm-publish.yml": reusable, "package-publish.yml": caller({}) }, open), "latest waits"), undefined);
});

test("rule 7: environment npm-publish requires another reviewer and no administrator bypass", () => {
  const settings = { approvalEnvironment: "npm-publish" };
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
