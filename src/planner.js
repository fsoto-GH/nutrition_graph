import loadHighs from "highs";
import highsWasmUrl from "highs/runtime?url";
import {
  bottleLabel,
  buildGreedySchedule,
  diagnoseTargets,
  durationsDiffer,
  endShortfall,
  formatDuration,
  formatTime,
  fuelEnd,
  MAX_DURATION_MIN,
  rebaseConfig,
  rebaseTargets,
  summarizeSchedule,
  targetCumulative,
  validateConfig,
} from "./scheduler.js";
import {
  addPreset,
  addSaved,
  applySodiumSuggestion,
  duplicateItem,
  emptyInventory,
  findItem,
  inventoryConfig,
  inventoryFromConfig,
  isEmpty,
  itemName,
  itemSummary,
  moveBottle,
  neededTotals,
  normalizeSavedItems,
  removeItem,
  renderInventory,
  renderTotals,
  saveButtonState,
  saveItem,
  savedValues,
  findSaved,
  mergeSaved,
  savedItemsExport,
  savedItemsFromFile,
  setField,
  unsaveItem,
  updateSaved,
  waterNote,
  mixNote,
  bottleMix,
  STRONG_SODIUM_MG_PER_L,
} from "./inventory.js";
import { optimizeSchedule } from "./optimizer.js";
import {
  formatVolume,
  formatVolumeNumber,
  fromDisplay,
  inputValue,
  largeToMl,
  largeVolumeUnit,
  mlToLarge,
  normalizeUnits,
  toDisplay,
  volumeUnit,
} from "./units.js";
import { createPlanDocument, validatePlanDocument } from "./document.js";
import template from "./planner.html?raw";
import styles from "./styles.css?inline";

export { isPlanStale } from "./document.js";
export { rebaseConfig, rebaseTargets } from "./scheduler.js";

const plannerRoots = new WeakMap();
const activeHosts = new WeakSet();

export function mountPlanner(host, options = {}) {
if (!(host instanceof HTMLElement)) throw new TypeError("A planner host element is required.");
if (activeHosts.has(host)) throw new Error("A planner is already mounted in this host.");
let root = plannerRoots.get(host);
if (!root) {
  if (host.shadowRoot) throw new Error("The planner host already has a shadow root.");
  root = host.attachShadow({ mode: "open" });
  plannerRoots.set(host, root);
}
activeHosts.add(host);
const parsed = new DOMParser().parseFromString(template, "text/html");
const style = document.createElement("style");
style.textContent = styles;
root.append(style, parsed.querySelector(".app-shell").cloneNode(true));
const byId = (id) => root.getElementById(id);
if (options.embedded) {
  for (const selector of [".topbar", ".hero", ".footer"]) root.querySelector(selector).remove();
  root.querySelector(".setup-panel .micro-copy").textContent = "Review before saving";
  const duration = byId("duration");
  duration.closest("label").querySelector(".unit").textContent = "minutes";
  duration.min = "1";
  duration.max = "1440";
  const details = document.createElement("details");
  details.className = "advanced-rules";
  const summary = document.createElement("summary");
  summary.textContent = "Cadence and spacing overrides";
  const fields = document.createElement("div");
  fields.className = "input-grid stint-grid rule-grid";
  for (const id of ["slot", "offset", "solid-gap"]) fields.append(byId(id).closest("label"));
  details.append(summary, fields);
  root.querySelector(".setup-panel .stint-grid").after(details);
}
const controller = new AbortController();
const listenerOptions = { signal: controller.signal };
let solverPromise;
let currentConfig;
let currentEvents = [];
let currentDocument = null;
let revision = 0;
let destroyed = false;
let inventory = emptyInventory();
const UNITS_STORAGE_KEY = "fuel-planner-units";
/** Display units for every volume. Values stay in ml; see units.js. */
let units = normalizeUnits(options.units ?? (options.embedded ? null : storedUnits()));
/** Redraws the results section in the current units, or null when nothing is shown. */
let showResults = null;

const SAVED_ITEMS_STORAGE_KEY = "fuel-planner-saved-items";
const LAST_SETUP_STORAGE_KEY = "fuel-planner-last-setup";
/**
 * Saved single items. Standalone planners keep them in localStorage; embedded
 * ones get them from the host and report changes through onSavedItemsChange.
 */
let savedItems = normalizeSavedItems(options.savedItems ?? (options.embedded ? [] : storedJson(SAVED_ITEMS_STORAGE_KEY)));
const canSaveItems = !options.embedded || typeof options.onSavedItemsChange === "function";
/** One-line message shown at the top of section 02 until the next change there. */
let inventoryNotice = "";
/** The "Saved items" list: open or not, which entry is being edited, its error, and a pending "Clear all". */
const library = { open: false, editing: null, error: "", confirmClear: false };

function storedUnits() {
  try {
    return window.localStorage.getItem(UNITS_STORAGE_KEY);
  } catch {
    return null;
  }
}

function storedJson(key) {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function storeJson(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage may be unavailable (private mode, sandboxed frames); the change still applies now.
  }
}

function numberValue(id, label) {
  const value = Number(byId(id).value);
  if (!Number.isFinite(value)) throw new Error(`${label} must be a number.`);
  return value;
}

function durationValue() {
  const value = numberValue("duration", "Duration");
  return Math.round((options.embedded ? value : value * 60) * 1e8) / 1e8;
}

/** The "Made up at the stop" amounts (ml for fluid); blank counts as 0. */
function readMakeUp() {
  const amount = (id, label) => {
    const input = byId(id);
    if (input.value.trim() === "") return 0;
    const value = id === "make-up-fluid" ? fluidInputMl(input) : Number(input.value);
    if (!Number.isFinite(value) || value < 0) throw new Error(`${label} made up at the stop must be zero or more.`);
    return value;
  };
  return {
    carbs: amount("make-up-carbs", "Carbs"),
    sodium: amount("make-up-sodium", "Sodium"),
    fluidMl: amount("make-up-fluid", "Fluid"),
  };
}

function restoreMakeUp(makeUp) {
  byId("make-up-carbs").value = makeUp?.carbs ? String(makeUp.carbs) : "";
  byId("make-up-sodium").value = makeUp?.sodium ? String(makeUp.sodium) : "";
  const fluid = byId("make-up-fluid");
  if (makeUp?.fluidMl) setFluidInput(fluid, makeUp.fluidMl);
  else { fluid.value = ""; fluid.dataset.ml = ""; }
  if (makeUp && (makeUp.carbs || makeUp.sodium || makeUp.fluidMl)) byId("make-up-rules").open = true;
}

function readTargetRows() {
  return [...byId("target-rows").querySelectorAll("tr")].map((row) => ({
    startMin: Number(row.dataset.start),
    endMin: Number(row.dataset.end),
    carbsGph: Number(row.querySelector('[data-rate="carbsGph"]').value),
    sodiumMgph: Number(row.querySelector('[data-rate="sodiumMgph"]').value),
    fluidMlph: fluidInputMl(row.querySelector('[data-rate="fluidMlph"]')),
  }));
}

/** A fluid input's exact ml. The shown value may be rounded fl oz, so it is only read once edited. */
function fluidInputMl(input) {
  return input.dataset.ml === "" || input.dataset.ml == null ? NaN : Number(input.dataset.ml);
}

function setFluidInput(input, ml) {
  input.value = inputValue(ml, units);
  input.dataset.ml = Number.isFinite(ml) ? String(ml) : "";
}

function renderTargetRows(durationMin, targets = null) {
  const segments = rebaseTargets(targets || readTargetRows(), durationMin);
  byId("target-rows").innerHTML = segments.map((segment, index) => {
    const label = `${formatTime(segment.startMin)}–${formatTime(segment.endMin)}`;
    return `<tr data-start="${segment.startMin}" data-end="${segment.endMin}">
      <td>${label}</td>
      <td><input data-rate="carbsGph" type="number" min="0" step="any" value="${escapeAttribute(segment.carbsGph)}" aria-label="Carbohydrate target for hour ${index + 1}"></td>
      <td><input data-rate="sodiumMgph" type="number" min="0" step="any" value="${escapeAttribute(segment.sodiumMgph)}" aria-label="Sodium target for hour ${index + 1}"></td>
      <td><input data-rate="fluidMlph" type="number" min="0" step="any" value="${escapeAttribute(inputValue(segment.fluidMlph, units))}" data-ml="${escapeAttribute(segment.fluidMlph)}" aria-label="Fluid target for hour ${index + 1}"></td>
    </tr>`;
  }).join("");
}

function escapeAttribute(value) {
  return String(value).replace(/[&"<>]/g, (character) => ({
    "&": "&amp;", '"': "&quot;", "<": "&lt;", ">": "&gt;",
  })[character]);
}

