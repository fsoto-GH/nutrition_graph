import { bottleLabel, bottleSlotLimit, MAX_VEST_SIPS_PER_SLOT, targetCumulative, waterNeededForCarbs } from "./scheduler.js";
import { formatVolume, formatVolumeNumber, fromDisplay, inputValue, volumeUnit } from "./units.js";

/**
 * Section 02 inventory: what the rider carries, kept as plain state and
 * rendered from it. Three groups: bottles (ordered), solid fuel (unordered),
 * and the vest plus sodium-only items. All volumes are millilitres.
 */

export const DEFAULT_VEST_SIP_ML = 30;

/**
 * Presets offered in each group's picker. `make()` returns a fresh item.
 * A mix bottle, gels, chews and other solids start blank: their values come
 * from the rider's own products. Store-bought drinks start from typical
 * 20 oz / 450 ml bottles; riders should check the label.
 */
export const PRESETS = {
  bottle: { group: "bottles", label: "Mix bottle", make: () => ({ label: "", volumeMl: NaN, carbs: 0, sodium: 0, sips: 12, bought: false }) },
  "sports-drink": { group: "bottles", label: "Sports drink", make: () => ({ label: "Sports drink", volumeMl: 591, carbs: 36, sodium: 270, sips: 12, bought: true }) },
  soda: { group: "bottles", label: "Soda", make: () => ({ label: "Soda", volumeMl: 591, carbs: 65, sodium: 70, sips: 12, bought: true }) },
  juice: { group: "bottles", label: "Juice", make: () => ({ label: "Juice", volumeMl: 450, carbs: 50, sodium: 10, sips: 10, bought: true }) },
  water: { group: "bottles", label: "Plain water", make: () => ({ label: "Water", volumeMl: 621, carbs: 0, sodium: 0, sips: 12, bought: false }) },
  gel: { group: "solids", label: "Gels", make: () => ({ label: "Gel", type: "solid", carbs: 0, sodium: 0, stock: 1, portion: 1, minGapMin: 0, bought: false }) },
  chew: { group: "solids", label: "Chews", make: () => ({ label: "Chews", type: "solid", carbs: 0, sodium: 0, stock: 1, portion: 0.5, minGapMin: 0, bought: false }) },
  "other-solid": { group: "solids", label: "Other solid", make: () => ({ label: "Other solid", type: "solid", carbs: 0, sodium: 0, stock: 1, portion: 1, minGapMin: 0, bought: false }) },
  vest: { group: "extras", label: "Hydration Vest", make: () => ({ volumeMl: 2000, sipMl: DEFAULT_VEST_SIP_ML }) },
  salt: { group: "extras", label: "Salt tabs", make: () => ({ label: "Salt tab", type: "salt", carbs: 0, sodium: 250, stock: 4, portion: 1, minGapMin: 0, bought: false }) },
  "other-sodium": { group: "extras", label: "Other (sodium only)", make: () => ({ label: "Electrolyte", type: "salt", carbs: 0, sodium: 200, stock: 2, portion: 1, minGapMin: 0, bought: false }) },
};

const GROUPS = [
  { key: "bottles", title: "Bottles", note: "Drunk in this order, top to bottom. Drag ⠿ or use the arrow keys on it to reorder." },
  { key: "solids", title: "Solid fuel", note: "No set order: the optimizer picks when each one is eaten." },
  { key: "extras", title: "Vest & sodium", note: "Plain water to wash down solids, plus sodium-only items." },
];

export function emptyInventory() {
  return { bottles: [], solids: [], salts: [], vest: null, editing: null };
}

export function isEmpty(state) {
  return !state.bottles.length && !state.solids.length && !state.salts.length && !state.vest;
}

function nextId(state, prefix) {
  const used = new Set([...state.bottles, ...state.solids, ...state.salts].map((item) => item.id));
  let n = 1;
  while (used.has(`${prefix}-${n}`)) n += 1;
  return `${prefix}-${n}`;
}

/** Add a preset and return the new item's id (the vest's id is "vest"). */
export function addPreset(state, presetKey) {
  const preset = PRESETS[presetKey];
  if (!preset) throw new Error(`Unknown item type: ${presetKey}`);
  const values = preset.make();
  if (presetKey === "vest") {
    if (state.vest) return "vest";
    state.vest = values;
    return "vest";
  }
  if (preset.group === "bottles") {
    const item = { id: nextId(state, "bottle"), ...values };
    state.bottles.push(item);
    return item.id;
  }
  const list = values.type === "salt" ? state.salts : state.solids;
  const item = { id: nextId(state, values.type === "salt" ? "sodium" : "solid"), ...values };
  list.push(item);
  return item.id;
}

/** Where an id lives: { list, index } for list items, { vest: true } for the vest. */
export function locate(state, id) {
  if (id === "vest") return state.vest ? { vest: true } : null;
  for (const key of ["bottles", "solids", "salts"]) {
    const index = state[key].findIndex((item) => item.id === id);
    if (index >= 0) return { key, list: state[key], index };
  }
  return null;
}

export function findItem(state, id) {
  const place = locate(state, id);
  if (!place) return null;
  return place.vest ? state.vest : place.list[place.index];
}

export function removeItem(state, id) {
  const place = locate(state, id);
  if (!place) return;
  if (place.vest) state.vest = null;
  else place.list.splice(place.index, 1);
  if (state.editing === id) state.editing = null;
}

/** Copy a list item right after itself; returns the copy's id. */
export function duplicateItem(state, id) {
  const place = locate(state, id);
  if (!place || place.vest) return null;
  const source = place.list[place.index];
  const prefix = place.key === "bottles" ? "bottle" : place.key === "salts" ? "sodium" : "solid";
  const copy = { ...source, id: nextId(state, prefix) };
  place.list.splice(place.index + 1, 0, copy);
  return copy.id;
}

