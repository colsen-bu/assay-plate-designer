/**
 * Shared types for qPCR Plate Planner.
 */

/** qPCR blocks the planner supports. */
export const PLATE_CONFIGURATIONS = {
  96: { rows: 8, cols: 12 },
  384: { rows: 16, cols: 24 },
} as const;

export type PlateConfigurations = typeof PLATE_CONFIGURATIONS;

/** A supported plate format. */
export type PlateFormat = keyof PlateConfigurations;

/**
 * What a well is for.
 *  - `unknown`  a sample reaction
 *  - `ntc`      no-template control (water instead of template)
 *  - `nrt`      no-reverse-transcriptase control (RNA carried through without RT)
 *  - `standard` a standard-curve point; `quantity` holds its amount
 */
export type WellTask = 'unknown' | 'ntc' | 'nrt' | 'standard';

export const WELL_TASKS: readonly WellTask[] = ['unknown', 'ntc', 'nrt', 'standard'];

/** One well. More than one entry in `targets` makes it a multiplex well. */
export interface Well {
  /** Sample (template) name. Empty for an NTC. */
  sample?: string;
  /** Target names amplified in this well; each one is defined in the plate's target list. */
  targets?: string[];
  /** Defaults to `unknown` when absent. */
  task?: WellTask;
  /** Standard-curve quantity, when `task` is `standard`. */
  quantity?: number;
  /** Technical replicate number, 1-based. */
  replicate?: number;
}

/** How a target is detected. */
export interface TargetDef {
  name: string;
  /** Reporter dye, e.g. `SYBR`, `FAM`, `VIC`. */
  reporter: string;
  /** Quencher, e.g. `NFQ-MGB`, `QSY`, or `None`. */
  quencher: string;
  /** True for a reference (housekeeping / endogenous control) gene. */
  reference: boolean;
}

/** Target definitions for a plate, keyed by target name. */
export type TargetMap = Record<string, TargetDef>;

export interface SavedPlate {
  plateType: PlateFormat;
  wells: Record<string, Well>;
  targets?: TargetMap;
}

export interface SelectionEdge {
  row: number;
  col: number;
}

export interface SelectionState {
  fixed: SelectionEdge;
  moving: SelectionEdge;
  lastMoving?: SelectionEdge;
}
