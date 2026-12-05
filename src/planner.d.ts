export interface NutritionTarget {
  startMin: number;
  endMin: number;
  carbsGph: number;
  sodiumMgph: number;
  fluidMlph: number;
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
  greedy?: boolean;
}

export interface NutritionConfig {
  durationMin: number;
  slotMin: number;
  offsetMin: number;
  solidGapMin: number;
  bottles: { volumeMl: number }[];
  carbsPerBottle: number;
  sodiumPerBottle: number;
  sipsPerBottle: number;
  vestVolumeMl: number;
  vestSipMl: number;
  concentrationCapPct: number;
  rollingWindowMin: number;
  targets: NutritionTarget[];
  solids: NutritionSolid[];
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
  schemaVersion: 1;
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
  };
  document?: NutritionPlanDocument;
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
