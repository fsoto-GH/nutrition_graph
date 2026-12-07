# Inventory redesign: implementation plan

Design reference: canvas boards **E** (section 02) and **F** (section 01), https://claude.ai/artifact/MhnDe2QMLEtScyapcqFAYK

## Goal

Section 02 starts empty. Users add items from presets, saved items, or "Other", in three groups:

- **Bottles** are ordered, and each bottle has its own volume, carbs, sodium and sips.
- **Solid fuel** has no order: gels, chews, and other solids.
- **Vest & sodium** holds the vest and salt tabs.

One ml / fl oz switch applies to the whole form. Advanced rules moves to section 01.

## Where the code is today

- `planner.js` reads fixed inputs (`byId("gel-carbs")`, …) in `readConfig()` (L109) and writes them back in `restoreConfig()` (L497).
- `restoreConfig()` rejects any inventory that isn't exactly `gel`, `chew` and `salt`.
- Bottles share one set of values: `carbsPerBottle`, `sodiumPerBottle` and `sipsPerBottle` are used in `scheduler.js` (L70-71, L88-108) and declared in `planner.d.ts`.
- The optimizer already handles any number of solids. It splits `config.solids` by `type` (`optimizer.js` L39-40) and never looks up an id.
- `document.js` saves `schemaVersion: 1`. The CyclingPacingCalculator (CPC) app embeds the package from a vendored tarball (`fuel-hydration-scheduler-1.3.0.tgz`), and its own types hard-code `schemaVersion: 1` (`frontend/src/types.ts`).
- Nothing is published or live, so the only v1 plans are local test data. They don't need to keep working.

## Phase 1: data model v2 (no visible change)

1. **Per-bottle config.** In `NutritionConfig`, bottles become `{ id, label, volumeMl, carbs, sodium, sips }[]`. Remove `carbsPerBottle`, `sodiumPerBottle` and `sipsPerBottle`.
2. **Bottle sip events in `scheduler.js`.** Walk the bottles in order and count each bottle's own `sips`, instead of `floor(slot / sipsPerBottle)`. Each sip carries `bottle.carbs / bottle.sips`, and the same for sodium and fluid.
3. **Validation and capacity.** `validateConfig` checks each bottle (positive volume, whole-number sips ≥ 1, nutrients ≥ 0). Capacity totals add up each bottle's own values.
4. **Solids keep their current shape** and get unique ids (`solid-<n>`) and user-facing labels.
   - The greedy preview's "primary solid" stays the first solid that needs water (`scheduler.js` L203); the `greedy` flag is dropped.
   - `waterNeededMl` stays derived from carbs (`waterNeededForCarbs`). The UI shows it read-only. The mockups showed it as editable; making it editable is a later option.
   - The optimizer names solver variables by the item's position (`item<n>_<slot>`, `stock_item<n>`), not by its id. Ids with a `-` crashed HiGHS, because its LP format reads `-` as minus.
5. **Plan documents v2** (`document.js`):
   - Set `PLAN_SCHEMA_VERSION = 2` and validate the new shape.
   - No v1 conversion. A v1 document is rejected by the existing "Unsupported nutrition plan version" check.
   - Update CPC's `schemaVersion` type to `2` in the same change (Phase 6).
6. **Tests:**
   - Bottles with different sips and mixes, and the sip boundary between them.
   - A v2 document round-trips, and a v1 document is rejected with a clear error.
   - The existing T1–T3 scheduler tests, updated to the new shape.

At the end of this phase the current UI still works: `readConfig` builds the v2 shape from the old inputs.

## Phase 2: state-driven section 02 (board E)

1. **One state object, not values read from the page:**
   `state = { units, bottles[], solids[], vest: { volumeMl, sipMl } | null, salts[] }`.
   - Section 02 is drawn by `renderInventory(state)`: a template string, with values escaped as `escapeHtml` already does.
   - One event handler on the section, keyed by `data-action` / `data-id`, handles every button.
   - `readConfig()` builds the config from `state`, not from the DOM.
2. **Groups as in board E:**
   - **Bottles** has drag handles and up/down buttons for keyboard users. Each bottle can be duplicated or removed.
   - **Solid fuel** and **Vest & sodium** are unordered rows with edit and remove.
   - Each group has a dropdown and an **Add** button. The dropdown lists that group's presets, then its saved items.
   - Remove the hard-coded marker class `solid-marker-chew` (`planner.js` L308); pick the marker style from the item's index or type instead.