/* ---------- starting targets ---------- */

const TARGETS_STORAGE_KEY = "fuel-planner-targets";
const RATE_KEYS = ["carbsGph", "sodiumMgph", "fluidMlph"];
const SWEAT_FILL_NOTE = "Fluid and sodium targets come from your sweat test. Review each hour before planning.";

/** `defaults.targets`: one rates object, or a list of hourly ones. Any rate may be left out. */
function validateTargetDefaults(targets) {
  if (targets == null) return;
  const list = Array.isArray(targets) ? targets : [targets];
  if (!list.length || list.some((entry) => !entry || typeof entry !== "object"
    || RATE_KEYS.some((key) => entry[key] != null && !(Number.isFinite(entry[key]) && entry[key] >= 0)))) {
    throw new Error("defaults.targets must hold non-negative hourly rates.");
  }
}

/** The host's starting rates, else (standalone) the rider's saved ones, else none. */
function startingTargetList() {
  const source = options.defaults?.targets ?? (options.embedded ? null : storedJson(TARGETS_STORAGE_KEY));
  if (source == null) return [];
  const list = Array.isArray(source) ? source : [source];
  try {
    validateTargetDefaults(list);
  } catch {
    return []; // A damaged saved copy is ignored; host values were checked at mount.
  }
  return list;
}

/** The share of sweat sodium to replace, 0–1, or null when the input is invalid. Blank means all of it. */
function sodiumShare() {
  const text = byId("sodium-share").value.trim();
  if (!text) return 1;
  const pct = Number(text);
  return Number.isFinite(pct) && pct >= 0 && pct <= 100 ? pct / 100 : null;
}

/**
 * Fluid and sodium per hour from the sweat-test inputs, for whichever the
 * inputs allow: fluid needs a sweat rate, sodium also needs sweat sodium.
 */
function sweatRates(durationMin) {
  const rateText = byId("sweat-rate").value.trim();
  if (!rateText) return {};
  const sweatMlph = largeToMl(Number(rateText), units);
  const deficitMl = largeToMl(Number(byId("allowed-deficit").value || 0), units);
  const sodiumText = byId("sweat-sodium").value.trim();
  if (!Number.isFinite(sweatMlph) || sweatMlph < 0 || !Number.isFinite(deficitMl) || deficitMl < 0 || !(durationMin > 0)) return {};
  const rates = { fluidMlph: Math.max(0, Math.round(sweatMlph - deficitMl / (durationMin / 60))) };
  const sodiumMgL = Number(sodiumText);
  const share = sodiumShare();
  if (sodiumText && Number.isFinite(sodiumMgL) && sodiumMgL >= 0 && share != null) rates.sodiumMgph = Math.round((sweatMlph / 1000) * sodiumMgL * share);
  return rates;
}

/**
 * Hourly targets a new plan starts with: the starting rates, with any fluid or
 * sodium they leave out taken from the sweat test, and zero otherwise.
 */
function startingTargets(durationMin) {
  const list = startingTargetList();
  const sweat = sweatRates(durationMin);
  let fromSweat = false;
  const hourly = (list.length ? list : [{}]).map((entry, index) => {
    const rate = (key) => {
      if (entry[key] != null) return entry[key];
      if (sweat[key] != null) {
        fromSweat = true;
        return sweat[key];
      }
      return 0;
    };
    return {
      startMin: Number.isFinite(entry.startMin) ? entry.startMin : index * 60,
      endMin: Number.isFinite(entry.endMin) ? entry.endMin : (index + 1) * 60,
      carbsGph: rate("carbsGph"),
      sodiumMgph: rate("sodiumMgph"),
      fluidMlph: rate("fluidMlph"),
    };
  });
  return { segments: rebaseTargets(hourly, durationMin), fromSweat };
}

/** Sweat-test defaults (canonical units) into the inputs, shown in the display units. */
function applySweatDefaults() {
  const d = options.defaults ?? {};
  const checks = [
    ["sweatRateMlph", "sweat-rate", (ml) => String(Math.round(mlToLarge(ml, units) * 100) / 100)],
    ["sweatSodiumMgL", "sweat-sodium", (mg) => String(mg)],
    ["allowedDeficitMl", "allowed-deficit", (ml) => String(Math.round(mlToLarge(ml, units) * 100) / 100)],
  ];
  for (const [key, id, show] of checks) {
    if (d[key] == null) continue;
    if (!Number.isFinite(d[key]) || d[key] < 0) throw new Error(`defaults.${key} must be a non-negative number.`);
    byId(id).value = show(d[key]);
  }
  if (d.sodiumSharePct != null) {
    if (!Number.isFinite(d.sodiumSharePct) || d.sodiumSharePct < 0 || d.sodiumSharePct > 100) throw new Error("defaults.sodiumSharePct must be between 0 and 100.");
    byId("sodium-share").value = String(d.sodiumSharePct);
  }
}

/** Absorption-limit defaults for a new plan. A saved plan keeps its own. */
function applyRuleDefaults() {
  const d = options.defaults ?? {};
  if (d.concentrationCapPct != null) {
    if (!Number.isFinite(d.concentrationCapPct) || d.concentrationCapPct < 5 || d.concentrationCapPct > 30) throw new Error("defaults.concentrationCapPct must be between 5 and 30.");
    byId("concentration-cap").value = String(d.concentrationCapPct);
  }
  if (d.rollingWindowMin != null) {
    if (!Number.isFinite(d.rollingWindowMin) || d.rollingWindowMin < 10 || d.rollingWindowMin > 240) throw new Error("defaults.rollingWindowMin must be between 10 and 240 minutes.");
    byId("rolling-window").value = String(d.rollingWindowMin);
  }
}

function readConfig() {
  if (isEmpty(inventory)) throw new Error("Add what you'll carry in section 02 before planning.");
  const config = {
    durationMin: durationValue(),
    slotMin: numberValue("slot", "Sip cadence"),
    offsetMin: numberValue("offset", "Solid offset"),
    solidGapMin: numberValue("solid-gap", "Minimum solid gap"),
    concentrationCapPct: numberValue("concentration-cap", "Concentration cap"),
    rollingWindowMin: numberValue("rolling-window", "Rolling window"),
    targets: readTargetRows(),
    ...inventoryConfig(inventory),
  };
  const makeUp = readMakeUp();
  if (makeUp.carbs || makeUp.sodium || makeUp.fluidMl) config.makeUpAtStop = makeUp;
  if (config.targets.every((target) => !target.carbsGph && !target.sodiumMgph && !target.fluidMlph)) {
    throw new Error("Set your hourly targets in section 01 before planning.");
  }
  const errors = validateConfig(config);
  if (errors.length) throw new Error(errors.join(" "));
  return config;
}

function showStatus(message, kind = "error") {
  const status = byId("status-message");
  status.textContent = message;
  status.classList.toggle("status-success", kind === "success");
}