/** Move a bottle to `toIndex` (clamped). Only bottles have an order. */
export function moveBottle(state, id, toIndex) {
  const from = state.bottles.findIndex((bottle) => bottle.id === id);
  if (from < 0) return;
  const [bottle] = state.bottles.splice(from, 1);
  state.bottles.splice(Math.max(0, Math.min(toIndex, state.bottles.length)), 0, bottle);
}

/** Fields held in millilitres; inputs show them in the display units. */
const VOLUME_FIELDS = new Set(["volumeMl", "sipMl"]);

/**
 * Set one field from an input's raw value. Text fields stay strings; others
 * become numbers (NaN when blank). Volumes typed in `units` are stored in ml.
 */
export function setField(state, id, field, raw, units = "ml") {
  const item = findItem(state, id);
  if (!item || !(field in item)) return;
  if (field === "label") item[field] = String(raw);
  else if (field === "bought") item[field] = raw === true || raw === "1" || raw === "true";
  else if (raw === "") item[field] = NaN;
  else item[field] = VOLUME_FIELDS.has(field) ? fromDisplay(Number(raw), units) : Number(raw);
}

/** Plans store `bought: true` only; an item without it is carried from the start. */
const boughtFlag = (bought) => (bought ? { bought: true } : {});

/** The inventory part of a NutritionConfig. */
export function inventoryConfig(state) {
  return {
    bottles: state.bottles.map(({ id, label, volumeMl, carbs, sodium, sips, bought }) => ({
      id, ...(label?.trim() ? { label: label.trim() } : {}), volumeMl, carbs, sodium, sips, ...boughtFlag(bought),
    })),
    solids: [
      ...state.solids.map(({ bought, ...item }) => ({ ...item, waterNeededMl: waterNeededForCarbs(item.carbs), ...boughtFlag(bought) })),
      ...state.salts.map(({ bought, ...item }) => ({ ...item, carbs: 0, portion: 1, waterNeededMl: 0, ...boughtFlag(bought) })),
    ],
    vestVolumeMl: state.vest ? state.vest.volumeMl : 0,
    vestSipMl: state.vest ? state.vest.sipMl : DEFAULT_VEST_SIP_ML,
  };
}

/** Inventory state from a NutritionConfig (or the inventory part of one). */
export function inventoryFromConfig(config) {
  const state = emptyInventory();
  for (const [index, bottle] of (config.bottles ?? []).entries()) {
    state.bottles.push({
      id: typeof bottle.id === "string" && bottle.id ? bottle.id : `bottle-${index + 1}`,
      label: typeof bottle.label === "string" ? bottle.label : "",
      volumeMl: bottle.volumeMl, carbs: bottle.carbs, sodium: bottle.sodium, sips: bottle.sips,
      bought: bottle.bought === true,
    });
  }
  for (const [index, item] of (config.solids ?? []).entries()) {
    const { waterNeededMl, ...rest } = item;
    const entry = { ...rest, id: typeof item.id === "string" && item.id ? item.id : `item-${index + 1}`, bought: item.bought === true };
    (item.type === "salt" ? state.salts : state.solids).push(entry);
  }
  if (config.vestVolumeMl > 0) state.vest = { volumeMl: config.vestVolumeMl, sipMl: config.vestSipMl ?? DEFAULT_VEST_SIP_ML };
  return state;
}

/** Everything packed, counting full bottles and full stock. */
export function packedTotals(state) {
  const bottles = state.bottles.reduce((sum, b) => ({
    carbs: sum.carbs + num(b.carbs), sodium: sum.sodium + num(b.sodium), fluidMl: sum.fluidMl + num(b.volumeMl),
  }), { carbs: 0, sodium: 0, fluidMl: 0 });
  const eaten = [...state.solids, ...state.salts].reduce((sum, item) => ({
    carbs: sum.carbs + (item.type === "salt" ? 0 : num(item.carbs) * num(item.stock)),
    sodium: sum.sodium + num(item.sodium) * num(item.stock),
  }), { carbs: 0, sodium: 0 });
  return {
    carbs: bottles.carbs + eaten.carbs,
    sodium: bottles.sodium + eaten.sodium,
    fluidMl: bottles.fluidMl + (state.vest ? num(state.vest.volumeMl) : 0),
  };
}

export function neededTotals(targets, durationMin) {
  return {
    carbs: targetCumulative(targets, durationMin, "carbs"),
    sodium: targetCumulative(targets, durationMin, "sodium"),
    fluidMl: targetCumulative(targets, durationMin, "fluid"),
  };
}

/** Salt tabs that would close a sodium shortfall, or null when there is none. */
export function sodiumSuggestion(state, needed) {
  const short = needed.sodium - (needed.makeUp?.sodium ?? 0) - packedTotals(state).sodium;
  if (!(short > 0.5)) return null;
  const tab = state.salts.find((item) => num(item.sodium) > 0);
  const perTab = tab ? num(tab.sodium) : PRESETS.salt.make().sodium;
  return { shortMg: short, tabs: Math.ceil(short / perTab), perTabMg: perTab, itemId: tab?.id ?? null };
}

/** Close the sodium shortfall: raise the first salt item's stock, or add salt tabs. */
export function applySodiumSuggestion(state, needed) {
  const suggestion = sodiumSuggestion(state, needed);
  if (!suggestion) return null;
  if (suggestion.itemId) {
    const item = findItem(state, suggestion.itemId);
    item.stock = num(item.stock) + suggestion.tabs;
    return item.id;
  }
  const id = addPreset(state, "salt");
  findItem(state, id).stock = suggestion.tabs;
  return id;
}

