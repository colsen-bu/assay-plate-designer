/**
 * Types for the experimental-design plate randomization engine.
 *
 * Kept separate from `src/lib/types.ts` (the app's shared plate model) so the
 * engine can evolve independently. The only shared type is `Well`, which the
 * engine imports so its output drops straight into the app's
 * `Record<string, Well>` plate state.
 */

import type { Well } from './types';

// ---------------------------------------------------------------------------
// Geometry & enums
// ---------------------------------------------------------------------------

/** Plate geometry. The engine never hardcodes 96/384 – dimensions come in. */
export interface PlateDimensions {
  rows: number;
  cols: number;
}

/**
 * Physical dispense sequence of the liquid handler. Used to detect (and
 * penalise) confounding between treatment and the order in which wells are
 * filled – tip carry-over, evaporation during a long run and reader drift all
 * track this axis.
 *
 * - `row-major`          A1→A12, B1→B12, …
 * - `column-major`       A1→H1, A2→H2, …
 * - `row-serpentine`     A1→A12, B12→B1, … (boustrophedon)
 * - `column-serpentine`  A1→H1, H2→A2, … (boustrophedon)
 * - `none`               disables the dispense-order cost term
 */
export type DispenseOrder =
  | 'none'
  | 'row-major'
  | 'column-major'
  | 'row-serpentine'
  | 'column-serpentine';

/**
 * Edge-effect handling.
 * - `none`        no edge term.
 * - `stratified`  discrete constraint: treatment counts balanced between the
 *                 outer ring (depth `edgeRingDepth`) and the interior.
 * - `continuous`  spatial cost term on distance-to-edge (treatment must not
 *                 correlate with how far a well sits from the plate perimeter).
 * - `both`        apply both terms (recommended).
 */
export type EdgeMode = 'none' | 'stratified' | 'continuous' | 'both';

/** Semantic class of a control well. */
export type ControlKind =
  | 'positive'
  | 'negative'
  | 'vehicle'
  | 'blank'
  | 'reference'
  | 'custom';

/**
 * How fixed control wells are laid out.
 * - `interleaved`       maximin (farthest-point) sampling, control kinds
 *                       assigned round-robin so kinds interleave spatially.
 *                       Best support for B-score / spatial normalization.
 * - `checkerboard`      regular lattice, kinds alternating in a checkerboard.
 * - `perimeter-columns` classic plate layout: first/last usable columns.
 * - `manual`            caller supplies explicit well IDs per control.
 */
export type ControlPlacement =
  | 'interleaved'
  | 'checkerboard'
  | 'perimeter-columns'
  | 'manual';

/**
 * How replicate plates differ from one another. Never a reused fixed map.
 * - `reoptimized` (default) each plate is generated from its own randomized
 *   square and annealed with an explicit cross-plate decorrelation penalty.
 * - `rotated` plate 1's layout is spatially transformed (180° rotation, mirror,
 *   torus shift) per plate, then repaired and briefly re-annealed.
 * - `independent` fully independent optimization, no cross-plate term.
 */
export type ReplicateStrategy = 'reoptimized' | 'rotated' | 'independent';

/**
 * Plate-level blocking.
 * - `complete`   every treatment appears on every plate (randomized complete
 *                block design – the plate is the block).
 * - `incomplete` only `treatmentsPerPlate` treatments per plate, allocated by a
 *                cyclic incomplete-block scheme.
 */
export type BlockMode = 'complete' | 'incomplete';

/**
 * Starting design handed to the local search.
 * - `cyclic-latin` randomized cyclic Latin square t(r,c) = π[(ρ(r)+γ(c)) mod T],
 *   tiled over the plate. Complete when T = rows = cols, replicated when T
 *   divides the dimensions, and a balanced incomplete (Youden-type) rectangle
 *   otherwise – every treatment then occurs ⌊C/T⌋ or ⌈C/T⌉ times per row.
 * - `youden` as above but with a seeded row multiplier `a` coprime to T,
 *   t(r,c) = π[(a·ρ(r)+γ(c)) mod T]. Still a Latin square, different column
 *   concurrence structure; the row-truncated form is a Youden rectangle.
 * - `random` unstructured randomization; the annealer does all the work.
 */
export type SeedDesign = 'cyclic-latin' | 'youden' | 'random';

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

