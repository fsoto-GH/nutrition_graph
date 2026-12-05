import test from "node:test";
import assert from "node:assert/strict";
import loadHighs from "highs";
import {
  buildGreedySchedule,
  createDefaultTargets,
  diagnoseTargets,
  getBottleEvents,
  rebaseConfig,
  rebaseTargets,
  summarizeSchedule,
  validateConfig,
  WATER_WINDOW_MIN,
  waterNeededForCarbs,
  waterWindowCapacityMl,
} from "../src/scheduler.js";
import { buildLinearModel, optimizeSchedule } from "../src/optimizer.js";
import { createPlanDocument, isPlanStale, validatePlanDocument } from "../src/document.js";

function makeConfig(overrides = {}) {
  const durationMin = overrides.durationMin ?? 360;
  return {
    durationMin,
    slotMin: 10,
    offsetMin: 5,
    solidGapMin: 30,
    bottles: [{ volumeMl: 710 }, { volumeMl: 621 }, { volumeMl: 621 }],
    carbsPerBottle: 105,
    sodiumPerBottle: 1200,
    sipsPerBottle: 12,
    vestVolumeMl: 2000,
    vestSipMl: 30,
    concentrationCapPct: 12,
    rollingWindowMin: 60,
    targets: createDefaultTargets(durationMin),
    solids: [
      { id: "gel", label: "Gel", type: "solid", carbs: 45, sodium: 0, stock: 3, portion: 0.5, waterNeededMl: 375, minGapMin: 30, greedy: true },
      { id: "chew", label: "Chew", type: "solid", carbs: 60, sodium: 0, stock: 1, portion: 0.5, waterNeededMl: 500, minGapMin: 30 },
      { id: "salt", label: "Salt tab", type: "salt", carbs: 0, sodium: 250, stock: 0, portion: 1, waterNeededMl: 0, minGapMin: 0 },
    ],
    ...overrides,
  };
}

test("optimized plans round-trip as versioned documents without sharing mutable state", async () => {
  const config = makeConfig();
  const result = optimizeSchedule(config, await loadHighs());
  const document = createPlanDocument(config, result);
  const restored = validatePlanDocument(JSON.parse(JSON.stringify(document)));

  assert.equal(restored.schemaVersion, 1);
  assert.equal(restored.solverVersion, "highs-js-1.16.0");
  assert.deepEqual(restored.events, result.events);
  config.solids[0].stock = 0;
  assert.equal(document.config.solids[0].stock, 3);
});

test("saved plans reject unsupported versions, malformed events, and infeasible results", () => {
  const config = makeConfig();
  const result = { status: "feasible", events: [], solveMs: 1 };
  const document = createPlanDocument(config, result);

  assert.throws(() => validatePlanDocument({ ...document, schemaVersion: 2 }), /version/);
  assert.throws(() => validatePlanDocument({
    ...document,
    events: [{ kind: "solid", tMin: -1 }],
  }), /invalid event/);
  assert.throws(() => createPlanDocument(config, { status: "infeasible" }), /feasible/);
  document.config.targets[0].endMin = 30;
  assert.throws(() => validatePlanDocument(document), /contiguous/);
});

test("validation refers to splits in duration and coverage errors", () => {
  const config = makeConfig();
  assert.ok(validateConfig({ ...config, durationMin: 0 }).includes("Enter a split duration greater than zero."));
  const partialConfig = { ...config, targets: config.targets.slice(0, -1) };
  assert.throws(
    () => createPlanDocument(partialConfig, { status: "feasible", events: [], solveMs: 1 }),
    /Nutrition targets must cover the entire split\./,
  );
});

test("solid water guidance scales with the entered carbohydrate amount", () => {
  assert.equal(waterNeededForCarbs(30), 250);
  assert.equal(waterNeededForCarbs(45), 375);
  assert.equal(waterNeededForCarbs(60), 500);
});