function num(value) {
  return Number.isFinite(value) ? value : 0;
}

/* ---------- saved items ---------- */

/**
 * Saved items are single units the rider reuses across plans: what an item
 * is, not how many are packed. Kinds: "bottle", "solid", "salt". The vest is
 * not saved: there is only ever one.
 */
const SAVED_FIELDS = {
  bottle: ["label", "volumeMl", "carbs", "sodium", "sips", "bought"],
  solid: ["label", "carbs", "sodium", "portion", "minGapMin", "bought"],
  salt: ["label", "sodium", "minGapMin", "bought"],
};

/** A saved field's value from any source: names trimmed; `bought` true or left out (older saves have none). */
function savedField(field, value) {
  if (field === "label") return String(value ?? "").trim();
  if (field === "bought") return value === true || value === 1 ? true : undefined;
  return value;
}

/** Fill `values` with the saved fields of `kind` read from `source`, leaving out an unset `bought`. */
function readSavedFields(values, kind, source) {
  for (const field of SAVED_FIELDS[kind]) {
    const value = savedField(field, source[field]);
    if (value !== undefined || field !== "bought") values[field] = value;
  }
  return values;
}
const SAVED_GROUP = { bottle: "bottles", solid: "solids", salt: "extras" };

/** The saved-item kind of a packed item, or null for the vest. */
export function savedKind(state, id) {
  const place = locate(state, id);
  if (!place || place.vest) return null;
  return place.key === "bottles" ? "bottle" : place.key === "salts" ? "salt" : "solid";
}

/** A packed item's identity as a saved item (no id, no stock), or null for the vest. */
export function savedValues(state, id) {
  const kind = savedKind(state, id);
  if (!kind) return null;
  const item = findItem(state, id);
  const values = { kind };
  readSavedFields(values, kind, item);
  return values;
}

/** Why `values` cannot be saved, or null when it can. */
export function savedItemProblem(values) {
  const fields = SAVED_FIELDS[values?.kind];
  if (!fields) return "Unknown saved item.";
  const nonNegative = (field) => Number.isFinite(values[field]) && values[field] >= 0;
  // Bottles may stay unnamed ("Bottle 2"); everything else needs a name for its cues.
  if (values.kind !== "bottle" && !(typeof values.label === "string" && values.label.trim())) return "Give it a name first.";
  if (values.kind === "bottle") {
    if (!(Number.isFinite(values.volumeMl) && values.volumeMl > 0)) return "Enter a positive volume first.";
    if (!(Number.isInteger(values.sips) && values.sips >= 1)) return "Sips must be a positive whole number.";
  }
  if (values.kind === "solid" && ![1, 0.5].includes(values.portion)) return "Portion must be whole or half.";
  for (const field of ["carbs", "sodium", "minGapMin"]) {
    if (fields.includes(field) && !nonNegative(field)) return "Carbs, sodium and gap must be zero or more.";
  }
  return null;
}

const sameName = (a, b) => String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();

function sameValues(a, b) {
  if (a.kind !== b.kind) return false;
  return SAVED_FIELDS[a.kind].every((field) => (
    field === "label" ? sameName(a.label, b.label) : field === "bought" ? Boolean(a.bought) === Boolean(b.bought) : a[field] === b[field]
  ));
}

/** The saved item with exactly these values, if any. */
export function findSaved(saved, values) {
  return values ? saved.find((item) => sameValues(item, values)) ?? null : null;
}

function nextSavedId(saved) {
  const used = new Set(saved.map((item) => item.id));
  let n = 1;
  while (used.has(`saved-${n}`)) n += 1;
  return `saved-${n}`;
}

/**
 * Valid saved items from untrusted input (storage or a host), with unique ids.
 * Entries that are not valid are dropped.
 */
export function normalizeSavedItems(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const entry of list) {
    const fields = SAVED_FIELDS[entry?.kind];
    if (!fields) continue;
    const values = { kind: entry.kind };
    readSavedFields(values, entry.kind, entry);
    if (savedItemProblem(values) || findSaved(out, values)) continue;
    const id = typeof entry.id === "string" && entry.id && !out.some((item) => item.id === entry.id) ? entry.id : nextSavedId(out);
    out.push({ id, ...values });
  }
  return out;
}

/**
 * Save the packed item `id`. Returns `{ items, item, existing, renamedFrom }`
 * with a new list, or `{ error }`. Identical values reuse the saved item. A
 * name already saved with other values gets a number ("Gel 2"), and the
 * packed item is renamed to match so the two stay told apart.
 */
export function saveItem(saved, state, id) {
  const values = savedValues(state, id);
  if (!values) return { error: "This item can't be saved." };
  const problem = savedItemProblem(values);
  if (problem) return { error: problem };
  const match = findSaved(saved, values);
  if (match) return { items: saved, item: match, existing: true };
  let renamedFrom = null;
  if (nameTaken(saved, values)) {
    renamedFrom = values.label;
    values.label = freeName(saved, values);
    findItem(state, id).label = values.label;
  }
  const item = { id: nextSavedId(saved), ...values };
  return { items: [...saved, item], item, existing: false, renamedFrom };
}

export function unsaveItem(saved, savedId) {
  return saved.filter((item) => item.id !== savedId);
}

/** True when another saved item of the same kind already uses `values.label`. */
function nameTaken(saved, values, exceptId = null) {
  return Boolean(values.label) && saved.some((item) => item.id !== exceptId && item.kind === values.kind && sameName(item.label, values.label));
}

/** `values.label` with the lowest number that makes it unique: "Gel 2", "Gel 3"… */
function freeName(saved, values) {
  let n = 2;
  while (nameTaken(saved, { ...values, label: `${values.label} ${n}` })) n += 1;
  return `${values.label} ${n}`;
}