/** The `Well` fields the engine may write. */
export interface WellPayload {
  cellType?: string;
  compound?: string;
  concentration?: string;
  concentrationUnits?: string;
  dilutionStep?: number;
  replicate?: number;
  titrationId?: string;
}

/**
 * A randomized treatment: one *level* of the design, meaning one thing that can
 * occupy a well.
 *
 * A dose–response curve is **not** one treatment. It is a {@link TreatmentGroup}
 * of several treatments — one per dose point — that share a `groupId`. Modelling
 * a curve as a single level would let the engine balance the compound across the
 * plate while leaving the doses inside it free to line up with a row, a column
 * or the dispense order, which is exactly the artifact a randomized design is
 * supposed to remove.
 */
export interface TreatmentSpec extends WellPayload {
  /** Stable identifier, unique across treatments and controls. */
  id: string;
  /** Display label used in diagnostics and the heatmap legend. */
  label: string;
  /**
   * Wells this treatment should occupy on each plate. Omit to let the engine
   * split the assignable wells as evenly as possible across all treatments.
   */
  wellsPerPlate?: number;
  /**
   * Group this treatment belongs to, typically one dose–response curve. Every
   * treatment sharing a `groupId` is kept, blocked and balanced together.
   * Omitted treatments each form their own single-member group.
   */
  groupId?: string;
  /** Display label for the group. Defaults to the group id. */
  groupLabel?: string;
  /**
   * Ordinal of this treatment inside its group — the dose step, 0 for the top
   * dose. Drives the dose-gradient cost term, which stops a curve's doses from
   * running monotonically down a row, a column or the dispense sequence.
   */
  groupOrder?: number;
}

/**
 * A set of treatments that belong together — the engine's model of one dose
 * response curve. Derived from the treatments' `groupId`, never supplied
 * directly, and part of the resolved config so the grouping is auditable.
 */
export interface TreatmentGroup {
  id: string;
  label: string;
  /** Treatment ids in this group, ordered by `groupOrder`. */
  treatmentIds: string[];
  /** True when the group has more than one member, i.e. it is a real curve. */
  isCurve: boolean;
}

/**
 * How the members of a treatment group are distributed over the plates.
 *
 * - `free`                 no group constraint; plate allocation is per
 *                          treatment, which is the pre-group behaviour.
 * - `keep-together`        a group is allocated to a plate as a unit: a curve
 *                          is either entirely on a plate or entirely absent.
 *                          Only bites when `blockMode` is `incomplete`.
 * - `split-across-plates`  each plate carrying the curve gets one well per
 *                          dose, so the replication of the curve *is* the plate
 *                          series — "repeat the curve on another plate".
 *                          Replicate numbering follows the plate index. Pair it
 *                          with `platesPerCurve` to repeat on some plates
 *                          rather than all of them.
 */
export type GroupPlacement = 'free' | 'keep-together' | 'split-across-plates';

/**
 * A control. Control wells are FIXED: chosen once by the placement planner and
 * excluded from every swap move, so their positions are known a priori for
 * downstream B-score / Z-score spatial correction.
 */
export interface ControlSpec extends WellPayload {
  id: string;
  label: string;
  kind: ControlKind;
  /** Number of control wells per plate. */
  wellsPerPlate: number;
  /** Explicit well IDs, used when `controlPlacement` is `manual`. */
  wells?: string[];
}

/** Relative weights of the cost-function terms. All default to sane values. */
export interface CostWeights {
  /** η² of treatment against distance-to-edge (continuous spatial term). */
  edgeCorrelation: number;
  /** χ²-style imbalance of treatment counts between edge ring and interior. */
  edgeStratumBalance: number;
  /** χ²-style imbalance of treatment counts across rows. */
  rowBalance: number;
  /** χ²-style imbalance of treatment counts across columns. */
  columnBalance: number;
  /** χ²-style imbalance across a coarse block grid (anti-clustering). */
  blockBalance: number;
  /** η² of treatment against dispense-order rank. */
  dispenseOrder: number;
  /** Excess above-chance agreement with already-generated replicate plates. */
  crossPlateDecorrelation: number;
  /**
   * χ²-style imbalance of *group* counts across rows, columns, blocks and the
   * edge ring. Balancing the dose levels individually does not by itself keep a
   * whole curve from clustering in one corner; this term does.
   */
  groupBalance: number;
  /**
   * Mean squared correlation, within each group, between dose step and the
   * positional covariates (row, column, edge distance, dispense order). Zero
   * means the dose ordering carries no spatial information — the property that
   * makes a plate gradient wash out of the fitted curve instead of tilting it.
   */
  doseGradient: number;
}

