import loadHighs from "highs";
import highsWasmUrl from "highs/runtime?url";
import {
  buildGreedySchedule,
  createDefaultTargets,
  diagnoseTargets,
  formatTime,
  summarizeSchedule,
  targetCumulative,
  validateConfig,
  waterNeededForCarbs,
} from "./scheduler.js";
import { optimizeSchedule } from "./optimizer.js";
import "./styles.css";

const byId = (id) => document.getElementById(id);
let solverPromise;
let currentConfig;
let currentEvents = [];

function numberValue(id, label) {
  const value = Number(byId(id).value);
  if (!Number.isFinite(value)) throw new Error(`${label} must be a number.`);
  return value;
}

function renderTargetRows(durationMin, rates = null) {
  const tbody = byId("target-rows");
  const oldRates = rates || [...tbody.querySelectorAll("tr")].map((row) => ({
    carbsGph: Number(row.querySelector('[data-rate="carbsGph"]').value),
    sodiumMgph: Number(row.querySelector('[data-rate="sodiumMgph"]').value),
    fluidMlph: Number(row.querySelector('[data-rate="fluidMlph"]').value),
  }));
  const defaults = { carbsGph: 70, sodiumMgph: 600, fluidMlph: 658.7 };
  const segments = createDefaultTargets(durationMin, defaults);
  tbody.innerHTML = segments.map((segment, index) => {
    const previous = oldRates[index] || oldRates[oldRates.length - 1] || defaults;
    const label = `${formatTime(segment.startMin)}–${formatTime(segment.endMin)}`;
    return `<tr data-start="${segment.startMin}" data-end="${segment.endMin}">
      <td>${label}</td>
      <td><input data-rate="carbsGph" type="number" min="0" step="any" value="${escapeAttribute(previous.carbsGph)}" aria-label="Carbohydrate target for hour ${index + 1}"></td>
      <td><input data-rate="sodiumMgph" type="number" min="0" step="any" value="${escapeAttribute(previous.sodiumMgph)}" aria-label="Sodium target for hour ${index + 1}"></td>
      <td><input data-rate="fluidMlph" type="number" min="0" step="any" value="${escapeAttribute(previous.fluidMlph)}" aria-label="Fluid target for hour ${index + 1}"></td>
    </tr>`;
  }).join("");
}

function escapeAttribute(value) {
  return String(value).replace(/[&"<>]/g, (character) => ({
    "&": "&amp;", '"': "&quot;", "<": "&lt;", ">": "&gt;",
  })[character]);
}

