import {
  diagnoseTargets,
  getBottleEvents,
  getSolidUnit,
  isInRollingWindow,
  MAX_VEST_SIPS_PER_SLOT,
  targetCumulative,
  validateConfig,
  WATER_WINDOW_MIN,
} from "./scheduler.js";

/** Seconds each whole-item solve may take before keeping its best plan so far. */
const MILP_TIME_LIMIT_S = 1.5;

const numberText = (value) => Number(value.toFixed(7)).toString();

function expression(terms) {
  const nonzero = terms.filter(([, coefficient]) => Math.abs(coefficient) > 1e-10);
  if (!nonzero.length) return "0";
  return nonzero.map(([name, coefficient], index) => {
    const sign = coefficient < 0 ? "-" : "+";
    const magnitude = Math.abs(coefficient);
    const term = magnitude === 1 ? name : `${numberText(magnitude)} ${name}`;
    return index === 0 ? `${coefficient < 0 ? "- " : ""}${term}` : `${sign} ${term}`;
  }).join(" ");
}

function makeVariable(name, kind, slot, item = null) {
  return { name, kind, slot, item };
}

/**
 * Solver column name for an item in a slot. Named by the item's position, not
 * its id: ids are user-facing and may hold characters the LP format reads as
 * operators (e.g. "-"), or repeat.
 */
function itemVariableName(config, item, slot) {
  return `item${config.solids.indexOf(item)}_${slot}`;
}

/**
 * The MILP for one split. Bottle sips stay in order, one per slot; where they
 * fall is either solved for (fractionally, as a guide to round) or fixed by
 * `sipSlots`, one slot per sip. `relaxed` drops integrality for a fast LP
 * guide; `fixedItems` (column name → quantity) pins solids and salts.
 * `wholeVest: false` lets vest water be any amount, which solves much faster
 * while choosing items; the final pass drinks it in whole reference sips.
 */
