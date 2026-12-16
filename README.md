# Fuel and hydration planner

The standalone planner runs with `npm install` and `npm run dev`. Run its tests
with `npm test` and build it with `npm run build`.

## Embedding

The package exports `mountPlanner(host, options)`, a browser-only, Vite-compatible
entry point. It mounts an isolated UI in the supplied element's shadow root and
returns `getDocument()` and `destroy()`. The host owns authentication, storage,
modal behavior, and closing. The planner makes no CPC API calls.

```js
import { mountPlanner } from "fuel-hydration-scheduler";

const planner = mountPlanner(element, {
  embedded: true,
  durationMin: 380,
  defaults: { slotMin: 10, offsetMin: 5, solidGapMin: 30 },
  onChange: () => { /* disable saving until another successful optimization */ },
  onResult: ({ status }) => { /* enable saving only for "feasible" */ },
});

// After optimization:
const document = planner.getDocument();
// On closing or unmounting:
planner.destroy();
```

`durationMin` is minutes, from 1 to 1,440 inclusive; cadence and gaps are
minutes. Nutrients use grams carbohydrate, milligrams sodium, and milliliters
fluid. `embedded: true` hides standalone branding and places cadence and spacing
overrides behind a disclosure.

An optimized, feasible plan produces a JSON-serializable version 2 document
with its configuration, events, and pinned solver version. In version 2, each
bottle carries its own `volumeMl`, `carbs`, `sodium` and `sips`, plus an optional
`label` (a sports drink, soda or plain water is just a named bottle), and
bottles are drunk in list order; version 1 documents are not read. `getDocument` throws if
the inputs have changed or optimization has not succeeded. To reopen a
plan, pass it as `options.document`; it is rendered without re-solving. An
unsupported or malformed document throws rather than silently resetting.

### Starting targets

Hourly targets start at zero. Pass `defaults.targets` (one rates object, or
one per hour) to start from the rider's own rates; "Reset to defaults" returns
to them. Pass the rider's sweat test (`sweatRateMlph`, `sweatSodiumMgL`,
`allowedDeficitMl`, `sodiumSharePct`) and any fluid or sodium rate left out
of `defaults.targets` is filled from it: fluid is sweat rate minus the allowed
deficit spread over the split, sodium is sweat rate × sweat sodium × the share
of it to replace (`sodiumSharePct`, 100 by default).
`concentrationCapPct` and `rollingWindowMin` set the absorption limits of a
new plan. Planning stops until at least one target is above zero.

```js
mountPlanner(element, {
  embedded: true,
  durationMin: 380,
  defaults: {
    targets: { carbsGph: 80 },          // fluid and sodium from the sweat test
    sweatRateMlph: 900, sweatSodiumMgL: 750, allowedDeficitMl: 500, sodiumSharePct: 80,
    concentrationCapPct: 12, rollingWindowMin: 60,
  },
});
```

### Made up at the stop

A split may end short of its targets by what the rider eats and drinks at
the stop that ends it. The planner's "Made up at the stop" section stores it
in the plan as `config.makeUpAtStop: { carbs, sodium, fluidMl }` (g, mg, ml;
left out when all are zero). Only the "target is unreachable" check uses it:
the optimizer still aims for the full targets, and the results say how much
is left to make up ("Make up at the stop: 22 g carbs.").

The standalone planner offers "Save as my targets", kept in `localStorage`;
new plans and Reset then start from them.

### What you carry

