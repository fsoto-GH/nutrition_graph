export interface NutritionTarget {
  startMin: number;
  endMin: number;
  carbsGph: number;
  sodiumMgph: number;
  fluidMlph: number;
}

export interface NutritionTargetRates {
  startMin?: number;
  endMin?: number;
  carbsGph?: number;
  sodiumMgph?: number;
  fluidMlph?: number;
}

export interface NutritionSolid {
  id: string;
  label: string;
  type: "solid" | "salt";
  carbs: number;
  sodium: number;
  stock: number;
  portion: number;
  waterNeededMl: number;
  minGapMin: number;
  /** Bought on the route rather than carried from the start. Absent means carried. */
  bought?: boolean;
}

/** One bottle. Bottles are drunk in list order, one sip per sip slot. */
export interface NutritionBottle {
  id?: string;
  /** What's in it, e.g. "Sprite". Cues read "Bottle 2 · Sprite sip"; unnamed bottles read "Bottle 2". */
  label?: string;
  volumeMl: number;
  /** Grams of carbohydrate in the whole bottle. */
  carbs: number;
  /** Milligrams of sodium in the whole bottle. */
  sodium: number;
  /** Whole number of sips the bottle is split into. */
  sips: number;
  /** Bought on the route (e.g. a soda) rather than mixed from what's carried. Absent means carried. */
  bought?: boolean;
}

/**
 * A single item the rider saved for reuse: what it is, not how many are
 * packed (it is added with a stock of 1). The vest is never saved.
 */
export type NutritionSavedItem =
  | { id: string; kind: "bottle"; label?: string; volumeMl: number; carbs: number; sodium: number; sips: number; bought?: boolean }
  | { id: string; kind: "solid"; label: string; carbs: number; sodium: number; portion: 1 | 0.5; minGapMin: number; bought?: boolean }
  | { id: string; kind: "salt"; label: string; sodium: number; minGapMin: number; bought?: boolean };

export interface NutritionConfig {
  durationMin: number;
  slotMin: number;
  offsetMin: number;
  solidGapMin: number;
  bottles: NutritionBottle[];
  vestVolumeMl: number;
  vestSipMl: number;
  concentrationCapPct: number;
  rollingWindowMin: number;
  targets: NutritionTarget[];
  solids: NutritionSolid[];
  /** How far short the split may end: eaten and drunk at the stop that ends it. Absent means none. */
  makeUpAtStop?: { carbs: number; sodium: number; fluidMl: number };
}

export interface NutritionEvent {
  tMin: number;
  itemId: string;
  label: string;
  kind: "sip" | "solid" | "water" | "salt";
  qty: number;
  carbs: number;
  sodium: number;
  fluid: number;
  bottleNumber?: number;
}

export interface NutritionPlanDocument {
  schemaVersion: 2;
  solverVersion: string;
  config: NutritionConfig;
  events: NutritionEvent[];
  solveMs: number;
}

export interface PlannerOptions {
  embedded?: boolean;
  /**
   * The split's current projected duration. With `document`, a different
   * value re-cuts the saved hourly targets to this duration (rates and
   * inventory kept) and drops the saved schedule until it is optimized again.
   */
  durationMin?: number;
  defaults?: {
    slotMin?: number;
    offsetMin?: number;
    solidGapMin?: number;
    /**
     * Starting hourly rates for a new plan, also used by "Reset to defaults":
     * one rates object for every hour, or a list (one per hour, re-cut to the
     * split; later hours repeat the last). Any rate may be left out: fluid and
     * sodium then come from the sweat test below when it is given, else 0.
     * Without it every rate starts at 0 (standalone: the rider's saved targets).
     */
    targets?: NutritionTargetRates | NutritionTargetRates[];
    /** Absorption limits for a new plan; a saved plan keeps its own. */
    concentrationCapPct?: number;
    rollingWindowMin?: number;
    /** Sweat test, in millilitres and mg per litre. Fills the Sweat test inputs. */
    sweatRateMlph?: number;
    sweatSodiumMgL?: number;
    /** Fluid loss allowed over the whole split. */
    allowedDeficitMl?: number;
    /** Share of sweat sodium to replace, 0–100 (default 100). */
    sodiumSharePct?: number;
    /**
     * What section 02 starts with. Without it, section 02 starts empty.
     * Ignored when `document` is given. A vest is packed when `vestVolumeMl` > 0.
     */
    inventory?: Partial<Pick<NutritionConfig, "bottles" | "solids" | "vestVolumeMl" | "vestSipMl">>;
  };
  document?: NutritionPlanDocument;
  /**
   * Display units for volumes: "ml" (default) or "floz" (US fluid ounces).
   * Display only: documents always hold millilitres. Standalone planners
   * remember the last choice in localStorage; embedded ones leave storage to
   * the host via `onUnitsChange`.
   */
  units?: "ml" | "floz";
  onUnitsChange?: (units: "ml" | "floz") => void;
  /**
   * Items saved with ☆ in section 02, offered in its add lists. Invalid or
   * duplicate entries are dropped. Standalone planners default to their own
   * localStorage list and also remember the last packed setup ("Load last
   * setup"); embedded ones show ☆ only when `onSavedItemsChange` is given,
   * and the host stores the list.
   */
  savedItems?: NutritionSavedItem[];
  onSavedItemsChange?: (items: NutritionSavedItem[]) => void;
  onChange?: () => void;
  onResult?: (result: { status: "feasible" | "infeasible" | "error"; reason?: string }) => void;
}

export interface PlannerInstance {
  getDocument(): NutritionPlanDocument;
  destroy(): void;
}

/** True when a saved plan's schedule was solved for a different split duration. */
export function isPlanStale(document: NutritionPlanDocument, durationMin: number): boolean;

/** Hourly target segments covering `durationMin`, each keeping the rate of the old segment it starts in. */
export function rebaseTargets(
  targets: Array<Partial<Pick<NutritionTarget, "startMin" | "endMin">> & Pick<NutritionTarget, "carbsGph" | "sodiumMgph" | "fluidMlph">>,
  durationMin: number,
): NutritionTarget[];

/** A copy of `config` fitted to a new split duration; inventory and settings unchanged. */
export function rebaseConfig(config: NutritionConfig, durationMin: number): NutritionConfig;

export function mountPlanner(host: HTMLElement, options?: PlannerOptions): PlannerInstance;
