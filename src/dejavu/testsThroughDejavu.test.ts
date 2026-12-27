/**
 * Only a pull request and a workspace may leave out tests that Déjà vu knows
 * have passed on the same commit. main and ships run every test, whatever was
 * recorded. The first tests run the real script with stand-ins for the programs
 * it starts, which write down each command and the logins it was given. The
 * others hold the workflows to it.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const REPOSITORY = join(import.meta.dirname, "../..");
const SCRIPT = join(import.meta.dirname, "testsThroughDejavu.sh");
const LOGINS = ["DEJAVU_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"];
const read = (file: string) => readFileSync(join(REPOSITORY, file), "utf8");
const SUITE = "node --no-warnings --test src/**/*.test.ts";

const CHECK = "dejavu check --suites tests";
const RUN = `dejavu run --suite tests -- ${SUITE}`;
const PREPARE = [
  "corepack pnpm install --frozen-lockfile",
  "corepack pnpm db:migrate",
  "corepack pnpm db:seed",
];

function runScript(options: { event?: string; answer?: string; runStatus?: number }) {
  const folder = mkdtempSync(join(tmpdir(), "emails-dejavu-"));
  const log = join(folder, "log");
  const standIn = (file: string, name: string, end = "") => {
    const seen = LOGINS.map((login) => `\${${login}:+ ${login}}`).join("");
    mkdirSync(join(folder, file, ".."), { recursive: true });
    writeFileSync(
      join(folder, file),
      `#!/bin/sh\necho "${name} $*|${seen}|\${MIGRATIONS_DATABASE_URL:-}" >> "${log}"\n${end}\n`,
    );
    chmodSync(join(folder, file), 0o755);
  };
  standIn("bin/corepack", "corepack");
  standIn("bin/docker", "docker", `case "$*" in *" port "*) echo 0.0.0.0:54321 ;; esac`);
  standIn("scripts/dejavu", "dejavu", `[ "$1" = check ] || exit ${options.runStatus ?? 0}\n${options.answer ?? "echo run"}`);

  const run = spawnSync("bash", [SCRIPT], {
    cwd: folder,
    encoding: "utf8",
    env: {
      NODE_ENV: "test",
      PATH: `${join(folder, "bin")}:${process.env.PATH}`,
      MIGRATIONS_DATABASE_URL: "postgresql://given.invalid/given",
      ...Object.fromEntries(LOGINS.map((login) => [login, "stand-in"])),
      ...(options.event && { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: options.event }),
    } as unknown as NodeJS.ProcessEnv,
  });
  const lines = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  const started = lines.map((line) => {
    const [command = "", logins = "", database = ""] = line.split("|");
    return { command, logins: logins.trim().split(" ").filter(Boolean), database };
  });
  return { status: run.status, output: run.stdout + run.stderr, started, commands: started.map(({ command }) => command) };
}

test("a pull request asks first, then prepares a database and runs what is left, and only Déjà vu gets a login", () => {
  const { status, output, started, commands } = runScript({ event: "pull_request" });
  assert.equal(status, 0, output);
  assert.deepEqual(commands, [CHECK, ...PREPARE, RUN]);
  for (const { command, logins, database } of started) {
    assert.deepEqual(logins, command.startsWith("dejavu ") ? LOGINS : [], command);
    assert.equal(database, "postgresql://given.invalid/given", command);
  }
  assert.equal(runScript({ event: "pull_request", runStatus: 7 }).status, 7, "a failing test fails the job");
});

test("a recorded failure stops a pull request before it installs anything", () => {
  const { status, commands } = runScript({ event: "pull_request", answer: "echo failed; exit 1" });
  assert.equal(status, 1);
  assert.deepEqual(commands, [CHECK]);
});

test("nothing is installed when every test passed on this commit, and any unclear answer runs the tests", () => {
  const passed = runScript({ event: "pull_request", answer: "echo passed" });
  assert.deepEqual([passed.status, passed.commands], [0, [CHECK]], passed.output);
  for (const answer of ["exit 0", "echo passed; echo run", "echo garbage"]) {
    assert.ok(runScript({ event: "pull_request", answer }).commands.includes(RUN), answer);
  }
});

