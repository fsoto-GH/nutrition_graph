export function createDefaultTargets(durationMin, rates = DEFAULT_TARGET_RATES) {
  const segments = [];
  for (let startMin = 0; startMin < durationMin; startMin += 60) {
    segments.push({
      startMin,
      endMin: Math.min(startMin + 60, durationMin),
      ...rates,
    });
  }
  return segments;
}

export const DEFAULT_TARGET_RATES = Object.freeze({ carbsGph: 70, sodiumMgph: 600, fluidMlph: 658.7 });
export const MAX_DURATION_MIN = 1440;
const DURATION_EPSILON_MIN = 1e-6;

/**
 * Re-cut hourly target segments for a new split duration, keeping the rates.
 * Each new hour takes the rates of the old segment that contained its start
 * minute; hours past the old end repeat the last segment's rates. Rates are
 * the source of truth, so a pace change never invalidates them.
 */
export function rebaseTargets(targets, durationMin) {
  if (!Number.isFinite(durationMin) || durationMin < 1 || durationMin > MAX_DURATION_MIN) {
    throw new Error("Duration must be between 1 minute and 24 hours.");
  }
  const old = Array.isArray(targets) ? targets : [];
  return createDefaultTargets(durationMin).map((segment) => {
    const source = old.find((target) => segment.startMin >= target.startMin && segment.startMin < target.endMin)
      || old[old.length - 1]
      || DEFAULT_TARGET_RATES;
    return {
      ...segment,
      carbsGph: source.carbsGph,
      sodiumMgph: source.sodiumMgph,
      fluidMlph: source.fluidMlph,
    };
  });
}

/** A copy of `config` fitted to a new split duration. Inventory and settings are unchanged. */
export function rebaseConfig(config, durationMin) {
  return { ...config, durationMin, targets: rebaseTargets(config.targets, durationMin) };
}

/** True when a saved schedule was solved for a different split duration. */
export function durationsDiffer(savedDurationMin, durationMin) {
  return Math.abs(savedDurationMin - durationMin) > DURATION_EPSILON_MIN;
}

export function targetCumulative(segments, minute, nutrient) {
  const rateKey = { carbs: "carbsGph", sodium: "sodiumMgph", fluid: "fluidMlph" }[nutrient];
  return segments.reduce((total, segment) => {
    const elapsed = Math.max(0, Math.min(minute, segment.endMin) - segment.startMin);
    return total + (elapsed / 60) * segment[rateKey];
  }, 0);
}

export function isInRollingWindow(eventMin, endMin, windowMin) {
  if (eventMin > endMin) return false;
  return endMin < windowMin || eventMin > endMin - windowMin;
}

