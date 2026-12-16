import { durationsDiffer, validateConfig } from "./scheduler.js";

/** 2: each bottle carries its own carbs, sodium and sips. Version 1 documents are not read. */
export const PLAN_SCHEMA_VERSION = 2;
export const SOLVER_VERSION = "highs-js-1.16.0";

export function validatePlanDocument(document) {
  if (!document || typeof document !== "object" || document.schemaVersion !== PLAN_SCHEMA_VERSION) {
    throw new Error("Unsupported nutrition plan version.");
  }
  if (typeof document.solverVersion !== "string" || !document.solverVersion) {
    throw new Error("The nutrition plan has no solver version.");
  }
  const config = document.config;
  if (!config || typeof config !== "object") throw new Error("The nutrition plan has no configuration.");
  if (!Number.isFinite(config.durationMin) || config.durationMin < 1 || config.durationMin > 1440) {
    throw new Error("Nutrition duration must be between 1 minute and 24 hours.");
  }
  if (!Array.isArray(config.solids) || config.solids.some((item) =>
    !item || typeof item.id !== "string" || typeof item.label !== "string")) {
    throw new Error("The nutrition plan contains invalid inventory.");
  }
  if (!Array.isArray(config.bottles) || config.bottles.some((bottle) => !bottle || typeof bottle !== "object")
    || !Array.isArray(config.targets) || config.targets.some((target) => !target || typeof target !== "object")) {
    throw new Error("The nutrition plan contains invalid inputs.");
  }
  const errors = validateConfig(config);
  if (errors.length) throw new Error(errors.join(" "));
  let end = 0;
  for (const target of config.targets) {
    if (!Number.isFinite(target.startMin) || !Number.isFinite(target.endMin)
      || target.startMin !== end || target.endMin <= target.startMin) {
      throw new Error("Nutrition target intervals must be contiguous.");
    }
    end = target.endMin;
  }
  if (Math.abs(end - config.durationMin) > 1e-6) {
    throw new Error("Nutrition targets must cover the entire split.");
  }
  if (!Array.isArray(document.events) || !Number.isFinite(document.solveMs) || document.solveMs < 0) {
    throw new Error("The nutrition plan has an invalid schedule.");
  }
  for (const event of document.events) {
    if (!event || !["sip", "solid", "salt", "water"].includes(event.kind)
      || typeof event.itemId !== "string" || typeof event.label !== "string"
      || !Number.isFinite(event.tMin) || event.tMin < 0 || event.tMin >= config.durationMin
      || !Number.isFinite(event.qty) || event.qty <= 0
      || ["carbs", "sodium", "fluid"].some((key) => !Number.isFinite(event[key]) || event[key] < 0)
      || (event.kind === "sip" && (!Number.isInteger(event.bottleNumber) || event.bottleNumber < 1))) {
      throw new Error("The nutrition plan contains an invalid event.");
    }
  }
  return document;
}

/**
 * True when a saved plan's schedule was solved for a different split duration
 * (e.g. the rider's pace changed after optimizing). Its targets and inventory
 * still apply; only the timed events need optimizing again.
 */
export function isPlanStale(document, durationMin) {
  return durationsDiffer(validatePlanDocument(document).config.durationMin, durationMin);
}

export function createPlanDocument(config, result) {
  if (result.status !== "feasible") throw new Error("Only a feasible optimized plan can be saved.");
  return validatePlanDocument(JSON.parse(JSON.stringify({
    schemaVersion: PLAN_SCHEMA_VERSION,
    solverVersion: SOLVER_VERSION,
    config,
    events: result.events,
    solveMs: result.solveMs,
  })));
}
