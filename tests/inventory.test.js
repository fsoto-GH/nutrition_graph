import test from "node:test";
import assert from "node:assert/strict";
import {
  addPreset,
  addSaved,
  findSaved,
  mergeSaved,
  savedItemsExport,
  savedItemsFromFile,
  updateSaved,
  normalizeSavedItems,
  saveItem,
  savedLabel,
  savedValues,
  unsaveItem,
  applySodiumSuggestion,
  duplicateItem,
  emptyInventory,
  findItem,
  inventoryConfig,
  inventoryFromConfig,
  isEmpty,
  itemName,
  itemSummary,
  mixNote,
  moveBottle,
  packedTotals,
  removeItem,
  renderInventory,
  renderTotals,
  setField,
  sodiumSuggestion,
} from "../src/inventory.js";
import { createDefaultTargets, validateConfig } from "../src/scheduler.js";

/** Presets start blank; tests fill in the values a rider would type. */
const MIX = { volumeMl: "621", carbs: "105", sodium: "1200" };
function pack(state, preset, values = {}) {
  const id = addPreset(state, preset);
  for (const [field, value] of Object.entries(values)) setField(state, id, field, value);
  return id;
}

test("the carried meter warns when the bottles hold more sips than the split has slots", () => {
  const state = emptyInventory();
  for (let i = 0; i < 3; i += 1) pack(state, "bottle", { ...MIX, sips: "12" });
  const needed = { carbs: 300, sodium: 0, fluidMl: 0 };
  const html = renderTotals(state, { ...needed, durationMin: 300, slotMin: 10 });
  assert.match(html, /Only 30 sips fit in 5 h at one sip every 10 min, but the bottles hold 36\. Bottle 3 gets 6 of its 12 sips/);
  assert.doesNotMatch(renderTotals(state, { ...needed, durationMin: 360, slotMin: 10 }), /sips fit/);
  assert.doesNotMatch(renderTotals(state, needed), /sips fit/, "no note without a sip cadence");
});