function renderInfeasible(result, config, title) {
  const results = byId("results");
  results.hidden = false;
  results.dataset.state = "infeasible";
  byId("result-title").textContent = title;
  const messages = result.issues?.map((issue) => issue.message) || [result.reason || "No valid schedule is available."];
  byId("diagnostics").innerHTML = messages.map((message) => `<p>${escapeHtml(message)}</p>`).join("");
  byId("diagnostics").hidden = false;
  byId("plan-notes").hidden = true;
  byId("summary").innerHTML = "";
  charts.clear();
  cursorMin = null;
  byId("chart-carbs").innerHTML = "";
  byId("chart-sodium").innerHTML = "";
  byId("chart-fluid").innerHTML = "";
  byId("cue-strip").innerHTML = "";
  byId("bottle-lane").innerHTML = "";
  byId("solid-lane").innerHTML = "";
  byId("event-count").textContent = "";
  currentConfig = config;
  currentEvents = [];
  showResults = () => renderInfeasible(result, config, title);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}

function renderSummary(summary, solveMs, mode) {
  const tiles = [
    ["TOTAL CARBS", summary.carbs, "g", `${summary.carbsGph.toFixed(1)} g / hour`],
    ["SODIUM", summary.sodium, "mg", `${Math.round(summary.sodiumMgph)} mg / hour`],
    ["SODIUM CONCENTRATION", summary.sodiumConcentrationMgL, "mg/L", "total sodium ÷ fluid"],
    ["FLUID", toDisplay(summary.fluid, units), volumeUnit(units), `${formatVolume(summary.fluidMlph, units)} / hour`],
    ["MAX CONCENTRATION", summary.maxConcentrationPct, "%", "rolling carbs ÷ fluid"],
    [mode === "optimizer" ? "SOLVE TIME" : "SCHEDULE", mode === "optimizer" ? solveMs : "Preview", mode === "optimizer" ? "ms" : "", mode === "optimizer" ? "HiGHS · WASM" : "greedy error diffusion"],
  ];
  byId("summary").innerHTML = tiles.map(([label, value, unit, note]) => `
    <article class="summary-tile"><span class="summary-label">${label}</span>
      <strong class="summary-value">${typeof value === "number" ? formatNumber(value) : value}${unit ? `<small> ${unit}</small>` : ""}</strong>
      <span class="summary-unit">${note}</span>
    </article>`).join("");
}

function formatNumber(value) {
  if (value >= 10000) return Math.round(value).toLocaleString();
  if (value >= 1000) return Math.round(value).toLocaleString();
  if (value >= 100) return Math.round(value).toString();
  return Number(value.toFixed(value < 10 ? 1 : 0)).toString();
}

function chartPath(points, x, y) {
  return points.map(([time, value], index) => `${index ? "L" : "M"}${x(time).toFixed(2)},${y(value).toFixed(2)}`).join(" ");
}

function renderChart(targetId, config, events, nutrient, label, color, shown = (value) => value) {
  const width = 400;
  const height = 155;
  const left = 43;
  const right = 8;
  const top = 7;
  const bottom = 23;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const eventValues = [];
  let actual = 0;
  for (const event of [...events].sort((a, b) => a.tMin - b.tMin)) {
    actual += event[nutrient] * event.qty;
    eventValues.push({ tMin: event.tMin, value: shown(actual), event });
  }
  const targetSamples = [];
  for (let time = 0; time <= config.durationMin; time += config.slotMin) {
    targetSamples.push({ tMin: Math.min(time, config.durationMin), value: shown(targetCumulative(config.targets, Math.min(time, config.durationMin), nutrient)) });
  }
  if (targetSamples[targetSamples.length - 1].tMin < config.durationMin) {
    targetSamples.push({ tMin: config.durationMin, value: shown(targetCumulative(config.targets, config.durationMin, nutrient)) });
  }
  const maximum = Math.max(1, ...eventValues.map((point) => point.value), ...targetSamples.map((point) => point.value)) * 1.12;
  const x = (time) => left + (time / config.durationMin) * plotWidth;
  const y = (value) => top + plotHeight - (value / maximum) * plotHeight;
  const actualPoints = [[0, 0]];
  let previousValue = 0;
  for (const point of eventValues) {
    actualPoints.push([point.tMin, previousValue], [point.tMin, point.value]);
    previousValue = point.value;
  }
  actualPoints.push([config.durationMin, previousValue]);
  const grid = [0, 0.5, 1].map((fraction) => {
    const value = maximum * fraction;
    const gy = y(value);
    return `<line x1="${left}" y1="${gy}" x2="${width - right}" y2="${gy}" class="chart-gridline" />
      <text x="${left - 7}" y="${gy + 3}" class="chart-axis-label" font-size="8" text-anchor="end">${formatChartValue(value)}</text>`;
  }).join("");
  const markers = eventValues.filter((point) => point.event.kind === "solid").map((point) => (
    `<circle cx="${x(point.tMin)}" cy="${y(point.value)}" r="3" class="chart-marker" stroke-width="1.5"><title>${escapeHtml(point.event.label)} · ${formatTime(point.tMin)}</title></circle>`
  )).join("");
  const targetPoints = targetSamples.map((point) => [point.tMin, point.value]);
  const sorted = [...events].sort((a, b) => a.tMin - b.tMin);
  charts.set(targetId, {
    durationMin: config.durationMin,
    slotMin: config.slotMin,
    x,
    y: (raw) => y(shown(raw)),
    left,
    plotWidth,
    actualAt: (tMin) => sorted.reduce((sum, event) => (event.tMin <= tMin ? sum + event[nutrient] * event.qty : sum), 0),
    targetAt: (tMin) => targetCumulative(config.targets, tMin, nutrient),
    nutrient,
  });
  const svg = `<svg viewBox="0 0 ${width} ${height}" style="--series: ${color}" role="img" tabindex="0" data-chart="${targetId}" aria-label="Cumulative ${label.toLowerCase()} against target. Hover, drag, or use the arrow keys to read values.">
    ${grid}
    <path d="${chartPath(targetPoints, x, y)}" class="chart-target" stroke-width="1.5" stroke-dasharray="4 4" />
    <path d="${chartPath(actualPoints, x, y)}" class="chart-actual" stroke-width="2.2" stroke-linejoin="round" />
    ${markers}
    <g class="chart-cursor" visibility="hidden" aria-hidden="true">
      <line y1="${top}" y2="${top + plotHeight}" class="chart-cursor-line" />
      <circle r="3" class="chart-cursor-target" />
      <circle r="3.5" class="chart-cursor-actual" />
    </g>
    <text x="${left}" y="${height - 5}" class="chart-axis-label" font-size="8">0:00</text>
    <text x="${width - right}" y="${height - 5}" class="chart-axis-label" font-size="8" text-anchor="end">${formatTime(config.durationMin)}</text>
  </svg>
  <div class="chart-legend" style="--series: ${color}"><span><i class="legend-line"></i>Actual</span><span><i class="legend-line legend-dash"></i>Target curve</span></div>`;
  byId(targetId).innerHTML = svg;
}

/* ---------- chart cursor ---------- */

/** Chart data for the hover readout, by chart element id. Rebuilt on each render. */
const charts = new Map();
let cursorMin = null;

/** "118 g", "1,240 mg" or "1,150 ml" (fl oz when chosen), without the unit when `bare`. */
function chartAmount(nutrient, value, bare = false) {
  if (nutrient === "fluid") return bare ? formatVolumeNumber(value, units) : `${formatVolumeNumber(value, units)} ${volumeUnit(units)}`;
  const text = Math.round(value).toLocaleString();
  return bare ? text : `${text} ${nutrient === "carbs" ? "g" : "mg"}`;
}

/** "2:40 · 118 of 130 g (−12)". */
function chartReadout(nutrient, tMin, actual, target) {
  const gap = actual - target;
  const shownGap = nutrient === "fluid" ? Number(formatVolumeNumber(Math.abs(gap), units).replace(/,/g, "")) : Math.round(Math.abs(gap));
  const sign = shownGap === 0 ? "±" : gap > 0 ? "+" : "−";
  return `${formatTime(tMin)} · ${chartAmount(nutrient, actual, true)} of ${chartAmount(nutrient, target)} (${sign}${chartAmount(nutrient, Math.abs(gap), true)})`;
}

