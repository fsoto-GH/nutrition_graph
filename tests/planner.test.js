import test from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { createServer } from "vite";
import { createPlanDocument } from "../src/document.js";

test("embedded planners restore independently, invalidate edits, and clean up", async () => {
  const window = new Window({ url: "http://localhost:5173/" });
  const previous = {};
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  for (const key of ["window", "document", "HTMLElement", "DOMParser", "AbortController", "Event"]) {
    previous[key] = globalThis[key];
    globalThis[key] = window[key];
  }
  Object.defineProperty(globalThis, "navigator", { value: window.navigator, configurable: true });
  const server = await createServer({ configFile: false, server: { middlewareMode: true } });
  try {
    const { mountPlanner } = await server.ssrLoadModule("/src/planner.js");
    const firstHost = window.document.createElement("div");
    const secondHost = window.document.createElement("div");
    window.document.body.append(firstHost, secondHost);
    let changes = 0;
    const first = mountPlanner(firstHost, {
      embedded: true,
      durationMin: 361,
      defaults: { slotMin: 10, offsetMin: 5, solidGapMin: 20 },
      onChange: () => { changes += 1; },
    });
    const second = mountPlanner(secondHost, { durationMin: 60 });
    assert.equal(Number(firstHost.shadowRoot.getElementById("duration").value), 361);
    assert.equal(firstHost.shadowRoot.querySelector(".topbar"), null);
    assert.equal(firstHost.shadowRoot.getElementById("solid-gap").closest("details").open, false);
    assert.equal(secondHost.shadowRoot.getElementById("duration").value, "1");
    assert.match(secondHost.shadowRoot.querySelector(".setup-panel").textContent, /YOUR SPLIT/);
    assert.match(secondHost.shadowRoot.querySelector(".timeline-scroll").getAttribute("aria-label"), /full split/);
    assert.throws(() => mountPlanner(firstHost), /already mounted/);
    const invalidHost = window.document.createElement("div");
    assert.throws(() => mountPlanner(invalidHost, { defaults: { slotMin: 5, offsetMin: 5 } }), /defaults/);
    const recovered = mountPlanner(invalidHost);
    recovered.destroy();

    const input = firstHost.shadowRoot.getElementById("solid-gap");
    input.value = "25";
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    assert.equal(changes, 1);
    assert.equal(secondHost.shadowRoot.getElementById("solid-gap").value, "30");
    assert.throws(() => first.getDocument(), /Optimize/);

    first.destroy();
    assert.throws(() => first.getDocument(), /destroyed/);
    const config = {
      durationMin: 60, slotMin: 10, offsetMin: 5, solidGapMin: 30,
      bottles: [{ volumeMl: 710, carbs: 105, sodium: 1200, sips: 12 }],
      vestVolumeMl: 2000, vestSipMl: 30,
      concentrationCapPct: 12, rollingWindowMin: 60,
      targets: [{ startMin: 0, endMin: 60, carbsGph: 70, sodiumMgph: 600, fluidMlph: 658.7 }],
      solids: [
        { id: "gel", label: "Gel", type: "solid", carbs: 45, sodium: 0, stock: 3, portion: 1, waterNeededMl: 375, minGapMin: 30 },
        { id: "chew", label: "Chew", type: "solid", carbs: 60, sodium: 0, stock: 1, portion: 0.5, waterNeededMl: 500, minGapMin: 30 },
        { id: "salt", label: "Salt tab", type: "salt", carbs: 0, sodium: 250, stock: 0, portion: 1, waterNeededMl: 0, minGapMin: 0 },
      ],
    };
    const saved = createPlanDocument(config, {
      status: "feasible",
      events: [{ kind: "water", tMin: 0, itemId: "vest", label: "Vest water", qty: 1, carbs: 0, sodium: 0, fluid: 30 }],
      solveMs: 1,
    });
    const restored = mountPlanner(firstHost, { document: saved });
    first.destroy();
    assert.deepEqual(restored.getDocument(), saved);
    assert.equal(firstHost.shadowRoot.getElementById("results").dataset.state, "feasible");
    let copied = "";
    Object.defineProperty(window.navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text) => { copied = text; } },
    });
    firstHost.shadowRoot.getElementById("copy-alerts").click();
    assert.match(copied, /^FUEL & HYDRATION CUE STRIP · 1 HOUR SPLIT\n/);
    assert.match(copied, /Vest water: 30 ml/);
    firstHost.shadowRoot.getElementById("reset-targets").click();
    assert.throws(() => restored.getDocument(), /Optimize/);
    restored.destroy();

    const customRates = { ...saved, config: { ...saved.config, targets: [{ ...saved.config.targets[0], carbsGph: 80 }] } };
    const sameDuration = mountPlanner(firstHost, { embedded: true, document: customRates, durationMin: 60 });
    assert.equal(firstHost.shadowRoot.getElementById("results").dataset.state, "feasible");
    assert.equal(sameDuration.getDocument().config.targets[0].carbsGph, 80);
    sameDuration.destroy();

    const rebasedPlanner = mountPlanner(firstHost, { embedded: true, document: customRates, durationMin: 150 });
    const rows = [...firstHost.shadowRoot.querySelectorAll("#target-rows tr")];
    assert.equal(firstHost.shadowRoot.getElementById("duration").value, "150");
    assert.deepEqual(rows.map((row) => [Number(row.dataset.start), Number(row.dataset.end)]), [[0, 60], [60, 120], [120, 150]]);
    assert.ok(rows.every((row) => row.querySelector('[data-rate="carbsGph"]').value === "80"));
    assert.notEqual(firstHost.shadowRoot.getElementById("results").dataset.state, "feasible");
    assert.match(firstHost.shadowRoot.textContent, /Split time changed \(1:00 → 2:30\)/);
    assert.throws(() => rebasedPlanner.getDocument(), /Optimize/);
    rebasedPlanner.destroy();
    assert.throws(() => mountPlanner(firstHost, { document: customRates, durationMin: 2000 }), /24 hours/);
    second.destroy();
    assert.equal(firstHost.shadowRoot.childElementCount, 0);
    assert.equal(secondHost.shadowRoot.childElementCount, 0);
  } finally {
    await server.close();
    window.happyDOM.abort();
    if (previousNavigator) Object.defineProperty(globalThis, "navigator", previousNavigator);
    else delete globalThis.navigator;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});