test("rolling concentration is rechecked when older events leave the window", () => {
  const config = makeConfig({
    durationMin: 120,
    bottles: [{ volumeMl: 1000 }],
    carbsPerBottle: 0,
    sodiumPerBottle: 0,
    sipsPerBottle: 1,
  });
  const model = buildLinearModel(config);
  const expirationCheck = model.rows.find((row) => row.time === 60);
  const schedule = summarizeSchedule(config, [
    { tMin: 0, itemId: "vest", kind: "water", qty: 1000, carbs: 0, sodium: 0, fluid: 1 },
    { tMin: 10, itemId: "gel", kind: "solid", qty: 1, carbs: 100, sodium: 0, fluid: 0 },
  ]);

  assert.ok(model.evaluationTimes.includes(60));
  assert.ok(Math.abs(expirationCheck.rhs) < 1e-9);
  assert.equal(schedule.maxConcentrationPct, 100);
});

test("zero-gap plans still limit each slot to one solid cue", () => {
  const config = makeConfig({
    solidGapMin: 0,
    solids: [
      { id: "gel", label: "Gel", type: "solid", carbs: 45, sodium: 0, stock: 3, portion: 0.5, waterNeededMl: 375, minGapMin: 0 },
      { id: "chew", label: "Chew", type: "solid", carbs: 60, sodium: 0, stock: 1, portion: 0.5, waterNeededMl: 500, minGapMin: 0 },
    ],
  });
  const model = buildLinearModel(config);
  const slotConstraint = model.rows.find((row) => row.name === "solid_slot_0");

  assert.equal(slotConstraint.relation, "<=");
  assert.equal(slotConstraint.rhs, 1);
  assert.deepEqual(slotConstraint.terms.map(([name]) => name), ["gel_0", "chew_0"]);
});

test("positive-gap plans cannot stack portions when a slot is the only solid variable", async () => {
  const config = makeConfig({
    durationMin: 15,
    solidGapMin: 30,
    bottles: [{ volumeMl: 710 }],
    carbsPerBottle: 0,
    sodiumPerBottle: 0,
    sipsPerBottle: 1,
    targets: createDefaultTargets(15, { carbsGph: 360, sodiumMgph: 0, fluidMlph: 4000 }),
    solids: [
      { id: "gel", label: "Gel", type: "solid", carbs: 45, sodium: 0, stock: 3, portion: 1, waterNeededMl: 375, minGapMin: 30 },
    ],
  });
  const model = buildLinearModel(config);
  const slotConstraint = model.rows.find((row) => row.name === "solid_slot_0");
  const highs = await loadHighs();
  const result = optimizeSchedule(config, highs);

  assert.deepEqual(slotConstraint.terms, [["gel_0", 1]]);
  assert.equal(result.status, "feasible", result.reason);
  assert.equal(result.events.filter((event) => event.itemId === "gel").reduce((sum, event) => sum + event.qty, 0), 1);
});

test("T1 greedy preview and MILP match the reference schedule", async () => {
  const config = makeConfig();
  const greedy = buildGreedySchedule(config);
  const solidTimes = greedy.events.filter((event) => event.kind === "solid").map((event) => event.tMin);
  const summary = summarizeSchedule(config, greedy.events);

  assert.deepEqual(solidTimes, [35, 115, 195, 265, 345]);
  assert.equal(summary.carbs, 427.5);
  assert.equal(summary.carbsGph, 71.25);
  assert.equal(getBottleEvents(config).reduce((sum, event) => sum + event.sodium, 0), 3600);

  const highs = await loadHighs();
  const optimized = optimizeSchedule(config, highs);
  assert.equal(optimized.status, "feasible", optimized.reason);
  assert.ok(optimized.solveMs < 1000, `T1 took ${optimized.solveMs.toFixed(0)} ms`);
  assert.ok(summarizeSchedule(config, optimized.events).maxConcentrationPct <= config.concentrationCapPct + 0.2);
  const maxDeviation = Array.from({ length: 37 }, (_, slot) => slot * 10).reduce((maximum, time) => {
    const actual = optimized.events
      .filter((event) => event.tMin <= time)
      .reduce((sum, event) => sum + event.carbs * event.qty, 0);
    return Math.max(maximum, Math.abs(actual - (70 * time / 60)));
  }, 0);
  assert.ok(maxDeviation <= 20, `Maximum carb deviation was ${maxDeviation.toFixed(1)} g; solids: ${JSON.stringify(optimized.events.filter((event) => event.kind === "solid"))}`);
});