/** Show the cursor at `tMin` on every chart, or hide it (null). */
function showCursor(tMin) {
  cursorMin = tMin;
  for (const [id, chart] of charts) {
    const host = byId(id);
    const card = host?.closest(".chart-card");
    const cursor = host?.querySelector(".chart-cursor");
    if (!card || !cursor) continue;
    const readout = card.querySelector("[data-readout]");
    if (tMin == null) {
      cursor.setAttribute("visibility", "hidden");
      card.classList.remove("is-reading");
      if (readout) readout.textContent = "";
      continue;
    }
    const actual = chart.actualAt(tMin);
    const target = chart.targetAt(tMin);
    const cx = chart.x(tMin).toFixed(2);
    cursor.setAttribute("visibility", "visible");
    cursor.querySelector("line").setAttribute("x1", cx);
    cursor.querySelector("line").setAttribute("x2", cx);
    for (const [selector, value] of [[".chart-cursor-actual", actual], [".chart-cursor-target", target]]) {
      const dot = cursor.querySelector(selector);
      dot.setAttribute("cx", cx);
      dot.setAttribute("cy", chart.y(value).toFixed(2));
    }
    card.classList.add("is-reading");
    if (readout) readout.textContent = chartReadout(chart.nutrient, tMin, actual, target);
  }
}

/** The minute under the pointer on a chart's svg, or null when off the plot. */
function minuteAtPointer(svg, clientX) {
  const chart = charts.get(svg.dataset.chart);
  const rect = svg.getBoundingClientRect();
  if (!chart || !rect.width) return null;
  const viewX = ((clientX - rect.left) / rect.width) * svg.viewBox.baseVal.width;
  const fraction = Math.min(1, Math.max(0, (viewX - chart.left) / chart.plotWidth));
  return Math.round(fraction * chart.durationMin);
}

function formatChartValue(value) {
  if (value >= 1000) return `${(value / 1000).toFixed(value % 1000 ? 1 : 0)}k`;
  return `${Math.round(value)}`;
}

function renderFuelTimeline(config, events) {
  const slotCount = Math.ceil(config.durationMin / config.slotMin);
  const bottleSlot = new Map(events.filter((event) => event.itemId === "bottle").map((event) => [Math.floor(event.tMin / config.slotMin), event]));
  byId("fuel-timeline").style.minWidth = `${Math.max(720, slotCount * 32) + 96}px`;
  byId("timeline-end").textContent = formatTime(config.durationMin);
  byId("bottle-lane").innerHTML = Array.from({ length: slotCount }, (_, slot) => {
    const sip = bottleSlot.get(slot);
    const bottle = sip?.bottleNumber;
    const label = bottle ? `B${bottle}` : "";
    const minutes = Math.min(config.slotMin, config.durationMin - slot * config.slotMin);
    const title = `${formatTime(slot * config.slotMin)} · ${sip ? sipCue(sip) : "No bottle sip"}`;
    return `<span class="bottle-segment ${bottle ? `bottle-${((bottle - 1) % 3) + 1}` : "bottle-empty"}" style="width:${minutes / config.durationMin * 100}%" title="${escapeAttribute(title)}">${label}</span>`;
  }).join("");
  const solids = events.filter((event) => event.kind === "solid").sort((a, b) => a.tMin - b.tMin);
  byId("solid-lane").innerHTML = solids.length ? solids.map((event, index) => {
    const label = `${event.label}${event.qty > 1 ? ` ×${event.qty}` : ""}`;
    const description = `${formatTime(event.tMin)} · ${label}`;
    return `<span class="solid-marker ${config.solids.findIndex((item) => item.id === event.itemId) % 2 === 1 ? "solid-marker-alt" : ""} solid-row-${index % 2}" style="left:${event.tMin / config.durationMin * 100}%" title="${escapeAttribute(description)}" aria-label="${escapeAttribute(description)}"><span>${escapeHtml(label)}<small>${formatTime(event.tMin)}</small></span></span>`;
  }).join("") : '<span class="timeline-empty">No gels or chews scheduled</span>';
}

/** "Bottle 2 sip" or "Bottle 2 · Sprite sip". Plans saved before bottles had names carry "Bottle N". */
function sipCue(event) {
  return `${event.label || `Bottle ${event.bottleNumber}`} sip`;
}

function eventCue(event) {
  if (event.kind === "sip") return escapeHtml(sipCue(event));
  if (event.kind === "water") return `Vest water ${formatVolume(event.fluid * event.qty, units)}`;
  if (event.kind === "salt") return `${escapeHtml(event.label)}${event.qty > 1 ? ` ×${event.qty}` : ""}`;
  return `<span class="cue-solid">${escapeHtml(event.label)}${event.qty > 1 ? ` ×${event.qty}` : ""}</span>`;
}

function renderCueStrip(events) {
  const grouped = new Map();
  for (const event of [...events].sort((a, b) => a.tMin - b.tMin)) {
    const key = Math.round(event.tMin);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(eventCue(event));
  }
  const rows = [...grouped].map(([time, items]) => `<div class="cue-row"><time class="cue-time">${formatTime(time)}</time><span class="cue-items">${items.join(" · ")}</span></div>`).join("");
  byId("cue-strip").innerHTML = rows;
  byId("event-count").textContent = `${grouped.size} cue times`;
}

function renderFeasible(result, config, mode) {
  const summary = summarizeSchedule(config, result.events);
  const diagnosis = diagnoseTargets(config, { formatFluid });
  const warnings = diagnosis.issues.map((issue) => issue.message);
  if (summary.maxConcentrationPct > config.concentrationCapPct + 0.2) {
    warnings.push(`Rolling concentration reaches ${summary.maxConcentrationPct.toFixed(1)}%, above the ${config.concentrationCapPct}% cap.`);
  }
  // Notes are information, not problems: the plan is fine as it is.
  const notes = config.bottles.flatMap((bottle, index) => {
    const mix = bottleMix(bottle);
    if (!mix || mix.sodiumMgL <= STRONG_SODIUM_MG_PER_L) return [];
    const name = bottleLabel(bottle, index);
    return [`${name} is mixed at ${Math.round(mix.sodiumMgL).toLocaleString()} mg/L sodium, saltier than most sports drinks. That's the taste of each sip, not a limit: the other fluids you drink dilute it. Taste it before race day.`];
  });
  const results = byId("results");
  results.hidden = false;
  results.dataset.state = "feasible";
  byId("result-title").textContent = mode === "optimizer" ? "A plan you can follow" : "Greedy preview";
  byId("diagnostics").hidden = warnings.length === 0;
  byId("diagnostics").innerHTML = warnings.map((message) => `<p>${escapeHtml(message)}</p>`).join("");
  byId("plan-notes").hidden = notes.length === 0;
  byId("plan-notes").innerHTML = notes.map((message) => `<p>${escapeHtml(message)}</p>`).join("");
  renderSummary(summary, result.solveMs, mode);
  const endNote = fuelEndNote(config, result.events);
  byId("fuel-end").hidden = !endNote;
  byId("fuel-end").textContent = endNote;
  renderChart("chart-carbs", config, result.events, "carbs", "Carbohydrates", "var(--fhs-carbs)");
  renderChart("chart-sodium", config, result.events, "sodium", "Sodium", "var(--fhs-sodium)");
  renderChart("chart-fluid", config, result.events, "fluid", "Fluid", "var(--fhs-fluid)", (ml) => toDisplay(ml, units));
  if (cursorMin != null) showCursor(Math.min(cursorMin, config.durationMin));
  renderFuelTimeline(config, result.events);
  renderCueStrip(result.events);
  currentConfig = config;
  currentEvents = result.events;
  showResults = () => renderFeasible(result, config, mode);
}

function formatFluid(ml) {
  return formatVolume(ml, units);
}