test("planner colors, fonts, and radius come from overridable theme tokens", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");
  const tokenBlock = css.match(/:host\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(tokenBlock, /--fhs-accent:/);
  assert.match(tokenBlock, /--fhs-text-scale:/);
  const rules = css.replace(tokenBlock, "").replace(/@media print[\s\S]*$/, "");
  assert.deepEqual(rules.match(/#[0-9a-f]{3,8}\b/gi) ?? [], [], "hard-coded colors outside the theme tokens");
  assert.deepEqual(rules.match(/"(DM Sans|DM Mono|Playfair Display)"/g) ?? [], [], "hard-coded fonts outside the theme tokens");
  const planner = await readFile(new URL("../src/planner.js", import.meta.url), "utf8");
  assert.deepEqual(planner.match(/#[0-9a-f]{6}\b/gi) ?? [], [], "hard-coded colors in rendered markup");
});

test("section 02 starts empty and builds an inventory the planner can use", async () => {
  const window = new Window({ url: "http://localhost:5173/" });
  const previous = {};
  for (const key of ["window", "document", "HTMLElement", "DOMParser", "AbortController", "Event", "KeyboardEvent"]) {
    previous[key] = globalThis[key];
    globalThis[key] = window[key];
  }
  const server = await createServer({ configFile: false, server: { middlewareMode: true } });
  try {
    const { mountPlanner } = await server.ssrLoadModule("/src/planner.js");
    const host = window.document.createElement("div");
    window.document.body.append(host);
    let changes = 0;
    const planner = mountPlanner(host, {
      onChange: () => { changes += 1; },
      defaults: { targets: { carbsGph: 70, sodiumMgph: 600, fluidMlph: 658.7 } },
    });
    const root = host.shadowRoot;
    const inventory = root.getElementById("inventory");
    const add = (pickerId, value) => {
      const select = root.getElementById(pickerId);
      select.value = value;
      select.dispatchEvent(new window.Event("input", { bubbles: true }));
      root.querySelector(`[data-action="add"][data-picker="${pickerId}"]`).click();
    };
    const rows = (group) => [...root.getElementById("inventory").querySelectorAll(`[data-list="${group}"] .pack-row`)];
    const names = (group) => rows(group).map((row) => row.querySelector("[data-name]").textContent);
    const details = (group) => rows(group).map((row) => row.querySelector("[data-summary]").textContent);

    assert.match(inventory.textContent, /Nothing packed yet/);
    const setup = root.querySelector(".setup-panel");
    const disclosures = [...setup.querySelectorAll("details.advanced-rules")];
    assert.deepEqual(disclosures.map((d) => d.querySelector("summary").textContent), ["Sweat test", "Made up at the stop", "Absorption limits"]);
    assert.ok(disclosures.every((d) => !d.open), "rules start collapsed");
    assert.ok(disclosures[0].querySelector("#sweat-rate") && disclosures[0].querySelector("#apply-sweat-estimate"));
    assert.ok(disclosures[1].querySelector("#make-up-carbs") && disclosures[1].querySelector("#make-up-fluid"));
    assert.ok(disclosures[2].querySelector("#concentration-cap") && disclosures[2].querySelector("#rolling-window"));
    assert.equal(root.querySelector(".inventory-panel details.advanced-rules"), null, "the rules left section 02");
    root.getElementById("preview-button").click();
    assert.match(root.getElementById("status-message").textContent, /Add what you'll carry/);

    add("add-any", "bottle");
    assert.equal(changes, 1, "adding an item is a change; choosing in the picker is not");
    assert.equal(rows("bottles").length, 1);
    assert.ok(rows("bottles")[0].classList.contains("is-editing"), "a new item opens for editing");

    // A mix bottle starts blank: the rider types its values.
    const typeIn = (row, field, value) => {
      const input = row.querySelector(`[data-field="${field}"]`);
      input.value = value;
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    };
    assert.match(details("bottles")[0], /^– ml · 0 g · 0 mg/);
    typeIn(rows("bottles")[0], "volumeMl", "621");
    typeIn(rows("bottles")[0], "carbs", "90");
    assert.match(details("bottles")[0], /90 g/);
    assert.match(inventory.querySelector("[data-totals]").textContent, /90 \/ 420 g/);

    inventory.querySelector('[data-action="duplicate"]').click();
    add("add-bottles", "bottle");
    typeIn(rows("bottles")[2], "volumeMl", "621");
    typeIn(rows("bottles")[2], "carbs", "105");
    assert.deepEqual(names("bottles"), ["Bottle 1", "Bottle 2", "Bottle 3"]);
    assert.deepEqual(details("bottles").map((text) => text.split(" · ")[1]), ["90 g", "90 g", "105 g"]);

    const lastHandle = rows("bottles")[2].querySelector('[data-action="drag"]');
    lastHandle.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    assert.deepEqual(details("bottles").map((text) => text.split(" · ")[1]), ["90 g", "105 g", "90 g"]);

    rows("bottles")[0].querySelector('[data-action="remove"]').click();
    assert.deepEqual(names("bottles"), ["Bottle 1", "Bottle 2"]);

    add("add-solids", "gel");
    typeIn(rows("solids")[0], "carbs", "45");
    add("add-solids", "gel");
    typeIn(rows("solids")[1], "carbs", "45");
    const nameInput = inventory.querySelector('[data-field="label"]');
    nameInput.value = "Salted gel";
    nameInput.dispatchEvent(new window.Event("input", { bubbles: true }));
    const sodium = rows("solids")[1].querySelector('[data-field="sodium"]');
    sodium.value = "200";
    sodium.dispatchEvent(new window.Event("input", { bubbles: true }));
    assert.deepEqual(names("solids"), ["Gel", "Salted gel"]);
    add("add-extras", "vest");
    assert.ok(root.querySelector('#add-extras option[value="vest"]').disabled, "only one vest");

    root.getElementById("preview-button").click();
    assert.equal(root.getElementById("results").dataset.state, "feasible", root.getElementById("status-message").textContent);
    assert.match(root.getElementById("cue-strip").textContent, /Bottle 1 sip/);
    planner.destroy();

    const seeded = mountPlanner(host, {
      embedded: true,
      defaults: { inventory: { bottles: [{ volumeMl: 500, carbs: 60, sodium: 500, sips: 6 }], vestVolumeMl: 1500, vestSipMl: 30 } },
    });
    assert.deepEqual(names("bottles"), ["Bottle 1"]);
    assert.match(root.getElementById("inventory").textContent, /1,500 ml water/);
    seeded.destroy();
  } finally {
    await server.close();
    window.happyDOM.abort();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});

test("one units switch converts every volume without changing the plan", async () => {
  const window = new Window({ url: "http://localhost:5173/" });
  const previous = {};
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  for (const key of ["window", "document", "HTMLElement", "DOMParser", "AbortController", "Event"]) {
    previous[key] = globalThis[key];
    globalThis[key] = window[key];
  }
  Object.defineProperty(globalThis, "navigator", { value: window.navigator, configurable: true });
  const server = await createServer({ configFile: false, server: { middlewareMode: true } });
  try {
    const { mountPlanner } = await server.ssrLoadModule("/src/planner.js");
    const host = window.document.createElement("div");
    window.document.body.append(host);
    const config = {
      durationMin: 60, slotMin: 10, offsetMin: 5, solidGapMin: 30,
      bottles: [{ id: "bottle-1", volumeMl: 621, carbs: 105, sodium: 1500, sips: 12 }],
      vestVolumeMl: 2000, vestSipMl: 30,
      concentrationCapPct: 12, rollingWindowMin: 60,
      targets: [{ startMin: 0, endMin: 60, carbsGph: 70, sodiumMgph: 600, fluidMlph: 658.7 }],
      solids: [{ id: "gel", label: "Gel", type: "solid", carbs: 45, sodium: 0, stock: 3, portion: 1, waterNeededMl: 375, minGapMin: 30 }],
      makeUpAtStop: { carbs: 20, sodium: 0, fluidMl: 591.47 },
    };
    const saved = createPlanDocument(config, {
      status: "feasible",
      events: [{ kind: "water", tMin: 0, itemId: "vest", label: "Vest water", qty: 1, carbs: 0, sodium: 0, fluid: 30 }],
      solveMs: 1,
    });
    const seen = [];
    const planner = mountPlanner(host, { embedded: true, document: saved, onUnitsChange: (units) => seen.push(units) });
    const root = host.shadowRoot;
    const fluid = () => root.querySelector('[data-rate="fluidMlph"]');
    const summary = () => root.querySelector('#inventory [data-list="bottles"] [data-summary]').textContent;
    let copied = "";
    Object.defineProperty(window.navigator, "clipboard", { configurable: true, value: { writeText: async (text) => { copied = text; } } });

    assert.equal(fluid().value, "658.7");
    root.querySelector('[data-units="floz"]').click();
    assert.deepEqual(seen, ["floz"]);
    assert.equal(root.querySelector('[data-units="floz"]').getAttribute("aria-pressed"), "true");
    assert.equal(root.getElementById("fluid-rate-unit").textContent, "fl oz/h");
    assert.equal(fluid().value, "22.3");
    assert.ok(root.getElementById("make-up-rules").open, "a saved make-up amount opens its section");
    assert.equal(root.getElementById("make-up-carbs").value, "20");
    assert.equal(root.getElementById("make-up-sodium").value, "");
    assert.equal(root.getElementById("make-up-fluid").value, "20", "fluid made up at the stop follows the units");
    assert.equal(root.getElementById("make-up-fluid-unit").textContent, "fl oz, optional");
    assert.match(root.getElementById("fuel-end").textContent, /Make up at the stop: 70 g carbs, 600 mg sodium, 21.3 fl oz\./);
    assert.match(summary(), /^21 fl oz/);
    assert.match(root.getElementById("summary").textContent, /fl oz/);
    assert.ok(!root.getElementById("fuel-end").hidden && root.getElementById("fuel-end").textContent, "the fuel-end note shows");
    // A salty bottle (1,500 mg in 621 ml ≈ 2,415 mg/L) is a note, not a problem.
    assert.ok(root.getElementById("diagnostics").hidden, "no problems shown");
    assert.ok(!root.getElementById("plan-notes").hidden);
    assert.match(root.getElementById("plan-notes").textContent, /Bottle 1 is mixed at 2,415 mg\/L sodium/);
    assert.match(root.getElementById("cue-strip").textContent, /Vest water 1 fl oz/);
    root.getElementById("copy-alerts").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.match(copied, /Vest water: 1 fl oz/);
    assert.deepEqual(planner.getDocument(), saved, "switching units is display only");

    root.querySelector('[data-units="ml"]').click();
    assert.equal(fluid().value, "658.7", "no drift from rounding in fl oz");
    assert.match(summary(), /^621 ml/);

    // Chart cursor: focusing a chart and pressing arrow keys moves one cursor across all three charts.
    const carbsChart = root.querySelector("#chart-carbs svg");
    const readout = (id) => root.getElementById(id).closest(".chart-card").querySelector("[data-readout]").textContent;
    carbsChart.dispatchEvent(new window.FocusEvent("focusin", { bubbles: true }));
    assert.equal(readout("chart-carbs"), "0:00 · 0 of 0 g (±0)");
    carbsChart.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    assert.equal(readout("chart-carbs"), "0:10 · 0 of 12 g (−12)");
    assert.equal(readout("chart-fluid"), "0:10 · 30 of 110 ml (−80)", "the other charts follow");
    assert.ok(root.getElementById("chart-fluid").closest(".chart-card").classList.contains("is-reading"));
    assert.equal(root.querySelector("#chart-sodium .chart-cursor").getAttribute("visibility"), "visible");
    carbsChart.dispatchEvent(new window.KeyboardEvent("keydown", { key: "End", bubbles: true }));
    assert.match(readout("chart-carbs"), /^1:00 · 0 of 70 g/);
    carbsChart.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(root.querySelector("#chart-carbs .chart-cursor").getAttribute("visibility"), "hidden");
    assert.ok(!root.getElementById("chart-carbs").closest(".chart-card").classList.contains("is-reading"));

    root.querySelector('[data-units="floz"]').click();
    fluid().value = "20";
    fluid().dispatchEvent(new window.Event("input", { bubbles: true }));
    root.querySelector('[data-units="ml"]').click();
    assert.equal(fluid().value, String(20 * 29.5735295625), "an edited value is read in the units it was typed in");
    planner.destroy();

    assert.throws(() => mountPlanner(host, { units: "cups" }), /Units must be/);
    const ounces = mountPlanner(host, { units: "floz" });
    assert.equal(root.getElementById("allowed-deficit-unit").textContent, "fl oz / split");
    ounces.destroy();
  } finally {
    await server.close();
    window.happyDOM.abort();
    if (previousNavigator) Object.defineProperty(globalThis, "navigator", previousNavigator);
    else delete globalThis.navigator;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});

test("saved items and the last setup carry over between plans", async () => {
  const window = new Window({ url: "http://localhost:5173/" });
  const previous = {};
  for (const key of ["window", "document", "HTMLElement", "DOMParser", "AbortController", "Event"]) {
    previous[key] = globalThis[key];
    globalThis[key] = window[key];
  }
  const server = await createServer({ configFile: false, server: { middlewareMode: true } });
  try {
    const { mountPlanner } = await server.ssrLoadModule("/src/planner.js");
    const host = window.document.createElement("div");
    window.document.body.append(host);
    let planner = mountPlanner(host);
    const root = host.shadowRoot;
    const inventory = () => root.getElementById("inventory");
    const click = (selector) => inventory().querySelector(selector).click();
    const add = (pickerId, value) => {
      inventory().querySelector(`#${pickerId}`).value = value;
      click(`[data-action="add"][data-picker="${pickerId}"]`);
    };
    const type = (id, field, value) => {
      const input = inventory().querySelector(`[data-id="${id}"][data-field="${field}"]`);
      input.value = value;
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    };
    const star = (id) => inventory().querySelector(`[data-action="save"][data-id="${id}"]`);

    assert.doesNotMatch(inventory().textContent, /Load last setup/);
    assert.equal(inventory().querySelector(".pack-saved"), null, "no saved tiles yet");
    add("add-any", "gel");
    type("solid-1", "carbs", "45");
    type("solid-1", "sodium", "100");
    type("solid-1", "stock", "4");
    assert.equal(star("solid-1").textContent, "☆");
    star("solid-1").click();
    assert.equal(star("solid-1").textContent, "★");
    assert.match(inventory().textContent, /Saved Gel/);
    const stored = JSON.parse(window.localStorage.getItem("fuel-planner-saved-items"));
    assert.deepEqual(stored, [{ id: "saved-1", kind: "solid", label: "Gel", carbs: 45, sodium: 100, portion: 1, minGapMin: 0 }]);

    // Editing a saved row's values empties its star; saving the other values clashes on the name.
    type("solid-1", "sodium", "0");
    assert.equal(star("solid-1").textContent, "☆");
    star("solid-1").click();
    assert.match(inventory().textContent, /Saved as “Gel 2”/);
    assert.equal(inventory().querySelector('[data-id="solid-1"] [data-name]').textContent, "Gel 2");
    add("add-solids", "saved:saved-1");
    assert.equal(inventory().querySelectorAll('[data-list="solids"] .pack-row').length, 2);
    assert.ok(!inventory().querySelector('[data-id="solid-2"]').classList.contains("is-editing"), "a saved item is added closed");
    assert.match(inventory().querySelector('[data-id="solid-2"] [data-summary]').textContent, /^×1 · 45 g · 100 mg/);
    star("solid-2").click();
    assert.equal(JSON.parse(window.localStorage.getItem("fuel-planner-saved-items")).length, 1, "★ forgets the saved item");

    // The "Saved items" list edits and forgets entries without touching what's packed.
    const library = () => inventory().querySelector("[data-library]");
    assert.match(library().querySelector("summary").textContent, /Saved items \(1\)/);
    assert.equal(library().open, false);
    library().open = true;
    library().querySelector('[data-action="edit-saved"]').click();
    assert.ok(library().open, "stays open across redraws");
    const savedField = (field) => library().querySelector(`[data-saved-field="${field}"]`);
    savedField("label").value = "Gel";
    savedField("carbs").value = "";
    library().querySelector('[data-action="update-saved"]').click();
    assert.match(library().textContent, /zero or more/);
    savedField("carbs").value = "40";
    library().querySelector('[data-action="update-saved"]').click();
    assert.equal(JSON.parse(window.localStorage.getItem("fuel-planner-saved-items"))[0].carbs, 40);
    assert.match(inventory().textContent, /Items already packed keep their own values/);
    assert.match(inventory().querySelector('[data-id="solid-1"] [data-summary]').textContent, /45 g/);
    assert.equal(star("solid-1").textContent, "☆");
    library().querySelector('[data-action="edit-saved"]').click();
    savedField("carbs").value = "45";
    library().querySelector('[data-action="update-saved"]').click();

    // A saved bottle edited in fl oz keeps its exact ml unless the volume is changed.
    add("add-bottles", "bottle");
    for (const [field, value] of [["volumeMl", "621"], ["carbs", "105"], ["sodium", "1200"]]) type("bottle-1", field, value);
    star("bottle-1").click();
    root.querySelector('[data-units="floz"]').click();
    library().querySelector('[data-saved-id="saved-1"][data-action="edit-saved"]').click();
    savedField("carbs").value = "90";
    library().querySelector('[data-action="update-saved"]').click();
    assert.deepEqual(JSON.parse(window.localStorage.getItem("fuel-planner-saved-items"))[1], { id: "saved-1", kind: "bottle", label: "", volumeMl: 621, carbs: 90, sodium: 1200, sips: 12 });
    root.querySelector('[data-units="ml"]').click();
    library().querySelector('[data-action="forget-saved"][data-saved-id="saved-1"]').click();
    click('[data-action="remove"][data-id="bottle-1"]');

    // Clear all asks once, and Keep backs out.
    library().querySelector('[data-action="clear-saved"]').click();
    assert.match(library().textContent, /Forget all 1\?/);
    library().querySelector('[data-action="keep-saved"]').click();
    assert.doesNotMatch(library().textContent, /Forget all 1\?/);
    library().querySelector('[data-action="clear-saved"]').click();
    library().querySelector('[data-action="clear-saved"]').click();
    assert.deepEqual(JSON.parse(window.localStorage.getItem("fuel-planner-saved-items")), []);
    assert.match(library().textContent, /Star ☆ a packed item/);
    star("solid-1").click();
    planner.destroy();

    // A fresh standalone planner starts empty but offers the last setup and the saved items.
    planner = mountPlanner(host);
    assert.match(inventory().textContent, /Nothing packed yet/);
    assert.match(inventory().querySelector(".pack-saved").textContent, /Gel 2 · 45 g · 0 mg/);
    click('[data-action="load-last"]');
    assert.deepEqual(
      [...inventory().querySelectorAll('[data-list="solids"] [data-summary]')].map((node) => node.textContent),
      ["×4 · 45 g · 0 mg · whole", "×1 · 45 g · 100 mg · whole"],
    );
    planner.destroy();

    // Embedded: the host owns the list; no ☆ without a callback, and no last setup.
    assert.throws(() => mountPlanner(host, { embedded: true, savedItems: "x" }), /savedItems must be an array/);
    planner = mountPlanner(host, { embedded: true, savedItems: [{ kind: "salt", label: "Tab", sodium: 300, minGapMin: 0 }] });
    assert.doesNotMatch(inventory().textContent, /Load last setup/);
    inventory().querySelector('[data-action="add-saved"]').click();
    assert.ok(!inventory().querySelector('[data-id="sodium-1"]').classList.contains("is-editing"), "a saved item is added closed");
    assert.equal(star("sodium-1"), null);
    planner.destroy();
    const reported = [];
    planner = mountPlanner(host, { embedded: true, savedItems: [], onSavedItemsChange: (items) => reported.push(items) });
    add("add-any", "bottle");
    for (const [field, value] of [["volumeMl", "621"], ["carbs", "105"], ["sodium", "1200"]]) type("bottle-1", field, value);
    star("bottle-1").click();
    assert.deepEqual(reported, [[{ id: "saved-1", kind: "bottle", label: "", volumeMl: 621, carbs: 105, sodium: 1200, sips: 12 }]]);
    assert.equal(JSON.parse(window.localStorage.getItem("fuel-planner-saved-items")).length, 1, "embedded planners leave storage alone");
    planner.destroy();
  } finally {
    await server.close();
    window.happyDOM.abort();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});

test("targets start at zero, load from the host or the rider's saved copy, and fill from a sweat test", async () => {
  const window = new Window({ url: "http://localhost:5173/" });
  const previous = {};
  for (const key of ["window", "document", "HTMLElement", "DOMParser", "AbortController", "Event"]) {
    previous[key] = globalThis[key];
    globalThis[key] = window[key];
  }
  const server = await createServer({ configFile: false, server: { middlewareMode: true } });
  try {
    const { mountPlanner } = await server.ssrLoadModule("/src/planner.js");
    const host = window.document.createElement("div");
    window.document.body.append(host);
    const rates = (r) => [...r.getElementById("target-rows").querySelectorAll("tr")].map((row) =>
      ["carbsGph", "sodiumMgph", "fluidMlph"].map((key) => Number(row.querySelector(`[data-rate="${key}"]`).dataset.ml ?? row.querySelector(`[data-rate="${key}"]`).value)));
    const value = (r, id) => r.getElementById(id).value;

    // No defaults: every hour is zero, planning asks for targets, and the meter does too.
    let planner = mountPlanner(host, { durationMin: 120 });
    let shadow = host.shadowRoot;
    assert.deepEqual(rates(shadow), [[0, 0, 0], [0, 0, 0]]);
    const pick = shadow.getElementById("add-any");
    pick.value = "water";
    shadow.querySelector('[data-action="add"][data-picker="add-any"]').click();
    assert.match(shadow.getElementById("inventory").textContent, /Set your hourly targets in section 01/);
    shadow.getElementById("preview-button").click();
    assert.match(shadow.getElementById("status-message").textContent, /Set your hourly targets in section 01 before planning/);

    // Save as my targets: a fresh standalone planner and Reset start from them.
    const first = shadow.querySelector('[data-rate="carbsGph"]');
    first.value = "80";
    first.dispatchEvent(new window.Event("input", { bubbles: true }));
    shadow.getElementById("save-targets").click();
    assert.match(shadow.getElementById("status-message").textContent, /Saved as your targets/);
    planner.destroy();
    planner = mountPlanner(host, { durationMin: 120 });
    shadow = host.shadowRoot;
    assert.deepEqual(rates(shadow).map((r) => r[0]), [80, 0]);
    shadow.querySelector('[data-rate="carbsGph"]').value = "10";
    shadow.getElementById("reset-targets").click();
    assert.equal(shadow.querySelector('[data-rate="carbsGph"]').value, "80");
    planner.destroy();

    // Embedded: host rates (flat or hourly) and rules; the sweat test fills what the rates leave out.
    planner = mountPlanner(host, {
      embedded: true,
      durationMin: 180,
      defaults: {
        targets: [{ carbsGph: 90 }, { carbsGph: 60, sodiumMgph: 300 }],
        concentrationCapPct: 10,
        rollingWindowMin: 90,
        sweatRateMlph: 1000,
        sweatSodiumMgL: 800,
        allowedDeficitMl: 600,
        sodiumSharePct: 75,
      },
    });
    shadow = host.shadowRoot;
    assert.equal(shadow.getElementById("save-targets"), null, "embedded hosts own saved targets");
    assert.deepEqual([value(shadow, "concentration-cap"), value(shadow, "rolling-window")], ["10", "90"]);
    assert.deepEqual([value(shadow, "sweat-rate"), value(shadow, "sweat-sodium"), value(shadow, "allowed-deficit")], ["1", "800", "0.6"]);
    assert.equal(value(shadow, "sodium-share"), "75");
    // 1 L/h minus 0.6 L over 3 h = 800 ml/h; 1 L/h × 800 mg/L × 75% = 600 mg/h. Hour 3 repeats hour 2.
    assert.deepEqual(rates(shadow), [[90, 600, 800], [60, 300, 800], [60, 300, 800]]);
    assert.match(shadow.getElementById("status-message").textContent, /come from your sweat test/);
    planner.destroy();

    // Host values off the inputs' old step grid must not block Optimize from the closed sections.
    planner = mountPlanner(host, {
      embedded: true,
      durationMin: 180,
      defaults: { concentrationCapPct: 11.2, rollingWindowMin: 45, sweatRateMlph: 1234, sweatSodiumMgL: 875, allowedDeficitMl: 250, sodiumSharePct: 83 },
    });
    shadow = host.shadowRoot;
    for (const id of ["concentration-cap", "rolling-window", "sweat-rate", "sweat-sodium", "allowed-deficit", "sodium-share"]) {
      assert.ok(shadow.getElementById(id).checkValidity(), `${id} accepts ${value(shadow, id)}`);
    }
    planner.destroy();

    assert.throws(() => mountPlanner(host, { defaults: { targets: { carbsGph: -1 } } }), /non-negative hourly rates/);
    assert.throws(() => mountPlanner(host, { defaults: { concentrationCapPct: 50 } }), /between 5 and 30/);
    assert.throws(() => mountPlanner(host, { defaults: { sweatRateMlph: -5 } }), /sweatRateMlph/);
    assert.throws(() => mountPlanner(host, { defaults: { sodiumSharePct: 120 } }), /sodiumSharePct/);
  } finally {
    await server.close();
    window.happyDOM.abort();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});