test("the carried meter counts what's made up at the stop", () => {
  const state = emptyInventory();
  pack(state, "bottle", { ...MIX, sips: "12" });
  const needed = { carbs: 120, sodium: 1200, fluidMl: 621 };
  assert.match(renderTotals(state, needed), /105 \/ 120 g<\/span>/, "short without an allowance");
  const html = renderTotals(state, { ...needed, makeUp: { carbs: 20, sodium: 0, fluidMl: 0 } });
  assert.match(html, /105 \/ 120 g · 15 at the stop<\/span>/);
  assert.doesNotMatch(html, /pack-meter-value is-short">105/);
});

test("presets land in their group with unique ids, and the vest is added once", () => {
  const state = emptyInventory();
  assert.ok(isEmpty(state));
  const bottle = addPreset(state, "bottle");
  const gel = addPreset(state, "gel");
  const salt = addPreset(state, "salt");
  assert.equal(addPreset(state, "vest"), "vest");
  assert.equal(addPreset(state, "vest"), "vest");
  assert.deepEqual([state.bottles.length, state.solids.length, state.salts.length], [1, 1, 1]);
  assert.equal(new Set([bottle, gel, salt, addPreset(state, "gel")]).size, 4);
  assert.throws(() => addPreset(state, "caffeine"), /Unknown item type/);
});

test("bottles duplicate in place, reorder, and are named by position", () => {
  const state = emptyInventory();
  const first = addPreset(state, "bottle");
  setField(state, first, "volumeMl", "710");
  const copy = duplicateItem(state, first);
  const third = addPreset(state, "bottle");
  setField(state, third, "carbs", "52");
  assert.deepEqual(state.bottles.map((b) => b.id), [first, copy, third]);
  assert.equal(state.bottles[1].volumeMl, 710);

  moveBottle(state, third, 0);
  assert.deepEqual(state.bottles.map((b) => b.id), [third, first, copy]);
  assert.equal(itemName(state, third), "Bottle 1");
  assert.equal(itemName(state, copy), "Bottle 3");
  moveBottle(state, third, 99);
  assert.equal(state.bottles.at(-1).id, third);

  removeItem(state, copy);
  assert.equal(state.bottles.length, 2);
});

test("blank number fields become NaN so validation catches them", () => {
  const state = emptyInventory();
  const gel = addPreset(state, "gel");
  setField(state, gel, "carbs", "");
  setField(state, gel, "label", "Salted gel");
  const config = { durationMin: 60, slotMin: 10, offsetMin: 5, solidGapMin: 30, concentrationCapPct: 12, rollingWindowMin: 60, targets: createDefaultTargets(60), ...inventoryConfig(state) };
  assert.ok(validateConfig(config).some((error) => error.startsWith("Salted gel:")));
});

test("inventory config round-trips, and the vest is optional", () => {
  const state = emptyInventory();
  pack(state, "bottle", MIX);
  pack(state, "chew", { carbs: "60" });
  addPreset(state, "other-sodium");
  const noVest = inventoryConfig(state);
  assert.equal(noVest.vestVolumeMl, 0);
  assert.equal(noVest.vestSipMl, 30);
  assert.equal(noVest.solids.find((item) => item.type === "solid").waterNeededMl, 500);
  assert.equal(noVest.solids.find((item) => item.type === "salt").waterNeededMl, 0);

  addPreset(state, "vest");
  const config = inventoryConfig(state);
  const restored = inventoryFromConfig(config);
  assert.deepEqual(inventoryConfig(restored), config);
  assert.equal(restored.vest.volumeMl, 2000);
});

test("look-alike items stay distinct in their summaries", () => {
  const state = emptyInventory();
  const plain = pack(state, "gel", { carbs: "45" });
  const salted = pack(state, "gel", { carbs: "45" });
  setField(state, salted, "sodium", "200");
  assert.notEqual(itemSummary(state, plain), itemSummary(state, salted));
  assert.match(itemSummary(state, salted), /45 g · 200 mg/);
});

test("totals count everything packed and suggest salt tabs for a sodium gap", () => {
  const state = emptyInventory();
  pack(state, "bottle", MIX);                       // 105 g, 1200 mg, 621 ml
  const gel = pack(state, "gel", { carbs: "45", stock: "3" }); // 3 × 45 g
  setField(state, gel, "sodium", "100");            // + 300 mg
  addPreset(state, "vest");                         // 2000 ml
  assert.deepEqual(packedTotals(state), { carbs: 240, sodium: 1500, fluidMl: 2621 });

  const needed = { carbs: 200, sodium: 2400, fluidMl: 2000 };
  assert.deepEqual(sodiumSuggestion(state, needed), { shortMg: 900, tabs: 4, perTabMg: 250, itemId: null });
  const saltId = applySodiumSuggestion(state, needed);
  assert.equal(state.salts.find((item) => item.id === saltId).stock, 4);
  assert.equal(sodiumSuggestion(state, needed), null);

  // With salt already packed, the shortfall raises its stock instead of adding a new item.
  applySodiumSuggestion(state, { ...needed, sodium: 3000 });
  assert.equal(state.salts.length, 1);
  assert.equal(state.salts[0].stock, 6);
});

test("rendered names are escaped", () => {
  const state = emptyInventory();
  const id = addPreset(state, "other-solid");
  setField(state, id, "label", '<img src=x onerror="alert(1)">');
  const html = renderInventory(state, null);
  assert.ok(!html.includes("<img"), "markup in a name must not render");
  assert.match(html, /&lt;img src=x/);
  assert.match(renderInventory(emptyInventory(), null), /Nothing packed yet/);
});

test("saved items keep what an item is, reuse identical saves, and number clashing names", () => {
  const state = emptyInventory();
  const bottle = pack(state, "bottle", MIX);
  const gel = pack(state, "gel", { carbs: "45" });
  const salty = pack(state, "gel", { carbs: "45" });
  setField(state, salty, "sodium", "200");
  const vest = addPreset(state, "vest");

  assert.equal(saveItem([], state, vest).error, "This item can't be saved.");
  let saved = [];
  const first = saveItem(saved, state, gel);
  saved = first.items;
  assert.deepEqual(first.item, { id: "saved-1", kind: "solid", label: "Gel", carbs: 45, sodium: 0, portion: 1, minGapMin: 0 });
  assert.equal(first.existing, false);

  // Same values (name case aside) reuse the saved item.
  const copy = duplicateItem(state, gel);
  setField(state, copy, "label", " gel ");
  setField(state, copy, "stock", "9");
  const again = saveItem(saved, state, copy);
  assert.equal(again.existing, true);
  assert.equal(again.items, saved);

  // Same name, other values: saved as "Gel 2", and the packed row follows.
  const clash = saveItem(saved, state, salty);
  saved = clash.items;
  assert.equal(clash.renamedFrom, "Gel");
  assert.equal(clash.item.label, "Gel 2");
  assert.equal(itemName(state, salty), "Gel 2");
  assert.ok(findSaved(saved, savedValues(state, salty)));

  saved = saveItem(saved, state, bottle).items;
  assert.equal(savedLabel(saved[2], "floz"), "Bottle · 21 fl oz · 105 g · 1,200 mg");
  assert.equal(savedLabel(saved[1]), "Gel 2 · 45 g · 200 mg");

  setField(state, bottle, "volumeMl", "");
  assert.match(saveItem(saved, state, bottle).error, /positive volume/);
  assert.equal(unsaveItem(saved, "saved-1").length, 2);
});

test("saved items pack one unit at a time, and bad stored entries are dropped", () => {
  const saved = normalizeSavedItems([
    { id: "a", kind: "bottle", volumeMl: 500, carbs: 60, sodium: 400, sips: 10 },
    { id: "a", kind: "salt", label: "Salt", sodium: 300, minGapMin: 0 },
    { kind: "solid", label: "Bar", carbs: 40, sodium: 100, portion: 0.5, minGapMin: 45 },
    { kind: "solid", label: "Bar", carbs: 40, sodium: 100, portion: 0.5, minGapMin: 45 },
    { kind: "solid", label: "", carbs: 40, sodium: 0, portion: 1, minGapMin: 0 },
    { kind: "bottle", volumeMl: 500, carbs: 60, sodium: 400, sips: 1.5 },
    { kind: "vest", volumeMl: 2000 },
    null,
  ]);
  assert.deepEqual(saved.map((item) => [item.id, item.kind]), [["a", "bottle"], ["saved-1", "salt"], ["saved-2", "solid"]]);
  assert.deepEqual(normalizeSavedItems("nope"), []);

  const state = emptyInventory();
  const ids = saved.map((item) => addSaved(state, item));
  assert.deepEqual(state.bottles, [{ id: ids[0], label: "", volumeMl: 500, carbs: 60, sodium: 400, sips: 10, bought: false }]);
  assert.equal(state.salts[0].stock, 1);
  assert.deepEqual({ ...state.solids[0], id: undefined }, { id: undefined, label: "Bar", type: "solid", carbs: 40, sodium: 100, stock: 1, portion: 0.5, minGapMin: 45, bought: false });

  const html = renderInventory(state, null, "ml", { saved, canSave: true });
  assert.match(html, /<option value="saved:a">Bottle · 500 ml · 60 g · 400 mg<\/option>/);
  assert.match(html, /aria-pressed="true"/);
  assert.doesNotMatch(renderInventory(state, null, "ml", { saved }), /data-action="save"/);
  assert.match(renderInventory(emptyInventory(), null, "ml", { saved, lastSetup: true }), /Load last setup[\s\S]*data-saved-id="saved-2"/);
});

test("saved items edit in place, report clashes, and import from an export", () => {
  const saved = normalizeSavedItems([
    { kind: "solid", label: "Gel", carbs: 45, sodium: 0, portion: 1, minGapMin: 0 },
    { kind: "solid", label: "Bar", carbs: 40, sodium: 100, portion: 0.5, minGapMin: 45 },
  ]);
  const edited = updateSaved(saved, "saved-1", { label: " Gel+ ", carbs: 45, sodium: 100, portion: 1, minGapMin: 0 });
  assert.deepEqual(edited.items[0], { id: "saved-1", kind: "solid", label: "Gel+", carbs: 45, sodium: 100, portion: 1, minGapMin: 0 });
  assert.equal(saved[0].label, "Gel", "the old list is not changed");
  assert.match(updateSaved(saved, "saved-1", { label: "bar", carbs: 1, sodium: 0, portion: 1, minGapMin: 0 }).error, /Another saved item is called “bar”/);
  assert.match(updateSaved(saved, "saved-1", { label: "Bar", carbs: 40, sodium: 100, portion: 0.5, minGapMin: 45 }).error, /Same values as “Bar · 40 g · 100 mg · half”/);
  assert.match(updateSaved(saved, "saved-1", { label: "Gel", carbs: NaN, sodium: 0, portion: 1, minGapMin: 0 }).error, /zero or more/);
  assert.match(updateSaved(saved, "nope", {}).error, /no longer exists/);

  const file = savedItemsExport(saved);
  assert.deepEqual(savedItemsFromFile(file), saved);
  assert.equal(savedItemsFromFile("not json"), null);
  assert.equal(savedItemsFromFile('{"other": 1}'), null);
  const merged = mergeSaved([saved[0]], [
    ...savedItemsFromFile(file),
    { kind: "solid", label: "Gel", carbs: 30, sodium: 0, portion: 1, minGapMin: 0 },
    { kind: "bottle", volumeMl: -1, carbs: 0, sodium: 0, sips: 1 },
  ]);
  assert.deepEqual([merged.added, merged.skipped], [2, 1]);
  assert.deepEqual(merged.items.map((item) => [item.id, item.label]), [["saved-1", "Gel"], ["saved-2", "Bar"], ["saved-3", "Gel 2"]]);
});

test("bottles can be named drinks and keep their number in the drinking order", () => {
  const state = emptyInventory();
  const mix = addPreset(state, "bottle");
  const soda = addPreset(state, "soda");
  const water = addPreset(state, "water");
  assert.deepEqual(state.bottles.map((b) => [b.label, b.carbs]), [["", 0], ["Soda", 65], ["Water", 0]]);
  for (const [field, value] of Object.entries(MIX)) setField(state, mix, field, value);
  setField(state, soda, "label", "Sprite");
  assert.deepEqual([mix, soda, water].map((id) => itemName(state, id)), ["Bottle 1", "Bottle 2 · Sprite", "Bottle 3 · Water"]);
  moveBottle(state, water, 0);
  assert.equal(itemName(state, water), "Bottle 1 · Water");

  const config = inventoryConfig(state);
  assert.deepEqual(config.bottles.map((b) => b.label), [ "Water", undefined, "Sprite"]);
  assert.ok(!("label" in config.bottles[1]), "unnamed bottles leave the name out of the plan");
  assert.deepEqual(inventoryFromConfig(config).bottles.map((b) => b.label), ["Water", "", "Sprite"]);

  const html = renderInventory(state, null);
  for (const preset of ["Mix bottle", "Sports drink", "Soda", "Juice", "Plain water"]) assert.match(html, new RegExp(`>${preset}</option>`));

  // Saved bottles keep their name; two unnamed bottles never clash on name.
  let saved = saveItem([], state, soda).items;
  assert.equal(saved[0].label, "Sprite");
  assert.equal(savedLabel(saved[0], "floz"), "Sprite · 20 fl oz · 65 g · 70 mg · bought", "a soda is bought on the route");
  saved = saveItem(saved, state, mix).items;
  const other = pack(state, "bottle", { ...MIX, carbs: "90" });
  const second = saveItem(saved, state, other);
  assert.equal(second.renamedFrom, null);
  assert.equal(second.item.label, "");
  assert.equal(savedLabel(second.item), "Bottle · 621 ml · 90 g · 1,200 mg");
});

test("your own products start blank; store-bought drinks start from typical values", () => {
  const state = emptyInventory();
  const mix = findItem(state, addPreset(state, "bottle"));
  assert.ok(Number.isNaN(mix.volumeMl), "volume must be typed in");
  assert.deepEqual([mix.carbs, mix.sodium, mix.sips], [0, 0, 12]);
  for (const preset of ["gel", "chew", "other-solid"]) {
    const item = findItem(state, addPreset(state, preset));
    assert.deepEqual([item.carbs, item.sodium, item.stock], [0, 0, 1], preset);
  }
  assert.equal(findItem(state, addPreset(state, "sports-drink")).carbs, 36);
  assert.equal(itemSummary(state, "bottle-1"), "– ml · 0 g · 0 mg · 12 sips");
  assert.match(validateConfig({ durationMin: 60, slotMin: 10, offsetMin: 5, solidGapMin: 30, concentrationCapPct: 12, rollingWindowMin: 60, targets: createDefaultTargets(60), ...inventoryConfig(state) }).join(" "), /Bottle 1: enter a positive volume/);
});

test("editors keep carbs, sodium and the count in the same columns, colored like the meters", () => {
  const state = emptyInventory();
  const bottle = addPreset(state, "bottle");
  const gel = addPreset(state, "gel");
  const salt = addPreset(state, "salt");
  const rows = (id) => {
    state.editing = id;
    const html = renderInventory(state, null);
    const editor = html.slice(html.indexOf('<div class="pack-editor">'));
    return [...editor.matchAll(/<div class="pack-fields">([\s\S]*?)<\/div>/g)]
      .map((match) => [...match[1].matchAll(/data-field="(\w+)"/g)].map((field) => field[1]));
  };
  assert.deepEqual(rows(bottle), [["label", "volumeMl"], ["carbs", "sodium", "sips"], ["bought"]]);
  assert.deepEqual(rows(gel), [["label"], ["carbs", "sodium", "stock"], ["portion", "minGapMin"], ["bought"]]);
  assert.deepEqual(rows(salt), [["label"], ["sodium", "stock"], ["bought"]]);
  state.editing = bottle;
  const html = renderInventory(state, null);
  assert.match(html, /<label class="nutrient-carbs">Carbs/);
  assert.match(html, /<label class="nutrient-sodium">Sodium/);
  assert.match(html, /<label class="nutrient-fluid">Volume/);
  state.editing = salt;
  assert.match(renderInventory(state, null), /<label class="nutrient-sodium pack-col-2">Sodium/);
});

test("mixNote gives a bottle's strength and flags a very salty mix without calling it a problem", () => {
  assert.equal(mixNote({ volumeMl: 750, carbs: 60, sodium: 750 }), "Mix: 8% carbs · 1,000 mg/L sodium.");
  assert.match(mixNote({ volumeMl: 500, carbs: 40, sodium: 1500 }), /^Mix: 8% carbs · 3,000 mg\/L sodium\. Saltier than most sports drinks/);
  assert.equal(mixNote({ volumeMl: 0, carbs: 40, sodium: 100 }), "Enter its volume to see how strong the mix is.");
});

test("items are carried from the start unless marked bought on the route", () => {
  const state = emptyInventory();
  const mix = pack(state, "bottle", MIX);
  const soda = addPreset(state, "soda");
  const gel = pack(state, "gel", { carbs: "45" });
  const salt = addPreset(state, "salt");
  assert.deepEqual([mix, soda, gel, salt].map((id) => findItem(state, id).bought), [false, true, false, false]);
  setField(state, gel, "bought", "1");
  assert.equal(findItem(state, gel).bought, true);
  assert.match(itemSummary(state, gel), / · bought$/);
  setField(state, gel, "bought", "0");

  const config = inventoryConfig(state);
  assert.deepEqual(config.bottles.map((b) => b.bought), [undefined, true], "plans store only bought: true");
  assert.deepEqual(config.solids.map((item) => "bought" in item), [false, false]);
  assert.deepEqual(validateConfig({ durationMin: 60, slotMin: 10, offsetMin: 5, solidGapMin: 30, concentrationCapPct: 12, rollingWindowMin: 60, targets: createDefaultTargets(60), vestVolumeMl: 0, vestSipMl: 30, ...config }), []);
  assert.deepEqual(inventoryFromConfig(config).bottles.map((b) => b.bought), [false, true]);
  const bad = { ...config, bottles: [{ ...config.bottles[0], bought: "yes" }] };
  assert.match(validateConfig({ durationMin: 60, slotMin: 10, offsetMin: 5, solidGapMin: 30, concentrationCapPct: 12, rollingWindowMin: 60, targets: createDefaultTargets(60), vestVolumeMl: 0, vestSipMl: 30, ...bad }).join(" "), /"bought" must be true or false/);

  // Saved items keep it; older saves without it count as carried and match a carried item.
  const saved = saveItem([], state, soda).items;
  assert.equal(saved[0].bought, true);
  assert.equal(findItem(state, addSaved(state, saved[0])).bought, true);
  const older = normalizeSavedItems([{ kind: "solid", label: "Gel", carbs: 45, sodium: 0, portion: 1, minGapMin: 0 }]);
  assert.ok(!("bought" in older[0]));
  assert.ok(findSaved(older, savedValues(state, gel)), "a carried gel matches an older save");
  assert.equal(updateSaved(saved, saved[0].id, { ...saved[0], bought: 0 }).items[0].bought, undefined);

  state.editing = mix;
  assert.match(renderInventory(state, null), /<option value="0" selected>Mix carried from the start<\/option><option value="1">Bought on the route<\/option>/);
});
