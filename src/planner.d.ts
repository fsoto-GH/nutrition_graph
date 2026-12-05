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

export function mountPlanner(host: HTMLElement, options?: PlannerOptions): PlannerInstance;