export function buildLinearModel(config, { sipSlots = null, relaxed = false, fixedItems = null, wholeVest = true } = {}) {
  const validationErrors = validateConfig(config);
  if (validationErrors.length) throw new Error(validationErrors.join(" "));

  const slotCount = Math.ceil(config.durationMin / config.slotMin);
  const evaluationStepMin = Math.max(config.slotMin, Math.ceil(config.solidGapMin / config.slotMin) * config.slotMin);
  const evaluationTimes = [...new Set([
    ...Array.from({ length: Math.ceil(config.durationMin / evaluationStepMin) + 1 }, (_, index) => Math.min(index * evaluationStepMin, config.durationMin)),
    ...config.targets.flatMap((segment) => [segment.startMin, segment.endMin]),
  ])].filter((time) => time >= 0 && time <= config.durationMin).sort((a, b) => a - b);
  const sips = getBottleEvents(config);
  const sipModel = bottleSipModel(sips, slotCount, sipSlots);
  const solidItems = config.solids.filter((item) => item.stock > 0 && item.type !== "salt" && item.waterNeededMl > 0);
  const saltItems = config.solids.filter((item) => item.stock > 0 && item.type === "salt");
  const variables = [];
  const solidVariables = [];
  const vestVariables = [];
  const saltVariables = [];
  const deviationVariables = Object.fromEntries(["carbs", "sodium", "fluid"].map((nutrient) => [nutrient, `d_${nutrient}`]));

  for (let slot = 0; slot < slotCount; slot += 1) {
    const sipTime = slot * config.slotMin;
    if (sipTime < config.durationMin) {
      vestVariables.push(makeVariable(`vest_${slot}`, "vest", slot));
      for (const item of solidItems) {
        const eventTime = sipTime + config.offsetMin;
        if (eventTime < config.durationMin) solidVariables.push(makeVariable(itemVariableName(config, item, slot), "solid", slot, item));
      }
      for (const item of saltItems) {
        saltVariables.push(makeVariable(itemVariableName(config, item, slot), "salt", slot, item));
      }
    }
  }
  variables.push(...solidVariables, ...vestVariables, ...saltVariables);

  const targetTotals = {
    carbs: targetCumulative(config.targets, config.durationMin, "carbs"),
    sodium: targetCumulative(config.targets, config.durationMin, "sodium"),
    fluid: targetCumulative(config.targets, config.durationMin, "fluid"),
  };
  const rows = [...sipModel.rows];
  // Last slot whose sip time is at or before `time`; -1 when none is.
  const lastSlotBy = (time) => Math.min(slotCount - 1, Math.floor(time / config.slotMin + 1e-9));
  /**
   * Terms for `nutrient` taken up to `time`, or in the rolling window ending
   * there. A null name marks a fixed amount (a sip whose slot is already
   * decided); the rest are decision variables.
   */
  const cumulativeTerms = (nutrient, time, windowStart = -Infinity) => {
    const terms = [];
    // Sips by `time`, less those at or before the window's open end.
    const upTo = lastSlotBy(time);
    const before = windowStart !== -Infinity && time >= config.rollingWindowMin ? lastSlotBy(time - config.rollingWindowMin) : -1;
    for (const [k, sip] of sips.entries()) {
      for (const [slot, sign] of [[upTo, 1], [before, -1]]) {
        const z = sipModel.taken(k, slot);
        if (z === 0) continue;
        terms.push([z === 1 ? null : z, sign * sip[nutrient]]);
      }
    }
    for (const variable of variables) {
      const eventTime = variable.kind === "solid"
        ? variable.slot * config.slotMin + config.offsetMin
        : variable.slot * config.slotMin;
      if (eventTime > time || (windowStart !== -Infinity && !isInRollingWindow(eventTime, time, config.rollingWindowMin))) continue;
      const rate = variable.kind === "vest"
        ? (nutrient === "fluid" ? config.vestSipMl : 0)
        : nutrient === "fluid" ? 0
          : variable.item[nutrient] * variable.item.portion;
      if (rate) terms.push([variable.name, rate]);
    }
    return terms;
  };

  const split = (terms) => ({
    fixed: terms.filter(([name]) => !name).reduce((sum, [, coefficient]) => sum + coefficient, 0),
    variableTerms: mergeTerms(terms.filter(([name]) => name)),
  });

  // Each checkpoint has its own deviation `e`, capped by the worst one `d`.
  // The objective minimises `d` first, then (lightly) the sum of every `e`,
  // so points that aren't the worst still hug the target curve.
  const pointDeviations = [];
  for (let slot = 0; slot < evaluationTimes.length; slot += 1) {
    const time = evaluationTimes[slot];
    for (const nutrient of ["carbs", "sodium", "fluid"]) {
      const { fixed, variableTerms } = split(cumulativeTerms(nutrient, time));
      const target = targetCumulative(config.targets, time, nutrient);
      // Only the LP guide needs per-point deviations; the MILP bounds the worst one directly.
      const deviation = relaxed ? `e_${nutrient}_${slot}` : deviationVariables[nutrient];
      if (relaxed) pointDeviations.push([deviation, nutrient]);
      rows.push({
        name: `curve_hi_${nutrient}_${slot}`,
        relation: "<=",
        rhs: target - fixed,
        terms: [...variableTerms, [deviation, -1]],
      });
      rows.push({
        name: `curve_lo_${nutrient}_${slot}`,
        relation: ">=",
        rhs: target - fixed,
        terms: [...variableTerms, [deviation, 1]],
      });
      if (relaxed) rows.push({ name: `curve_max_${nutrient}_${slot}`, relation: "<=", rhs: 0, terms: [[deviation, 1], [deviationVariables[nutrient], -1]] });
    }
  }

  for (const [index, item] of config.solids.entries()) {
    const itemVariables = variables.filter((variable) => variable.item === item);
    if (itemVariables.length) {
      rows.push({
        name: `stock_item${index}`,
        relation: "<=",
        rhs: item.stock,
        terms: itemVariables.map((variable) => [variable.name, item.portion]),
      });
    }
  }
  rows.push({
    name: "vest_inventory",
    relation: "<=",
    // Whole reference sips only, in every pass, so rounding never runs out of water.
    rhs: Math.floor(config.vestVolumeMl / config.vestSipMl + 1e-9) * config.vestSipMl,
    terms: vestVariables.map((variable) => [variable.name, config.vestSipMl]),
  });

  const gap = Math.max(config.solidGapMin, ...solidItems.map((item) => item.minGapMin || 0));
  const solidsBySlot = new Map();
  for (const variable of solidVariables) {
    if (!solidsBySlot.has(variable.slot)) solidsBySlot.set(variable.slot, []);
    solidsBySlot.get(variable.slot).push(variable);
  }
  for (const [slot, slotVariables] of solidsBySlot) {
    rows.push({
      name: `solid_slot_${slot}`,
      relation: "<=",
      rhs: 1,
      terms: slotVariables.map((variable) => [variable.name, 1]),
    });
  }

  if (gap > 0) {
    const seen = new Set();
    for (const variable of solidVariables) {
      const start = variable.slot * config.slotMin + config.offsetMin;
      const window = solidVariables.filter((candidate) => {
        const time = candidate.slot * config.slotMin + config.offsetMin;
        return time >= start && time < start + gap;
      });
      if (new Set(window.map((candidate) => candidate.slot)).size < 2) continue;
      const key = window.map((candidate) => candidate.name).join("_");
      if (window.length > 1 && !seen.has(key)) {
        seen.add(key);
        rows.push({ name: `solid_gap_${seen.size}`, relation: "<=", rhs: 1, terms: window.map((candidate) => [candidate.name, 1]) });
      }
    }
  }

  solidVariables.forEach((solidVariable) => {
    const solidTime = solidVariable.slot * config.slotMin + config.offsetMin;
    const waterSlots = vestVariables.filter((variable) => {
      const time = variable.slot * config.slotMin;
      return time >= solidTime && time <= solidTime + WATER_WINDOW_MIN;
    });
    rows.push({
      name: `water_for_${solidVariable.name}`,
      relation: ">=",
      rhs: 0,
      terms: [
        ...waterSlots.map((variable) => [variable.name, config.vestSipMl]),
        [solidVariable.name, -getSolidUnit(solidVariable.item).waterNeededMl],
      ],
    });
  });

  const potentialEventTimes = [
    ...Array.from({ length: slotCount }, (_, slot) => slot * config.slotMin),
    ...variables.map((variable) => variable.kind === "solid"
      ? variable.slot * config.slotMin + config.offsetMin
      : variable.slot * config.slotMin),
  ];
  const concentrationTimes = [...new Set([
    ...evaluationTimes,
    ...potentialEventTimes,
    ...potentialEventTimes.map((time) => time + config.rollingWindowMin).filter((time) => time <= config.durationMin),
  ])].sort((a, b) => a - b);
  for (const [index, time] of concentrationTimes.entries()) {
    const windowStart = Math.max(0, time - config.rollingWindowMin);
    const carbs = split(cumulativeTerms("carbs", time, windowStart));
    const fluid = split(cumulativeTerms("fluid", time, windowStart));
    const cap = config.concentrationCapPct / 100;
    const terms = mergeTerms([...carbs.variableTerms, ...fluid.variableTerms.map(([name, coefficient]) => [name, -coefficient * cap])]);
    const fixedConcentration = carbs.fixed - fluid.fixed * cap;
    rows.push({ name: `concentration_${index}`, time, relation: "<=", rhs: -fixedConcentration, terms });
  }

  // Carbohydrates lead the pacing objective; sodium and fluid stay normalized.
  const scale = (nutrient) => (nutrient === "carbs" ? 10 : 1) / Math.max(1, targetTotals[nutrient]);
  // The sum of all checkpoint deviations weighs a tenth of the worst one at
  // most. Only the LP guide uses it, to spread sips; in the whole-item MILP it
  // makes the solver slow to prove a plan.
  const pointWeight = relaxed ? 0.1 / Math.max(1, evaluationTimes.length) : 0;
  const objectiveTerms = [
    ...Object.entries(deviationVariables).map(([nutrient, name]) => [name, scale(nutrient)]),
    ...pointDeviations.map(([name, nutrient]) => [name, scale(nutrient) * pointWeight]),
  ];
  const pinned = (variable, upper) => (fixedItems && fixedItems.has(variable.name) ? `${variable.name} = ${numberText(fixedItems.get(variable.name))}` : `${variable.name} <= ${upper}`);
  const bounds = [
    ...solidVariables.map((variable) => pinned(variable, numberText(Math.floor(variable.item.stock / variable.item.portion)))),
    ...saltVariables.map((variable) => pinned(variable, 1)),
    ...sipModel.names.map((name) => `${name} <= 1`),
    // Vest water comes in whole sips of the reference size.
    ...(wholeVest ? vestVariables.map((variable) => `${variable.name} <= ${MAX_VEST_SIPS_PER_SLOT}`) : []),
  ];
  // Sip variables stay continuous: whole-sip search is far too slow, so they're rounded and fixed instead.
  const integerVariables = relaxed ? [] : variables.filter((variable) => wholeVest || variable.kind !== "vest").map((variable) => variable.name);
  const lp = [
    "Minimize",
    ` objective: ${expression(objectiveTerms)}`,
    "Subject To",
    ...rows.map((row) => ` ${row.name}: ${expression(row.terms)} ${row.relation} ${numberText(row.rhs)}`),
    "Bounds",
    ...bounds.map((bound) => ` ${bound}`),
    ...(integerVariables.length ? ["Generals", ...integerVariables.map((name) => ` ${name}`)] : []),
    "End",
  ].join("\n");
  return { lp, variables, rows, evaluationTimes, sips, sipModel };
}

