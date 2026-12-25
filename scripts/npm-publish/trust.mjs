// For the npm owner: set up npm Trusted Publishing for the packages in config.mjs.
// Prints the npm commands by default; --execute runs them as the logged-in user.
// It needs npm 11.19 or later; this runs it without installing npm:
//
//   npx -y -p npm@11.19.0 -c 'node scripts/npm-publish/trust.mjs configure --execute'
//
//   configure [package...]
//     One configuration per package: this repository, the package's workflow
//     file, environment npm, npm publish only. Matching ones are left alone.
//   create <package...> [--workflow <file>]
//     Publish the placeholder 0.0.0 of packages that are not on npm yet, then
//     configure them. --workflow names the workflow for packages that are not in
//     this checkout, for example when run on main before the PR merges.
//   lock [package...]
//     Require 2FA and refuse tokens for publishing (npm access mfa=publish).
//
// npm asks for 2FA in this terminal. On the npm page, tick the option to skip
// 2FA for the next 5 minutes; when the 5 minutes run out npm asks again. Every
// package is listed at the end, and any failure makes the exit code non-zero.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import config from "./config.mjs";
import { locateNpm, readPackument } from "./publish.mjs";

const MIN_NPM = "11.19.0";
const PAUSE_MS = 2000;
const root = resolve(fileURLToPath(import.meta.url), "../../..");
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function packageWorkflows() {
  const workflows = new Map();
  for (const [workflow, profile] of Object.entries(config.workflows)) {
    for (const { name } of await profile.packages(root)) workflows.set(name, workflow);
  }
  return workflows;
}

const show = (args) =>
  ["npm", ...args].map((arg) => (/^[\w@./:=-]+$/.test(arg) ? arg : JSON.stringify(arg))).join(" ");

class Stop extends Error {}

// Runs npm with captured output. When npm needs 2FA, which it cannot ask for
// without a terminal, the same command runs in this terminal; a read is then
// captured again. 2FA right after 2FA means the skip option was not ticked.
function npmRunner(npm, execute) {
  let justAuthenticated = false;
  return function call(args, { read = false } = {}) {
    console.log(`${execute ? "+" : " "} ${show(args)}`);
    if (!execute) return { ok: true, stdout: "" };
    const piped = spawnSync(process.execPath, [npm.cli, ...args], { encoding: "utf8" });
    if (piped.status === 0) {
      justAuthenticated = false;
      return { ok: true, stdout: piped.stdout };
    }
    const output = `${piped.stdout}\n${piped.stderr}`;
    if (!/\bEOTP\b/.test(output)) {
      const reason = output.split("\n").filter((line) => /npm error/.test(line)).slice(0, 2).join(" ");
      return { ok: false, error: reason || `exit code ${piped.status}` };
    }
    if (justAuthenticated) {
      throw new Stop(
        "npm asked for 2FA again right after you completed it, so the option to skip 2FA for " +
          "5 minutes was not ticked. Run this command again and tick it on the npm page; " +
          "packages that are already done are skipped."
      );
    }
    console.log("  npm needs 2FA: approve it in the browser and tick the option to skip 2FA for 5 minutes.");
    // Without --json npm shows the 2FA link as text.
    const live = spawnSync(process.execPath, [npm.cli, ...args.filter((arg) => arg !== "--json")], {
      stdio: "inherit",
    });
    justAuthenticated = true;
    if (live.status !== 0) return { ok: false, error: `exit code ${live.status} after 2FA` };
    return read ? call(args, { read }) : { ok: true, stdout: "" };
  };
}

// npm prints one JSON object per configuration.
const parseConfigurations = (output) =>
  output
    .split(/\n(?=\{)/)
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.startsWith("{"))
    .map((chunk) => JSON.parse(chunk));

const matches = (item, workflow) =>
  item.type === "github" &&
  item.repository === config.repository &&
  item.file === workflow &&
  item.environment === config.environment &&
  Array.isArray(item.permissions) &&
  item.permissions.includes("createPackage") &&
  !item.permissions.includes("manageDistTags");

const describe = ({ repository, file, environment, permissions }) =>
  `${repository ?? "?"} ${file ?? "?"} environment ${environment ?? "none"} [${(permissions ?? []).join(", ")}]`;

const trustArgs = (name, workflow) => ["trust", "github", name, "--file", workflow,
  "--repository", config.repository, "--environment", config.environment, "--allow-publish", "--yes"];

function configureOne(call, name, workflow, report) {
  const listed = call(["trust", "list", name, "--json"], { read: true });
  if (!listed.ok) return report.failed.push(`${name}: npm trust list: ${listed.error}`);
  const existing = parseConfigurations(listed.stdout);
  if (existing.length && existing.every((item) => matches(item, workflow))) {
    console.log(`  already trusts ${workflow}`);
    return report.done.push(`${name}: already configured`);
  }
  if (existing.length) {
    return report.mismatched.push(
      `${name}: expected ${config.repository} ${workflow} environment ${config.environment} with publish; ` +
        `npm has ${existing.map(describe).join("; ")}. Fix it on npmjs.com, then run configure again.`
    );
  }
  const created = call(trustArgs(name, workflow));
  if (!created.ok) return report.failed.push(`${name}: npm trust github: ${created.error}`);
  report.done.push(`${name}: configured for ${workflow}`);
}