/**
 * Replace a saved item's values. Returns `{ items }` or `{ error }`: edits
 * are explicit, so a clash is reported rather than renamed.
 */
export function updateSaved(saved, savedId, values) {
  const current = saved.find((item) => item.id === savedId);
  if (!current) return { error: "That saved item no longer exists." };
  const next = { kind: current.kind };
  readSavedFields(next, current.kind, values);
  const problem = savedItemProblem(next);
  if (problem) return { error: problem };
  const twin = saved.find((item) => item.id !== savedId && sameValues(item, next));
  if (twin) return { error: `Same values as “${savedLabel(twin)}”, which is already saved.` };
  if (nameTaken(saved, next, savedId)) return { error: `Another saved item is called “${next.label}”.` };
  return { items: saved.map((item) => (item.id === savedId ? { id: savedId, ...next } : item)) };
}

/**
 * Add imported items to the list. Invalid entries are dropped, identical
 * ones skipped, and clashing names numbered. Returns `{ items, added, skipped }`.
 */
export function mergeSaved(saved, incoming) {
  const items = [...saved];
  let added = 0;
  let skipped = 0;
  for (const entry of normalizeSavedItems(incoming)) {
    const { id, ...values } = entry;
    if (findSaved(items, values)) {
      skipped += 1;
      continue;
    }
    if (nameTaken(items, values)) values.label = freeName(items, values);
    items.push({ id: nextSavedId(items), ...values });
    added += 1;
  }
  return { items, added, skipped };
}

/** Items from an exported file: the export object, or a bare array. Null when neither. */
export function savedItemsFromFile(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  const list = Array.isArray(data) ? data : data?.items;
  return Array.isArray(list) ? list : null;
}

export function savedItemsExport(saved) {
  return JSON.stringify({ format: "fuel-planner-saved-items", version: 1, items: saved }, null, 2);
}

/** Pack one of a saved item; returns the new packed item's id. */
export function addSaved(state, savedItem) {
  if (savedItem.kind === "bottle") {
    const item = { id: nextId(state, "bottle"), label: savedItem.label ?? "", volumeMl: savedItem.volumeMl, carbs: savedItem.carbs, sodium: savedItem.sodium, sips: savedItem.sips, bought: savedItem.bought === true };
    state.bottles.push(item);
    return item.id;
  }
  if (savedItem.kind === "salt") {
    const item = { id: nextId(state, "sodium"), label: savedItem.label, type: "salt", carbs: 0, sodium: savedItem.sodium, stock: 1, portion: 1, minGapMin: savedItem.minGapMin, bought: savedItem.bought === true };
    state.salts.push(item);
    return item.id;
  }
  const item = { id: nextId(state, "solid"), label: savedItem.label, type: "solid", carbs: savedItem.carbs, sodium: savedItem.sodium, stock: 1, portion: savedItem.portion, minGapMin: savedItem.minGapMin, bought: savedItem.bought === true };
  state.solids.push(item);
  return item.id;
}

/** "Bottle · 21 fl oz · 105 g · 1,200 mg", "Sprite · 20 fl oz · …", "Gel · 45 g · 0 mg", "Salt tab · 250 mg". */
export function savedLabel(item, units = "ml") {
  const bought = item.bought ? " · bought" : "";
  if (item.kind === "bottle") return `${item.label || "Bottle"} · ${formatVolume(item.volumeMl, units)} · ${formatAmount(item.carbs)} g · ${formatAmount(item.sodium)} mg${bought}`;
  if (item.kind === "salt") return `${item.label} · ${formatAmount(item.sodium)} mg${bought}`;
  return `${item.label} · ${formatAmount(item.carbs)} g · ${formatAmount(item.sodium)} mg${item.portion === 0.5 ? " · half" : ""}${bought}`;
}

/* ---------- rendering ---------- */

export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}

export function formatAmount(value) {
  if (!Number.isFinite(value)) return "–";
  return (Math.round(value * 10) / 10).toLocaleString();
}

function portionText(portion) {
  return portion === 0.5 ? "half portions" : "whole";
}

export function itemName(state, id) {
  if (id === "vest") return "Hydration Vest";
  const bottleIndex = state.bottles.findIndex((bottle) => bottle.id === id);
  if (bottleIndex >= 0) return bottleLabel(state.bottles[bottleIndex], bottleIndex);
  const item = findItem(state, id);
  return item?.label?.trim() || "Unnamed item";
}

/** One-line detail. Look-alike items stay distinct because carbs and sodium always show. */
export function itemSummary(state, id, units = "ml") {
  const item = findItem(state, id);
  if (!item) return "";
  const f = formatAmount;
  const v = (ml) => formatVolume(ml, units);
  if (id === "vest") return `${v(item.volumeMl)} water · ${v(item.sipMl)} sips`;
  const bought = item.bought ? " · bought" : "";
  if (state.bottles.includes(item)) return `${v(item.volumeMl)} · ${f(item.carbs)} g · ${f(item.sodium)} mg · ${f(item.sips)} sips${bought}`;
  if (item.type === "salt") return `×${f(item.stock)} · ${f(item.sodium)} mg${bought}`;
  return `×${f(item.stock)} · ${f(item.carbs)} g · ${f(item.sodium)} mg · ${portionText(item.portion)}${bought}`;
}

/**
 * Editors lay fields out in rows of the same four columns, so carbs, sodium
 * and the count (sips or stock) always sit in the same place. Carbs, sodium
 * and fluid inputs carry the colors of the carried-vs-needed meters.
 */
