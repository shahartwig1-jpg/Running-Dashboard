const test = require("node:test");
const assert = require("node:assert");
const { splitPlanLine, planRow, untypedSteps } = require("../push-plan");

test("splitPlanLine takes the Plan: line out of the Intervals description", () => {
  const r = splitPlanLine("Plan: 12 ק\"מ קל\n\nEasy\n- 12km 5:00-5:45/km Pace\n");
  assert.strictEqual(r.planText, "12 ק\"מ קל");
  assert.strictEqual(r.description, "Easy\n- 12km 5:00-5:45/km Pace\n");
});

test("splitPlanLine leaves a file without a Plan: line as it is (CRLF and BOM too)", () => {
  const text = "Warmup\r\n- 15m Z2 Pace\r\n";
  assert.deepStrictEqual(splitPlanLine(text), { planText: null, name: null, description: text });
  assert.strictEqual(splitPlanLine("﻿Plan: x\r\n- 1km Z2 Pace").planText, "x");
});

test("planRow keys the day like the dashboard: Saturday-before weekStart, weekday 0 = Sunday", () => {
  const wed = planRow("i1", "2026-12-16", "t");
  assert.strictEqual(wed.weekStart, "2026-12-12");
  assert.strictEqual(wed.weekday, 3);
  const sun = planRow("i1", "2026-12-13", "t");
  assert.deepStrictEqual([sun.weekStart, sun.weekday], ["2026-12-12", 0]);
  const sat = planRow("i1", "2026-12-19", "t");
  assert.deepStrictEqual([sat.weekStart, sat.weekday], ["2026-12-12", 6]);
});

test("untypedSteps: every step line needs an explicit Garmin step type (CLAUDE.md)", () => {
  const ok = "Warmup\n- 15m 5:00-5:45/km Pace intensity=warmup\n\n2x\n- 4m 4:12-4:18/km Pace intensity=active\n- 1m 5:30-7:00/km Pace intensity=recovery\n";
  assert.deepStrictEqual(untypedSteps(ok), []);
  assert.deepStrictEqual(untypedSteps("2x\n- 4m 4:12-4:18/km Pace\n- 1m intensity=recover\n"), ["- 4m 4:12-4:18/km Pace", "- 1m intensity=recover"]);
});

test("splitPlanLine: a Name: line names the event and is left out of the description", () => {
  const r = splitPlanLine("Plan: פארטלק\nName: פארטלק – MADREGOT\n\nWarmup\n- 2km intensity=warmup\n");
  assert.strictEqual(r.planText, "פארטלק");
  assert.strictEqual(r.name, "פארטלק – MADREGOT");
  assert.strictEqual(r.description, "Warmup\n- 2km intensity=warmup\n");
  assert.strictEqual(splitPlanLine("Warmup\n- 2km intensity=warmup\n").name, null);
});

test("metreLikeSteps: a 3-digit minute step is flagged as metres; minutes and km pass", () => {
  const { metreLikeSteps } = require("../push-plan.js");
  assert.deepEqual(metreLikeSteps("- Easy 200m intensity=recovery\n- 400m 3:10-3:15/km Pace intensity=active"), ["- Easy 200m intensity=recovery", "- 400m 3:10-3:15/km Pace intensity=active"]);
  assert.deepEqual(metreLikeSteps("- 30m intensity=warmup\n- Easy 0.2km intensity=recovery\n- 1m15s intensity=recovery"), []);
});