function writePlaceholder(directory, name) {
  writeFileSync(join(directory, "package.json"), `${JSON.stringify({
    name,
    version: config.placeholderVersion,
    description: "Placeholder until the first release from GitHub Actions",
    repository: { type: "git", url: `git+https://github.com/${config.repository}.git` },
  }, null, 2)}\n`);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { execute: { type: "boolean", default: false }, workflow: { type: "string" } },
  });
  const [command, ...requested] = positionals;
  const { execute } = values;
  if (!["configure", "create", "lock"].includes(command)) {
    throw new Error("Usage: trust.mjs <configure|create|lock> [package...] [--workflow <file>] [--execute]");
  }
  const workflows = await packageWorkflows();
  // Names end up in npm commands and in the commands printed here.
  const invalid = [...workflows.keys(), ...requested].filter((name) => !config.packageName.test(name));
  if (invalid.length) {
    throw new Error(`Invalid package names (rule 5, ${config.packageName}): ${invalid.map((name) => JSON.stringify(name)).join(", ")}`);
  }
  if (values.workflow) {
    if (!config.workflows[values.workflow]) throw new Error(`${values.workflow} is not a workflow in config.mjs`);
    for (const name of requested) {
      if (workflows.has(name) && workflows.get(name) !== values.workflow) {
        throw new Error(`${name} publishes from ${workflows.get(name)}, not ${values.workflow}`);
      }
      workflows.set(name, values.workflow);
    }
  }
  for (const name of requested) {
    if (!workflows.has(name)) {
      throw new Error(`${name} is not a package in this checkout; name its workflow with --workflow <file>`);
    }
  }
  if (command === "create" && !requested.length) throw new Error("Name the new packages to create");
  const names = requested.length ? requested : [...workflows.keys()];

  const npm = locateNpm();
  console.log(`npm ${npm.version} at ${npm.bin} (${npm.root})`);
  if (npm.semver.lt(npm.version, MIN_NPM)) {
    const message = `npm ${npm.version} is too old; npm ${MIN_NPM} or later is needed. Run:\n  ` +
      `npx -y -p npm@${MIN_NPM} -c 'node scripts/npm-publish/trust.mjs ${process.argv.slice(2).join(" ")}'`;
    if (execute) throw new Error(message);
    console.log(message);
  }
  let registry = config.registry;
  if (execute) {
    registry = spawnSync(process.execPath, [npm.cli, "config", "get", "registry"], { encoding: "utf8" }).stdout.trim();
    const user = spawnSync(process.execPath, [npm.cli, "whoami"], { encoding: "utf8" });
    if (user.status !== 0) {
      throw new Error(`Not logged in to ${registry}. Log in as the npm owner, then run this again:\n  npx -y npm@${MIN_NPM} login`);
    }
    console.log(`Logged in to ${registry} as ${user.stdout.trim()}`);
  } else {
    console.log("Dry run: these commands would run. Add --execute to run them as the logged-in npm owner.");
  }

  const call = npmRunner(npm, execute);
  const report = { done: [], mismatched: [], failed: [] };
  let stopped;
  try {
    for (const [index, name] of names.entries()) {
      if (index > 0 && execute) await sleep(PAUSE_MS);
      console.log(`${name}:`);
      if (command === "lock") {
        const locked = call(["access", "set", "mfa=publish", name]);
        if (locked.ok) report.done.push(`${name}: 2FA required, tokens refused`);
        else report.failed.push(`${name}: npm access: ${locked.error}`);
        continue;
      }
      if (command === "create") {
        const existing = execute ? await readPackument(name, registry) : null;
        if (existing) {
          console.log(`  already on npm: ${Object.keys(existing.versions ?? {}).join(", ")}`);
        } else {
          const directory = mkdtempSync(join(tmpdir(), "npm-placeholder-"));
          writePlaceholder(directory, name);
          const published = call(["publish", directory, "--access", "public", "--ignore-scripts"]);
          rmSync(directory, { recursive: true, force: true });
          if (!published.ok) {
            report.failed.push(`${name}: placeholder publish: ${published.error}`);
            continue;
          }
        }
      }
      if (execute) configureOne(call, name, workflows.get(name), report);
      else call(trustArgs(name, workflows.get(name)));
    }
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    stopped = error.message;
  }
  if (!execute) return;

  const reached = report.done.length + report.mismatched.length + report.failed.length;
  console.log(`\n${command}: ${report.done.length} done, ${report.mismatched.length} mismatched, ` +
    `${report.failed.length} failed, ${names.length - reached} not reached`);
  for (const line of report.done) console.log(`  ok        ${line}`);
  for (const line of report.mismatched) console.log(`  MISMATCH  ${line}`);
  for (const line of report.failed) console.log(`  FAILED    ${line}`);
  if (stopped) console.log(`\nStopped: ${stopped}`);
  if (stopped || report.mismatched.length || report.failed.length) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
