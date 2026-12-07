import test from "node:test";
import assert from "node:assert/strict";
import { formatVolume, fromDisplay, inputValue, largeToMl, mlToLarge, normalizeUnits, toDisplay } from "../src/units.js";
import { addPreset, emptyInventory, itemSummary, setField } from "../src/inventory.js";

test("volumes convert at the edges and survive a round trip", () => {
  assert.equal(normalizeUnits("floz"), "floz");
  assert.equal(normalizeUnits("cups"), "ml");
  const ml = fromDisplay(21, "floz");
  assert.ok(Math.abs(ml - 621.04) < 0.01);
  assert.equal(inputValue(ml, "floz"), "21");
  assert.equal(inputValue(658.7, "ml"), "658.7");
  assert.equal(inputValue(658.7, "floz"), "22.3");
  assert.equal(toDisplay(500, "ml"), 500);
  assert.equal(formatVolume(621, "ml"), "621 ml");
  assert.equal(formatVolume(ml, "floz"), "21 fl oz");
  assert.equal(formatVolume(600, "floz", { rate: true }), "20.3 fl oz/h");
  assert.equal(largeToMl(1, "ml"), 1000);
  assert.ok(Math.abs(mlToLarge(1000, "floz") - 33.81) < 0.01);
});

test("inventory volumes typed in fl oz are stored in ml", () => {
  const state = emptyInventory();
  const bottle = addPreset(state, "bottle");
  setField(state, bottle, "volumeMl", "24", "floz");
  setField(state, bottle, "carbs", "105", "floz");
  assert.ok(Math.abs(state.bottles[0].volumeMl - 709.76) < 0.01);
  assert.equal(state.bottles[0].carbs, 105, "only volumes convert");
  assert.match(itemSummary(state, bottle, "floz"), /^24 fl oz · 105 g/);
  assert.match(itemSummary(state, bottle, "ml"), /^710 ml/);
});