test("T2 whole gels stay indivisible and optimizer chooses two or three", async () => {
  const config = makeConfig({
    solids: [
      { id: "gel", label: "Gel", type: "solid", carbs: 45, sodium: 0, stock: 3, portion: 1, waterNeededMl: 375, minGapMin: 30, greedy: true },
      { id: "chew", label: "Chew", type: "solid", carbs: 60, sodium: 0, stock: 0, portion: 1, waterNeededMl: 500, minGapMin: 30 },
      { id: "salt", label: "Salt tab", type: "salt", carbs: 0, sodium: 250, stock: 0, portion: 1, waterNeededMl: 0, minGapMin: 0 },
    ],
  });
  const highs = await loadHighs();
  const result = optimizeSchedule(config, highs);
  const gelCount = result.events.filter((event) => event.itemId === "gel").reduce((sum, event) => sum + event.qty, 0);

  assert.equal(result.status, "feasible");
  assert.ok(gelCount === 2 || gelCount === 3, `Expected two or three whole gels, got ${gelCount}`);
  assert.ok(result.solveMs < 1000, `T2 took ${result.solveMs.toFixed(0)} ms`);
});

test("T3 chew placement receives enough vest water within its coupling window", async () => {
  const targets = createDefaultTargets(360, { carbsGph: 56, sodiumMgph: 600, fluidMlph: 658.7 });
  targets[0].carbsGph = 95;
  const config = makeConfig({
    targets,
    solids: [
      { id: "gel", label: "Gel", type: "solid", carbs: 45, sodium: 0, stock: 0, portion: 0.5, waterNeededMl: 375, minGapMin: 30 },
      { id: "chew", label: "Chew", type: "solid", carbs: 60, sodium: 0, stock: 1, portion: 1, waterNeededMl: 500, minGapMin: 30, greedy: true },
      { id: "salt", label: "Salt tab", type: "salt", carbs: 0, sodium: 250, stock: 0, portion: 1, waterNeededMl: 0, minGapMin: 0 },
    ],
  });
  const highs = await loadHighs();
  const result = optimizeSchedule(config, highs);
  assert.equal(result.status, "feasible", result.reason);
  const chew = result.events.find((event) => event.itemId === "chew");

  assert.ok(chew);
  const coupledWater = result.events
    .filter((event) => event.itemId === "vest" && event.tMin >= chew.tMin && event.tMin <= chew.tMin + 20)
    .reduce((sum, event) => sum + event.fluid * event.qty, 0);
  assert.ok(coupledWater >= 499.9, `Scheduled ${coupledWater.toFixed(1)} ml around the chew.`);
  assert.ok(chew.tMin <= 90, JSON.stringify({ chew, solids: result.events.filter((event) => event.kind === "solid"), solveMs: result.solveMs, objective: result.objective }));
  assert.ok(result.solveMs < 1000, `T3 took ${result.solveMs.toFixed(0)} ms`);
});

test("T4 reports the fluid target shortfall before solving", () => {
  const durationMin = 420;
  const config = makeConfig({
    durationMin,
    targets: createDefaultTargets(durationMin, { carbsGph: 70, sodiumMgph: 600, fluidMlph: 800 }),
  });
  const diagnosis = diagnoseTargets(config);

  assert.ok(diagnosis.issues.some((issue) => issue.code === "fluid-capacity" && issue.message.includes("1,648 ml")));
});

test("unreachable sodium targets are reported with available inventory", () => {
  const config = makeConfig({
    targets: createDefaultTargets(360, { carbsGph: 70, sodiumMgph: 1000, fluidMlph: 658.7 }),
  });
  const diagnosis = diagnoseTargets(config);

  assert.ok(diagnosis.issues.some((issue) => issue.code === "sodium-capacity" && issue.message.includes("6,000 mg")));
});

