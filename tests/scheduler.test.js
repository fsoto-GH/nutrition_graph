import test from "node:test";
import assert from "node:assert/strict";
import loadHighs from "highs";
import {
  bottleSlotLimit,
  buildGreedySchedule,
  createDefaultTargets,
  diagnoseTargets,
  endShortfall,
  formatDuration,
  fuelEnd,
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

function bottle(volumeMl, carbs = 105, sodium = 1200, sips = 12) {
  return { volumeMl, carbs, sodium, sips };
}

function makeConfig(overrides = {}) {
  const durationMin = overrides.durationMin ?? 360;
  return {
    durationMin,
    slotMin: 10,
    offsetMin: 5,
    solidGapMin: 30,
    bottles: [bottle(710), bottle(621), bottle(621)],
    vestVolumeMl: 2000,
    vestSipMl: 30,
    concentrationCapPct: 12,
    rollingWindowMin: 60,
    targets: createDefaultTargets(durationMin),
    solids: [
      { id: "gel", label: "Gel", type: "solid", carbs: 45, sodium: 0, stock: 3, portion: 0.5, waterNeededMl: 375, minGapMin: 30 },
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

  assert.equal(restored.schemaVersion, 2);
  assert.equal(restored.solverVersion, "highs-js-1.16.0");
  assert.deepEqual(restored.events, result.events);
  config.solids[0].stock = 0;
  assert.equal(document.config.solids[0].stock, 3);
});

test("saved plans reject unsupported versions, malformed events, and infeasible results", () => {
  const config = makeConfig();
  const result = { status: "feasible", events: [], solveMs: 1 };
  const document = createPlanDocument(config, result);

  assert.throws(() => validatePlanDocument({ ...document, schemaVersion: 1 }), /Unsupported nutrition plan version/);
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
    bottles: [bottle(1000, 0, 0, 1)],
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
  assert.deepEqual(slotConstraint.terms.map(([name]) => name), ["item0_0", "item1_0"]);
});

test("positive-gap plans cannot stack portions when a slot is the only solid variable", async () => {
  const config = makeConfig({
    durationMin: 15,
    solidGapMin: 30,
    bottles: [bottle(710, 0, 0, 1)],
    targets: createDefaultTargets(15, { carbsGph: 360, sodiumMgph: 0, fluidMlph: 4000 }),
    solids: [
      { id: "gel", label: "Gel", type: "solid", carbs: 45, sodium: 0, stock: 3, portion: 1, waterNeededMl: 375, minGapMin: 30 },
    ],
  });
  const model = buildLinearModel(config);
  const slotConstraint = model.rows.find((row) => row.name === "solid_slot_0");
  const highs = await loadHighs();
  const result = optimizeSchedule(config, highs);

  assert.deepEqual(slotConstraint.terms, [["item0_0", 1]]);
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
      { id: "gel", label: "Gel", type: "solid", carbs: 45, sodium: 0, stock: 3, portion: 1, waterNeededMl: 375, minGapMin: 30 },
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
      { id: "chew", label: "Chew", type: "solid", carbs: 60, sodium: 0, stock: 1, portion: 1, waterNeededMl: 500, minGapMin: 30 },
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
  const inOunces = diagnoseTargets(config, { formatFluid: (ml) => `${(ml / 29.5735).toFixed(1)} fl oz` });
  assert.ok(inOunces.issues.some((issue) => issue.code === "fluid-capacity" && issue.message.includes("55.7 fl oz")));
});

test("unreachable sodium targets are reported with available inventory", () => {
  const config = makeConfig({
    targets: createDefaultTargets(360, { carbsGph: 70, sodiumMgph: 1000, fluidMlph: 658.7 }),
  });
  const diagnosis = diagnoseTargets(config);

  assert.ok(diagnosis.issues.some((issue) => issue.code === "sodium-capacity" && issue.message.includes("6,000 mg")));
});

test("a carb shortfall from sips that don't fit names the bottles cut short", () => {
  // 48 sips but only 38 slots: bottle 4 gets 2 of 12, so 50 of its 60 g are never drunk.
  const durationMin = 375;
  const config = makeConfig({
    durationMin,
    bottles: [bottle(710, 120, 1300), bottle(621, 120, 1300), bottle(621, 120, 1300), { label: "Mix", ...bottle(710, 60, 900) }],
    vestVolumeMl: 3000,
    targets: createDefaultTargets(durationMin, { carbsGph: 442 / 6.25, sodiumMgph: 0, fluidMlph: 0 }),
    solids: [{ id: "pf60", label: "PF60", type: "solid", carbs: 60, sodium: 0, stock: 1, portion: 1, waterNeededMl: 0, minGapMin: 0 }],
  });
  const { issues } = diagnoseTargets(config);
  assert.ok(issues.some((issue) => issue.code === "carb-capacity" && issue.message.includes("430 g available")));
  assert.ok(issues.some((issue) => issue.code === "make-up-hint"), "points to Made up at the stop");
  const slots = issues.find((issue) => issue.code === "bottle-slots");
  assert.equal(
    slots?.message,
    "Only 38 sips fit in 6 h 15 min at one sip every 10 min, but the bottles hold 48. Bottle 4 · Mix gets 2 of its 12 sips, so 50 g carbs, 750 mg sodium and 592 ml are never drunk. Give bottles fewer sips, shorten the sip cadence, or pack fewer bottles.",
  );
  assert.equal(bottleSlotLimit({ ...config, bottles: config.bottles.slice(0, 3) }), null, "all sips fit");
  assert.ok(!diagnoseTargets({ ...config, targets: createDefaultTargets(durationMin, { carbsGph: 60, sodiumMgph: 0, fluidMlph: 0 }) }).issues.length, "no note when targets are met");
});

test("fuelEnd reports when carbs and sodium run out and what stock is left", async () => {
  // 32 sips in a 379 min split's 38 slots: spread out, the drinks last to 6:10.
  const durationMin = 379;
  const config = makeConfig({
    durationMin,
    bottles: [{ label: "Orange Fanta", ...bottle(591, 74, 80, 5) }, bottle(709.76, 120, 1300, 9), bottle(621, 120, 1300, 9), bottle(621, 120, 1300, 9)],
    targets: createDefaultTargets(durationMin, { carbsGph: 70, sodiumMgph: 612, fluidMlph: 702 }),
    solids: [{ id: "dope", label: "Carb Dope", type: "solid", carbs: 45, sodium: 15, stock: 1, portion: 1, waterNeededMl: 375, minGapMin: 0 }],
  });
  const result = optimizeSchedule(config, await loadHighs());
  const end = fuelEnd(config, result.events);
  assert.equal(end.lastCarbMin, 370);
  assert.equal(end.lastSodiumMin, 370);
  // Every sip is drunk, one per slot, bottles in order.
  const sips = result.events.filter((event) => event.kind === "sip");
  assert.equal(sips.length, 32);
  assert.ok(sips.every((sip, k) => k === 0 || (sip.tMin > sips[k - 1].tMin && sip.bottleNumber >= sips[k - 1].bottleNumber)));
  assert.ok(sips.every((sip) => sip.tMin % 10 === 0 && sip.tMin < durationMin));
  // Vest water comes in whole reference sips, never a 2 ml dribble.
  const vest = result.events.filter((event) => event.kind === "water");
  assert.ok(vest.length > 0);
  assert.ok(vest.every((event) => event.fluid === config.vestSipMl && Number.isInteger(event.qty) && event.qty >= 1 && event.qty <= 16), JSON.stringify(vest));
  const eaten = result.events.filter((event) => event.itemId === "dope").reduce((sum, event) => sum + event.qty, 0);
  assert.deepEqual(end.unused, eaten ? [] : [{ label: "Carb Dope", count: 1 }]);
  // Every sip fits, so no bottle is left; the vest keeps what wasn't drunk.
  assert.deepEqual(end.bottlesLeft, []);
  const vestDrunk = result.events.filter((event) => event.kind === "water").reduce((sum, event) => sum + event.fluid * event.qty, 0);
  assert.equal(end.vestLeftMl, config.vestVolumeMl - vestDrunk);
  // Nothing drunk: every bottle and all the vest water are left.
  assert.deepEqual(fuelEnd({ ...config, solids: [] }, []), {
    lastCarbMin: null,
    lastSodiumMin: null,
    unused: [],
    bottlesLeft: config.bottles.map((bottle, index) => ({ label: index === 0 ? "Bottle 1 · Orange Fanta" : `Bottle ${index + 1}`, sipsLeft: bottle.sips, sips: bottle.sips, ml: bottle.volumeMl })),
    vestLeftMl: config.vestVolumeMl,
  });
  assert.equal(formatDuration(69), "1 h 9 min");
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

test("each bottle spreads its own mix over its own sips, in list order", () => {
  const config = makeConfig({
    durationMin: 120,
    bottles: [bottle(500, 60, 600, 4), bottle(300, 30, 300, 10)],
  });
  const sips = getBottleEvents(config);

  // 12 sip slots: four from the first bottle, then the second until the split ends.
  assert.equal(sips.length, 12);
  assert.deepEqual(sips.slice(3, 5).map((sip) => [sip.tMin, sip.bottleNumber, sip.label]), [[30, 1, "Bottle 1"], [40, 2, "Bottle 2"]]);
  assert.deepEqual([sips[0].carbs, sips[0].sodium, sips[0].fluid], [15, 150, 125]);
  assert.deepEqual([sips[4].carbs, sips[4].sodium, sips[4].fluid], [3, 30, 30]);
  assert.equal(diagnoseTargets(config).capacity.bottleCarbs, 60 + 8 * 3);

  const reordered = getBottleEvents({ ...config, bottles: [...config.bottles].reverse() });
  assert.deepEqual([reordered[0].carbs, reordered[0].fluid], [3, 30]);
  assert.equal(reordered.filter((sip) => sip.bottleNumber === 1).length, 10);
});

test("bottle validation names the bottle at fault", () => {
  const errors = validateConfig(makeConfig({ bottles: [bottle(710), bottle(621, 105, 1200, 0), bottle(0, -1)] }));
  assert.ok(errors.includes("Bottle 2: sips must be a positive whole number."), errors.join(" | "));
  assert.ok(errors.includes("Bottle 3: enter a positive volume."), errors.join(" | "));
  assert.ok(errors.includes("Bottle 3: nutrients must be non-negative numbers."), errors.join(" | "));
  assert.deepEqual(validateConfig(makeConfig({ bottles: [] })), [], "a vest-only setup is valid");
});

test("greedy preview uses the first packed solid that needs water", () => {
  const config = makeConfig({
    solids: [
      { id: "gel", label: "Gel", type: "solid", carbs: 45, sodium: 0, stock: 0, portion: 1, waterNeededMl: 375, minGapMin: 30 },
      { id: "chew", label: "Chew", type: "solid", carbs: 60, sodium: 0, stock: 2, portion: 0.5, waterNeededMl: 500, minGapMin: 30 },
    ],
  });
  const solids = buildGreedySchedule(config).events.filter((event) => event.kind === "solid");
  assert.ok(solids.length > 0);
  assert.ok(solids.every((event) => event.itemId === "chew"));
});

test("look-alike gels with different sodium are scheduled as separate items", async () => {
  const config = makeConfig({
    targets: createDefaultTargets(360, { carbsGph: 70, sodiumMgph: 700, fluidMlph: 658.7 }),
    solids: [
      { id: "gel-1", label: "Gel", type: "solid", carbs: 45, sodium: 0, stock: 2, portion: 1, waterNeededMl: 375, minGapMin: 30 },
      { id: "gel-2", label: "Salted gel", type: "solid", carbs: 45, sodium: 200, stock: 3, portion: 1, waterNeededMl: 375, minGapMin: 30 },
    ],
  });
  const result = optimizeSchedule(config, await loadHighs());
  assert.equal(result.status, "feasible", result.reason);
  const solids = result.events.filter((event) => event.kind === "solid");
  assert.ok(solids.length > 0);
  for (const event of solids) {
    const item = config.solids.find((solid) => solid.id === event.itemId);
    assert.ok(item, `unknown item ${event.itemId}`);
    assert.equal(event.sodium, item.sodium * item.portion);
  }
  assert.ok(solids.some((event) => event.itemId === "gel-2"), "the salted gel helps with the sodium target");
});

test("named bottles show their name in sip events; unnamed ones stay numbered", () => {
  const config = makeConfig({ bottles: [bottle(621), { ...bottle(591, 65, 70), label: "Sprite" }] });
  const events = getBottleEvents(config);
  assert.equal(events[0].label, "Bottle 1");
  assert.equal(events[12].label, "Bottle 2 · Sprite");
  assert.equal(events[12].bottleNumber, 2);
  assert.match(validateConfig({ ...config, bottles: [{ ...bottle(621), label: 5 }] }).join(" "), /name must be text/);
});

test("an amount made up at the stop lets a split end that much short", () => {
  const durationMin = 120;
  const config = makeConfig({
    durationMin,
    bottles: [bottle(710, 50, 400)],
    vestVolumeMl: 1000,
    targets: createDefaultTargets(durationMin, { carbsGph: 40, sodiumMgph: 300, fluidMlph: 500 }),
    solids: [],
  });
  // 80 g carbs and 600 mg sodium needed; the bottle carries 50 g and 400 mg.
  const codes = (c) => diagnoseTargets(c).issues.map((issue) => issue.code);
  assert.deepEqual(codes(config), ["carb-capacity", "sodium-capacity", "make-up-hint"]);
  const covered = { ...config, makeUpAtStop: { carbs: 30, sodium: 200, fluidMl: 0 } };
  assert.deepEqual(codes(covered), []);
  const tooLittle = { ...config, makeUpAtStop: { carbs: 10, sodium: 200, fluidMl: 0 } };
  const message = diagnoseTargets(tooLittle).issues.find((issue) => issue.code === "carb-capacity").message;
  assert.equal(message, "Carbohydrate target is unreachable: need 80 g, with 50 g available, plus 10 g made up at the stop.");
  assert.ok(!codes(tooLittle).includes("make-up-hint"), "no hint once an amount is set");
  assert.deepEqual(validateConfig(covered), []);
  assert.deepEqual(validateConfig({ ...config, makeUpAtStop: { carbs: -1, sodium: 0, fluidMl: 0 } }), ["Amounts made up at the stop must be zero or more."]);

  const events = [{ tMin: 0, itemId: "bottle", label: "Bottle 1", kind: "sip", qty: 12, carbs: 50 / 12, sodium: 400 / 12, fluid: 710 / 12, bottleNumber: 1 }];
  const short = endShortfall(config, events);
  assert.equal(Math.round(short.carbs), 30);
  assert.equal(Math.round(short.sodium), 200);
  assert.equal(short.fluid, 290);
  assert.deepEqual(endShortfall(config, [...events, { ...events[0], qty: 1, carbs: 28, sodium: 160, fluid: 290 }]), { carbs: 0, sodium: 0, fluid: 0 }, "a gap within rounding is no shortfall");
});