/** Simulated-annealing controls. */
export interface AnnealingConfig {
  /** Swap proposals per restart. `'auto'` scales with the assignable well count. */
  iterations: number | 'auto';
  /** Independent restarts; the best layout across restarts wins. */
  restarts: number;
  /** Starting temperature. `'auto'` calibrates from probe-move cost deltas. */
  initialTemperature: number | 'auto';
  /** Final temperature. `'auto'` uses initialTemperature / 1000. */
  finalTemperature: number | 'auto';
}

/** Fully-resolved engine configuration. Serializable; part of the audit trail. */
export interface ResolvedRandomizationConfig {
  /** Convenience echo of the plate format, when the caller supplied one. */
  plateType?: number;
  dimensions: PlateDimensions;
  /** Number of physical plates (blocks) to generate. */
  plates: number;
  plateLabels: string[];
  treatments: TreatmentSpec[];
  controls: ControlSpec[];
  controlPlacement: ControlPlacement;
  /** Keep controls out of the edge ring. */
  controlsAvoidEdge: boolean;
  /** When false (default) control wells sit in the same positions on every plate. */
  varyControlPositions: boolean;
  /** Wells that must stay empty (damaged wells, fiducials, …). */
  excludedWells: string[];
  edgeMode: EdgeMode;
  /** Ring depth in wells. 1 = outer ring only, 2 = outer two rings, … */
  edgeRingDepth: number;
  dispenseOrder: DispenseOrder;
  seedDesign: SeedDesign;
  blockMode: BlockMode;
  /** Treatments per plate when `blockMode === 'incomplete'`. */
  treatmentsPerPlate: number;
  /** Derived from `treatments[].groupId`; one entry per distinct group. */
  groups: TreatmentGroup[];
  /** How group members are spread over the plates. */
  groupPlacement: GroupPlacement;
  /**
   * Groups per plate when `blockMode === 'incomplete'` and `groupPlacement` is
   * `keep-together`. Takes the place of `treatmentsPerPlate`, which counts
   * individual dose levels and so cannot express "four curves per plate".
   */
  groupsPerPlate: number;
  /**
   * How many of the `plates` each curve appears on. 0 (default) means every
   * plate the block design puts it on.
   *
   * This is the direct way to say "run each curve in duplicate, on two separate
   * plates": `plates: 4, platesPerCurve: 2`. The alternative — deriving
   * `groupsPerPlate` from ⌈curves × repeats / plates⌉ — is arithmetic nobody
   * should have to do, and gets silently wrong when the numbers do not divide.
   *
   * Curves are spread over plates by seeded least-loaded assignment, so plate
   * loads differ by at most one curve and the plate *pairings* vary rather than
   * every curve sharing the same pair.
   */
  platesPerCurve: number;
  replicateStrategy: ReplicateStrategy;
  /** Coarse grid used by the block-balance term. */
  blockGrid: PlateDimensions;
  /** Leave the leftover wells empty but spatially balanced, as a filler level. */
  fillEmptyWells: boolean;
  /** Stamp `Well.replicate = plateIndex + 1` when the treatment sets none. */
  writeReplicateFromPlateIndex: boolean;
  weights: CostWeights;
  annealing: AnnealingConfig;
}

/** Caller-facing configuration: everything optional except the treatments. */
export type RandomizationInput = Partial<Omit<ResolvedRandomizationConfig, 'treatments'>> & {
  treatments: TreatmentSpec[];
};

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

/** Qualitative read on a diagnostic statistic. */
export type Verdict = 'ok' | 'borderline' | 'confounded';

/**
 * One-way association between the treatment factor and a positional covariate,
 * reported as η² (proportion of covariate variance explained by treatment) plus
 * the corresponding one-way ANOVA F test.
 *
 * η² ≈ 0 is the goal: it means knowing the treatment tells you nothing about
 * where on the plate (or when in the dispense run) the well sits.
 */