export function validateConfig(config) {
  const errors = [];
  if (!Number.isFinite(config.durationMin) || config.durationMin <= 0) errors.push("Enter a split duration greater than zero.");
  if (!Number.isInteger(config.slotMin) || config.slotMin <= 0) errors.push("Sip cadence must be a positive whole number of minutes.");
  if (!Number.isFinite(config.offsetMin) || config.offsetMin <= 0 || config.offsetMin >= config.slotMin) errors.push("Solid offset must be greater than zero and less than the sip cadence.");
  // Zero bottles is valid: a rider may carry only a vest.
  if (!Array.isArray(config.bottles)) errors.push("Bottles are missing.");
  for (const [index, bottle] of (Array.isArray(config.bottles) ? config.bottles : []).entries()) {
    const name = bottleLabel(bottle, index);
    if (!bottle || typeof bottle !== "object") {
      errors.push(`${name}: settings are missing.`);
      continue;
    }
    if (bottle.label !== undefined && typeof bottle.label !== "string") errors.push(`${name}: the name must be text.`);
    if (!Number.isFinite(bottle.volumeMl) || bottle.volumeMl <= 0) errors.push(`${name}: enter a positive volume.`);
    if (!Number.isInteger(bottle.sips) || bottle.sips <= 0) errors.push(`${name}: sips must be a positive whole number.`);
    if (!Number.isFinite(bottle.carbs) || bottle.carbs < 0 || !Number.isFinite(bottle.sodium) || bottle.sodium < 0) errors.push(`${name}: nutrients must be non-negative numbers.`);
    if (bottle.bought !== undefined && typeof bottle.bought !== "boolean") errors.push(`${name}: "bought" must be true or false.`);
  }
  if (!Number.isFinite(config.vestVolumeMl) || config.vestVolumeMl < 0 || !Number.isFinite(config.vestSipMl) || config.vestSipMl <= 0) errors.push("Vest capacity must be non-negative and the reference sip size must be positive.");
  if (!Number.isFinite(config.solidGapMin) || config.solidGapMin < 0 || !Number.isFinite(config.rollingWindowMin) || config.rollingWindowMin <= 0) errors.push("Spacing must be non-negative and the rolling window must be positive.");
  if (!Array.isArray(config.targets) || config.targets.length === 0) errors.push("Add at least one hourly target.");
  else if (config.targets.some((segment) => ["carbsGph", "sodiumMgph", "fluidMlph"].some((key) => !Number.isFinite(segment[key]) || segment[key] < 0))) errors.push("Target rates must be non-negative numbers.");
  if (!Number.isFinite(config.concentrationCapPct) || config.concentrationCapPct <= 0) errors.push("Concentration cap must be greater than zero.");
  if (config.makeUpAtStop !== undefined && (!config.makeUpAtStop || typeof config.makeUpAtStop !== "object"
    || ["carbs", "sodium", "fluidMl"].some((key) => !Number.isFinite(config.makeUpAtStop[key]) || config.makeUpAtStop[key] < 0))) {
    errors.push("Amounts made up at the stop must be zero or more.");
  }
  if (!Array.isArray(config.solids)) errors.push("Consumable items are missing.");
  for (const item of Array.isArray(config.solids) ? config.solids : []) {
    if (!Number.isFinite(item.carbs) || item.carbs < 0 || !Number.isFinite(item.sodium) || item.sodium < 0 || !Number.isFinite(item.portion) || item.portion <= 0 || item.portion > 1 || !Number.isFinite(item.stock) || item.stock < 0 || !Number.isFinite(item.waterNeededMl) || item.waterNeededMl < 0 || !Number.isFinite(item.minGapMin) || item.minGapMin < 0) {
      errors.push(`${item.label}: nutrients, stock, portion, water, or spacing are invalid.`);
    }
    if (item.bought !== undefined && typeof item.bought !== "boolean") errors.push(`${item.label}: "bought" must be true or false.`);
  }
  return errors;
}

/** "Bottle 2", or "Bottle 2 · Sprite" for a named bottle. Bottles keep their number: they're drunk in order. */
export function bottleLabel(bottle, index) {
  const name = typeof bottle?.label === "string" ? bottle.label.trim() : "";
  return name ? `Bottle ${index + 1} · ${name}` : `Bottle ${index + 1}`;
}

/**
 * One sip per slot, bottles drunk in list order. Each bottle spreads its own
 * carbs, sodium and volume evenly over its own number of sips.
 */
export function getBottleEvents(config) {
  const events = [];
  const slotCount = Math.ceil(config.durationMin / config.slotMin);
  let slot = 0;
  for (const [index, bottle] of config.bottles.entries()) {
    for (let sip = 0; sip < bottle.sips && slot < slotCount; sip += 1, slot += 1) {
      events.push({
        tMin: slot * config.slotMin,
        itemId: "bottle",
        label: bottleLabel(bottle, index),
        kind: "sip",
        qty: 1,
        carbs: bottle.carbs / bottle.sips,
        sodium: bottle.sodium / bottle.sips,
        fluid: bottle.volumeMl / bottle.sips,
        bottleNumber: index + 1,
      });
    }
  }
  return events;
}

export function getSolidUnit(item) {
  return {
    carbs: item.carbs * item.portion,
    sodium: item.sodium * item.portion,
    fluid: 0,
    waterNeededMl: item.waterNeededMl * item.portion,
  };
}

export function waterNeededForCarbs(carbsG) {
  return (carbsG * 250) / 30;
}

export function getCapacity(config) {
  const bottleEvents = getBottleEvents(config);
  const bottleFluid = bottleEvents.reduce((sum, event) => sum + event.fluid, 0);
  return {
    bottleFluid,
    vestFluid: config.vestVolumeMl,
    totalFluid: bottleFluid + config.vestVolumeMl,
    bottleCarbs: bottleEvents.reduce((sum, event) => sum + event.carbs, 0),
    bottleSodium: bottleEvents.reduce((sum, event) => sum + event.sodium, 0),
  };
}