/** "Carbs and sodium end at 5:10: the last 1 h 9 min is water only. Not used: Carb Dope ×1." Empty when there's nothing to say. */
function fuelEndNote(config, events) {
  const { lastCarbMin, lastSodiumMin, unused, bottlesLeft, vestLeftMl } = fuelEnd(config, events);
  const parts = [];
  const times = [lastCarbMin, lastSodiumMin].filter((t) => t != null);
  if (times.length) {
    const tail = config.durationMin - Math.max(...times);
    const ends = lastCarbMin === lastSodiumMin
      ? `Carbs and sodium end at ${formatTime(lastCarbMin)}`
      : [lastCarbMin != null && `carbs end at ${formatTime(lastCarbMin)}`, lastSodiumMin != null && `sodium at ${formatTime(lastSodiumMin)}`].filter(Boolean).join(" and ").replace(/^./, (c) => c.toUpperCase());
    // A sip or gel covers the cadence after it; only a longer tail is time on water alone.
    parts.push(tail > config.slotMin ? `${ends}: the last ${formatDuration(tail)} is water only.` : `${ends}, within one sip of the finish.`);
  }
  const left = [
    ...(vestLeftMl > 0 ? [`${formatVolume(vestLeftMl, units)} vest water`] : []),
    ...bottlesLeft.map((bottle) => `${bottle.sipsLeft === bottle.sips ? "all" : `${bottle.sipsLeft} of ${bottle.sips}`} sips of ${bottle.label} (${formatVolume(bottle.ml, units)})`),
    ...unused.map((item) => `${item.label} ×${item.count}`),
  ];
  parts.push(left.length ? `Left over at the end: ${left.join(", ")}.` : "Everything packed gets used.");
  const short = endShortfall(config, events);
  const owed = [
    short.carbs && `${Math.round(short.carbs)} g carbs`,
    short.sodium && `${Math.round(short.sodium).toLocaleString()} mg sodium`,
    short.fluid && formatVolume(short.fluid, units),
  ].filter(Boolean);
  if (owed.length) parts.push(`Make up at the stop: ${owed.join(", ")}.`);
  return parts.join(" ");
}

function setBusy(isBusy) {
  byId("preview-button").disabled = isBusy;
  byId("optimize-button").disabled = isBusy;
  byId("optimize-button").querySelector("span:first-child").textContent = isBusy ? "Optimizing…" : "Optimize plan";
}

/* ---------- section 02: inventory ---------- */

/** Totals needed over the split, or null while 01 holds invalid values. */
function neededNow() {
  try {
    const durationMin = durationValue();
    const targets = readTargetRows();
    if (!(durationMin > 0) || !targets.length) return null;
    const needed = neededTotals(targets, durationMin);
    if (!Object.values(needed).every(Number.isFinite)) return null;
    // Bottle sips take one slot each: the meter warns when they don't all fit.
    const slotMin = Number(byId("slot").value);
    let makeUp = null;
    try { makeUp = readMakeUp(); } catch { /* an invalid amount counts as none until fixed */ }
    if (makeUp) needed.makeUp = makeUp;
    return Number.isInteger(slotMin) && slotMin > 0 ? { ...needed, durationMin, slotMin } : needed;
  } catch {
    return null;
  }
}

/** Redraw section 02 and put focus back on the element that matches `focusSelector`. */
function renderInventoryArea(focusSelector = null) {
  // Keep the "Saved items" list open or closed as the rider left it.
  const details = byId("inventory").querySelector("[data-library]");
  if (details) library.open = details.open;
  byId("inventory").innerHTML = renderInventory(inventory, neededNow(), units, {
    saved: savedItems,
    canSave: canSaveItems,
    lastSetup: Boolean(lastSetup()),
    notice: inventoryNotice,
    libraryOpen: library.open,
    editingSaved: library.editing,
    savedError: library.error,
    confirmClear: library.confirmClear,
  });
  if (focusSelector) byId("inventory").querySelector(focusSelector)?.focus();
}

function updateTotals() {
  const totals = byId("inventory").querySelector("[data-totals]");
  if (totals) totals.innerHTML = renderTotals(inventory, neededNow(), units);
}

/** After a structural change (add, remove, reorder): redraw, then invalidate any saved result. */
function inventoryChanged(focusSelector) {
  rememberSetup();
  renderInventoryArea(focusSelector);
  markChanged();
}

/** The last non-empty setup a standalone planner packed, as config fields, or null. */
function lastSetup() {
  if (options.embedded) return null;
  const stored = storedJson(LAST_SETUP_STORAGE_KEY);
  if (!stored || !Array.isArray(stored.bottles) || !Array.isArray(stored.solids)) return null;
  try {
    return isEmpty(inventoryFromConfig(stored)) ? null : stored;
  } catch {
    return null;
  }
}

/** Standalone only: keep what's packed so "Load last setup" can bring it back. Empty setups aren't kept. */
function rememberSetup() {
  if (options.embedded || isEmpty(inventory)) return;
  storeJson(LAST_SETUP_STORAGE_KEY, inventoryConfig(inventory));
}

function setSavedItems(next) {
  savedItems = next;
  if (!options.embedded) storeJson(SAVED_ITEMS_STORAGE_KEY, savedItems);
  options.onSavedItemsChange?.(JSON.parse(JSON.stringify(savedItems)));
}

/** Edit, forget, export, import and clear in the "Saved items" list. None of these touch what's packed. */
function savedListAction(action, savedId) {
  const sel = (selector) => `[data-library] ${selector}`;
  if (action === "edit-saved") {
    library.editing = savedId;
    library.error = "";
    renderInventoryArea(sel(`[data-saved-form="${cssId(savedId)}"] [data-saved-field]`));
  } else if (action === "cancel-saved") {
    library.editing = null;
    library.error = "";
    renderInventoryArea(sel(`[data-action="edit-saved"][data-saved-id="${cssId(savedId)}"]`));
  } else if (action === "update-saved") {
    const form = byId("inventory").querySelector(`[data-saved-form="${cssId(savedId)}"]`);
    const values = {};
    for (const input of form.querySelectorAll("[data-saved-field]")) {
      const field = input.dataset.savedField;
      if (field === "label") values.label = input.value;
      else if (input.value.trim() === "") values[field] = NaN;
      // An untouched volume keeps its exact ml; rounding to 0.1 fl oz would otherwise change it.
      else if (field === "volumeMl") values[field] = input.value === input.dataset.shown ? Number(input.dataset.ml) : fromDisplay(Number(input.value), units);
      else values[field] = Number(input.value);
    }
    const result = updateSaved(savedItems, savedId, values);
    if (result.error) {
      library.error = result.error;
      renderInventoryArea(sel(`[data-saved-form="${cssId(savedId)}"] [data-saved-field]`));
      return;
    }
    setSavedItems(result.items);
    library.editing = null;
    library.error = "";
    inventoryNotice = "Saved item updated. Items already packed keep their own values.";
    renderInventoryArea(sel(`[data-action="edit-saved"][data-saved-id="${cssId(savedId)}"]`));
  } else if (action === "forget-saved") {
    if (library.editing === savedId) library.editing = null;
    setSavedItems(unsaveItem(savedItems, savedId));
    renderInventoryArea(sel("summary"));
  } else if (action === "export-saved") {
    if (!savedItems.length) return;
    const blob = new Blob([savedItemsExport(savedItems)], { type: "application/json" });
    const link = document.createElement("a");
    const url = URL.createObjectURL(blob);
    link.href = url;
    link.download = "fuel-saved-items.json";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  } else if (action === "import-saved") {
    byId("inventory").querySelector("#saved-import-file")?.click();
  } else if (action === "clear-saved") {
    if (!library.confirmClear) {
      library.confirmClear = true;
      renderInventoryArea(sel('[data-action="clear-saved"]'));
      return;
    }
    library.confirmClear = false;
    library.editing = null;
    setSavedItems([]);
    inventoryNotice = "Saved items cleared.";
    renderInventoryArea(sel("summary"));
  } else if (action === "keep-saved") {
    renderInventoryArea(sel('[data-action="clear-saved"]'));
  }
}