function readConfig() {
  const durationMin = numberValue("duration", "Duration") * 60;
  const gelCarbs = numberValue("gel-carbs", "Gel carbs");
  const chewCarbs = numberValue("chew-carbs", "Chew carbs");
  const bottleVolumes = byId("bottle-volumes").value.split(",").map((part) => Number(part.trim()));
  if (!bottleVolumes.length || bottleVolumes.some((volume) => !Number.isFinite(volume) || volume <= 0)) {
    throw new Error("Bottle volumes must be positive numbers separated by commas.");
  }
  const targets = [...byId("target-rows").querySelectorAll("tr")].map((row) => ({
    startMin: Number(row.dataset.start),
    endMin: Number(row.dataset.end),
    carbsGph: Number(row.querySelector('[data-rate="carbsGph"]').value),
    sodiumMgph: Number(row.querySelector('[data-rate="sodiumMgph"]').value),
    fluidMlph: Number(row.querySelector('[data-rate="fluidMlph"]').value),
  }));
  const config = {
    durationMin,
    slotMin: numberValue("slot", "Sip cadence"),
    offsetMin: numberValue("offset", "Solid offset"),
    solidGapMin: numberValue("solid-gap", "Minimum solid gap"),
    bottles: bottleVolumes.map((volumeMl) => ({ volumeMl })),
    carbsPerBottle: numberValue("bottle-carbs", "Bottle carbs"),
    sodiumPerBottle: numberValue("bottle-sodium", "Bottle sodium"),
    sipsPerBottle: numberValue("bottle-sips", "Sips per bottle"),
    vestVolumeMl: numberValue("vest-volume", "Vest capacity"),
    vestSipMl: numberValue("vest-sip", "Vest sip size"),
    concentrationCapPct: numberValue("concentration-cap", "Concentration cap"),
    rollingWindowMin: numberValue("rolling-window", "Rolling window"),
    targets,
    solids: [
      {
        id: "gel",
        label: "Gel",
        type: "solid",
        carbs: gelCarbs,
        sodium: numberValue("gel-sodium", "Gel sodium"),
        stock: numberValue("gel-stock", "Gel stock"),
        portion: numberValue("gel-portion", "Gel portion"),
        waterNeededMl: waterNeededForCarbs(gelCarbs),
        minGapMin: 30,
        greedy: true,
      },
      {
        id: "chew",
        label: "Chew",
        type: "solid",
        carbs: chewCarbs,
        sodium: numberValue("chew-sodium", "Chew sodium"),
        stock: numberValue("chew-stock", "Chew stock"),
        portion: numberValue("chew-portion", "Chew portion"),
        waterNeededMl: waterNeededForCarbs(chewCarbs),
        minGapMin: 30,
      },
      {
        id: "salt",
        label: "Salt tab",
        type: "salt",
        carbs: 0,
        sodium: numberValue("salt-sodium", "Sodium per salt tab"),
        stock: numberValue("salt-stock", "Salt tab stock"),
        portion: 1,
        waterNeededMl: 0,
        minGapMin: 0,
      },
    ],
  };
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
  byId("summary").innerHTML = "";
  byId("chart-carbs").innerHTML = "";
  byId("chart-sodium").innerHTML = "";
  byId("chart-fluid").innerHTML = "";
  byId("cue-strip").innerHTML = "";
  byId("bottle-lane").innerHTML = "";
  byId("solid-lane").innerHTML = "";
  byId("event-count").textContent = "";
  currentConfig = config;
  currentEvents = [];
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
    ["FLUID", summary.fluid, "ml", `${Math.round(summary.fluidMlph)} ml / hour`],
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

function renderChart(targetId, config, events, nutrient, label, unit, color) {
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
    eventValues.push({ tMin: event.tMin, value: actual, event });
  }
  const targetSamples = [];
  for (let time = 0; time <= config.durationMin; time += config.slotMin) {
    targetSamples.push({ tMin: Math.min(time, config.durationMin), value: targetCumulative(config.targets, Math.min(time, config.durationMin), nutrient) });
  }
  if (targetSamples[targetSamples.length - 1].tMin < config.durationMin) {
    targetSamples.push({ tMin: config.durationMin, value: targetCumulative(config.targets, config.durationMin, nutrient) });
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
    return `<line x1="${left}" y1="${gy}" x2="${width - right}" y2="${gy}" stroke="#eeede7" />
      <text x="${left - 7}" y="${gy + 3}" fill="#9b9d93" font-size="8" text-anchor="end">${formatChartValue(value)}</text>`;
  }).join("");
  const markers = eventValues.filter((point) => point.event.kind === "solid").map((point) => (
    `<circle cx="${x(point.tMin)}" cy="${y(point.value)}" r="3" fill="${color}" stroke="#fffefa" stroke-width="1.5"><title>${escapeHtml(point.event.label)} · ${formatTime(point.tMin)}</title></circle>`
  )).join("");
  const targetPoints = targetSamples.map((point) => [point.tMin, point.value]);
  const svg = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Cumulative ${label.toLowerCase()} against target">
    ${grid}
    <path d="${chartPath(targetPoints, x, y)}" fill="none" stroke="#a9a798" stroke-width="1.5" stroke-dasharray="4 4" />
    <path d="${chartPath(actualPoints, x, y)}" fill="none" stroke="${color}" stroke-width="2.2" stroke-linejoin="round" />
    ${markers}
    <text x="${left}" y="${height - 5}" fill="#9b9d93" font-size="8">0:00</text>
    <text x="${width - right}" y="${height - 5}" fill="#9b9d93" font-size="8" text-anchor="end">${formatTime(config.durationMin)}</text>
  </svg>
  <div class="chart-legend"><span><i class="legend-line"></i>Actual</span><span><i class="legend-line legend-dash"></i>Target curve</span></div>`;
  byId(targetId).innerHTML = svg;
}

function formatChartValue(value) {
  if (value >= 1000) return `${(value / 1000).toFixed(value % 1000 ? 1 : 0)}k`;
  return `${Math.round(value)}`;
}

function renderFuelTimeline(config, events) {
  const slotCount = Math.ceil(config.durationMin / config.slotMin);
  const bottleSlot = new Map(events.filter((event) => event.itemId === "bottle").map((event) => [Math.floor(event.tMin / config.slotMin), event.bottleNumber]));
  byId("fuel-timeline").style.minWidth = `${Math.max(720, slotCount * 32) + 96}px`;
  byId("timeline-end").textContent = formatTime(config.durationMin);
  byId("bottle-lane").innerHTML = Array.from({ length: slotCount }, (_, slot) => {
    const bottle = bottleSlot.get(slot);
    const label = bottle ? `B${bottle}` : "";
    const minutes = Math.min(config.slotMin, config.durationMin - slot * config.slotMin);
    const title = `${formatTime(slot * config.slotMin)} · ${bottle ? `Bottle ${bottle} sip` : "No bottle sip"}`;
    return `<span class="bottle-segment ${bottle ? `bottle-${bottle}` : "bottle-empty"}" style="width:${minutes / config.durationMin * 100}%" title="${escapeAttribute(title)}">${label}</span>`;
  }).join("");
  const solids = events.filter((event) => event.kind === "solid").sort((a, b) => a.tMin - b.tMin);
  byId("solid-lane").innerHTML = solids.length ? solids.map((event, index) => {
    const label = `${event.label}${event.qty > 1 ? ` ×${event.qty}` : ""}`;
    const description = `${formatTime(event.tMin)} · ${label}`;
    return `<span class="solid-marker ${event.itemId === "chew" ? "solid-marker-chew" : ""} solid-row-${index % 2}" style="left:${event.tMin / config.durationMin * 100}%" title="${escapeAttribute(description)}" aria-label="${escapeAttribute(description)}"><span>${escapeHtml(label)}<small>${formatTime(event.tMin)}</small></span></span>`;
  }).join("") : '<span class="timeline-empty">No gels or chews scheduled</span>';
}

function eventCue(event) {
  if (event.kind === "sip") return `Bottle ${event.bottleNumber} sip`;
  if (event.kind === "water") return `Vest water ${Math.round(event.fluid * event.qty)} ml`;
  if (event.kind === "salt") return `${event.label}${event.qty > 1 ? ` ×${event.qty}` : ""}`;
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
  const diagnosis = diagnoseTargets(config);
  const warnings = diagnosis.issues.map((issue) => issue.message);
  if (summary.maxConcentrationPct > config.concentrationCapPct + 0.2) {
    warnings.push(`Rolling concentration reaches ${summary.maxConcentrationPct.toFixed(1)}%, above the ${config.concentrationCapPct}% cap.`);
  }
  const strongDrink = result.events.find((event) => event.fluid > 0 && event.sodium > 0 && (event.sodium * 1000) / event.fluid > 2000);
  if (strongDrink) warnings.push(`${strongDrink.label} exceeds 2,000 mg/L sodium concentration; review its recipe.`);
  const results = byId("results");
  results.hidden = false;
  results.dataset.state = "feasible";
  byId("result-title").textContent = mode === "optimizer" ? "A plan you can follow" : "Greedy preview";
  byId("diagnostics").hidden = warnings.length === 0;
  byId("diagnostics").innerHTML = warnings.map((message) => `<p>${escapeHtml(message)}</p>`).join("");
  renderSummary(summary, result.solveMs, mode);
  renderChart("chart-carbs", config, result.events, "carbs", "Carbohydrates", "g", "#2e5144");
  renderChart("chart-sodium", config, result.events, "sodium", "Sodium", "mg", "#477d9a");
  renderChart("chart-fluid", config, result.events, "fluid", "Fluid", "ml", "#c99e3b");
  renderFuelTimeline(config, result.events);
  renderCueStrip(result.events);
  currentConfig = config;
  currentEvents = result.events;
}

function setBusy(isBusy) {
  byId("preview-button").disabled = isBusy;
  byId("optimize-button").disabled = isBusy;
  byId("optimize-button").querySelector("span:first-child").textContent = isBusy ? "Optimizing…" : "Optimize plan";
}

byId("duration").addEventListener("change", () => {
  const duration = Number(byId("duration").value) * 60;
  if (Number.isFinite(duration) && duration > 0) renderTargetRows(duration);
});

byId("reset-targets").addEventListener("click", () => {
  renderTargetRows(Number(byId("duration").value) * 60, [{ carbsGph: 70, sodiumMgph: 600, fluidMlph: 658.7 }]);
});

byId("apply-sweat-estimate").addEventListener("click", () => {
  const sweatRateText = byId("sweat-rate").value.trim();
  const sweatSodiumText = byId("sweat-sodium").value.trim();
  if (!sweatRateText || !sweatSodiumText) {
    showStatus("Enter both sweat rate and sweat sodium to apply a field-test estimate.");
    return;
  }
  const sweatRateLph = Number(sweatRateText);
  const sweatSodiumMgL = Number(sweatSodiumText);
  const durationHours = Number(byId("duration").value);
  const allowedDeficitL = Number(byId("allowed-deficit").value || 0);
  if (![sweatRateLph, sweatSodiumMgL, durationHours, allowedDeficitL].every(Number.isFinite) || sweatRateLph < 0 || sweatSodiumMgL < 0 || allowedDeficitL < 0 || durationHours <= 0) {
    showStatus("Sweat rate, sweat sodium, and allowed deficit must be non-negative numbers.");
    return;
  }
  const fluidMlph = Math.max(0, (sweatRateLph * durationHours - allowedDeficitL) * 1000 / durationHours);
  const sodiumMgph = sweatRateLph * sweatSodiumMgL;
  for (const row of byId("target-rows").querySelectorAll("tr")) {
    row.querySelector('[data-rate="fluidMlph"]').value = fluidMlph.toFixed(0);
    row.querySelector('[data-rate="sodiumMgph"]').value = sodiumMgph.toFixed(0);
  }
  showStatus("Sweat estimate applied to the hourly fluid and sodium targets. Review each hour before optimizing.", "success");
});

byId("preview-button").addEventListener("click", () => {
  try {
    const config = readConfig();
    const result = buildGreedySchedule(config);
    if (result.status !== "feasible") {
      renderInfeasible(result, config, "Preview can’t meet the constraints");
      return;
    }
    renderFeasible(result, config, "preview");
    showStatus("Greedy preview ready. Optimize to balance all targets and apply every constraint.", "success");
  } catch (error) {
    showStatus(error.message);
  }
});

byId("planner-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  setBusy(true);
  showStatus("");
  try {
    const config = readConfig();
    const diagnosis = diagnoseTargets(config);
    if (diagnosis.issues.length) {
      renderInfeasible({ issues: diagnosis.issues }, config, "Plan is infeasible");
      return;
    }
    if (!solverPromise) solverPromise = loadHighs({ locateFile: () => highsWasmUrl });
    const highs = await solverPromise;
    const result = optimizeSchedule(config, highs);
    if (result.status !== "feasible") {
      renderInfeasible(result, config, "Plan is infeasible");
      showStatus("");
      return;
    }
    renderFeasible(result, config, "optimizer");
    showStatus(`Optimized in ${result.solveMs.toFixed(0)} ms with HiGHS.`, "success");
  } catch (error) {
    showStatus(`Could not optimize this plan: ${error.message}`);
  } finally {
    setBusy(false);
  }
});

function cueText() {
  if (!currentConfig || !currentEvents.length) return "";
  const cues = new Map();
  for (const event of [...currentEvents].sort((a, b) => a.tMin - b.tMin)) {
    const key = formatTime(event.tMin);
    if (!cues.has(key)) cues.set(key, []);
    const line = event.kind === "sip" ? `Bottle ${event.bottleNumber} sip`
      : event.kind === "water" ? `Vest water: ${Math.round(event.fluid * event.qty)} ml`
        : `${event.label}${event.qty > 1 ? ` ×${event.qty}` : ""}`;
    cues.get(key).push(line);
  }
  return `FUEL & HYDRATION CUE STRIP · ${currentConfig.durationMin / 60} HOUR STINT\n\n${[...cues].map(([time, entries]) => `${time}  ${entries.join(" · ")}`).join("\n")}\n`;
}

byId("copy-alerts").addEventListener("click", async () => {
  if (!currentEvents.length) return;
  const alerts = cueText();
  try {
    await navigator.clipboard.writeText(alerts);
    showStatus("Cue times copied for Coros alerts.", "success");
  } catch (error) {
    showStatus(`Clipboard access failed: ${error.message}`);
  }
});

byId("print-cues").addEventListener("click", () => {
  if (currentEvents.length) window.print();
});

byId("download-cues").addEventListener("click", () => {
  if (!currentEvents.length) return;
  const blob = new Blob([cueText()], { type: "text/plain;charset=utf-8" });
  const link = document.createElement("a");
  const url = URL.createObjectURL(blob);
  link.href = url;
  link.download = "fuel-hydration-cues.txt";
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
});

renderTargetRows(360, [{ carbsGph: 70, sodiumMgph: 600, fluidMlph: 658.7 }]);