const formatMl = (ml) => `${Math.round(ml).toLocaleString()} ml`;

/**
 * How far short of its targets the split may end: the rider eats and drinks
 * this at the stop that ends it. Zeros when not set.
 */
export function makeUpAllowance(config) {
  const makeUp = config.makeUpAtStop;
  return { carbs: makeUp?.carbs ?? 0, sodium: makeUp?.sodium ?? 0, fluid: makeUp?.fluidMl ?? 0 };
}

/** Gaps smaller than these are rounding, not a shortfall. */
function shortfallTolerance(config, targets) {
  return {
    carbs: Math.max(5, targets.carbs * 0.01),
    sodium: Math.max(50, targets.sodium * 0.01),
    fluid: Math.max(config.vestSipMl, targets.fluid * 0.01),
  };
}

/**
 * How far short of its targets a schedule ends, per nutrient: what's left to
 * make up at the stop. Zero where the gap is only rounding.
 */
export function endShortfall(config, events) {
  const short = {};
  const tolerance = shortfallTolerance(config, {
    carbs: targetCumulative(config.targets, config.durationMin, "carbs"),
    sodium: targetCumulative(config.targets, config.durationMin, "sodium"),
    fluid: targetCumulative(config.targets, config.durationMin, "fluid"),
  });
  for (const nutrient of ["carbs", "sodium", "fluid"]) {
    const target = targetCumulative(config.targets, config.durationMin, nutrient);
    const planned = events.reduce((sum, event) => sum + event[nutrient] * event.qty, 0);
    short[nutrient] = target - planned > tolerance[nutrient] ? target - planned : 0;
  }
  return short;
}

/** Targets the inventory can't meet. `formatFluid` writes volumes in messages (default: ml). */
export function diagnoseTargets(config, { formatFluid = formatMl } = {}) {
  const targets = {
    carbs: targetCumulative(config.targets, config.durationMin, "carbs"),
    sodium: targetCumulative(config.targets, config.durationMin, "sodium"),
    fluid: targetCumulative(config.targets, config.durationMin, "fluid"),
  };
  const capacity = getCapacity(config);
  const issues = [];
  // The split may end short by what the rider makes up at the stop.
  const makeUp = makeUpAllowance(config);
  const tolerance = shortfallTolerance(config, targets);
  const atStop = (amount) => (amount ? `, plus ${amount} made up at the stop` : "");
  if (targets.fluid - makeUp.fluid - capacity.totalFluid > tolerance.fluid) {
    issues.push({
      code: "fluid-capacity",
      message: `Fluid target is unreachable: need ${formatFluid(targets.fluid)}, carry at most ${formatFluid(capacity.totalFluid)}${atStop(makeUp.fluid && formatFluid(makeUp.fluid))} (shortfall ≈ ${formatFluid(targets.fluid - makeUp.fluid - capacity.totalFluid)}).`,
    });
  }

  const maxCarbs = capacity.bottleCarbs + config.solids.reduce((sum, item) => sum + item.carbs * item.stock, 0);
  if (targets.carbs - makeUp.carbs - maxCarbs > tolerance.carbs) {
    issues.push({
      code: "carb-capacity",
      message: `Carbohydrate target is unreachable: need ${Math.round(targets.carbs)} g, with ${Math.round(maxCarbs)} g available${atStop(makeUp.carbs && `${Math.round(makeUp.carbs)} g`)}.`,
    });
  }

  const maxSodium = capacity.bottleSodium + config.solids.reduce((sum, item) => sum + item.sodium * item.stock, 0);
  if (targets.sodium - makeUp.sodium - maxSodium > tolerance.sodium) {
    issues.push({
      code: "sodium-capacity",
      message: `Sodium target is unreachable: need ${Math.round(targets.sodium).toLocaleString()} mg, with ${Math.round(maxSodium).toLocaleString()} mg available${atStop(makeUp.sodium && `${Math.round(makeUp.sodium).toLocaleString()} mg`)}.`,
    });
  }

  // Carbs eaten at the stop need no fluid from what's carried.
  const requiredFluid = (Math.max(0, targets.carbs - makeUp.carbs) * 100) / config.concentrationCapPct;
  if (requiredFluid - capacity.totalFluid > Math.max(config.vestSipMl, capacity.totalFluid * 0.01)) {
    issues.push({
      code: "concentration-capacity",
      message: `The ${config.concentrationCapPct}% concentration cap is binding: ${Math.round(targets.carbs)} g carbs require about ${formatFluid(requiredFluid)}, but only ${formatFluid(capacity.totalFluid)} is available.`,
    });
  }
  // A target the rider could top up at the stop: point to the setting.
  const unreached = { "carb-capacity": "carbs", "sodium-capacity": "sodium", "fluid-capacity": "fluid" };
  if (issues.some((issue) => unreached[issue.code] && !makeUp[unreached[issue.code]])) {
    issues.push({ code: "make-up-hint", message: "Eating or drinking at the stop that ends this split? Enter how much under Made up at the stop." });
  }
  // Capacity counts only the sips that fit; say so when that's why a target falls short.
  const slotLimit = issues.length ? bottleSlotLimit(config, { formatFluid }) : null;
  if (slotLimit) issues.push({ code: "bottle-slots", message: slotLimit });
  return { issues, targets, capacity };
}

