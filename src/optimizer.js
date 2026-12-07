import {
  diagnoseTargets,
  getBottleEvents,
  getSolidUnit,
  isInRollingWindow,
  targetCumulative,
  validateConfig,
  WATER_WINDOW_MIN,
} from "./scheduler.js";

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

export function buildLinearModel(config) {
  const validationErrors = validateConfig(config);
  if (validationErrors.length) throw new Error(validationErrors.join(" "));

  const slotCount = Math.ceil(config.durationMin / config.slotMin);
  const evaluationStepMin = Math.max(config.slotMin, Math.ceil(config.solidGapMin / config.slotMin) * config.slotMin);
  const evaluationTimes = [...new Set([
    ...Array.from({ length: Math.ceil(config.durationMin / evaluationStepMin) + 1 }, (_, index) => Math.min(index * evaluationStepMin, config.durationMin)),
    ...config.targets.flatMap((segment) => [segment.startMin, segment.endMin]),
  ])].filter((time) => time >= 0 && time <= config.durationMin).sort((a, b) => a - b);
  const bottleEvents = getBottleEvents(config);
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
  const rows = [];
  const cumulativeTerms = (nutrient, time, windowStart = -Infinity) => {
    const terms = [];
    for (const event of bottleEvents) {
      if (event.tMin <= time && (windowStart === -Infinity || isInRollingWindow(event.tMin, time, config.rollingWindowMin))) {
        terms.push([null, event[nutrient] * event.qty]);
      }
    }
    for (const variable of variables) {
      const eventTime = variable.kind === "solid"
        ? variable.slot * config.slotMin + config.offsetMin
        : variable.slot * config.slotMin;
      if (eventTime > time || (windowStart !== -Infinity && !isInRollingWindow(eventTime, time, config.rollingWindowMin))) continue;
      const rate = variable.kind === "vest"
        ? (nutrient === "fluid" ? 1 : 0)
        : nutrient === "fluid" ? 0
          : variable.item[nutrient] * variable.item.portion;
      if (rate) terms.push([variable.name, rate]);
    }
    return terms;
  };

  const decisionTerms = (nutrient, time) => {
    const terms = cumulativeTerms(nutrient, time);
    return terms.map(([name, coefficient]) => [name || "fixed", coefficient]).filter(([name]) => name !== "fixed");
  };
  const fixedTotalsAt = (time, nutrient) => bottleEvents
    .filter((event) => event.tMin <= time)
    .reduce((sum, event) => sum + event[nutrient] * event.qty, 0);

  for (let slot = 0; slot < evaluationTimes.length; slot += 1) {
    const time = evaluationTimes[slot];
    for (const nutrient of ["carbs", "sodium", "fluid"]) {
      const fixed = fixedTotalsAt(time, nutrient);
      const target = targetCumulative(config.targets, time, nutrient);
      const variableTerms = decisionTerms(nutrient, time);
      const deviation = deviationVariables[nutrient];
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
    rhs: config.vestVolumeMl,
    terms: vestVariables.map((variable) => [variable.name, 1]),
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
        ...waterSlots.map((variable) => [variable.name, 1]),
        [solidVariable.name, -getSolidUnit(solidVariable.item).waterNeededMl],
      ],
    });
  });

  const potentialEventTimes = [
    ...bottleEvents.map((event) => event.tMin),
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
    const carbsFixed = bottleEvents
      .filter((event) => isInRollingWindow(event.tMin, time, config.rollingWindowMin))
      .reduce((sum, event) => sum + event.carbs * event.qty, 0);
    const fluidFixed = bottleEvents
      .filter((event) => isInRollingWindow(event.tMin, time, config.rollingWindowMin))
      .reduce((sum, event) => sum + event.fluid * event.qty, 0);
    const terms = [
      ...cumulativeTerms("carbs", time, windowStart).filter(([name]) => name).map(([name, coefficient]) => [name, coefficient]),
      ...cumulativeTerms("fluid", time, windowStart).filter(([name]) => name).map(([name, coefficient]) => [name, -coefficient * config.concentrationCapPct / 100]),
    ];
    const fixedConcentration = carbsFixed - fluidFixed * config.concentrationCapPct / 100;
    rows.push({ name: `concentration_${index}`, time, relation: "<=", rhs: -fixedConcentration, terms });
  }

  const objectiveTerms = Object.entries(deviationVariables).map(([nutrient, name]) => {
    // Carbohydrates lead the pacing objective; sodium and fluid stay normalized.
    const priority = nutrient === "carbs" ? 10 : 1;
    const scale = priority / Math.max(1, targetTotals[nutrient]);
    return [name, scale];
  });
  const bounds = [
    ...solidVariables.map((variable) => `${variable.name} <= ${numberText(Math.floor(variable.item.stock / variable.item.portion))}`),
    ...saltVariables.map((variable) => `${variable.name} <= 1`),
  ];
  const integerVariables = variables.filter((variable) => variable.kind !== "vest").map((variable) => variable.name);
  const lp = [
    "Minimize",
    ` objective: ${expression(objectiveTerms)}`,
    "Subject To",
    ...rows.map((row) => ` ${row.name}: ${expression(row.terms)} ${row.relation} ${numberText(row.rhs)}`),
    "Bounds",
    ...bounds.map((bound) => ` ${bound}`),
    "Generals",
    ...integerVariables.map((name) => ` ${name}`),
    "End",
  ].join("\n");
  return { lp, variables, rows, evaluationTimes, bottleEvents };
}

export function optimizeSchedule(config, highs) {
  const validationErrors = validateConfig(config);
  if (validationErrors.length) throw new Error(validationErrors.join(" "));
  const diagnosis = diagnoseTargets(config);
  if (diagnosis.issues.length) {
    return { status: "infeasible", reason: diagnosis.issues.map((issue) => issue.message).join(" "), issues: diagnosis.issues };
  }
  if (!highs || typeof highs.solve !== "function") throw new Error("The HiGHS solver is not initialized.");

  const { lp, variables, bottleEvents } = buildLinearModel(config);
  const startedAt = performance.now();
  const result = highs.solve(lp, { output_flag: false, mip_rel_gap: 0.01 });
  const solveMs = performance.now() - startedAt;
  if (result.Status !== "Optimal") {
    return {
      status: result.Status === "Infeasible" ? "infeasible" : "error",
      reason: `Optimizer ended with status: ${result.Status}. No valid schedule was returned.`,
      solveMs,
    };
  }

  const events = [...bottleEvents];
  for (const variable of variables) {
    if (variable.kind === "vest") {
      const fluidMl = result.Columns[variable.name]?.Primal || 0;
      if (fluidMl <= 0) continue;
      events.push({
        tMin: variable.slot * config.slotMin,
        itemId: "vest",
        label: "Vest water",
        kind: "water",
        qty: fluidMl,
        carbs: 0,
        sodium: 0,
        fluid: 1,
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