3. **Reordering.** Use pointer events (not the HTML drag-and-drop API, which is weak on touch) to move the row live while dragging. Keyboard users focus the ⠿ handle and press the up/down arrow keys, so there are no separate up/down buttons.
   - Zero bottles is valid (a vest-only setup), now that section 02 can start empty.
4. **Empty state:** "Nothing packed yet", "Load last setup", saved-item tiles, and the preset dropdown.
5. **Totals bar.** Carried vs needed for carbs, sodium and fluid, using the section 01 targets × duration. When sodium falls short, suggest adding salt tabs.
6. **Labels.** Every row and dropdown option shows `name · carbs · sodium`, so look-alike items stay distinct (the two-gels case).
7. **Restoring a saved plan.** `restoreConfig()` now just fills `state` from `config` and redraws. The three-item restriction goes away.
8. **Embedded mode** gets `options.defaults.inventory`, so CPC can prefill section 02 rather than open it empty.

## Phase 3: form-wide units (board F)

1. Add `units.js` with `toDisplay(ml, units)` and `fromDisplay(value, units)` (1 fl oz = 29.5735 ml). State and config stay in ml. Convert only when drawing and when reading inputs, and never round what's stored.
2. One switch at the top of the form, `state.units`, remembered between visits. Embedded mode takes `options.units`.
3. What converts:
   - **01:** fluid targets (ml/h ↔ fl oz/h)
   - **Advanced rules:** sweat rate and allowed deficit
   - **02:** bottle volumes, vest capacity and sip size, water needed after solids
   - **03:** the fluid summary (L211), the fluid chart (L349), the cue labels (L314, L464), the copied Coros alerts and the printed or downloaded cue strip
4. What doesn't: sweat sodium (always mg/L) and the concentration cap (%).

## Phase 4: move Advanced rules to 01 (board F)

1. Move the `<details class="advanced-rules">` block out of `.inventory-panel` and put it under the target table. Split it into **Sweat test** (rate, sodium, deficit, Apply) and **Absorption limits** (concentration cap, rolling window). It stays collapsed by default.
2. Embedded mode's "Cadence and spacing overrides" (`planner.js` L47-58) stays its own disclosure in 01.

## Phase 5: saved items and last setup

1. **Saved items** are single units, e.g. `{ kind: "bottle" | "solid" | "salt", name, …values }`. They're created with ☆ on a packed row.
   - Saving an item with the same values as an existing one reuses it. Reusing a name with different values keeps both and suggests a different name.
2. **Storage adapter:**
   - Embedded mode: `options.savedItems` plus an `onSavedItemsChange(items)` callback, since the host owns storage according to the README.
   - Standalone: the browser's `localStorage`, inside try/catch.
3. **Last setup.** Standalone saves the most recent inventory, and "Load last setup" restores it. When embedded, the host passes `options.document` or `defaults.inventory` instead.

## Phase 6: release

- README: update the embedding options (`units`, `defaults.inventory`, `savedItems`, `onSavedItemsChange`) and the v2 document notes.
- `package.json`: 1.3.0 → **1.4.0**. Nothing is published, so there's no need for a major bump. The new version gives the tarball a new file name, so CPC's lockfile checksum updates cleanly.
- CPC, as a separate change in that repo:
  - Vendor `fuel-hydration-scheduler-1.4.0.tgz`, run `npm install` to update the lock entry, and delete the 1.3.0 tarball.
  - Move the fuel-plan fixtures in `fueling.test.ts` and `FuelingView.test.tsx` to version 2 (per-bottle values, no `greedy`); the "unreadable plan" test now uses version 1. CPC's own code only reads `config.bottles.length`. The `schemaVersion: 1` in `frontend/src/types.ts` belongs to the realtime payload and stays.
  - Plans saved locally during earlier testing will no longer open, which is expected.

## Tests (`node --test`, with happy-dom for the planner)

- **Scheduler:** bottles with different mixes, reordered bottles changing the sip events, and two gels with different sodium scheduled as separate items.
- **Document:** v2 round-trips, and v1 is rejected.
- **Planner UI:**
  - The empty state, and add, duplicate, reorder and remove.
  - A 21 fl oz bottle survives a units round-trip.
  - The totals bar numbers, and `getDocument()` after optimizing.
  - Restoring a v2 document fills section 02 correctly.

## Out of scope

- Caffeine, deferred as decided earlier.
- Aid-station refills.
- Liquids other than bottles: a drink-mix soft flask is entered as a bottle.