export const formatDuration = (min) => {
  const hours = Math.floor(min / 60);
  const rest = Math.round(min - hours * 60);
  return hours && rest ? `${hours} h ${rest} min` : hours ? `${hours} h` : `${rest} min`;
};

/** Why some bottle sips are never drunk: one sip per slot, and the bottles hold more sips than the split has slots. Null when all fit. */
export function bottleSlotLimit(config, { formatFluid = formatMl } = {}) {
  const slotCount = Math.ceil(config.durationMin / config.slotMin);
  const totalSips = config.bottles.reduce((sum, bottle) => sum + bottle.sips, 0);
  if (totalSips <= slotCount) return null;
  let left = slotCount;
  const cut = [];
  const lost = { carbs: 0, sodium: 0, fluid: 0 };
  for (const [index, bottle] of config.bottles.entries()) {
    const drunk = Math.min(bottle.sips, left);
    left -= drunk;
    if (drunk === bottle.sips) continue;
    const share = (bottle.sips - drunk) / bottle.sips;
    lost.carbs += bottle.carbs * share;
    lost.sodium += bottle.sodium * share;
    lost.fluid += bottle.volumeMl * share;
    cut.push(drunk ? `${bottleLabel(bottle, index)} gets ${drunk} of its ${bottle.sips} sips` : `${bottleLabel(bottle, index)} gets none`);
  }
  return `Only ${slotCount} sips fit in ${formatDuration(config.durationMin)} at one sip every ${config.slotMin} min, but the bottles hold ${totalSips}. ${cut.join("; ")}, so ${Math.round(lost.carbs)} g carbs, ${Math.round(lost.sodium).toLocaleString()} mg sodium and ${formatFluid(lost.fluid)} are never drunk. Give bottles fewer sips, shorten the sip cadence, or pack fewer bottles.`;
}

/** Minutes after a solid within which its water must be drunk. */
export const WATER_WINDOW_MIN = 20;
/** Most vest sips (of the reference size) either planner schedules in one sip slot. */
export const MAX_VEST_SIPS_PER_SLOT = 16;

/** Sip-slot indices that can carry a solid's water: from the solid to the end of its window or the split. */
function waterSlotRange(config, solidMin) {
  const slotCount = Math.ceil(config.durationMin / config.slotMin);
  const first = Math.ceil(solidMin / config.slotMin);
  const last = Math.min(slotCount - 1, Math.floor((solidMin + WATER_WINDOW_MIN) / config.slotMin));
  return { first, last };
}

/** Vest water (ml) the greedy planner can schedule for a solid taken at `solidMin`. */
export function waterWindowCapacityMl(config, solidMin) {
  const { first, last } = waterSlotRange(config, solidMin);
  return Math.max(0, last - first + 1) * config.vestSipMl * MAX_VEST_SIPS_PER_SLOT;
}

