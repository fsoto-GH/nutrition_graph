/**
 * Display units for volumes. Everything is stored and solved in millilitres;
 * these helpers convert only at the edges (inputs, labels, exports).
 *   "ml":   ml for volumes, L for sweat rate and fluid deficit
 *   "floz": US fluid ounces for all of them
 * Sweat sodium stays mg/L in both, as sweat tests report it.
 */
export const UNITS = ["ml", "floz"];
export const ML_PER_FL_OZ = 29.5735295625;

export function normalizeUnits(value) {
  return UNITS.includes(value) ? value : "ml";
}

/** Millilitres → the number shown for `units`. */
export function toDisplay(ml, units) {
  return units === "floz" ? ml / ML_PER_FL_OZ : ml;
}

/** A number typed in `units` → millilitres. */
export function fromDisplay(value, units) {
  return units === "floz" ? value * ML_PER_FL_OZ : value;
}

export function volumeUnit(units) {
  return units === "floz" ? "fl oz" : "ml";
}

/** Value for an input: whole ml, or fl oz to one decimal. Keeps exact ml values as they are. */
export function inputValue(ml, units) {
  if (!Number.isFinite(ml)) return "";
  return units === "floz" ? String(Math.round(toDisplay(ml, units) * 10) / 10) : String(ml);
}

/** The number alone: whole ml, or fl oz to one decimal. */
export function formatVolumeNumber(ml, units, decimals = units === "floz" ? 1 : 0) {
  if (!Number.isFinite(ml)) return "–";
  return (Math.round(toDisplay(ml, units) * 10 ** decimals) / 10 ** decimals).toLocaleString();
}

/** "621 ml" / "21 fl oz". Pass `{ rate: true }` for "/h". */
export function formatVolume(ml, units, { rate = false, decimals } = {}) {
  return `${formatVolumeNumber(ml, units, decimals)} ${volumeUnit(units)}${rate ? "/h" : ""}`;
}

/** Sweat rate and fluid deficit: litres in "ml" mode, fl oz otherwise. */
export function largeVolumeUnit(units) {
  return units === "floz" ? "fl oz" : "L";
}

export function largeToMl(value, units) {
  return units === "floz" ? value * ML_PER_FL_OZ : value * 1000;
}

export function mlToLarge(ml, units) {
  return units === "floz" ? ml / ML_PER_FL_OZ : ml / 1000;
}
