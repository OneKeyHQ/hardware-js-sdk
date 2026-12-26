import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { gzipSync } from "node:zlib";

import config from "./config.mjs";
import {
  batchDigest,
  checkRelease,
  checkTrustedPublishing,
  locateNpm,
  manifestProblems,
  parseApprovals,
  readTarballs,
  reviewSummary,
  tarballProblem,
} from "./publish.mjs";

const npm = locateNpm();
const repository = { type: "git", url: "git+https://github.com/OneKeyHQ/hardware-js-sdk.git" };
const name = "@onekeyfe/hd-core";
const directories = [];
after(() => directories.forEach((directory) => rmSync(directory, { recursive: true, force: true })));

function tarHeader(path, size) {
  const header = Buffer.alloc(512);
  header.write(path, 0);
  header.write("0000644\0", 100);
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  header.write("00000000000\0", 136);
  header.write("0", 156);
  header.write("ustar\0", 257);
  header.write("00", 263);
  header.fill(0x20, 148, 156);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return header;
}

// Entries are [path, content]; null writes one empty 512-byte block.
function tarball(entries) {
  const blocks = [];
  for (const entry of entries) {
    if (entry === null) {
      blocks.push(Buffer.alloc(512));
      continue;
    }
    const body = Buffer.from(entry[1]);
    blocks.push(tarHeader(entry[0], body.length), body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

const thisSha = "a".repeat(40);
const devSha = "b".repeat(40);
const thisRun = {
  id: "200",
  otherRun: false,
  repository: "OneKeyHQ/hardware-js-sdk",
  event: "workflow_dispatch",
  headRepository: "OneKeyHQ/hardware-js-sdk",
  headSha: thisSha,
  actor: "developer",
  triggeringActor: "developer",
};
const devRun = { ...thisRun, id: "100", otherRun: true, headSha: devSha, branch: "release/1.2.12-alpha.11" };
const hotfixRun = { ...devRun, branch: "hotfix/1.2.11" };
// The version and tag rules under test are this repository's, from config.mjs.
const settings = config;
// Rule 7 compares commits only with a latest that Trusted Publishing published.
const trustedLatest = { gitHead: devSha, _npmUser: { name: "GitHub Actions", trustedPublisher: { id: "github" } } };
// Rule 10: latest and hotfix need an approval in npm-publish by someone else.
const approvedBy = (login) => [{ state: "approved", environments: [{ name: "npm-publish" }], user: { login } }];
const json = (manifest) => JSON.stringify({ name, repository, gitHead: thisSha, ...manifest });

async function check({
  manifest = { version: "1.2.12" },
  entries = [["package/package.json", json(manifest)]],
  tag = "latest",
  run = thisRun,
  // The current latest was built from devSha, an ancestor of thisSha.
  packument = { "dist-tags": { latest: "1.2.11", next: "1.2.12-alpha.10" }, versions: { "1.2.11": trustedLatest } },
  ancestry = new Map([[devSha, "ahead"]]),
  // null: approvals were not read.
  approvals = approvedBy("reviewer"),
  unread,
  dryRun = false,
  // By default the digest of these tarballs, as preflight passes it on.
  expectDigest = (tarballs) => batchDigest(tarballs),
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), "publish-test-"));
  directories.push(directory);
  writeFileSync(join(directory, "package.tgz"), tarball(entries));
  const tarballs = await readTarballs(directory, npm);
  return checkRelease({
    tarballs,
    tag,
    workflow: "package-publish.yml",
    run,
    packuments: new Map([[name, packument]]),
    ancestry,
    approvals: approvals ?? undefined,
    unread,
    dryRun,
    expectDigest: typeof expectDigest === "function" ? expectDigest(tarballs) : expectDigest,
    semver: npm.semver,
    settings,
  });
}

test("publishes a release built in this run and test releases relayed from development runs", async () => {
  const latest = await check();
  assert.deepEqual(latest.errors, []);
  assert.deepEqual(latest.plan.map(({ action }) => action), ["publish"]);
  assert.deepEqual(latest.notes, []);
  // A latest from before the switch may come from any branch: not compared, with a note.
  const beforeSwitch = await check({
    packument: { "dist-tags": { latest: "1.2.11" }, versions: { "1.2.11": { gitHead: devSha, _npmUser: { name: "1keyfe" } } } },
    ancestry: new Map([[devSha, "diverged"]]),
  });
  assert.deepEqual(beforeSwitch.errors, []);
  assert.deepEqual(beforeSwitch.plan.map(({ action }) => action), ["publish"]);
  assert.deepEqual(beforeSwitch.notes, [
    "older-code check (rule 7) not run for 1 package(s): their latest was not published with Trusted Publishing, so its gitHead may come from any branch",
  ]);
  const alpha = await check({
    manifest: { version: "1.2.12-alpha.11", gitHead: devSha },
    tag: "ok68220",
    run: devRun,
  });
  assert.deepEqual(alpha.errors, []);
  assert.deepEqual(alpha.plan.map(({ action }) => action), ["publish"]);
  assert.deepEqual(alpha.notes, []);
  // A hotfix of an older release line, approved by someone other than the
  // developer, moves the hotfix tag back, with a note.
  const hotfix = await check({
    manifest: { version: "1.2.11-hotfix.1", gitHead: devSha },
    tag: "hotfix",
    run: hotfixRun,
    approvals: approvedBy("reviewer"),
    packument: { "dist-tags": { latest: "1.2.12", hotfix: "1.2.12-hotfix.2" }, versions: {} },
  });
  assert.deepEqual(hotfix.errors, []);
  assert.deepEqual(hotfix.plan.map(({ action }) => action), ["publish"]);
  assert.deepEqual(hotfix.notes, [
    "dist-tag hotfix moves back from 1.2.12-hotfix.2 to 1.2.11-hotfix.1 for 1 package(s); test tags may move back",
  ]);
});

test("rejects every release that breaks the publishing rules", async () => {
  const alpha = { version: "1.2.12-alpha.11", gitHead: devSha };
  const relayed = (tag, version) => ({ tag, run: /hotfix/.test(version) ? hotfixRun : devRun, manifest: { version, gitHead: devSha } });
  const cases = [
    ["1: latest from another run", { run: devRun }, /rule 1: .*latest only takes tarballs built in the same run/],
    ["2: alpha on latest", { manifest: { version: "1.2.12-alpha.11" } }, /rule 2: latest needs a release version/],
    ["2: release on next", { tag: "next" }, /rule 2: next needs a test version/],
    ["2: numeric prerelease on next", relayed("next", "1.2.12-1"), /rule 2: next needs a test version matching/],
    // npm itself refuses versions that are not SemVer, and reads 1.2.12-alpha.01 as 1.2.12-alpha.1.
    ["2: invalid SemVer", relayed("next", "1.2.12-alpha_1"), /package.tgz: npm cannot read it: Invalid version: "1.2.12-alpha_1"/],
    ["2: hotfix tag on an alpha", relayed("hotfix", "1.2.12-alpha.11"), /rule 2: dist-tag hotfix is reserved for hotfix versions/],
    ["2: hotfix on another tag", relayed("next", "1.2.11-hotfix.1"), /rule 2: hotfix versions take the dist-tag hotfix, not next/],
    [
      "2: hotfix from another branch",
      { ...relayed("hotfix", "1.2.11-hotfix.1"), run: { ...devRun, branch: "release/1.2.11-hotfix" } },
      /rule 2: hotfix versions come only from hotfix\/\* branches, not release\/1.2.11-hotfix/,
    ],
    // Branch protection on hotfix/* does not cover names with more levels.
    [
      "2: hotfix from a branch below hotfix/*",
      { ...relayed("hotfix", "1.2.11-hotfix.1"), run: { ...devRun, branch: "hotfix/a/b" } },
      /rule 2: hotfix versions come only from hotfix\/\* branches, not hotfix\/a\/b/,
    ],
    ["2: tag Latest", relayed("Latest", "1.2.12-alpha.11"), /rule 2: dist-tag Latest is reserved for release versions/],
    ["2: tag is a version range", relayed("v1.2", "1.2.12-alpha.11"), /rule 2: dist-tag v1.2 must start with a letter.*not be a version range/],
    [
      "3: push to another branch",
      { run: { ...thisRun, event: "push", ref: "refs/heads/feature", headRepository: undefined } },
      /rule 3: run 200 was not started manually/,
    ],
    [
      "3: relayed run from a push",
      { tag: "next", manifest: alpha, run: { ...devRun, event: "push", ref: "refs/heads/onekey" } },
      /rule 3: run 100 was not started manually/,
    ],
    // npm lets a top-level tag override --tag, so an alpha would take latest.
    ["4: top-level tag", { tag: "next", run: devRun, manifest: { ...alpha, tag: "latest" } }, /rule 4: package.json sets tag/],
    // npm reads publishConfig as npm config: a proxy would see the OIDC exchange.
    [
      "4: publishConfig proxy",
      { manifest: { version: "1.2.12", publishConfig: { access: "public", "https-proxy": "http://127.0.0.1:9", "strict-ssl": false } } },
      /rule 4: publishConfig.https-proxy is not allowed[\s\S]*rule 4: publishConfig.strict-ssl is not allowed/,
    ],
    // npm reads past an empty tar block; the second package.json is the one it publishes.
    [
      "4: package.json after an empty tar block",
      {
        entries: [
          ["package/package.json", json({ version: "1.2.12" })],
          null,
          ["package/package.json", json({ version: "1.2.13", publishConfig: { "strict-ssl": false } })],
        ],
      },
      /@1\.2\.13: rule 4: publishConfig.strict-ssl is not allowed/,
    ],
    ["4: private", { manifest: { version: "1.2.12", private: true } }, /rule 4: package.json sets private/],
    ["4: publishConfig.tag", { manifest: { version: "1.2.12", publishConfig: { tag: "latest" } } }, /rule 4: publishConfig.tag is not allowed/],
    [
      "4: other registry",
      { manifest: { version: "1.2.12", publishConfig: { "@onekeyfe:registry": "https://npm.example.com/" } } },
      /rule 4: publishConfig.@onekeyfe:registry is not allowed/,
    ],
    [
      "5: another repository",
      { manifest: { version: "1.2.12", repository: { url: "git+https://github.com/someone/hardware-js-sdk.git" } } },
      /rule 5: repository.url must be/,
    ],
    // hardware-example was published without a scope until it became private.
    ["5: name outside the scope", { manifest: { version: "1.2.12", name: "hardware-example" } }, /hardware-example@1.2.12: rule 5: the name must match/],
    [
      "6: same version, different content",
      { packument: { "dist-tags": { latest: "1.2.11" }, versions: { "1.2.12": { dist: { integrity: "sha512-other" } } } } },
      /rule 6: this version is already on npm with different content/,
    ],
    ["7: lower than latest", { packument: { "dist-tags": { latest: "1.2.13" }, versions: {} } }, /rule 7: latest points at 1.2.13/],
    // A version that npm already has is skipped, so the tag must point at it.
    // Here another test line moved next back after part of this release went out.
    [
      "7: published version that the tag no longer points at",
      { ...relayed("next", "1.2.12-alpha.11"), packument: { "dist-tags": { next: "1.2.11-alpha.22" }, versions: { "1.2.12-alpha.11": {} } } },
      /rule 7: this version is already on npm but next points at 1.2.11-alpha.22; CI cannot move a tag/,
    ],
    [
      "7: latest replaced by older code",
      { packument: { "dist-tags": { latest: "1.2.11" }, versions: { "1.2.11": trustedLatest } }, ancestry: new Map([[devSha, "behind"]]) },
      /rule 7: latest 1.2.11 was built from b{40}; this commit is not newer \(behind\)/,
    ],
    ["9: gitHead of another commit", { manifest: { version: "1.2.12", gitHead: devSha } }, /rule 9: gitHead b{40}; the run that built it checked out a{40}/],
    [
      "10: latest started by github-actions[bot]",
      { run: { ...thisRun, actor: "github-actions[bot]", triggeringActor: "github-actions[bot]" } },
      /all packages: rule 10: latest needs a run started by a person; run 200 was started by github-actions\[bot\]/,
    ],
    [
      "10: hotfix nobody approved",
      { ...relayed("hotfix", "1.2.11-hotfix.1"), approvals: [] },
      /rule 10: hotfix needs approval in environment npm-publish by someone other than developer, who started run 100; approved by nobody/,
    ],
    [
      "10: hotfix approved only by the developer who started it",
      { ...relayed("hotfix", "1.2.11-hotfix.1"), approvals: approvedBy("developer") },
      /rule 10: hotfix needs approval .* by someone other than developer, who started run 100; approved by developer/,
    ],
    [
      "10: hotfix approved only by a bot",
      { ...relayed("hotfix", "1.2.11-hotfix.1"), approvals: approvedBy("github-actions[bot]") },
      /rule 10: hotfix needs approval .*; approved by github-actions\[bot\]\. .*ask the person who started it to re-run it/,
    ],
    // Preflight would let publish reuse the approval for other tarballs.
    [
      "10: preflight of a run that was already approved",
      { dryRun: true, expectDigest: undefined, approvals: [{ state: "approved", environments: [{ name: "NPM-Publish" }], user: { login: "reviewer" } }] },
      /rule 10: this run was already approved in environment npm-publish by reviewer, .*use Re-run failed jobs; .*start package-publish.yml again/,
    ],
    [
      "10: preflight that could not read the approvals",
      { dryRun: true, expectDigest: undefined, approvals: null, unread: "GitHub returned HTTP 502" },
      /rule 10: could not read the approvals of this run: GitHub returned HTTP 502/,
    ],
    ["10: publish that could not read the approvals", { approvals: null, unread: "GitHub returned HTTP 403" }, /rule 10: could not read the approvals of this run: GitHub returned HTTP 403/],
    ["10: latest published without the digest from preflight", { expectDigest: "" }, /rule 10: latest publishes only the tarballs that preflight checked, and preflight passed no digest/],
    [
      "10: hotfix tarballs replaced after preflight",
      { ...relayed("hotfix", "1.2.11-hotfix.1"), expectDigest: "0".repeat(64) },
      /rule 10: these tarballs \(digest [0-9a-f]{12}\) are not the ones preflight checked .*\(000000000000\); the artifact npm-tarballs of run 100 changed after preflight/,
    ],
    ["test tag tarballs that differ from a given digest", { ...relayed("next", "1.2.12-alpha.11"), expectDigest: "0".repeat(64) }, /all packages: these tarballs are not the ones the dry run checked/],
  ];
  for (const [rule, input, expected] of cases) {
    const { errors, plan } = await check(input);
    assert.match(errors.join("\n"), expected, rule);
    assert.equal(plan.length, 0, rule);
  }
  // npm cannot read a tarball with this name, but check.mjs reads package.json
  // and trust.mjs puts the name into npm commands.
  const shellName = { name: "@onekeyfe/x$(touch pwned)", repository };
  assert.match(manifestProblems(shellName, settings).join("\n"), /rule 5: the name must match/);
});

test("publishes dependencies of the same release first and keeps every package of a cycle", async () => {
  const directory = mkdtempSync(join(tmpdir(), "publish-test-"));
  directories.push(directory);
  const packages = [
    ["a-hd-core", { dependencies: { "@onekeyfe/z-hd-transport": "1.2.12", axios: "1.13.2" } }],
    ["b-independent", {}],
    ["c-cycle", { peerDependencies: { "@onekeyfe/d-cycle": "1.2.12" } }],
    ["d-cycle", { optionalDependencies: { "@onekeyfe/c-cycle": "1.2.12" } }],
    ["z-hd-transport", {}],
  ];
  for (const [file, fields] of packages) {
    const manifest = json({ name: `@onekeyfe/${file}`, version: "1.2.12", ...fields });
    writeFileSync(join(directory, `${file}.tgz`), tarball([["package/package.json", manifest]]));
  }
  const { errors, plan } = checkRelease({
    tarballs: await readTarballs(directory, npm),
    tag: "latest",
    workflow: "package-publish.yml",
    run: thisRun,
    packuments: new Map(),
    ancestry: new Map(),
    dryRun: true,
    semver: npm.semver,
    settings,
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(plan.map(({ name }) => name.slice("@onekeyfe/".length)), [
    "z-hd-transport",
    "a-hd-core",
    "b-independent",
    "d-cycle",
    "c-cycle",
  ]);
});

test("a package pinned to the version of the package that declares it is in the release or on npm", async () => {
  const release = async (packages, packuments = new Map()) => {
    const directory = mkdtempSync(join(tmpdir(), "publish-test-"));
    directories.push(directory);
    for (const [file, version, fields] of packages) {
      const manifest = json({ name: `@onekeyfe/${file}`, version, ...fields });
      writeFileSync(join(directory, `${file}.tgz`), tarball([["package/package.json", manifest]]));
    }
    return checkRelease({
      tarballs: await readTarballs(directory, npm),
      tag: "latest",
      workflow: "package-publish.yml",
      run: thisRun,
      packuments,
      ancestry: new Map(),
      dryRun: true,
      semver: npm.semver,
      settings,
    });
  };
  // Packages of other repositories keep their own versions, which may equal this one.
  const external = new Map([["@onekeyfe/cross-inpage-provider-core", { versions: { "1.2.12": {} } }]]);
  const good = await release([
    ["hd-core", "1.2.12", { dependencies: { "@onekeyfe/hd-shared": "1.2.12", "@onekeyfe/cross-inpage-provider-core": "2.2.48" } }],
    ["hd-shared", "1.2.12", { peerDependencies: { "@onekeyfe/react-native-ble-utils": "^0.1.6" } }],
    ["hd-web-sdk", "1.2.12", { dependencies: { "@onekeyfe/cross-inpage-provider-core": "1.2.12" } }],
  ], external);
  assert.deepEqual(good.errors, []);
  assert.equal(good.plan.length, 3);

  // A package that became private or was renamed, and one left at another version.
  const bad = await release([
    ["hd-core", "1.2.12", { dependencies: { "@onekeyfe/hd-shared": "1.2.12" }, optionalDependencies: { "@onekeyfe/hd-transport": "1.2.12" } }],
    ["hd-transport", "1.2.13", {}],
  ], external);
  assert.deepEqual(bad.errors, [
    "@onekeyfe/hd-core@1.2.12: dependencies pins @onekeyfe/hd-shared@1.2.12, but neither this release nor npm has it",
    "@onekeyfe/hd-core@1.2.12: optionalDependencies pins @onekeyfe/hd-transport@1.2.12, but this release has @onekeyfe/hd-transport@1.2.13 and npm does not have @onekeyfe/hd-transport@1.2.12",
  ]);
  assert.deepEqual(bad.plan, []);
});

test("rule 6: an identical published version is skipped so a failed run can be re-run", async () => {
  const first = await check();
  const { integrity } = first.plan[0];
  const { errors, plan } = await check({
    packument: { "dist-tags": { latest: "1.2.12" }, versions: { "1.2.12": { dist: { integrity } } } },
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(plan.map(({ action }) => action), ["skip"]);
});

test("rule 10: preflight passes re-runs without an approval, and publish passes a re-run after part of it went out", async () => {
  // A re-run after the build failed: preflight never ran, so nobody approved.
  // A rejected approval from an earlier attempt does not count either.
  const rejected = [{ state: "rejected", environments: [{ name: "npm-publish" }], user: { login: "reviewer" } }];
  for (const approvals of [[], rejected]) {
    const preflight = await check({ dryRun: true, expectDigest: undefined, approvals });
    assert.deepEqual(preflight.errors, []);
    assert.deepEqual(preflight.notes, []);
    assert.match(preflight.digest, /^[0-9a-f]{64}$/);
  }
  // Without GITHUB_TOKEN a local dry run does not read approvals, and says so.
  const local = await check({ dryRun: true, expectDigest: undefined, approvals: null });
  assert.deepEqual(local.errors, []);
  assert.deepEqual(local.notes, ["earlier approvals of this run (rule 10) not checked: a dry run without GITHUB_TOKEN does not read them"]);

  // Re-run failed jobs after publish failed halfway: preflight keeps its
  // output, so publish gets the approved digest; the published half is skipped.
  const directory = mkdtempSync(join(tmpdir(), "publish-test-"));
  directories.push(directory);
  for (const file of ["hd-core", "hd-shared"]) {
    writeFileSync(join(directory, `${file}.tgz`), tarball([["package/package.json", json({ name: `@onekeyfe/${file}`, version: "1.2.12" })]]));
  }
  const tarballs = await readTarballs(directory, npm);
  const digest = batchDigest(tarballs);
  const published = tarballs.find(({ name: item }) => item === "@onekeyfe/hd-core");
  const packuments = new Map([
    ["@onekeyfe/hd-core", { "dist-tags": { latest: "1.2.12" }, versions: { "1.2.12": { dist: { integrity: published.integrity } } } }],
    ["@onekeyfe/hd-shared", { "dist-tags": { latest: "1.2.11" }, versions: { "1.2.11": trustedLatest } }],
  ]);
  const retry = checkRelease({
    tarballs, tag: "latest", workflow: "package-publish.yml", run: thisRun, packuments, ancestry: new Map([[devSha, "ahead"]]),
    approvals: approvedBy("reviewer"), expectDigest: digest, semver: npm.semver, settings,
  });
  assert.deepEqual(retry.errors, []);
  assert.deepEqual(retry.plan.map(({ name: item, action }) => `${item} ${action}`), ["@onekeyfe/hd-core skip", "@onekeyfe/hd-shared publish"]);
  // The digest covers every tarball, in any order.
  assert.equal(batchDigest([...tarballs].reverse()), digest);
  assert.notEqual(batchDigest(tarballs.slice(1)), digest);
});

test("the review summary compares with the release a hotfix fixes, with two dots, and keeps versions apart", () => {
  const head = "c".repeat(40);
  const run = { ...hotfixRun, headSha: head, branch: "hotfix/1.2.11" };
  const at = (gitHead) => ({ gitHead });
  const lines = (tag, plan, documents) =>
    reviewSummary({ tag, run, plan, packuments: new Map(Object.entries(documents)), notes: [], settings }).join("\n");
  const latest = lines("latest", [{ name, version: "1.2.12", action: "publish" }], {
    [name]: { "dist-tags": { latest: "1.2.11" }, versions: { "1.2.11": at(devSha) } },
  });
  assert.match(latest, new RegExp(`- Changes from latest 1\\.2\\.11 to this commit: \\[b{12}\\.\\.c{12}\\]\\(https://github.com/OneKeyHQ/hardware-js-sdk/compare/b{40}\\.\\.c{40}\\)`));
  assert.doesNotMatch(latest, /\.\.\./);

  const fixed = lines("hotfix", [{ name, version: "1.2.11-hotfix.1", action: "publish" }], {
    [name]: { "dist-tags": { latest: "1.2.12" }, versions: { "1.2.11": at(devSha), "1.2.12": at(thisSha) } },
  });
  assert.match(fixed, /- Changes from 1\.2\.11 \(the release this hotfix fixes\) to this commit: \[b{12}\.\.c{12}\]/);
  assert.doesNotMatch(fixed, /latest/);

  const missing = lines("hotfix", [
    { name, version: "1.2.10-hotfix.1", action: "publish" },
    { name: "@onekeyfe/hd-shared", version: "1.2.10-hotfix.1", action: "publish" },
  ], {
    [name]: { "dist-tags": { latest: "1.2.12" }, versions: { "1.2.12": at(thisSha) } },
    "@onekeyfe/hd-shared": { "dist-tags": { latest: "1.2.12" }, versions: { "1.2.10": {}, "1.2.12": at(thisSha) } },
  });
  assert.match(missing, /- Changes from latest 1\.2\.12 to this commit: \[a{12}\.\.c{12}\]\S+; compared with latest because npm has no 1\.2\.10\n/);
  assert.match(missing, /; compared with latest because 1\.2\.10 on npm has no gitHead/);

  const versions = lines("next", [
    { name, version: "1.2.12-alpha.1", action: "publish" },
    { name: "@onekeyfe/hd-shared", version: "1.2.12-alpha.2", action: "publish" },
  ], {});
  assert.match(versions, /^### npm next 1\.2\.12-alpha\.1, 1\.2\.12-alpha\.2: checks passed/);
});

test("rule 8: a package without Trusted Publishing is refused before anything is published", async () => {
  const requests = [];
  const env = {
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.example/?api-version=2.0",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
  };
  const request = async (url, options = {}) => {
    requests.push(`${options.method ?? "GET"} ${url}`);
    if (String(url).startsWith("https://token.actions.example/")) {
      return Response.json({ value: "id-token" });
    }
    return String(url).endsWith("/@onekeyfe%2fready")
      ? Response.json({ token: "npm-publish-token" }, { status: 201 })
      : Response.json({ message: "No trusted publisher configured" }, { status: 404 });
  };
  const { errors } = await checkTrustedPublishing(["@onekeyfe/ready", "@onekeyfe/new"], { env, request });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^@onekeyfe\/new: rule 8: npm refused Trusted Publishing \(HTTP 404: No trusted publisher configured\)/);
  assert.doesNotMatch(errors[0], /npm-publish-token|id-token/);
  assert.deepEqual(requests.slice(1), [
    "POST https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/@onekeyfe%2fready",
    "POST https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/@onekeyfe%2fnew",
  ]);

  // Only a dry run may go without a GitHub OIDC token.
  assert.match((await checkTrustedPublishing(["@onekeyfe/ready"], { env: {} })).errors[0], /rule 8: no GitHub OIDC token/);
  assert.deepEqual((await checkTrustedPublishing(["@onekeyfe/ready"], { env: {}, dryRun: true })).errors, []);
});

test("the check after publishing waits until npm serves the tarball", async () => {
  const item = { version: "1.2.12" };
  const tarball = "https://registry.npmjs.org/@onekeyfe/hd-core/-/hd-core-1.2.12.tgz";
  const document = { versions: { "1.2.12": { dist: { tarball } } } };
  const requests = [];
  const answer = (status) => async (url, options) => {
    requests.push(`${options.method} ${url}`);
    assert.equal(options.redirect, "manual");
    return new Response(null, { status });
  };
  assert.equal(await tarballProblem(document, item, answer(200)), undefined);
  assert.equal(await tarballProblem(document, item, answer(404)), "the tarball cannot be downloaded yet (HTTP 404)");
  // A redirect is not followed; it is the status it is.
  assert.equal(await tarballProblem(document, item, answer(302)), "the tarball cannot be downloaded yet (HTTP 302)");
  assert.deepEqual(requests, [`HEAD ${tarball}`, `HEAD ${tarball}`, `HEAD ${tarball}`]);
  // Addresses outside the registry, look-alikes included, are never requested.
  for (const elsewhere of ["https://example.com/hd-core-1.2.12.tgz", "https://registry.npmjs.org.example.com/hd-core-1.2.12.tgz"]) {
    const other = { versions: { "1.2.12": { dist: { tarball: elsewhere } } } };
    assert.equal(await tarballProblem(other, item, answer(200)), "npm lists the tarball outside https://registry.npmjs.org/");
  }
  assert.equal(requests.length, 3);
});

test("rule 10: publish takes the approvals that the approve job recorded", () => {
  const recorded = approvedBy("reviewer");
  assert.deepEqual(parseApprovals(JSON.stringify(recorded)), { approvals: recorded });
  for (const text of ["", "[]", "{}", "null"]) {
    assert.deepEqual(parseApprovals(text), { unread: "the approve job recorded no approvals" }, text);
  }
  assert.deepEqual(parseApprovals("[{"), { unread: "the approve job recorded invalid JSON" });
});
