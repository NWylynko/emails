/**
 * Runs the real script from ship.yml against real git repositories: a bare
 * origin with `main` and `live`, and a clone like the one checkout makes. Only
 * `gh` is replaced, by a program that answers with the last ship's record.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const SCRIPT = join(import.meta.dirname, "pickCommitToShip.sh");
const HOUR = 3_600_000;

function newRepository() {
  const folder = mkdtempSync(join(tmpdir(), "emails-ship-"));
  const clone = join(folder, "clone");
  const bin = join(folder, "bin");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd: clone,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();

  mkdirSync(clone);
  mkdirSync(bin);
  git("init", "-q", "-b", "main");
  git("init", "-q", "--bare", join(folder, "origin.git"));
  git("remote", "add", "origin", join(folder, "origin.git"));

  const commit = (subject: string, file = "README.md") => {
    mkdirSync(join(clone, file, ".."), { recursive: true });
    writeFileSync(join(clone, file), subject);
    git("add", "-A");
    git("commit", "-q", "-m", subject);
    git("push", "-q", "origin", "HEAD:refs/heads/main");
    return git("rev-parse", "HEAD");
  };
  const moveLive = (sha: string) => git("push", "-q", "--force", "origin", `${sha}:refs/heads/live`);

  const pick = (options: { sha: string; reason?: string; ref?: string; lastShip?: string }) => {
    git("fetch", "-q", "origin");
    writeFileSync(join(bin, "gh"), `#!/bin/sh\necho '${options.lastShip ?? ""}'\n`);
    chmodSync(join(bin, "gh"), 0o755);
    const output = join(folder, "output");
    const summary = join(folder, "summary");
    writeFileSync(output, "");
    writeFileSync(summary, "");
    const run = spawnSync("bash", [SCRIPT], {
      cwd: clone,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_REPOSITORY: "example/emails",
        GITHUB_REF: options.ref ?? "refs/heads/main",
        GITHUB_SHA: options.sha,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        SHIP_REASON: options.reason ?? "",
      },
    });
    return {
      status: run.status,
      ships: readFileSync(output, "utf8").trim(),
      summary: readFileSync(summary, "utf8"),
      stderr: run.stderr,
    };
  };

  return { git, commit, moveLive, pick };
}

const shipped = (kind: "planned" | "urgent", hoursAgo: number) =>
  `${kind} ${new Date(Date.now() - hoursAgo * HOUR).toISOString()}`;

test("a planned run ships what is new on main, once, and names its commits and migrations", () => {
  const { commit, moveLive, pick } = newRepository();
  moveLive(commit("already live"));
  commit("add a column", "src/database/migrations/0002_add_a_column.sql");
  const head = commit("use the column", "src/use.ts");

  const run = pick({ sha: head, lastShip: shipped("planned", 6) });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.ships, `commit=${head}`);
  assert.match(run.summary, /Planned run/);
  assert.match(run.summary, /^- \w+ add a column$/m);
  assert.match(run.summary, /^- \w+ use the column$/m);
  assert.match(run.summary, /0002_add_a_column\.sql/);
  assert.doesNotMatch(run.summary, /already live/);

  moveLive(head);
  const again = pick({ sha: head, lastShip: shipped("planned", 6) });
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.ships, "", "nothing new, so nothing ships");
  assert.match(again.summary, /Nothing to ship/);
});

test("a planned run soon after a planned ship waits; a reason skips the wait and is shown", () => {
  const { commit, moveLive, pick } = newRepository();
  moveLive(commit("already live"));
  const head = commit("a fix");

  const early = pick({ sha: head, lastShip: shipped("planned", 1) });
  assert.equal(early.status, 0, early.stderr);
  assert.equal(early.ships, "");
  assert.match(early.summary, /Nothing shipped/);

  const urgent = pick({ sha: head, lastShip: shipped("planned", 1), reason: "inbound mail is lost" });
  assert.equal(urgent.status, 0, urgent.stderr);
  assert.equal(urgent.ships, `commit=${head}`);
  assert.match(urgent.summary, /\*\*Urgent:\*\* inbound mail is lost/);

  const afterUrgent = pick({ sha: head, lastShip: shipped("urgent", 1) });
  assert.equal(afterUrgent.ships, `commit=${head}`, "an urgent ship doesn't move the planned times");
});

test("a run that waited behind a newer ship never moves live back", () => {
  const { commit, moveLive, pick } = newRepository();
  const older = commit("older");
  moveLive(commit("newer, shipped as urgent meanwhile"));

  const run = pick({ sha: older });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.ships, "");
  assert.match(run.summary, /Nothing to ship/);
});

test("anything unexpected ships nothing and turns the run red", () => {
  const { git, commit, moveLive, pick } = newRepository();
  const head = commit("first");
  const refused = (run: ReturnType<typeof pick>, why: RegExp) => {
    assert.notEqual(run.status, 0);
    assert.equal(run.ships, "");
    assert.match(run.summary, why);
  };

  refused(pick({ sha: head }), /no live branch/);

  moveLive(head);
  const next = commit("second");
  refused(pick({ sha: next, ref: "refs/heads/some-branch" }), /only from main/);
  refused(pick({ sha: next, reason: "   " }), /blank/);
  refused(pick({ sha: next, lastShip: "garbage" }), /last ship/);

  git("checkout", "-q", "--orphan", "elsewhere");
  git("commit", "-q", "-m", "not on main");
  moveLive(git("rev-parse", "HEAD"));
  refused(pick({ sha: next }), /not on main/);
});