test("a workspace tests against a database of its own, never the one it was given, and removes it", () => {
  for (const runStatus of [0, 1]) {
    const { status, output, started, commands } = runScript({ runStatus });
    assert.equal(status, runStatus, output);
    assert.deepEqual(commands.filter((command) => !command.startsWith("docker ")), [CHECK, ...PREPARE, RUN]);
    for (const { command, database } of started) {
      if (command.includes("db:") || command === RUN) assert.match(database, /@[^/]*:54321\//, command);
    }
    assert.match(commands.at(-1)!, /^docker compose .* down/);
  }
});

test("on main, in a ship or on any other event the script refuses, whatever was recorded", () => {
  for (const event of ["push", "workflow_dispatch", "schedule", "merge_group", "pull_request_target"]) {
    const { status, output, commands } = runScript({ event, answer: "echo passed" });
    assert.notEqual(status, 0, event);
    assert.match(output, /only for pull requests/, event);
    assert.deepEqual(commands, [], event);
  }
});

test("main and ships run the plain test command, without Déjà vu or a login for it", () => {
  const full = read(".github/workflows/tests.yml");
  assert.match(full, /^on:\n  push:\n    branches: \[main\]\n(?:  #.*\n)*  workflow_call:\n\n/m);
  assert.match(full, /^      - run: corepack pnpm ci:test$/m);
  assert.doesNotMatch(full, /dejavu|\bif:|continue-on-error/i);
  const { scripts } = JSON.parse(read("package.json"));
  assert.equal(scripts["ci:test"], `node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test "src/**/*.test.ts"`);

  // A ship calls these two, and moves live only after both.
  const ship = read(".github/workflows/ship.yml");
  assert.deepEqual([...ship.matchAll(/^    uses: (.*)$/gm)].map(([, file]) => file), [
    "./.github/workflows/tests.yml",
    "./.github/workflows/typecheck.yml",
  ]);
  assert.match(ship, /^  move-live:\n    needs: \[pick, ship-tests, ship-typecheck\]\n/m);
});

test("only the pull request's tests and the deleted-branch report get a login, so a ship can call the rest", () => {
  const folder = join(REPOSITORY, ".github/workflows");
  const withLogin = readdirSync(folder).filter((file) => {
    const workflow = read(`.github/workflows/${file}`);
    assert.doesNotMatch(workflow, /^\s*pull_request_target:|write-all|secrets\./m, file);
    return /id-token/.test(workflow);
  });
  assert.deepEqual(withLogin.sort(), ["deleted-branches.yml", "pull-request-tests.yml"]);
});

test("only the real checks have the name of a required check, because GitHub counts a skipped job as passed", () => {
  const folder = join(REPOSITORY, ".github/workflows");
  const found = readdirSync(folder).flatMap((file) => {
    const [, jobs = ""] = read(`.github/workflows/${file}`).split(/^jobs:\n/m);
    const idsAndNames = [...jobs.matchAll(/^  (["']?)([\w-]+)\1:|^    name: *(["']?)(.*?)\3 *(?:#.*)?$/gm)];
    assert.ok(idsAndNames.length > 0, `${file} has jobs`);
    const required = idsAndNames.map(([, , id, , name]) => id ?? name!).filter((name) => ["tests", "typecheck", "gitleaks"].includes(name));
    return [...new Set(required)].map((name) => `${file}: ${name}`);
  });
  assert.deepEqual(found.sort(), [
    "pull-request-tests.yml: tests",
    "secret-scan.yml: gitleaks",
    "tests.yml: tests",
    "typecheck.yml: typecheck",
  ]);
});

test("a pull request runs the same tests as main, on the same database, and always reports `tests`", () => {
  const pullRequest = read(".github/workflows/pull-request-tests.yml");
  const services = (workflow: string) => /^    services:\n(?:      .*\n)+/m.exec(workflow)?.[0];
  assert.ok(services(pullRequest));
  assert.equal(services(pullRequest), services(read(".github/workflows/tests.yml")));
  // A skipped required job counts as passed, so the job has no condition and waits for no other.
  assert.match(pullRequest, /^    name: tests$/m);
  assert.doesNotMatch(pullRequest, /^    (?:if|needs):|continue-on-error|paths/m);

  const { suites } = JSON.parse(read("dejavu.json"));
  assert.equal(suites.tests.command.join(" "), SUITE);
  assert.equal(suites.tests.language, `node@${read(".nvmrc").trim().replace("v", "")}`);
});
