import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tempWorkspace } from "./temp.ts";

const script = resolve(import.meta.dirname, "owner-codex-task-live.mjs");
const run = (args) =>
  spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 120000,
  });

test("owner single-attempt script refuses vendor mode without every pin, before any output", (t) => {
  const temp = tempWorkspace();
  t.after(() => temp.dispose());
  const output = join(temp.directory, "attempt");
  for (const args of [
    ["--allow-once-vendor", "--output", output],
    ["--fixture", "--allow-once-vendor", "--output", output],
    ["--output", output],
    ["--allow-once-vendor", "--fixture-host", "turn-fail", "--output", output],
  ]) {
    const result = run(args);
    assert.notEqual(result.status, 0);
    assert.equal(existsSync(output), false);
  }
});

test("owner single-attempt rehearsal records a failed native turn without retry", (t) => {
  const temp = tempWorkspace();
  t.after(() => temp.dispose());
  const output = join(temp.directory, "attempt");
  const result = run([
    "--fixture",
    "--fixture-host",
    "turn-fail",
    "--output",
    output,
  ]);
  assert.equal(result.status, 1);
  const report = JSON.parse(readFileSync(join(output, "report.json"), "utf8"));
  assert.equal(report.status, "FAILED");
  assert.deepEqual(
    report.checks.filter((c) => !c.passed).map((c) => c.name),
    ["turn"],
  );
  assert.equal(report.facts.launches, 1);
  assert.equal(report.facts.receipt.turn_state, "failed");
  assert.equal(report.facts.second_turn_status, 404);
  assert.equal(report.facts.restart_status, 409);
  assert.equal(existsSync(join(output, "turn-attempt.json")), true);
  assert.ok(!JSON.stringify(report).includes(": draft"));
});