/** Merge an exported saved-items file into the list. */
async function importSavedItems(file) {
  const list = savedItemsFromFile(await file.text());
  if (destroyed) return;
  const result = list ? mergeSaved(savedItems, list) : null;
  if (!result || (!result.added && !result.skipped)) {
    inventoryNotice = "No saved items found in that file.";
  } else {
    if (result.added) setSavedItems(result.items);
    inventoryNotice = `Imported ${result.added} saved item${result.added === 1 ? "" : "s"}${result.skipped ? ` (${result.skipped} already saved)` : ""}.`;
  }
  library.open = true;
  renderInventoryArea(`[data-library] summary`);
}

function packItem(value) {
  if (value.startsWith("saved:")) {
    const item = savedItems.find((entry) => entry.id === value.slice("saved:".length));
    return item ? addSaved(inventory, item) : null;
  }
  return addPreset(inventory, value);
}

const cssId = (id) => id.replace(/["\\]/g, "\\$&");

byId("inventory").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button || button.dataset.action === "drag") return;
  const { action, id } = button.dataset;
  inventoryNotice = "";
  if (action !== "clear-saved") library.confirmClear = false;
  if (action.endsWith("-saved") && action !== "add-saved") {
    savedListAction(action, button.dataset.savedId);
    return;
  }
  if (action === "add" || action === "add-saved") {
    const value = action === "add-saved"
      ? `saved:${button.dataset.savedId}`
      : byId("inventory").querySelector(`#${button.dataset.picker}`)?.value;
    const newId = value ? packItem(value) : null;
    if (!newId) return;
    // A saved item is already set up: add it closed. Only a fresh item opens for editing.
    if (value.startsWith("saved:")) {
      inventoryChanged(`button[data-action="edit"][data-id="${cssId(newId)}"]`);
    } else {
      inventory.editing = newId;
      inventoryChanged(`[data-id="${cssId(newId)}"][data-field]`);
    }
  } else if (action === "load-last") {
    const stored = lastSetup();
    if (!stored) return;
    inventory = inventoryFromConfig(stored);
    inventoryChanged(".pack-group button, .pack-group select");
  } else if (action === "save") {
    const match = findSaved(savedItems, savedValues(inventory, id));
    if (match) {
      setSavedItems(unsaveItem(savedItems, match.id));
      inventoryNotice = `Removed ${itemName(inventory, id)} from saved items.`;
    } else {
      const result = saveItem(savedItems, inventory, id);
      if (result.error) {
        inventoryNotice = `Can't save ${itemName(inventory, id)}: ${result.error}`;
      } else {
        setSavedItems(result.items);
        inventoryNotice = result.renamedFrom
          ? `Saved as “${result.item.label}”: a saved item is already called “${result.renamedFrom}” with other values.`
          : `Saved ${itemName(inventory, id)}. It's now in the add list.`;
        if (result.renamedFrom) {
          rememberSetup();
          markChanged();
        }
      }
    }
    renderInventoryArea(`button[data-action="save"][data-id="${cssId(id)}"]`);
  } else if (action === "edit") {
    inventory.editing = id;
    renderInventoryArea(`[data-id="${cssId(id)}"][data-field]`);
  } else if (action === "done") {
    inventory.editing = null;
    renderInventoryArea(`button[data-action="edit"][data-id="${cssId(id)}"]`);
  } else if (action === "duplicate") {
    const copyId = duplicateItem(inventory, id);
    if (copyId) inventoryChanged(`button[data-action="duplicate"][data-id="${cssId(copyId)}"]`);
  } else if (action === "remove") {
    removeItem(inventory, id);
    inventoryChanged(isEmpty(inventory) ? "#add-any" : null);
  } else if (action === "add-sodium") {
    const needed = neededNow();
    if (needed && applySodiumSuggestion(inventory, needed)) inventoryChanged();
  }
}, listenerOptions);

byId("inventory").addEventListener("change", (event) => {
  if (event.target.id !== "saved-import-file") return;
  const file = event.target.files?.[0];
  if (file) importSavedItems(file);
}, listenerOptions);

// Typing edits one field in place; only the row's summary and the totals redraw, so focus stays put.
byId("inventory").addEventListener("input", (event) => {
  const field = event.target.closest("[data-field]");
  if (!field) return;
  const { id } = field.dataset;
  setField(inventory, id, field.dataset.field, field.value, units);
  const row = byId("inventory").querySelector(`.pack-row[data-id="${cssId(id)}"]`);
  if (row) {
    row.querySelector("[data-summary]").textContent = itemSummary(inventory, id, units);
    row.querySelector("[data-name]").textContent = itemName(inventory, id);
    const water = row.querySelector("[data-water]");
    const item = findItem(inventory, id);
    if (water && item) water.textContent = waterNote(item.carbs, units);
    const mix = row.querySelector("[data-mix]");
    if (mix && item) mix.textContent = mixNote(item);
    const star = row.querySelector('[data-action="save"]');
    if (star) {
      const isSaved = saveButtonState(inventory, id, savedItems);
      star.textContent = isSaved ? "★" : "☆";
      star.classList.toggle("is-saved", isSaved);
      star.setAttribute("aria-pressed", String(isSaved));
      star.setAttribute("aria-label", `${isSaved ? "Remove" : "Save"} ${itemName(inventory, id)} ${isSaved ? "from saved items" : "for later"}`);
      star.title = isSaved ? "Saved: click to forget" : "Save for later";
    }
  }
  rememberSetup();
  updateTotals();
}, listenerOptions);

