---
name: verify
description: Verify a Hardware JS SDK change. Public package, package.json and npm publishing changes get the npm release checks; other changes get the AGENTS.md checks. Use on explicit requests.
---

# Verify a change

## 0. Decide what to verify

Compare the branch with `origin/onekey` (`git diff --stat origin/onekey...HEAD` plus local
changes) and pick a row:

| Change | Steps |
| --- | --- |
| Nothing that ships in a public package: docs, private examples, tests, tooling | Not this skill: run the checks in [AGENTS.md](../../../AGENTS.md) for the touched packages |
| Code of a public package | 2; add 3 to try it in the App |
| New public package | 1 and 2; 3 once the package exists on npm |
| `scripts/npm-publish/`, `scripts/build-npm-tarballs.mjs`, `package-publish.yml`, `npm-publish.yml`, `github-release.yml`, `package.json` publishing fields | 1 to 4 |
| Nothing changed (scheduled) | 1 |

Public packages are the non-private workspaces that
[`config.mjs`](../../../scripts/npm-publish/config.mjs) lists. Rules:
[npm releases](../../../docs/maintenance/npm-release.md).

Report every step as PASS, FAIL or NOT RUN with the evidence path, run URL or npm response. A
step that was not run is never PASS. Steps 3 and 4 change GitHub or npm: ask the user first and
name the branch, workflow and packages. Keep evidence in `.tmp/verify/` (git-ignored) and keep
it when cleaning up.

## 1. Check the settings (read-only)

```sh
mkdir -p .tmp/verify && node scripts/npm-publish/check.mjs > .tmp/verify/step1-check.txt 2>&1
```

It checks the workflow files (only `npm-publish.yml` job `publish` uses environment `npm`; that
job runs only the publish script with pinned GitHub actions; publishing workflows build the
run's own commit and keep inputs out of `run`; `package-publish.yml` passes
`approval_environment: npm-publish` and `approval_tags: latest hotfix`), no npm token
or `whoami` in tracked files, the package manifests (rules 4 and 5), that every package exists on
npm, GitHub environment `npm` (only `onekey`, no reviewers), environment `npm-publish`
(reviewers, no self-review, no administrator bypass), the `onekey` approval rule (approval of
the most recent push by someone else), and that from each package's first Trusted Publishing
version on, every version of the last 7 days came from Trusted Publishing. It needs the
workspace install (for `yaml`); GitHub is read with `gh` unless `GITHUB_TOKEN` is set.
`--files-only` skips GitHub and npm history, as the `lint` workflow does on PRs.

Until environment `npm`, the `npm-publish` settings, the approval rule and the npm
configurations exist, those checks fail. Report that as FAIL; it is the correct result.

## 2. Rehearse locally (no external changes)

Commit first: the rehearsal builds `HEAD` and refuses to run with uncommitted changes. CI builds
with Node 22, so run it with Node 22 first on `PATH`:

```sh
node .skillshare/skills/verify/scripts/rehearse.mjs
```

One command, about 10 minutes. In a temporary worktree of `HEAD` it:

- replays the `package-publish` build job with the node and npm on `PATH`: install, `yarn
  bootstrap`, `yarn check-versions`, the publishing unit tests and
  `scripts/build-npm-tarballs.mjs`, which CI runs too; then sets a release version with `yarn
  update-version`, builds and packs again. The release version is the one in `packages/core`
  when npm does not have it and it is above `latest`, otherwise the first unpublished patch above
  `latest`, so a release PR and the time after a release pass too;
- compares each public package with the same version on npm, or `latest` when npm has no such
  version. `package.json` from npm first takes this build's version, `gitHead` and workspace
  dependency versions, and source maps are compared without the checkout path. `SAME`: every
  file matches. `NEW`: not on npm yet, or `latest` is still
  the placeholder `0.0.0`. `CHANGED`: files differ and since that version's `gitHead` the package
  directory, a workspace dependency of it or a shared build input changed; it names them and the
  differing files for you to explain from `git diff <gitHead> HEAD`. Files that differ although
  none of these changed, a missing or extra package or a failed download fail;
- dry-runs `publish.mjs` with npm 11.19.0 (the npm of the publish job): `latest` built by this
  run; `next` and `0.0.1-rehearsal.N`, which moves `next` back (NOT RUN when npm has no `next`),
  relayed from a recent development-branch run read from GitHub, and `hotfix` relayed from a
  recent `hotfix/*` run (NOT RUN when there is none); one refusal for each of these, including a
  hotfix from the development branch; and a real publish
  without a GitHub OIDC token, which rule 8 must refuse before anything is published. Without
  `GITHUB_TOKEN` the dry runs skip the older-code check of rule 7 and do not read approvals
  (rule 10), so `latest` and `hotfix` say the earlier approvals were not checked;