const fieldRow = (...fields) => `<div class="pack-fields">${fields.join("")}</div>`;
const NUTRIENT_CLASS = { carbs: "nutrient-carbs", sodium: "nutrient-sodium", volumeMl: "nutrient-fluid", sipMl: "nutrient-fluid" };

function fieldClass(field, extra = "") {
  const classes = [NUTRIENT_CLASS[field], extra].filter(Boolean).join(" ");
  return classes ? ` class="${classes}"` : "";
}

function numberField(id, field, label, value, attrs = 'min="0" step="any"', extra = "") {
  return `<label${fieldClass(field, extra)}>${label}<input type="number" ${attrs} value="${Number.isFinite(value) ? value : ""}" data-id="${escapeHtml(id)}" data-field="${field}"></label>`;
}

function volumeField(id, field, label, ml, units) {
  return `<label${fieldClass(field)}>${label} <span class="unit">${volumeUnit(units)}</span><input type="number" min="0" step="any" value="${inputValue(ml, units)}" data-id="${escapeHtml(id)}" data-field="${field}"></label>`;
}

/** Above this a bottle mix is saltier than most sports drinks (a note, not a limit). */
export const STRONG_SODIUM_MG_PER_L = 2000;

/** A bottle's mix: carbs as g per 100 ml (%) and sodium in mg/L. */
export function bottleMix(bottle) {
  if (!(bottle?.volumeMl > 0)) return null;
  return { carbsPct: (bottle.carbs * 100) / bottle.volumeMl, sodiumMgL: (bottle.sodium * 1000) / bottle.volumeMl };
}

/** "Mix: 6.3% carbs · 1,690 mg/L sodium." plus a hint when it is very salty. */
export function mixNote(bottle) {
  const mix = bottleMix(bottle);
  if (!mix) return "Enter its volume to see how strong the mix is.";
  const text = `Mix: ${formatAmount(mix.carbsPct)}% carbs · ${Math.round(mix.sodiumMgL).toLocaleString()} mg/L sodium.`;
  return mix.sodiumMgL > STRONG_SODIUM_MG_PER_L
    ? `${text} Saltier than most sports drinks: fine if you can drink it, since the other fluids you drink dilute it, but taste it before race day.`
    : text;
}

/** "About 375 ml of vest water after each whole one." */
export function waterNote(carbs, units = "ml") {
  if (!(carbs > 0)) return "Enter its carbs to see how much vest water to drink after it.";
  return `About ${formatVolume(waterNeededForCarbs(carbs), units)} of vest water after each whole one.`;
}

/** Where an item comes from: carried from the start (the pack list) or bought on the route. */
function sourceField(bought, attribute, bottle = false) {
  const carried = bottle ? "Mix carried from the start" : "Carried from the start";
  return `<label class="pack-field-wide">Source <span class="unit">carried items make the pack list</span><select ${attribute}><option value="0"${bought ? "" : " selected"}>${carried}</option><option value="1"${bought ? " selected" : ""}>Bought on the route</option></select></label>`;
}

function editor(state, id, units) {
  const item = findItem(state, id);
  const eid = escapeHtml(id);
  let rows;
  if (id === "vest") {
    rows = fieldRow(
      volumeField(id, "volumeMl", "Capacity", item.volumeMl, units),
      volumeField(id, "sipMl", "Reference sip", item.sipMl, units),
    ) + `<p class="pack-note">Vest water is planned in whole sips of this size, up to ${MAX_VEST_SIPS_PER_SLOT} at a time.</p>`;
  } else if (state.bottles.includes(item)) {
    rows = fieldRow(
      `<label class="pack-field-wide">Name <span class="unit">optional, e.g. Sprite; shown in cues</span><input type="text" maxlength="40" placeholder="Bottle ${state.bottles.indexOf(item) + 1}" value="${escapeHtml(item.label ?? "")}" data-id="${eid}" data-field="label"></label>`,
      volumeField(id, "volumeMl", "Volume", item.volumeMl, units),
    ) + fieldRow(
      numberField(id, "carbs", 'Carbs <span class="unit">g / bottle</span>', item.carbs),
      numberField(id, "sodium", 'Sodium <span class="unit">mg / bottle</span>', item.sodium),
      numberField(id, "sips", 'Sips <span class="unit">per bottle</span>', item.sips, 'min="1" max="48" step="1"'),
    ) + fieldRow(sourceField(item.bought, `data-id="${eid}" data-field="bought"`, true))
      + `<p class="pack-note" data-mix>${escapeHtml(mixNote(item))}</p>`;
  } else {
    const name = fieldRow(`<label class="pack-field-wide">Name <span class="unit">shown in cues</span><input type="text" maxlength="40" value="${escapeHtml(item.label ?? "")}" data-id="${eid}" data-field="label"></label>`);
    const stock = numberField(id, "stock", 'Stock <span class="unit">whole units</span>', item.stock, 'min="0" step="1"');
    if (item.type === "salt") {
      // No carbs: sodium keeps its column so it lines up with every other item.
      rows = name + fieldRow(numberField(id, "sodium", 'Sodium <span class="unit">mg each</span>', item.sodium, undefined, "pack-col-2"), stock)
        + fieldRow(sourceField(item.bought, `data-id="${eid}" data-field="bought"`));
    } else {
      rows = name
        + fieldRow(
          numberField(id, "carbs", 'Carbs <span class="unit">g each</span>', item.carbs),
          numberField(id, "sodium", 'Sodium <span class="unit">mg each</span>', item.sodium),
          stock,
        )
        + fieldRow(
          `<label>Portion <span class="unit">per cue</span><select data-id="${eid}" data-field="portion"><option value="1"${item.portion === 1 ? " selected" : ""}>Whole</option><option value="0.5"${item.portion === 0.5 ? " selected" : ""}>Half</option></select></label>`,
          numberField(id, "minGapMin", 'Minimum gap <span class="unit">minutes; 0 uses the general gap</span>', item.minGapMin),
        )
        + fieldRow(sourceField(item.bought, `data-id="${eid}" data-field="bought"`))
        + `<p class="pack-note" data-water>${escapeHtml(waterNote(item.carbs, units))}</p>`;
    }
  }
  return `<div class="pack-editor">${rows}<button type="button" class="text-button" data-action="done" data-id="${eid}">Done</button></div>`;
}