// Bottles reorder from their handle: arrow keys, or drag with any pointer.
byId("inventory").addEventListener("keydown", (event) => {
  const handle = event.target.closest('[data-action="drag"]');
  if (!handle || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
  event.preventDefault();
  const index = inventory.bottles.findIndex((bottle) => bottle.id === handle.dataset.id);
  const to = index + (event.key === "ArrowUp" ? -1 : 1);
  if (index < 0 || to < 0 || to >= inventory.bottles.length) return;
  moveBottle(inventory, handle.dataset.id, to);
  inventoryChanged(`[data-action="drag"][data-id="${cssId(handle.dataset.id)}"]`);
}, listenerOptions);

byId("inventory").addEventListener("pointerdown", (event) => {
  const handle = event.target.closest('[data-action="drag"]');
  if (!handle || event.button > 0) return;
  event.preventDefault();
  const row = handle.closest(".pack-row");
  const list = row.parentElement;
  const startOrder = [...list.children].map((item) => item.dataset.id).join();
  row.classList.add("is-dragging");
  // Listen on the document, not the handle: moving the row in the DOM drops
  // pointer capture, and the handle would never hear pointerup.
  const doc = host.ownerDocument;
  const move = (moveEvent) => {
    const others = [...list.children].filter((item) => item !== row);
    const before = others.find((item) => {
      const box = item.getBoundingClientRect();
      return moveEvent.clientY < box.top + box.height / 2;
    });
    list.insertBefore(row, before ?? null);
  };
  const finish = () => {
    doc.removeEventListener("pointermove", move);
    doc.removeEventListener("pointerup", finish);
    doc.removeEventListener("pointercancel", finish);
    row.classList.remove("is-dragging");
    const order = [...list.children].map((item) => item.dataset.id);
    if (order.join() === startOrder) return;
    inventory.bottles.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    inventoryChanged(`[data-action="drag"][data-id="${cssId(handle.dataset.id)}"]`);
  };
  doc.addEventListener("pointermove", move, listenerOptions);
  doc.addEventListener("pointerup", finish, listenerOptions);
  doc.addEventListener("pointercancel", finish, listenerOptions);
}, listenerOptions);

/* ---------- units ---------- */

function syncUnitLabels() {
  for (const button of root.querySelectorAll("[data-units]")) {
    button.setAttribute("aria-pressed", String(button.dataset.units === units));
  }
  byId("fluid-rate-unit").textContent = `${volumeUnit(units)}/h`;
  byId("sweat-rate-unit").textContent = `${largeVolumeUnit(units)} / hour, optional`;
  byId("allowed-deficit-unit").textContent = `${largeVolumeUnit(units)} / split`;
  byId("fluid-chart-unit").textContent = units === "floz" ? "fluid ounces" : "milliliters";
  byId("make-up-fluid-unit").textContent = `${volumeUnit(units)}, optional`;
}

/** Switch display units. Display only: the plan, and any saved result, are unchanged. */
function setUnits(next) {
  next = normalizeUnits(next);
  if (next === units) return;
  const previous = units;
  for (const id of ["sweat-rate", "allowed-deficit"]) {
    const input = byId(id);
    if (input.value.trim() === "" || !Number.isFinite(Number(input.value))) continue;
    input.value = String(Math.round(mlToLarge(largeToMl(Number(input.value), previous), next) * 100) / 100);
  }
  const targets = readTargetRows();
  units = next;
  syncUnitLabels();
  for (const [index, row] of [...byId("target-rows").querySelectorAll("tr")].entries()) {
    setFluidInput(row.querySelector('[data-rate="fluidMlph"]'), targets[index].fluidMlph);
  }
  const makeUpFluid = byId("make-up-fluid");
  if (makeUpFluid.value.trim() !== "") setFluidInput(makeUpFluid, fluidInputMl(makeUpFluid));
  renderInventoryArea();
  showResults?.();
  if (!options.embedded) {
    try {
      window.localStorage.setItem(UNITS_STORAGE_KEY, units);
    } catch {
      // Storage may be unavailable (private mode, sandboxed frames); the choice still applies now.
    }
  }
  options.onUnitsChange?.(units);
}

root.querySelector(".units-toggle").addEventListener("click", (event) => {
  const button = event.target.closest("[data-units]");
  if (button) setUnits(button.dataset.units);
}, listenerOptions);

// A typed fluid target is in the display units; keep its exact ml beside it.
byId("target-rows").addEventListener("input", (event) => {
  const input = event.target.closest('[data-rate="fluidMlph"]');
  if (!input) return;
  input.dataset.ml = input.value.trim() === "" ? "" : String(fromDisplay(Number(input.value), units));
}, listenerOptions);
byId("make-up-fluid").addEventListener("input", (event) => {
  const input = event.target;
  input.dataset.ml = input.value.trim() === "" ? "" : String(fromDisplay(Number(input.value), units));
}, listenerOptions);

byId("duration").addEventListener("change", () => {
  const duration = durationValue();
  if (Number.isFinite(duration) && duration >= 1 && duration <= MAX_DURATION_MIN) renderTargetRows(duration);
  updateTotals();
}, listenerOptions);

byId("reset-targets").addEventListener("click", () => {
  const duration = durationValue();
  if (!Number.isFinite(duration) || duration < 1 || duration > MAX_DURATION_MIN) {
    showStatus("Enter a split duration between 1 minute and 24 hours before resetting targets.");
    return;
  }
  const { segments, fromSweat } = startingTargets(duration);
  renderTargetRows(duration, segments);
  markChanged();
  updateTotals();
  if (fromSweat) showStatus(SWEAT_FILL_NOTE, "success");
}, listenerOptions);

byId("save-targets").addEventListener("click", () => {
  const targets = readTargetRows();
  if (targets.some((target) => ["carbsGph", "sodiumMgph", "fluidMlph"].some((key) => !Number.isFinite(target[key]) || target[key] < 0))) {
    showStatus("Fix the hourly targets before saving them as yours.");
    return;
  }
  storeJson(TARGETS_STORAGE_KEY, targets);
  showStatus("Saved as your targets. New plans and “Reset to defaults” start from them.", "success");
}, listenerOptions);

byId("apply-sweat-estimate").addEventListener("click", () => {
  const sweatRateText = byId("sweat-rate").value.trim();
  const sweatSodiumText = byId("sweat-sodium").value.trim();
  if (!sweatRateText || !sweatSodiumText) {
    showStatus("Enter both sweat rate and sweat sodium to apply a field-test estimate.");
    return;
  }
  const sweatRateLph = largeToMl(Number(sweatRateText), units) / 1000;
  const sweatSodiumMgL = Number(sweatSodiumText);
  const durationHours = durationValue() / 60;
  const allowedDeficitL = largeToMl(Number(byId("allowed-deficit").value || 0), units) / 1000;
  if (![sweatRateLph, sweatSodiumMgL, durationHours, allowedDeficitL].every(Number.isFinite) || sweatRateLph < 0 || sweatSodiumMgL < 0 || allowedDeficitL < 0 || durationHours <= 0) {
    showStatus("Sweat rate, sweat sodium, and allowed deficit must be non-negative numbers.");
    return;
  }
  const share = sodiumShare();
  if (share == null) {
    showStatus("Sodium replaced must be 0–100%.");
    return;
  }
  const fluidMlph = Math.max(0, (sweatRateLph * durationHours - allowedDeficitL) * 1000 / durationHours);
  const sodiumMgph = sweatRateLph * sweatSodiumMgL * share;
  for (const row of byId("target-rows").querySelectorAll("tr")) {
    setFluidInput(row.querySelector('[data-rate="fluidMlph"]'), Math.round(fluidMlph));
    row.querySelector('[data-rate="sodiumMgph"]').value = sodiumMgph.toFixed(0);
  }
  markChanged();
  updateTotals();
  showStatus("Sweat estimate applied to the hourly fluid and sodium targets. Review each hour before optimizing.", "success");
}, listenerOptions);

byId("preview-button").addEventListener("click", () => {
  if (currentDocument) options.onChange?.();
  currentDocument = null;
  try {
    const config = readConfig();
    // Re-run on a units switch so the reason is written in the new units.
    const preview = () => buildGreedySchedule(config, { formatFluid });
    const result = preview();
    if (result.status !== "feasible") {
      const title = "Preview can’t meet the constraints";
      renderInfeasible(result, config, title);
      showResults = () => renderInfeasible(preview(), config, title);
      return;
    }
    renderFeasible(result, config, "preview");
    showStatus("Greedy preview ready. Optimize to balance all targets and apply every constraint.", "success");
  } catch (error) {
    showStatus(error.message);
  }
}, listenerOptions);

byId("planner-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (currentDocument) options.onChange?.();
  currentDocument = null;
  const startingRevision = revision;
  setBusy(true);
  showStatus("");
  try {
    const config = readConfig();
    const diagnosis = diagnoseTargets(config, { formatFluid });
    if (diagnosis.issues.length) {
      renderInfeasible({ issues: diagnosis.issues }, config, "Plan is infeasible");
      showResults = () => renderInfeasible({ issues: diagnoseTargets(config, { formatFluid }).issues }, config, "Plan is infeasible");
      options.onResult?.({ status: "infeasible", reason: diagnosis.issues.map((issue) => issue.message).join(" ") });
      return;
    }
    if (!solverPromise) solverPromise = loadHighs({ locateFile: () => highsWasmUrl });
    const highs = await solverPromise;
    if (controller.signal.aborted) return;
    if (revision !== startingRevision) throw new Error("Inputs changed while the solver was loading. Optimize again.");
    const result = optimizeSchedule(config, highs);
    if (result.status !== "feasible") {
      renderInfeasible(result, config, result.status === "infeasible" ? "Plan is infeasible" : "Optimizer failed");
      showStatus(result.status === "infeasible" ? "" : result.reason);
      options.onResult?.({ status: result.status, reason: result.reason });
      return;
    }
    currentDocument = createPlanDocument(config, result);
    renderFeasible(result, config, "optimizer");
    showStatus(`Optimized in ${result.solveMs.toFixed(0)} ms with HiGHS.`, "success");
    options.onResult?.({ status: "feasible" });
  } catch (error) {
    showStatus(`Could not optimize this plan: ${error.message}`);
    options.onResult?.({ status: "error", reason: error.message });
  } finally {
    if (!controller.signal.aborted) setBusy(false);
  }
}, listenerOptions);