- replays rule 10 in order, with the API's approvals of this run supplied by a preload:
  preflight of `latest` writes the tarball digest; preflight of a run that was already approved
  is refused; a real `latest` with that digest and the approvals `approve` recorded
  (`--approvals`) is refused only by rule 8, also when the API lists none after a re-run;
  without recorded approvals it is refused by rule 10; with one package replaced after
  preflight, it is refused by rule 10 before anything is published;
- runs the unit tests with one bad example per refusal rule.

It prints a PASS / FAIL / NOT RUN table, saves it with every log under
`.tmp/verify/<timestamp>/` and exits 1 on any FAIL. When piping its output, use
`set -o pipefail` so the exit code is kept.

## 3. Publish a real test release (changes npm; ask first)

Use `<current latest>-verify.N` with the dist-tag `verify`, for example `1.2.11-verify.1`
(read `latest` and earlier `verify` versions with `npm view @onekeyfe/hd-core dist-tags
versions --json`, and take the next N). Do not take the next `alpha`: the developer who
publishes that number next is refused. Do not take `<next release>-verify.N` either: SemVer
ranks `1.2.12-verify.1` above every `1.2.12-alpha.N`, so `^1.2.12-alpha.1` would install it.

Set the version on a throwaway branch based on the branch under test, with `yarn update-version
<version> --yes`, and commit it. Until the branch under test merges, the throwaway branch also
sets `RELAY_REF` in its own `.github/workflows/npm-publish.yml` to the branch under test, so the
run it starts uses the publishing files under test, and environment `npm` must allow that branch
for the time of the test; remove it from the environment afterwards. After the merge nothing
needs editing. Trigger the workflow as a developer would:

```sh
gh workflow run package-publish.yml --ref <throwaway branch> -f prerelease_dist_tag=verify
```

Watch both runs: the branch run and the run it starts. Then check npm for every public package:
the version exists, `_npmUser.trustedPublisher.id` is `github`, `dist.attestations.provenance`
exists, `gitHead` is the commit of the throwaway branch, and `latest` does not point at this
version. Query the fields one by one, because `npm view <package>@<version> --json` turns
`_npmUser` into a string:

```sh
npm view "<package>@<version>" _npmUser.trustedPublisher.id gitHead dist.attestations.provenance dist-tags --json
```

A field missing from the output is missing on npm. Install `@onekeyfe/hd-core@<version>` in an
empty directory with `npm install --ignore-scripts`. Never merge the throwaway branch; delete it
afterwards. Record the run URLs and the `npm view` output.

Then the approval path (rule 10), once: follow "旧版本线的热修复" in
`docs/maintenance/npm-release.md` from `v1.2.11` on a `hotfix/*` branch and publish
`1.2.11-hotfix.0` without code changes. Until the branch under test merges, take the files from
it instead of `origin/onekey` (`git checkout <branch under test> -- ...`) and set `RELAY_REF` in
the `hotfix/*` branch's `npm-publish.yml` to the branch under test, as above; the relayed run on
the branch under test is the one that stops at `preflight` and `approve`, with the review
summary. After the merge, use `origin/onekey` and edit nothing; the run on `onekey` stops there. Approved only by the
developer who started the `hotfix/*` run, `publish` must refuse it under rule 10 and publish
nothing. In that run, **Re-run failed jobs** once: `publish` must refuse it again for the same
approver, not for the digest, because `preflight` and `approve` keep their outputs. Then
**Re-run all jobs**: every check runs again and `approve` waits for a new approval. Have someone
else approve it: it must publish. Then re-run only the job `publish` of that run: it must pass,
with every package skipped. Record every run URL.

## 4. Simulate a stolen account (pushes a branch; ask first)

Only after step 3 succeeded. Push a throwaway branch with a new name, never one that environment
`npm` still allows. It replaces the content of `package-publish.yml`, keeping its file name,
because npm trusts that file. The file only asks npm for a publish credential for the packages
of step 3, in three jobs: no environment, an existing environment other than `npm` (list them
with `gh api repos/OneKeyHQ/hardware-js-sdk/environments`), and environment `npm`. Each job has
`id-token: write`, checks out the branch and calls `checkTrustedPublishing(names)` exported by
`scripts/npm-publish/publish.mjs` with Node, for every package, because npm configures each
package on its own. It returns each refused package with the HTTP status and npm's reason in
`errors` and discards any credential npm hands out. Print only `errors`.

Expected: in the first two jobs every package appears in `errors`; one missing package is a
FAIL. GitHub refuses the third job before it starts (branch not allowed). A rate limit or
network error is not a refusal: retry it. Nothing is published. Delete the branch afterwards,
and record the run URL and each package's result.
