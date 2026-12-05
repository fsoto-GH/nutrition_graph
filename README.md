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
overrides behind a disclosure. An optimized, feasible plan produces a JSON-serializable version 1
document with its configuration, events, and pinned solver version. `getDocument`
throws if the inputs have changed or optimization has not succeeded. To reopen a
plan, pass it as `options.document`; it is rendered without re-solving. An
unsupported or malformed document throws rather than silently resetting.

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

The host must validate incoming data, enforce access controls, and report
persistence errors. The document validator checks structure and input validity;
it does not independently prove a schedule's mathematical feasibility or
authenticate its origin. Per-solid minimum gaps remain editable; the optimizer
currently applies the largest of the general and all solid-specific gaps.