/** Greedy preview schedule. `formatFluid` writes volumes in its reasons (default: ml). */
export function buildGreedySchedule(config, { formatFluid = formatMl } = {}) {
  const errors = validateConfig(config);
  if (errors.length) throw new Error(errors.join(" "));

  // Sips spread evenly over the split, in order, so the drinks last to the end.
  const sips = getBottleEvents(config);
  const sipSlotCount = Math.ceil(config.durationMin / config.slotMin);
  const events = sips.map((sip, k) => ({ ...sip, tMin: Math.floor((k * sipSlotCount) / sips.length) * config.slotMin }));
  const inventory = Object.fromEntries(config.solids.map((item) => [item.id, item.stock]));
  const slotCount = Math.ceil(config.durationMin / config.slotMin);
  const solidSlots = [];
  // The preview places one kind of solid: the first one packed that needs water.
  const primarySolid = config.solids.find((item) => item.waterNeededMl > 0 && item.stock + 1e-9 >= item.portion);
  let error = 0;
  let lastSolidAt = -Infinity;

  for (let slot = 0; slot < slotCount; slot += 1) {
    const tMin = slot * config.slotMin;
    const nextMin = Math.min(config.durationMin, tMin + config.slotMin);
    const sip = events.find((event) => event.tMin === tMin && event.itemId === "bottle");
    const carbTarget = targetCumulative(config.targets, nextMin, "carbs") - targetCumulative(config.targets, tMin, "carbs");
    error += carbTarget - (sip ? sip.carbs : 0);
    if (!primarySolid || inventory[primarySolid.id] + 1e-9 < primarySolid.portion) continue;

    const unit = getSolidUnit(primarySolid);
    const solidTime = tMin + config.offsetMin;
    if (error < unit.carbs / 2 || solidTime - lastSolidAt < Math.max(config.solidGapMin, primarySolid.minGapMin)) continue;
    if (solidTime >= config.durationMin) continue;
    // Near the end of the split there may be too few sip slots left to drink
    // this solid's water; skip it rather than produce an infeasible plan.
    if (waterWindowCapacityMl(config, solidTime) + 1e-9 < unit.waterNeededMl) continue;

    events.push({
      tMin: solidTime,
      itemId: primarySolid.id,
      label: primarySolid.portion === 0.5 ? `${primarySolid.label} ½` : primarySolid.label,
      kind: "solid",
      qty: 1,
      carbs: unit.carbs,
      sodium: unit.sodium,
      fluid: 0,
    });
    inventory[primarySolid.id] -= primarySolid.portion;
    error -= unit.carbs;
    lastSolidAt = solidTime;
    solidSlots.push({ tMin: solidTime, waterNeededMl: unit.waterNeededMl });
  }

  const vestEvents = Array(slotCount).fill(0);
  for (const solid of solidSlots) {
    let remaining = solid.waterNeededMl;
    const { first, last } = waterSlotRange(config, solid.tMin);
    for (let slot = first; slot <= last && remaining > 0; slot += 1) {
      const amount = Math.min(remaining, config.vestSipMl * MAX_VEST_SIPS_PER_SLOT);
      const sipCount = Math.ceil(amount / config.vestSipMl);
      vestEvents[slot] += sipCount;
      remaining -= sipCount * config.vestSipMl;
    }
    if (remaining > 0) {
      return {
        status: "infeasible",
        reason: `${formatFluid(solid.waterNeededMl)} of vest water cannot fit within ${WATER_WINDOW_MIN} minutes after a solid.`,
        events,
      };
    }
  }

  const maximumVestSips = Math.floor(config.vestVolumeMl / config.vestSipMl);
  let plannedVestSips = vestEvents.reduce((sum, count) => sum + count, 0);
  if (plannedVestSips > maximumVestSips) {
    return { status: "infeasible", reason: "Vest water inventory is insufficient for the planned solids.", events };
  }
  let bottleFluid = 0;
  let vestConsumed = 0;
  for (let slot = 0; slot < slotCount; slot += 1) {
    const tMin = slot * config.slotMin;
    const bottleEvent = events.find((event) => event.tMin === tMin && event.itemId === "bottle");
    bottleFluid += bottleEvent ? bottleEvent.fluid : 0;
    vestConsumed += vestEvents[slot];
    const targetFluid = targetCumulative(config.targets, Math.min(config.durationMin, tMin + config.slotMin), "fluid");
    const desiredVest = Math.max(0, Math.round((targetFluid - bottleFluid) / config.vestSipMl));
    const available = maximumVestSips - plannedVestSips;
    const extra = Math.min(available, Math.max(0, desiredVest - vestConsumed));
    if (extra > 0) {
      vestEvents[slot] += extra;
      plannedVestSips += extra;
      vestConsumed += extra;
    }
  }

  vestEvents.forEach((qty, slot) => {
    if (qty > 0) events.push({
      tMin: slot * config.slotMin,
      itemId: "vest",
      label: "Vest water",
      kind: "water",
      qty,
      carbs: 0,
      sodium: 0,
      fluid: config.vestSipMl,
    });
  });

  return { status: "feasible", events: events.sort((a, b) => a.tMin - b.tMin || eventOrder(a) - eventOrder(b)) };
}