function saveButton(state, id, name, saved) {
  const isSaved = Boolean(findSaved(saved, savedValues(state, id)));
  return `<button type="button" class="pack-icon pack-save${isSaved ? " is-saved" : ""}" data-action="save" data-id="${escapeHtml(id)}" aria-pressed="${isSaved}" aria-label="${isSaved ? "Remove" : "Save"} ${name} ${isSaved ? "from saved items" : "for later"}" title="${isSaved ? "Saved: click to forget" : "Save for later"}">${isSaved ? "★" : "☆"}</button>`;
}

/** Refresh a row's star after its values change. */
export function saveButtonState(state, id, saved) {
  return Boolean(findSaved(saved, savedValues(state, id)));
}

function row(state, id, units, ctx, { ordered = false } = {}) {
  const eid = escapeHtml(id);
  const name = escapeHtml(itemName(state, id));
  const editing = state.editing === id;
  const handle = ordered
    ? `<button type="button" class="pack-handle" data-action="drag" data-id="${eid}" aria-label="Reorder ${name}. Use the up and down arrow keys, or drag.">⠿</button>`
    : "";
  const save = ctx.canSave && id !== "vest" ? saveButton(state, id, name, ctx.saved) : "";
  const duplicate = id !== "vest"
    ? `<button type="button" class="pack-icon" data-action="duplicate" data-id="${eid}" aria-label="Duplicate ${name}" title="Duplicate">⧉</button>`
    : "";
  return `<li class="pack-row${ordered ? " pack-row-ordered" : ""}${editing ? " is-editing" : ""}" data-id="${eid}">
    <div class="pack-line">${handle}<strong class="pack-name" data-name>${name}</strong><span class="pack-detail" data-summary>${escapeHtml(itemSummary(state, id, units))}</span>
      <span class="pack-actions">${save}${duplicate}<button type="button" class="pack-icon" data-action="${editing ? "done" : "edit"}" data-id="${eid}" aria-label="${editing ? "Finish editing" : "Edit"} ${name}" aria-expanded="${editing}" title="Edit">✎</button><button type="button" class="pack-icon" data-action="remove" data-id="${eid}" aria-label="Remove ${name}" title="Remove">✕</button></span>
    </div>${editing ? editor(state, id, units) : ""}</li>`;
}

function picker(id, label, options) {
  return `<div class="pack-add"><select id="${id}" aria-label="${label}" data-no-change>${options}</select><button type="button" class="button button-secondary" data-action="add" data-picker="${id}">Add</button></div>`;
}

function presetOptions(group, state) {
  return Object.entries(PRESETS)
    .filter(([, preset]) => preset.group === group)
    .map(([key, preset]) => `<option value="${key}"${key === "vest" && state.vest ? " disabled" : ""}>${preset.label}${key === "vest" && state.vest ? " (packed)" : ""}</option>`)
    .join("");
}

/** A group's picker options: saved items first (value "saved:<id>"), then presets. */
function groupOptions(group, state, ctx, units) {
  const saved = ctx.saved.filter((item) => SAVED_GROUP[item.kind] === group);
  if (!saved.length) return presetOptions(group, state);
  const savedOptions = saved.map((item) => `<option value="saved:${escapeHtml(item.id)}">${escapeHtml(savedLabel(item, units))}</option>`).join("");
  return `<optgroup label="Saved">${savedOptions}</optgroup><optgroup label="New">${presetOptions(group, state)}</optgroup>`;
}

function groupTotal(state, key, units) {
  const totals = packedTotals({ ...emptyInventory(), [key === "extras" ? "salts" : key]: state[key === "extras" ? "salts" : key], vest: key === "extras" ? state.vest : null });
  if (key === "bottles") return formatVolume(totals.fluidMl, units);
  if (key === "solids") return `${formatAmount(totals.carbs)} g`;
  return [state.vest ? formatVolume(totals.fluidMl, units) : "", totals.sodium ? `${formatAmount(totals.sodium)} mg` : ""].filter(Boolean).join(" · ");
}

function groupHtml(state, group, units, ctx) {
  const ids = group.key === "bottles" ? state.bottles.map((b) => b.id)
    : group.key === "solids" ? state.solids.map((s) => s.id)
      : [...(state.vest ? ["vest"] : []), ...state.salts.map((s) => s.id)];
  const rows = ids.map((id) => row(state, id, units, ctx, { ordered: group.key === "bottles" })).join("");
  const list = ids.length
    ? `<${group.key === "bottles" ? "ol" : "ul"} class="pack-list" data-list="${group.key}">${rows}</${group.key === "bottles" ? "ol" : "ul"}>`
    : `<p class="pack-empty">Nothing here yet.</p>`;
  const pickerLabels = { bottles: "Bottle to add", solids: "Solid fuel to add", extras: "Vest or sodium item to add" };
  return `<section class="pack-group pack-group-${group.key}" aria-label="${group.title}">
    <header class="pack-group-head"><div><h3>${escapeHtml(group.title)}</h3><p>${escapeHtml(group.note)}</p></div><span class="pack-group-total">${groupTotal(state, group.key, units)}</span></header>
    ${list}
    ${picker(`add-${group.key}`, pickerLabels[group.key], groupOptions(group.key, state, ctx, units))}
  </section>`;
}