test("T5 reports when the concentration cap exceeds available fluid", async () => {
  const config = makeConfig({ vestVolumeMl: 0 });
  const result = optimizeSchedule(config, null);

  assert.equal(result.status, "infeasible");
  assert.ok(result.issues.some((issue) => issue.code === "concentration-capacity"));
});

test("rebasing targets keeps each hour's rates when the split gets longer or shorter", () => {
  const targets = [
    { startMin: 0, endMin: 60, carbsGph: 60, sodiumMgph: 500, fluidMlph: 500 },
    { startMin: 60, endMin: 120, carbsGph: 80, sodiumMgph: 700, fluidMlph: 600 },
    { startMin: 120, endMin: 150, carbsGph: 90, sodiumMgph: 800, fluidMlph: 700 },
  ];
  const longer = rebaseTargets(targets, 200);
  assert.deepEqual(longer.map((t) => [t.startMin, t.endMin, t.carbsGph]), [[0, 60, 60], [60, 120, 80], [120, 180, 90], [180, 200, 90]]);
  const shorter = rebaseTargets(targets, 90);
  assert.deepEqual(shorter.map((t) => [t.startMin, t.endMin, t.carbsGph, t.sodiumMgph]), [[0, 60, 60, 500], [60, 90, 80, 700]]);
  assert.deepEqual(rebaseTargets([], 30), [{ startMin: 0, endMin: 30, carbsGph: 70, sodiumMgph: 600, fluidMlph: 658.7 }]);
  assert.throws(() => rebaseTargets(targets, 0), /between 1 minute and 24 hours/);
  assert.throws(() => rebaseTargets(targets, 1441), /between 1 minute and 24 hours/);
});

test("rebased configs stay valid, keep inventory, and do not mutate the original", () => {
  const config = makeConfig();
  const rebased = rebaseConfig(config, 370);
  assert.equal(rebased.durationMin, 370);
  assert.deepEqual(rebased.targets, makeConfig({ durationMin: 370 }).targets);
  assert.deepEqual(rebased.solids, config.solids);
  assert.equal(config.durationMin, 360);
  assert.equal(config.targets.at(-1).endMin, 360);
  assert.deepEqual(validateConfig(rebased), []);
  assert.equal(buildGreedySchedule(rebased).status, "feasible");
});

test("saved plans report stale when the split duration changes", async () => {
  const config = makeConfig();
  const document = createPlanDocument(config, optimizeSchedule(config, await loadHighs()));
  assert.equal(isPlanStale(document, 360), false);
  assert.equal(isPlanStale(document, 380), true);
  assert.throws(() => isPlanStale({ schemaVersion: 99 }, 360), /Unsupported/);
});

test("greedy skips solids whose water window would run past the end of the split", () => {
  const config = makeConfig({ durationMin: 380 });
  const result = buildGreedySchedule(config);
  assert.equal(result.status, "feasible", result.reason);
  for (const solid of result.events.filter((event) => event.kind === "solid")) {
    const water = result.events
      .filter((event) => event.kind === "water" && event.tMin >= solid.tMin && event.tMin <= solid.tMin + WATER_WINDOW_MIN)
      .reduce((sum, event) => sum + event.fluid * event.qty, 0);
    assert.ok(water >= 187.5, `solid at ${solid.tMin} min has only ${water} ml of water`);
  }
  // Window capacity: a solid at 375 min has one sip slot left (370 is before it).
  assert.equal(waterWindowCapacityMl(config, 375), 0);
  assert.equal(waterWindowCapacityMl(config, 365), 1 * 30 * 16);
});

test("greedy never strands a solid without water, whatever the split duration", () => {
  for (let durationMin = 30; durationMin <= 720; durationMin += 5) {
    const result = buildGreedySchedule(makeConfig({ durationMin }));
    assert.doesNotMatch(result.reason ?? "", /cannot fit within/, `duration ${durationMin} min`);
  }
});
