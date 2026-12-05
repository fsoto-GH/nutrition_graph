# Feature handoff: fuel & hydration scheduler (Ultra Cycling Planner)

*Written 11/23/2026 from a Coach Claude session. Audience: whoever builds this (Fernando or a coding session).*

## Goal
Given a split (duration, carry setup, consumables, targets), output a timed schedule of sips, gels, chews and water that keeps **cumulative carbs, sodium and fluid** close to their target curves while respecting gut and inventory constraints. Output a chart, a cue strip and Coros alert times.

## Context (why)
- Mishigami 2027 splits are 100–115 mi / ~6–8 h without a planned stop.
- Carry: 1× 24 oz (710 ml) + 2× 21 oz (621 ml) Bivo bottles + 2 L vest = **3,952 ml**.
- Fuel: Formula 369 (30 g carbs, 200 mg Na per scoop, 1:1 glucose:fructose) + 369 Electrolyte Booster (~500 mg Na/scoop); gels (30/45 g); possibly PF 60 g chews.
- Targets: ~70 g/h carbs now, gut-training toward 90+; sodium ~600–900 mg/h; fluid = sweat rate − allowed deficit (sweat rate TBD from tests; 2% of 69 kg race weight = 1.4 L allowed deficit).

## Domain rules (from coaching)
- **Concentration is judged on total intake**, not per bottle: rolling carbs ÷ fluid. Good 8–10%, OK 10–12%, strong 12–15%, >15% syrup (only with planned water).
- **Sodium concentration** of total fluid: good 600–1,000 mg/L, heavy sweater 1,000–1,500, >2,000 too much in one drink.
- Sips on a fixed cadence (default 10 min). Solids (gel/chew) **between** sip slots, not stacked.
- Each solid needs water: ~250 ml per 30 g, ~375 ml per 45 g, ~500 ml per 60 g (to ≈12%).
- Minimum spacing between solids (default 30 min).
- Plan by **carbs per hour**; gels fill the gap: interval = gel_g ÷ (target − bottle g/h) × 60.

## Data model
Each consumable = nutrient vector + rules:

| Item | carbs_g | sodium_mg | fluid_ml | Rules |
|---|---|---|---|---|
| Bottle sip (105 g / 1,200 mg / 710 ml, 12 sips) | 8.75 | 100 | 59 | per-bottle sip size; bottles in order |
| Gel 45 g | 45 | from label | ~0 | whole only (or `divisible: 2`); needs 375 ml within 20 min |
| PF chew 60 g | 60 | from label | 0 | whole or N pieces; needs 500 ml |
| Vest sip | 0 | 0 or booster | 30 | limited by vest volume |
| Salt tab | 0 | ~250 | 0 | optional |

Suggested TS shape:
```ts
type Item = { id: string; carbs: number; sodium: number; fluid: number;
  stock: number; divisible?: number; waterNeededMl?: number; minGapMin?: number; source?: 'bottle'|'vest'|'pocket' };
type Split = { durationMin: number; slotMin: number; targets: { carbsGph: number; sodiumMgph: number; fluidMlph: number };
  items: Item[]; concCapPct: number; rollingWindowMin: number };
type Event = { tMin: number; itemId: string; qty: number };
```

## Algorithms
### v1 — greedy error diffusion (instant preview)
Bresenham-style: bottles give a base rate; accumulate the per-slot gap; release a solid when error ≥ half a unit.

```python
def schedule(duration, target_gph, sip_every, bottle_total_g, gel_g, offset=5):
    n = duration // sip_every
    sip_g = bottle_total_g / n
    gap_per_slot = target_gph / 60 * sip_every - sip_g
    err, events = 0.0, []
    for i in range(n):
        t = i * sip_every
        events.append((t, "sip", sip_g))
        err += gap_per_slot
        if err >= gel_g / 2:
            events.append((t + offset, "gel", gel_g))
            err -= gel_g
    return events
```
Limits: carbs only; no lookahead (can strand a chew without water); can't prove infeasibility.

### v2 — MILP (the "optimize" button)
Time-expanded problem = resource-constrained shortest path on a DAG; formulate as MILP instead of hand-rolled DP.

```
x[s,i] ∈ ℤ≥0                       qty of item i in slot s
Σ_s x[s,i] ≤ stock[i]
C[s], Na[s], F[s]                   cumulative sums of x · vector
|C[s] − carbsTarget(t_s)| ≤ dC      (two linear inequalities; same for dNa, dF)
Σ_{window} solids ≤ 1               min spacing
Σ_{window} carbs ≤ cap · Σ_{window} fluid      rolling concentration, linear
vest water in [s, s+k] ≥ waterNeeded · solids[s]
min  wC·dC + wNa·dNa + wF·dF        (normalize each by its target)
```
- Size: ~36 slots × ~6 items ≈ 200 integer vars → milliseconds.
- Solver: **HiGHS via `highs-js` (WASM)** client-side in React; prototype in Python with PuLP/CBC or OR-Tools CP-SAT.
- Must return **infeasible** with a reason (e.g. "fluid target unreachable with 3.95 L").

## Test cases
**T1 — greedy baseline (6 h, 70 g/h, 3 × 105 g bottles, 45 g gels taken as 22.5 g halves, 10-min sips):**
- Sip = 315 ÷ 36 = 8.75 g; gap = 70/6 − 8.75 = 2.92 g/slot.
- Expected half-gels at **0:35, 1:55, 3:15, 4:25, 5:45**; total **427.5 g (71.3 g/h)**; max deviation **+20 g / −9.25 g**.
- Sodium 3 × 1,200 = 3,600 mg = 600 mg/h. With vest: 427.5 ÷ 3,952 = 10.8% carbs; 911 mg/L Na.
- Hand-built reference schedule (half-gels 0:55, 2:05, 3:15, 4:25, 5:35) gave +20 / −3.8 g; MILP should match or beat both on max deviation.

**T2 — whole gels only:** same as T1 but 45 g gels indivisible. Expect 2 or 3 gels; solver should choose by objective (2 → 67.5 g/h, 3 → 75 g/h).

**T3 — chew + water coupling:** add one 60 g chew; vest 2 L. Expect chew placed early while vest water is plentiful.

**T4 — infeasible fluid:** 7 h, sweat 1.0 L/h, allowed deficit 1.4 L → need 5.6 L vs 3.95 L carry. Must report infeasible / shortfall ≈1.65 L.

**T5 — concentration cap:** remove vest. 427.5 ÷ 1,952 = 21.9% → must violate 12% cap and say so.

## Output / UI
- Chart: cumulative carbs (stepped) vs dashed target; markers for solids; same for sodium and fluid (separate small charts, one y-axis each).
- Bottle lane (which bottle is active when).
- Cue strip (printable) + list of Coros alert times.
- Summary tiles: total carbs, g/h, mg/h Na, ml/h fluid, rolling max concentration.

## Open items
- Sodium per gel/chew: fill from product labels.
- Sweat rate and sweat sodium: pending tests (cold outdoor 11/22-ish; indoor ≥90 min; hot May–June rides). Make these inputs, not constants.
- Decide divisibility defaults per item (gels: split allowed? chews: pieces?).
- Variable targets over time (e.g. higher before climbs): support `target(t)` from day one.

## Acceptance
- T1 reproduces exactly with greedy.
- MILP solves T1–T3 in < 1 s in browser; reports T4/T5 as infeasible with the binding constraint.
- All displayed numbers rounded; schedule exportable as cue strip + alert times.