/** Sum coefficients of repeated variables, dropping any that cancel. */
function mergeTerms(terms) {
  const merged = new Map();
  for (const [name, coefficient] of terms) merged.set(name, (merged.get(name) ?? 0) + coefficient);
  return [...merged].filter(([, coefficient]) => Math.abs(coefficient) > 1e-10);
}

/**
 * Bottle sips as staircase variables: `z{k}_{s}` is 1 once sip k has been
 * taken by slot s. Sips stay in bottle order, one per slot, and every sip
 * that fits is drunk; the solver only picks which slots they fall in.
 * Sip k can't come before slot k, and must come by the slot that still
 * leaves room for the sips after it, so most z values are fixed. With
 * `fixedSlots`, every sip's slot is given and there are no variables.
 */
function bottleSipModel(sips, slotCount, fixedSlots = null) {
  const count = sips.length;
  const slack = slotCount - count;
  const names = [];
  const name = (k, slot) => `z${k}_${slot}`;
  if (fixedSlots) {
    return { names, rows: [], taken: (k, slot) => (slot >= fixedSlots[k] ? 1 : 0), slotsFrom: () => [...fixedSlots] };
  }
  /** 0 or 1 when decided, else the variable's name. Slot -1 means before the split. */
  const taken = (k, slot) => {
    if (slot < k) return 0;
    if (slot >= k + slack) return 1;
    return name(k, slot);
  };
  const rows = [];
  for (let k = 0; k < count; k += 1) {
    for (let slot = k; slot < k + slack; slot += 1) {
      names.push(name(k, slot));
      // Once taken, a sip stays taken.
      const next = taken(k, slot + 1);
      if (typeof next === "string") rows.push({ name: `sip_keep_${k}_${slot}`, relation: "<=", rhs: 0, terms: [[name(k, slot), 1], [next, -1]] });
      // Sip k by this slot needs sip k-1 by the slot before: bottle order, one sip per slot.
      if (k > 0) {
        const previous = taken(k - 1, slot - 1);
        if (typeof previous === "string") rows.push({ name: `sip_order_${k}_${slot}`, relation: "<=", rhs: 0, terms: [[name(k, slot), 1], [previous, -1]] });
      }
    }
  }
  /**
   * Whole slots from solved (possibly fractional) z values. Sip k's expected
   * slot is k plus the share of its window not yet taken; it's rounded, then
   * kept in order and in range.
   */
  const slotsFrom = (value) => {
    const slots = sips.map((_, k) => {
      let expected = k;
      for (let slot = k; slot < k + slack; slot += 1) expected += 1 - Math.min(1, Math.max(0, value(name(k, slot))));
      return Math.round(expected);
    });
    for (let k = 1; k < count; k += 1) slots[k] = Math.max(slots[k], slots[k - 1] + 1);
    for (let k = count - 1; k >= 0; k -= 1) slots[k] = Math.min(slots[k], k === count - 1 ? slotCount - 1 : slots[k + 1] - 1);
    return slots;
  };
  return { names, rows, taken, slotsFrom };
}