export function eventOrder(event) {
  if (event.kind === "sip") return 0;
  if (event.kind === "water") return 1;
  return 2;
}

/**
 * When a schedule's last carbs and last sodium come, and what it leaves
 * unused: gels, chews and salt (`unused`), bottle sips never drunk
 * (`bottlesLeft`) and vest water (`vestLeftMl`). Times are null when the
 * plan has none of that nutrient.
 */
export function fuelEnd(config, events) {
  const last = (key) => events.reduce((max, event) => (event[key] * event.qty > 0 && event.tMin > (max ?? -1) ? event.tMin : max), null);
  const unused = config.solids
    .map((item) => {
      const used = events.filter((event) => event.itemId === item.id).reduce((sum, event) => sum + event.qty * item.portion, 0);
      return { label: item.label, count: Math.round((item.stock - used) * 2) / 2 };
    })
    .filter((item) => item.count > 0);
  const bottlesLeft = config.bottles
    .map((bottle, index) => {
      const drunk = events.filter((event) => event.kind === "sip" && event.bottleNumber === index + 1).reduce((sum, event) => sum + event.qty, 0);
      const sipsLeft = bottle.sips - drunk;
      return { label: bottleLabel(bottle, index), sipsLeft, sips: bottle.sips, ml: (bottle.volumeMl * sipsLeft) / bottle.sips };
    })
    .filter((bottle) => bottle.sipsLeft > 0);
  const vestDrunk = events.filter((event) => event.kind === "water").reduce((sum, event) => sum + event.fluid * event.qty, 0);
  const vestLeftMl = Math.max(0, config.vestVolumeMl - vestDrunk);
  return { lastCarbMin: last("carbs"), lastSodiumMin: last("sodium"), unused, bottlesLeft, vestLeftMl: vestLeftMl < 0.5 ? 0 : vestLeftMl };
}

export function summarizeSchedule(config, events) {
  const totals = events.reduce((sum, event) => ({
    carbs: sum.carbs + event.carbs * event.qty,
    sodium: sum.sodium + event.sodium * event.qty,
    fluid: sum.fluid + event.fluid * event.qty,
  }), { carbs: 0, sodium: 0, fluid: 0 });
  const durationHours = config.durationMin / 60;
  const sortedEvents = [...events].sort((a, b) => a.tMin - b.tMin);
  let maxConcentrationPct = 0;
  const concentrationTimes = new Set(sortedEvents.map((event) => event.tMin));
  for (const event of sortedEvents) {
    const expiresAt = event.tMin + config.rollingWindowMin;
    if (expiresAt <= config.durationMin) concentrationTimes.add(expiresAt);
  }
  for (const edge of concentrationTimes) {
    const windowEvents = sortedEvents.filter((event) => isInRollingWindow(event.tMin, edge, config.rollingWindowMin));
    const carbs = windowEvents.reduce((sum, event) => sum + event.carbs * event.qty, 0);
    const fluid = windowEvents.reduce((sum, event) => sum + event.fluid * event.qty, 0);
    maxConcentrationPct = Math.max(maxConcentrationPct, fluid > 0 ? (carbs * 100) / fluid : carbs > 0 ? 100 : 0);
  }
  return {
    ...totals,
    carbsGph: totals.carbs / durationHours,
    sodiumMgph: totals.sodium / durationHours,
    fluidMlph: totals.fluid / durationHours,
    sodiumConcentrationMgL: totals.fluid > 0 ? (totals.sodium * 1000) / totals.fluid : 0,
    maxConcentrationPct,
  };
}

export function formatTime(minutes) {
  const safeMinutes = Math.max(0, Math.floor(minutes));
  const hours = Math.floor(safeMinutes / 60);
  const mins = safeMinutes % 60;
  return `${hours}:${String(mins).padStart(2, "0")}`;
}