export interface AssociationStat {
  covariate: 'row' | 'column' | 'edgeDistance' | 'dispenseOrder';
  label: string;
  /** Proportion of covariate variance explained by treatment, in [0, 1]. */
  eta2: number;
  f: number;
  df1: number;
  df2: number;
  /** Upper-tail p-value of the F statistic. */
  pValue: number;
  verdict: Verdict;
}

/** χ²-style count imbalance of treatments across a partition of the plate. */
export interface ImbalanceStat {
  label: string;
  chiSquare: number;
  df: number;
  pValue: number;
  /** chiSquare / df – 0 is perfect, ~1 is what pure randomization gives. */
  normalized: number;
  /** Largest |observed − expected| over all cells. */
  maxCellDeviation: number;
  verdict: Verdict;
}

/**
 * Whether one group's dose ordering carries positional information.
 *
 * `r` is the Pearson correlation between a well's dose step and a positional
 * covariate, over just the wells belonging to this group. |r| ≈ 0 is the goal:
 * a plate gradient then adds noise to the fitted curve rather than shifting it,
 * because the gradient is uncorrelated with dose.
 */
export interface DoseGradientStat {
  covariate: 'row' | 'column' | 'edgeDistance' | 'dispenseOrder';
  label: string;
  /** Pearson r of dose step against the covariate, in [-1, 1]. */
  r: number;
  /** Number of wells the correlation is computed over. */
  n: number;
  /** Two-sided p-value of r under the null of no association. */
  pValue: number;
  verdict: Verdict;
}

/** Everything needed to defend one dose–response curve's layout on a plate. */
export interface GroupDiagnostics {
  groupId: string;
  label: string;
  /** Treatments (dose levels) of this group present on the plate. */
  levelCount: number;
  /** Wells this group occupies on the plate. */
  wellCount: number;
  /** Dose step vs row / column / edge distance / dispense order. */
  doseGradients: DoseGradientStat[];
  /** χ²-style imbalance of this group's wells across rows. */
  rowBalance: ImbalanceStat;
  /** χ²-style imbalance of this group's wells across columns. */
  columnBalance: ImbalanceStat;
  /** Fraction of the plate's rows this group reaches. */
  rowCoverage: number;
  /** Fraction of the plate's columns this group reaches. */
  columnCoverage: number;
  verdict: Verdict;
}

/** Per-treatment edge-ring occupancy. */
export interface EdgeBalanceRow {
  treatmentId: string;
  label: string;
  edgeCount: number;
  interiorCount: number;
  expectedEdgeCount: number;
  deviation: number;
}

/** Spatial spread of one control set – the input to B-score style correction. */
export interface ControlSpacingStat {
  controlId: string;
  label: string;
  kind: ControlKind;
  count: number;
  /** Smallest Euclidean well-pitch distance between two wells of this control. */
  minPairDistance: number;
  meanNearestNeighbor: number;
  /** Fraction of rows containing at least one well of this control. */
  rowCoverage: number;
  /** Fraction of columns containing at least one well of this control. */
  columnCoverage: number;
}

/** One cell of the diagnostic heatmap. */
export interface HeatmapCell {
  wellId: string;
  row: number;
  col: number;
  /** Treatment or control id, or null for empty / excluded wells. */
  entityId: string | null;
  label: string;
  /** Stable index for colouring; -1 for empty. */
  colorIndex: number;
  isControl: boolean;
  controlKind?: ControlKind;
  isEdge: boolean;
  /** min(row, rows-1-row, col, cols-1-col). */
  edgeDistance: number;
  /** 0-based position in the dispense sequence. */
  dispenseRank: number;
  excluded: boolean;
  empty: boolean;
}

/** Value of every cost term for a finished layout. */
export interface CostBreakdown {
  total: number;
  /** Raw (unweighted) term values. */
  terms: Record<keyof CostWeights, number>;
  /** Term values after multiplication by their weight. */
  weighted: Record<keyof CostWeights, number>;
}