export function optimizeSchedule(config, highs) {
  const validationErrors = validateConfig(config);
  if (validationErrors.length) throw new Error(validationErrors.join(" "));
  const diagnosis = diagnoseTargets(config);
  if (diagnosis.issues.length) {
    return { status: "infeasible", reason: diagnosis.issues.map((issue) => issue.message).join(" "), issues: diagnosis.issues };
  }
  if (!highs || typeof highs.solve !== "function") throw new Error("The HiGHS solver is not initialized.");

  const startedAt = performance.now();
  const solve = (options) => {
    const model = buildLinearModel(config, options);
    // Whole-item passes stop at the time budget and keep the best plan found.
    const limits = options.relaxed ? {} : { time_limit: MILP_TIME_LIMIT_S };
    return { model, result: highs.solve(model.lp, { output_flag: false, mip_rel_gap: 0.01, ...limits }) };
  };
  // Pass 1, a plain LP, spreads the sips fractionally; pass 2 rounds them to
  // whole slots and solves the full MILP so every rule holds for them as drunk.
  // (Solving for whole sips directly takes seconds to minutes.)
  // A plan is usable when solved, or when the time budget ran out with one in hand.
  const optimal = (attempt) => attempt?.result.Status === "Optimal"
    || (attempt?.result.Status === "Time limit reached" && Number.isFinite(attempt.result.ObjectiveValue));
  const better = (a, b) => (!optimal(b) || (optimal(a) && a.result.ObjectiveValue <= b.result.ObjectiveValue + 1e-9) ? a : b);
  const roundedFrom = (guide) => guide.model.sipModel.slotsFrom((name) => guide.result.Columns[name]?.Primal || 0);
  const itemCarbs = (attempt) => attempt.model.variables
    .filter((variable) => variable.kind !== "vest")
    .reduce((sum, variable) => sum + (attempt.result.Columns[variable.name]?.Primal || 0) * variable.item.carbs * variable.item.portion, 0);
  const chosenItems = (attempt) => new Map(attempt.model.variables
    .filter((variable) => variable.kind !== "vest")
    .map((variable) => [variable.name, Math.round(attempt.result.Columns[variable.name]?.Primal || 0)]));
  const backToBack = getBottleEvents(config).map((_, k) => k);
  const slack = Math.ceil(config.durationMin / config.slotMin) - backToBack.length;
  // Item choice runs with vest water as any amount (fast); the last pass
  // below turns it into whole reference sips.
  // With no spare slots the sips can only go back to back: skip the guide.
  const guide = slack > 0 ? solve({ relaxed: true }) : null;
  let pass;
  if (optimal(guide)) {
    pass = solve({ sipSlots: roundedFrom(guide), wholeVest: false });
    // The guide may lean on part of a gel the whole-item pass then drops:
    // guide again with the solids that pass chose, and keep the better plan.
    if (optimal(pass) && Math.abs(itemCarbs(pass) - itemCarbs(guide)) > 1) {
      const second = solve({ relaxed: true, fixedItems: chosenItems(pass) });
      if (optimal(second)) pass = better(pass, solve({ sipSlots: roundedFrom(second), wholeVest: false }));
    }
  }
  // Rounding can break a tight rule; sips back to back is the schedule plans always had.
  if (!optimal(pass)) pass = solve({ sipSlots: backToBack, wholeVest: false });
  if (optimal(pass)) {
    // Whole vest sips with the chosen items pinned; if that leaves no valid
    // schedule, let the items move too.
    const sipSlots = pass.model.sipModel.slotsFrom((name) => pass.result.Columns[name]?.Primal || 0);
    const whole = solve({ sipSlots, fixedItems: chosenItems(pass) });
    pass = optimal(whole) ? whole : solve({ sipSlots });
  }
  const solveMs = performance.now() - startedAt;
  const { result } = pass;
  if (!optimal(pass)) {
    return {
      status: result.Status === "Infeasible" ? "infeasible" : "error",
      reason: `Optimizer ended with status: ${result.Status}. No valid schedule was returned.`,
      solveMs,
    };
  }

  const { variables, sips, sipModel } = pass.model;
  const sipSlots = sipModel.slotsFrom((name) => result.Columns[name]?.Primal || 0);
  const events = sips.map((sip, k) => ({ ...sip, tMin: sipSlots[k] * config.slotMin }));
  for (const variable of variables) {
    if (variable.kind === "vest") {
      const vestSips = Math.round(result.Columns[variable.name]?.Primal || 0);
      if (vestSips <= 0) continue;
      events.push({
        tMin: variable.slot * config.slotMin,
        itemId: "vest",
        label: "Vest water",
        kind: "water",
        qty: vestSips,
        carbs: 0,
        sodium: 0,
        fluid: config.vestSipMl,
      });
    } else {
      const qty = Math.round(result.Columns[variable.name]?.Primal || 0);
      if (qty <= 0) continue;
      const item = variable.item;
      const portion = item.portion;
      events.push({
        tMin: variable.slot * config.slotMin + (variable.kind === "solid" ? config.offsetMin : 0),
        itemId: item.id,
        label: portion === 0.5 ? `${item.label} ½` : item.label,
        kind: variable.kind,
        qty,
        carbs: item.carbs * portion,
        sodium: item.sodium * portion,
        fluid: 0,
      });
    }
  }
  return {
    status: "feasible",
    events: events.sort((a, b) => a.tMin - b.tMin || (a.kind === "sip" ? -1 : 1)),
    solveMs,
    objective: result.ObjectiveValue,
    diagnosis,
  };
}