/** `atStop`: how much of `needed` the rider makes up at the stop, so needn't carry. */
function meter(label, carried, needed, unit, amount = (value) => formatAmount(Math.round(value)), atStop = 0) {
  const ratio = needed > 0 ? Math.min(1, carried / needed) : 1;
  const tolerance = Math.max(1, needed * 0.005);
  const short = needed - atStop - carried > tolerance;
  const coveredAtStop = !short && needed - carried > tolerance;
  const mark = short ? "" : coveredAtStop ? ` · ${amount(needed - carried)} at the stop` : " ✓";
  return `<span class="pack-meter-label">${label}</span>
    <span class="pack-meter pack-meter-${label.toLowerCase()}"><span style="width:${(ratio * 100).toFixed(1)}%"></span></span>
    <span class="pack-meter-value${short ? " is-short" : ""}">${amount(carried)} / ${amount(needed)} ${unit}${mark}</span>`;
}

/** Carried vs needed. `needed` is null when the targets in 01 can't be read. */
export function renderTotals(state, needed, units = "ml") {
  if (isEmpty(state)) return "";
  if (!needed) return `<p class="pack-note">Fix the split and hourly targets above to compare what you carry against them.</p>`;
  if (!needed.carbs && !needed.sodium && !needed.fluidMl) return `<p class="pack-note">Set your hourly targets in section 01 to compare what you carry against them.</p>`;
  const carried = packedTotals(state);
  const suggestion = sodiumSuggestion(state, needed);
  const advice = suggestion
    ? `<p class="pack-advice">${formatAmount(Math.round(suggestion.shortMg))} mg short on sodium. ${suggestion.tabs} × ${formatAmount(suggestion.perTabMg)} mg salt tab${suggestion.tabs === 1 ? "" : "s"} would cover it. <button type="button" class="text-button" data-action="add-sodium">${suggestion.itemId ? "Add to stock" : "Add salt tabs"}</button></p>`
    : "";
  const bottles = state.bottles.map((b) => ({ label: b.label, sips: num(b.sips), carbs: num(b.carbs), sodium: num(b.sodium), volumeMl: num(b.volumeMl) }));
  const slotLimit = needed.slotMin && bottles.every((b) => Number.isInteger(b.sips) && b.sips > 0)
    ? bottleSlotLimit({ durationMin: needed.durationMin, slotMin: needed.slotMin, bottles }, { formatFluid: (ml) => formatVolume(ml, units) })
    : null;
  const slotAdvice = slotLimit ? `<p class="pack-advice">${escapeHtml(slotLimit)}</p>` : "";
  return `<h3>Carried vs needed for the split</h3>
    <div class="pack-meters">${meter("Carbs", carried.carbs, needed.carbs, "g", undefined, needed.makeUp?.carbs)}${meter("Sodium", carried.sodium, needed.sodium, "mg", undefined, needed.makeUp?.sodium)}${meter("Fluid", carried.fluidMl, needed.fluidMl, volumeUnit(units), (ml) => formatVolumeNumber(ml, units), needed.makeUp?.fluidMl)}</div>${slotAdvice}${advice}`;
}

const LIBRARY_GROUPS = [["bottle", "Bottles"], ["solid", "Solid fuel"], ["salt", "Sodium"]];

function savedEditor(item, units, error) {
  const sid = escapeHtml(item.id);
  const num = (field, label, attrs = 'min="0" step="any"', extra = "") => `<label${fieldClass(field, extra)}>${label}<input type="number" ${attrs} value="${Number.isFinite(item[field]) ? item[field] : ""}" data-saved-field="${field}"></label>`;
  const name = (hint, placeholder = "") => fieldRow(`<label class="pack-field-wide">Name <span class="unit">${hint}</span><input type="text" maxlength="40"${placeholder ? ` placeholder="${placeholder}"` : ""} value="${escapeHtml(item.label ?? "")}" data-saved-field="label"></label>`);
  const gap = (hint) => num("minGapMin", `Minimum gap <span class="unit">${hint}</span>`);
  let rows;
  if (item.kind === "bottle") {
    rows = fieldRow(
      `<label class="pack-field-wide">Name <span class="unit">optional, e.g. Sprite; shown in cues</span><input type="text" maxlength="40" placeholder="Bottle" value="${escapeHtml(item.label ?? "")}" data-saved-field="label"></label>`,
      `<label class="nutrient-fluid">Volume <span class="unit">${volumeUnit(units)}</span><input type="number" min="0" step="any" value="${inputValue(item.volumeMl, units)}" data-shown="${inputValue(item.volumeMl, units)}" data-ml="${item.volumeMl}" data-saved-field="volumeMl"></label>`,
    ) + fieldRow(
      num("carbs", 'Carbs <span class="unit">g / bottle</span>'),
      num("sodium", 'Sodium <span class="unit">mg / bottle</span>'),
      num("sips", 'Sips <span class="unit">per bottle</span>', 'min="1" max="48" step="1"'),
    ) + fieldRow(sourceField(item.bought, 'data-saved-field="bought"', true));
  } else if (item.kind === "salt") {
    rows = name("shown in cues")
      + fieldRow(num("sodium", 'Sodium <span class="unit">mg each</span>', undefined, "pack-col-2"))
      + fieldRow(gap("minutes"))
      + fieldRow(sourceField(item.bought, 'data-saved-field="bought"'));
  } else {
    rows = name("shown in cues")
      + fieldRow(num("carbs", 'Carbs <span class="unit">g each</span>'), num("sodium", 'Sodium <span class="unit">mg each</span>'))
      + fieldRow(
        `<label>Portion <span class="unit">per cue</span><select data-saved-field="portion"><option value="1"${item.portion === 1 ? " selected" : ""}>Whole</option><option value="0.5"${item.portion === 0.5 ? " selected" : ""}>Half</option></select></label>`,
        gap("minutes; 0 uses the general gap"),
      )
      + fieldRow(sourceField(item.bought, 'data-saved-field="bought"'));
  }
  const problem = error ? `<p class="pack-advice" role="alert">${escapeHtml(error)}</p>` : "";
  return `<div class="pack-editor" data-saved-form="${sid}">${rows}${problem}
    <div class="pack-editor-actions"><button type="button" class="text-button" data-action="update-saved" data-saved-id="${sid}">Save changes</button><button type="button" class="text-button text-button-quiet" data-action="cancel-saved" data-saved-id="${sid}">Cancel</button></div></div>`;
}