Section 02 starts empty. Pass `defaults.inventory` (any of `bottles`, `solids`,
`vestVolumeMl`, `vestSipMl`, in the plan document's config shape) to start with
items packed; it is ignored when `document` is given.

Riders can save single items with ☆ (a bottle's volume and mix; a gel's or
salt tab's name, carbs, sodium, portion and gap; never the count) and pack them
again from each group's add list or the "Saved items" list, where they can also
be edited, exported, and imported. The standalone planner keeps saved items and
the last packed setup in `localStorage`. Embedded, the host owns the list:

```js
mountPlanner(element, {
  embedded: true,
  savedItems: user.savedFuelItems ?? [],
  onSavedItemsChange: (items) => saveForUser(items), // shows ☆ and the list
});
```

Without `onSavedItemsChange`, embedded planners hide ☆ and the list (items in
`savedItems` can still be packed). Invalid or duplicate entries are dropped;
`savedItems` that is not an array throws.

Each bottle, solid and salt item has a **Source**: carried from the start
(the default) or bought on the route. Plans and saved items store
`bought: true` only for bought items, so a host can total what to pack from
everything else. Soda, sports-drink and juice presets start as bought.

### Units

Volumes display in millilitres (`"ml"`, the default) or US fluid ounces
(`"floz"`), chosen with one switch at the top of the form. It is display only:
documents always hold millilitres. Embedded hosts set the starting choice and
hear about changes:

```js
mountPlanner(element, {
  embedded: true,
  units: prefersImperial ? "floz" : "ml",
  onUnitsChange: (units) => rememberUnits(units),
});
```

The standalone planner remembers the choice in `localStorage`.

### Changing split time

Hourly target rates and inventory are the plan's source of truth; the timed
schedule is solved for one split duration. When the split's projected time
changes (for example after a pace edit), pass the saved document together with
the new `durationMin`. The planner re-cuts the hourly targets to the new
duration, keeping each hour's rates, keeps the inventory and settings, and
drops the old schedule: `getDocument` throws until the plan is optimized
again. Without `durationMin`, the saved plan opens as it was saved.

```js
import { isPlanStale, mountPlanner, rebaseConfig } from "fuel-hydration-scheduler";

if (isPlanStale(saved, projectedMin)) {
  // e.g. show "Pace changed: re-optimize" on the split
}
mountPlanner(element, { embedded: true, document: saved, durationMin: projectedMin });

// Without mounting, e.g. to recompute hourly targets for a summary:
const config = rebaseConfig(saved.config, projectedMin);
```

## Theming

The planner renders in a shadow root, so page styles do not reach it. Restyle
it by setting `--fhs-*` custom properties on the host element; they override
the planner's light defaults (listed at the top of `src/styles.css`).

| Tokens | Controls |
| --- | --- |
| `--fhs-font`, `--fhs-font-display`, `--fhs-font-display-weight`, `--fhs-font-mono` | Body, heading, and numeric fonts |
| `--fhs-text-scale` | Multiplier for every text size (default `1`) |
| `--fhs-radius` | Corner radius of panels, cards, inputs, and buttons |
| `--fhs-bg`, `--fhs-surface`, `--fhs-surface-raised`, `--fhs-surface-sunken`, `--fhs-input-bg`, `--fhs-input-border` | Backgrounds and inputs |
| `--fhs-ink`, `--fhs-text`, `--fhs-muted`, `--fhs-faint`, `--fhs-line`, `--fhs-line-soft` | Text and divider colors |
| `--fhs-accent`, `--fhs-accent-hover`, `--fhs-accent-soft`, `--fhs-accent-border`, `--fhs-on-accent`, `--fhs-link`, `--fhs-focus`, `--fhs-focus-ring`, `--fhs-highlight-bg`, `--fhs-highlight-border` | Buttons, links, focus, and the row being edited |
| `--fhs-warn`, `--fhs-warn-text`, `--fhs-warn-bg`, `--fhs-warn-border`, `--fhs-success-text`, `--fhs-success-bg`, `--fhs-success-border` | Status messages and diagnostics |
| `--fhs-carbs`, `--fhs-sodium`, `--fhs-fluid`, `--fhs-chart-target`, `--fhs-chart-grid` | Chart series |
| `--fhs-bottle-1` … `--fhs-bottle-3`, `--fhs-bottle-empty`, `--fhs-lane-text`, `--fhs-gel`, `--fhs-chew`, `--fhs-water`, `--fhs-gel-soft`, `--fhs-chew-soft`, `--fhs-bottle-soft`, `--fhs-water-soft` | Timeline lanes and item icons |

```css
.planner-host {
  --fhs-font: "Barlow", sans-serif;
  --fhs-bg: #1e1e1e;
  --fhs-ink: #fff;
  --fhs-accent: #4361ee;
}
```

The host must validate incoming data, enforce access controls, and report
persistence errors. The document validator checks structure and input validity;
it does not independently prove a schedule's mathematical feasibility or
authenticate its origin. Per-solid minimum gaps remain editable; the optimizer
currently applies the largest of the general and all solid-specific gaps.