/** Everything needed to defend a single plate's layout. */
export interface PlateDiagnostics {
  plateIndex: number;
  plateLabel: string;
  /** Which design regime the row/column structure fell into. */
  designRegime: 'complete-latin' | 'replicated-latin' | 'youden-incomplete' | 'unstructured';
  /** Human-readable explanation of the regime and how divisibility was handled. */
  designNote: string;
  assignableWells: number;
  controlWells: number;
  emptyWells: number;
  excludedWells: number;
  treatmentCounts: Record<string, number>;
  /** Treatment vs row / column / edge distance / dispense order. */
  associations: AssociationStat[];
  rowBalance: ImbalanceStat;
  columnBalance: ImbalanceStat;
  blockBalance: ImbalanceStat;
  edgeBalance: ImbalanceStat;
  edgeRows: EdgeBalanceRow[];
  /** Per row: min and max treatment count, so ±1 balance is visible at a glance. */
  rowSpread: { index: number; label: string; min: number; max: number }[];
  columnSpread: { index: number; label: string; min: number; max: number }[];
  controlSpacing: ControlSpacingStat[];
  /** One entry per multi-level treatment group (dose curve) on this plate. */
  groups: GroupDiagnostics[];
  cost: CostBreakdown;
  verdict: Verdict;
}

/** Agreement between one pair of plates. */
export interface PlatePairAgreement {
  plateA: number;
  plateB: number;
  /** Fraction of shared assignable wells carrying the same treatment. */
  agreement: number;
  /** Agreement expected by chance given the treatment counts. */
  expected: number;
  /** Cohen's κ – 0 means "no more alike than chance", the target. */
  kappa: number;
  verdict: Verdict;
}

/** How one treatment group is spread over the plate series. */
export interface GroupPlateCoverage {
  groupId: string;
  label: string;
  /** Plate indices this group appears on. */
  plates: number[];
  /** Wells per plate, indexed by plate. 0 where the group is absent. */
  wellsPerPlate: number[];
  /** True when every dose level of the group is present on every plate it uses. */
  completeOnEveryPlate: boolean;
}

/** Verification that replicate plates do not alias the same spatial artifact. */
export interface CrossPlateDiagnostics {
  pairs: PlatePairAgreement[];
  meanKappa: number;
  maxKappa: number;
  /** Mean, over treatments, of the fraction of plates a treatment appears on. */
  meanTreatmentReplication: number;
  /** Per-group plate coverage — how the curves were spread over the series. */
  groupCoverage: GroupPlateCoverage[];
  verdict: Verdict;
}

/** A single plate's finished layout. */
export interface PlateLayout {
  plateIndex: number;
  plateLabel: string;
  /** Drop-in replacement for the app's plate state. */
  wells: Record<string, Well>;
  /** wellId → treatment or control id (includes empty-filler wells as null). */
  assignments: Record<string, string | null>;
  /** wellId → control id, for the fixed control wells only. */
  controlWells: Record<string, string>;
  /** Well IDs excluded from swap moves (controls + caller exclusions). */
  fixedWells: string[];
  heatmap: HeatmapCell[][];
  diagnostics: PlateDiagnostics;
  /** Seed actually used for this plate, derived from the master seed. */
  plateSeed: string;
}

/** Legend entry for rendering. */
export interface LegendEntry {
  id: string;
  label: string;
  colorIndex: number;
  isControl: boolean;
  kind?: ControlKind;
  /** Wells per plate (mean across plates when it varies). */
  wellsPerPlate: number;
}

/** Full engine output. Serialize this and a layout is regenerable forever. */
export interface RandomizationResult {
  /** Master seed. `randomizePlates(config, seed)` reproduces this exactly. */
  seed: string;
  /** Fully-resolved configuration, defaults included. */
  config: ResolvedRandomizationConfig;
  plates: PlateLayout[];
  crossPlate: CrossPlateDiagnostics;
  legend: LegendEntry[];
  /** Non-fatal problems: over-allocation, impossible balance, tiny plates, … */
  warnings: string[];
  /** Wall-clock milliseconds spent optimizing (not part of the audit trail). */
  elapsedMs: number;
}

/** Result of one {@link import('./plate-randomization').selfCheck} assertion. */
export interface SelfCheckItem {
  name: string;
  passed: boolean;
  detail: string;
}

/** Aggregate self-check outcome. */
export interface SelfCheckResult {
  passed: boolean;
  checks: SelfCheckItem[];
  failures: string[];
}