function cueText() {
  if (!currentConfig || !currentEvents.length) return "";
  const cues = new Map();
  for (const event of [...currentEvents].sort((a, b) => a.tMin - b.tMin)) {
    const key = formatTime(event.tMin);
    if (!cues.has(key)) cues.set(key, []);
    const line = event.kind === "sip" ? sipCue(event)
      : event.kind === "water" ? `Vest water: ${formatVolume(event.fluid * event.qty, units)}`
        : `${event.label}${event.qty > 1 ? ` ×${event.qty}` : ""}`;
    cues.get(key).push(line);
  }
  return `FUEL & HYDRATION CUE STRIP · ${currentConfig.durationMin / 60} HOUR SPLIT\n\n${[...cues].map(([time, entries]) => `${time}  ${entries.join(" · ")}`).join("\n")}\n`;
}

byId("copy-alerts").addEventListener("click", async () => {
  if (!currentEvents.length) return;
  const alerts = cueText();
  try {
    await navigator.clipboard.writeText(alerts);
    if (!controller.signal.aborted) showStatus("Cue times copied for Coros alerts.", "success");
  } catch (error) {
    if (!controller.signal.aborted) showStatus(`Clipboard access failed: ${error.message}`);
  }
}, listenerOptions);

byId("print-cues").addEventListener("click", () => {
  if (currentEvents.length) window.print();
}, listenerOptions);

byId("download-cues").addEventListener("click", () => {
  if (!currentEvents.length) return;
  const blob = new Blob([cueText()], { type: "text/plain;charset=utf-8" });
  const link = document.createElement("a");
  const url = URL.createObjectURL(blob);
  link.href = url;
  link.download = "fuel-hydration-cues.txt";
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}, listenerOptions);

function restoreConfig(config) {
  const values = {
    duration: options.embedded ? config.durationMin : config.durationMin / 60,
    slot: config.slotMin,
    offset: config.offsetMin,
    "solid-gap": config.solidGapMin,
    "concentration-cap": config.concentrationCapPct,
    "rolling-window": config.rollingWindowMin,
  };
  for (const [id, value] of Object.entries(values)) byId(id).value = String(value);
  restoreMakeUp(config.makeUpAtStop);
  inventory = inventoryFromConfig(config);
  renderTargetRows(config.durationMin, config.targets);
  renderInventoryArea();
  const rows = [...byId("target-rows").querySelectorAll("tr")];
  if (rows.length !== config.targets.length || rows.some((row, i) =>
    Number(row.dataset.start) !== config.targets[i].startMin ||
    Math.abs(Number(row.dataset.end) - config.targets[i].endMin) > 1e-6)) {
    throw new Error("This planner cannot edit the saved target intervals.");
  }
}

try {
  if (options.units != null && normalizeUnits(options.units) !== options.units) {
    throw new Error('Units must be "ml" or "floz".');
  }
  if (options.savedItems != null && !Array.isArray(options.savedItems)) {
    throw new Error("savedItems must be an array.");
  }
  syncUnitLabels();
  const requestedDurationMin = options.durationMin;
  if (requestedDurationMin != null
    && (!Number.isFinite(requestedDurationMin) || requestedDurationMin < 1 || requestedDurationMin > MAX_DURATION_MIN)) {
    throw new Error("Duration must be between 1 minute and 24 hours.");
  }
  validateTargetDefaults(options.defaults?.targets);
  applySweatDefaults();
  if (options.embedded) byId("save-targets").remove();
  if (options.document) {
    const saved = validatePlanDocument(options.document);
    if (requestedDurationMin != null && durationsDiffer(saved.config.durationMin, requestedDurationMin)) {
      // The split's projected time changed since this plan was optimized.
      // Keep the rates and inventory, re-cut the hourly targets, and drop the
      // timed schedule: it was solved for the old duration.
      restoreConfig(rebaseConfig(saved.config, requestedDurationMin));
      showStatus(`Split time changed (${formatTime(saved.config.durationMin)} → ${formatTime(requestedDurationMin)}). Targets and inventory were kept; optimize again to update the schedule.`);
    } else {
      restoreConfig(saved.config);
      currentDocument = JSON.parse(JSON.stringify(saved));
      renderFeasible(saved, saved.config, "optimizer");
      showStatus("Saved plan loaded. Optimize again after changing inputs.", "success");
    }
  } else {
    const durationMin = requestedDurationMin ?? 360;
    byId("duration").value = String(options.embedded ? durationMin : durationMin / 60);
    for (const [key, id] of [["slotMin", "slot"], ["offsetMin", "offset"], ["solidGapMin", "solid-gap"]]) {
      if (options.defaults?.[key] != null) byId(id).value = String(options.defaults[key]);
    }
    const slot = numberValue("slot", "Sip cadence");
    const offset = numberValue("offset", "Solid offset");
    const gap = numberValue("solid-gap", "Minimum solid gap");
    if (!Number.isInteger(slot) || slot < 1 || slot > 60 || offset < 0.01 || offset >= slot || gap < 0 || gap > 180) {
      throw new Error("Invalid cadence or spacing defaults.");
    }
    applyRuleDefaults();
    const { segments, fromSweat } = startingTargets(durationMin);
    renderTargetRows(durationMin, segments);
    if (fromSweat) showStatus(SWEAT_FILL_NOTE, "success");
    // Section 02 starts empty unless the host supplies a starting inventory.
    if (options.defaults?.inventory) inventory = inventoryFromConfig(options.defaults.inventory);
    renderInventoryArea();
  }
} catch (error) {
  controller.abort();
  root.replaceChildren();
  activeHosts.delete(host);
  throw error;
}

function markChanged() {
  revision += 1;
  if (currentDocument) {
    currentDocument = null;
    showStatus("Inputs changed. Optimize again before saving.");
  }
  options.onChange?.();
}
byId("planner-form").addEventListener("input", (event) => {
  // Choosing an option in an "add" picker changes nothing until Add is pressed.
  if (event.target.closest?.("[data-no-change]")) return;
  markChanged();
  // Targets in 01 feed the carried-vs-needed totals in 02.
  if (!event.target.closest?.("#inventory")) updateTotals();
}, listenerOptions);

// Chart cursor: hover or drag along any chart, or focus one and use the arrow keys.
byId("results").addEventListener("pointermove", (event) => {
  const svg = event.target.closest?.("svg[data-chart]");
  if (!svg) return;
  const tMin = minuteAtPointer(svg, event.clientX);
  if (tMin != null) showCursor(tMin);
}, listenerOptions);
byId("results").addEventListener("pointerout", (event) => {
  if (!event.target.closest?.("svg[data-chart]")) return;
  if (event.relatedTarget?.closest?.("svg[data-chart]")) return;
  if (root.activeElement?.matches?.("svg[data-chart]")) return;
  showCursor(null);
}, listenerOptions);
byId("results").addEventListener("pointercancel", () => showCursor(null), listenerOptions);
byId("results").addEventListener("focusin", (event) => {
  const svg = event.target.closest?.("svg[data-chart]");
  if (svg && charts.has(svg.dataset.chart)) showCursor(cursorMin ?? 0);
}, listenerOptions);
byId("results").addEventListener("focusout", (event) => {
  if (event.target.closest?.("svg[data-chart]") && !event.relatedTarget?.closest?.("svg[data-chart]")) showCursor(null);
}, listenerOptions);
byId("results").addEventListener("keydown", (event) => {
  const svg = event.target.closest?.("svg[data-chart]");
  const chart = svg && charts.get(svg.dataset.chart);
  if (!chart) return;
  const step = event.shiftKey ? 60 : chart.slotMin;
  const now = cursorMin ?? 0;
  const next = {
    ArrowRight: Math.min(chart.durationMin, now + step),
    ArrowLeft: Math.max(0, now - step),
    Home: 0,
    End: chart.durationMin,
  }[event.key];
  if (event.key === "Escape") { showCursor(null); return; }
  if (next == null) return;
  event.preventDefault();
  showCursor(next);
}, listenerOptions);

return {
  getDocument() {
    if (destroyed) throw new Error("The planner has been destroyed.");
    if (!currentDocument) throw new Error("Optimize the current inputs before saving.");
    return JSON.parse(JSON.stringify(currentDocument));
  },
  destroy() {
    if (destroyed) return;
    destroyed = true;
    controller.abort();
    root.replaceChildren();
    activeHosts.delete(host);
  },
};
}