function savedRow(item, units, ctx) {
  const sid = escapeHtml(item.id);
  const [name, ...rest] = savedLabel(item, units).split(" · ");
  const editing = ctx.editingSaved === item.id;
  const label = escapeHtml(savedLabel(item, units));
  return `<li class="pack-row${editing ? " is-editing" : ""}" data-saved-row="${sid}">
    <div class="pack-line"><strong class="pack-name">${escapeHtml(name)}</strong><span class="pack-detail">${escapeHtml(rest.join(" · "))}</span>
      <span class="pack-actions"><button type="button" class="pack-icon" data-action="add-saved" data-saved-id="${sid}" aria-label="Pack one ${label}" title="Pack one">+</button><button type="button" class="pack-icon" data-action="${editing ? "cancel-saved" : "edit-saved"}" data-saved-id="${sid}" aria-label="${editing ? "Stop editing" : "Edit"} saved ${label}" aria-expanded="${editing}" title="Edit">✎</button><button type="button" class="pack-icon" data-action="forget-saved" data-saved-id="${sid}" aria-label="Forget saved ${label}" title="Forget">✕</button></span>
    </div>${editing ? savedEditor(item, units, ctx.savedError) : ""}</li>`;
}

/** "Saved items": a closed-by-default list to pack, edit, forget, export and import saved items. */
export function renderLibrary(units, ctx) {
  const saved = ctx.saved;
  const groups = LIBRARY_GROUPS
    .map(([kind, title]) => [title, saved.filter((item) => item.kind === kind)])
    .filter(([, items]) => items.length)
    .map(([title, items]) => `<h4>${title}</h4><ul class="pack-list">${items.map((item) => savedRow(item, units, ctx)).join("")}</ul>`)
    .join("");
  const body = groups || `<p class="pack-empty">Star ☆ a packed item to save it here, or import a list.</p>`;
  const clear = !saved.length ? ""
    : ctx.confirmClear
      ? `<span class="pack-confirm">Forget all ${saved.length}? <button type="button" class="text-button text-button-danger" data-action="clear-saved">Forget all</button><button type="button" class="text-button text-button-quiet" data-action="keep-saved">Keep</button></span>`
      : `<button type="button" class="text-button text-button-quiet" data-action="clear-saved">Clear all…</button>`;
  return `<details class="pack-library" data-library data-no-change${ctx.libraryOpen ? " open" : ""}>
    <summary>Saved items (${saved.length})</summary>
    <div class="pack-library-body">${body}
      <div class="pack-library-actions">
        <button type="button" class="text-button" data-action="export-saved"${saved.length ? "" : " disabled"}>Export</button>
        <button type="button" class="text-button" data-action="import-saved">Import</button>
        <input type="file" id="saved-import-file" accept="application/json,.json" hidden aria-hidden="true" tabindex="-1">
        ${clear}
      </div>
    </div>
  </details>`;
}

/**
 * The whole of section 02's item area. `ctx`: `saved` items, `canSave` (show
 * the ☆ buttons and the "Saved items" list), `lastSetup` (offer "Load last
 * setup"), a `notice`, and the saved list's state: `libraryOpen`,
 * `editingSaved` (an id), `savedError`, `confirmClear`.
 */
export function renderInventory(state, needed, units = "ml", ctx = {}) {
  const context = { saved: [], canSave: false, lastSetup: false, notice: "", libraryOpen: false, editingSaved: null, savedError: "", confirmClear: false, ...ctx };
  const library = context.canSave ? renderLibrary(units, context) : "";
  const notice = context.notice ? `<p class="pack-notice-bar" role="status">${escapeHtml(context.notice)}</p>` : "";
  if (isEmpty(state)) {
    const options = GROUPS.map((group) => `<optgroup label="${escapeHtml(group.title)}">${presetOptions(group.key, state)}</optgroup>`).join("");
    const last = context.lastSetup
      ? `<button type="button" class="button button-secondary pack-last" data-action="load-last">Load last setup</button>`
      : "";
    const tiles = context.saved.length
      ? `<div class="pack-saved"><h4>Saved items</h4><div class="pack-tiles">${context.saved.map((item) => `<button type="button" class="pack-tile" data-action="add-saved" data-saved-id="${escapeHtml(item.id)}">+ ${escapeHtml(savedLabel(item, units))}</button>`).join("")}</div></div>`
      : "";
    return `${notice}<div class="pack-empty-state">
      <h3>Nothing packed yet</h3>
      <p>Add what you'll carry, then fill in its carbs and sodium from the label.</p>
      ${last}${tiles}
      ${picker("add-any", "Item to add", options)}
    </div>${library}`;
  }
  return `${notice}<div class="pack-totals" data-totals aria-live="polite">${renderTotals(state, needed, units)}</div>
    ${GROUPS.map((group) => groupHtml(state, group, units, context)).join("")}${library}`;
}
