/**
 * Experimental-design plate randomization engine.
 *
 * Pure TypeScript, browser-safe, zero React/DOM dependencies, and **fully
 * deterministic**: `randomizePlates(config, seed)` returns byte-identical
 * layouts for the same `(config, seed)` pair forever. All randomness flows
 * through the seeded PRNG in `./prng`; `Math.random()` is never used.
 *
 * ## The three design layers
 *
 * 1. **Plate-level blocking.** Each physical plate is treated as a block that
 *    absorbs batch effects (reagent lot, operator, day, reader drift). In
 *    `blockMode: 'complete'` every treatment appears on every plate with its
 *    full within-plate replication — a randomized complete block design. In
 *    `blockMode: 'incomplete'` treatments are spread over plates by a cyclic
 *    incomplete-block allocation and the realised replication / pairwise
 *    concurrence is reported.
 *
 * 2. **Within-plate row-column balance.** The starting layout is a randomized
 *    cyclic Latin square `t(r,c) = π[(a·ρ(r) + γ(c)) mod L]` tiled over the
 *    plate, with `π`, `ρ`, `γ` seeded permutations. Because the tiling is
 *    cyclic, each treatment lands in every row `⌊C/L⌋` or `⌈C/L⌉` times and in
 *    every column `⌊R/L⌋` or `⌈R/L⌉` times **even when L divides neither
 *    dimension** — i.e. the design degrades gracefully from a complete Latin
 *    square (L = R = C) through replicated squares (L | R and L | C) to a
 *    balanced incomplete Youden-type rectangle. Control wells punch holes in
 *    the tiling, so a count-repair pass restores exact per-treatment totals by
 *    moving the most redundant wells first, and the annealer then drives the
 *    residual row/column imbalance down.
 *
 * 3. **Edge-effect mitigation.** Both modes are supported and can be combined:
 *    a *stratified* constraint balancing treatment counts between the outer
 *    ring (configurable depth) and the interior, and a *continuous* cost term
 *    penalising any correlation between treatment and distance-to-edge.
 *
 * ## Optimization
 *
 * A swap-based simulated annealer refines the seed layout. Every cost term is
 * maintained with O(1) incremental updates, so 10^5 proposals on a 384-well
 * plate run in well under a second. Fixed control wells are never in the move
 * set. See {@link DEFAULT_COST_WEIGHTS} for the terms and their defaults.
 *
 * @module plate-randomization
 */

import type { Well } from './types';
import { createRng, deriveSeed, generateSeed, type Rng } from './prng';
import type {
  AnnealingConfig,
  AssociationStat,
  ControlSpacingStat,
  ControlSpec,
  CostBreakdown,
  CostWeights,
  CrossPlateDiagnostics,
  DoseGradientStat,
  EdgeBalanceRow,
  GroupDiagnostics,
  GroupPlateCoverage,
  HeatmapCell,
  ImbalanceStat,
  LegendEntry,
  PlateDiagnostics,
  PlateDimensions,
  PlateLayout,
  PlatePairAgreement,
  RandomizationInput,
  RandomizationResult,
  ResolvedRandomizationConfig,
  SelfCheckItem,
  SelfCheckResult,
  TreatmentGroup,
  TreatmentSpec,
  Verdict,
  WellPayload
} from './plate-randomization-types';

export type * from './plate-randomization-types';
export { createRng, deriveSeed, generateSeed } from './prng';
export type { Rng } from './prng';

// ---------------------------------------------------------------------------
// Small local helpers (deliberately not exported into shared utils)
// ---------------------------------------------------------------------------

function clampNumber(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function range(n: number): number[] {
  const out: number[] = new Array(n);
  for (let i = 0; i < n; i++) out[i] = i;
  return out;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

// ---------------------------------------------------------------------------
// Well IDs
// ---------------------------------------------------------------------------

/**
 * Builds the app's well ID for a zero-based (row, col): `A1`, `H12`, `P24`.
 * Rows past index 25 use the spreadsheet-style double letter (`AA`, `AB`, …)
 * so the helper stays total for arbitrary plate geometries.
 */
export function wellIdFor(row: number, col: number): string {
  let label = '';
  let r = row;
  while (r >= 0) {
    label = String.fromCharCode(65 + (r % 26)) + label;
    r = Math.floor(r / 26) - 1;
  }
  return `${label}${col + 1}`;
}

/**
 * Parses a well ID back into zero-based coordinates.
 * @returns `null` when the string is not a well ID.
 */
export function parseWellId(id: string): { row: number; col: number } | null {
  const match = /^([A-Za-z]+)(\d+)$/.exec(id.trim());
  if (!match) return null;
  const letters = match[1].toUpperCase();
  let row = 0;
  for (let i = 0; i < letters.length; i++) {
    row = row * 26 + (letters.charCodeAt(i) - 64);
  }
  const col = parseInt(match[2], 10) - 1;
  if (col < 0) return null;
  return { row: row - 1, col };
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

/** Precomputed per-well positional covariates for one plate format. */
export interface PlateGeometry {
  rows: number;
  cols: number;
  /** rows * cols */
  n: number;
  /** Well ID by flat index (`row * cols + col`). */
  wellIds: string[];
  rowOf: Int32Array;
  colOf: Int32Array;
  /** `min(row, rows-1-row, col, cols-1-col)` — 0 on the outermost ring. */
  edgeDistance: Float64Array;
  /** 1 when `edgeDistance < edgeRingDepth`. */
  isEdge: Uint8Array;
  /** 0-based position in the liquid handler's dispense sequence. */
  dispenseRank: Float64Array;
  /** Coarse block index used by the anti-clustering term. */
  blockOf: Int32Array;
  blockCount: number;
  edgeRingDepth: number;
}

/**
 * Builds the geometry lookup tables for a plate format.
 *
 * @param dims plate dimensions (never hardcoded — 96 = 8x12, 384 = 16x24)
 * @param edgeRingDepth ring depth in wells for the stratified edge constraint
 * @param dispense dispense sequence of the liquid handler
 * @param blockGrid coarse grid for the block-balance term
 */
export function buildPlateGeometry(
  dims: PlateDimensions,
  edgeRingDepth: number,
  dispense: ResolvedRandomizationConfig['dispenseOrder'],
  blockGrid: PlateDimensions
): PlateGeometry {
  const { rows, cols } = dims;
  const n = rows * cols;
  const wellIds: string[] = new Array(n);
  const rowOf = new Int32Array(n);
  const colOf = new Int32Array(n);
  const edgeDistance = new Float64Array(n);
  const isEdge = new Uint8Array(n);
  const dispenseRank = new Float64Array(n);
  const blockOf = new Int32Array(n);

  const bRows = clampNumber(Math.round(blockGrid.rows), 1, rows);
  const bCols = clampNumber(Math.round(blockGrid.cols), 1, cols);

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      wellIds[i] = wellIdFor(r, c);
      rowOf[i] = r;
      colOf[i] = c;
      const d = Math.min(r, rows - 1 - r, c, cols - 1 - c);
      edgeDistance[i] = d;
      isEdge[i] = d < edgeRingDepth ? 1 : 0;
      blockOf[i] =
        Math.min(bRows - 1, Math.floor((r * bRows) / rows)) * bCols +
        Math.min(bCols - 1, Math.floor((c * bCols) / cols));

      switch (dispense) {
        case 'row-major':
          dispenseRank[i] = r * cols + c;
          break;
        case 'column-major':
          dispenseRank[i] = c * rows + r;
          break;
        case 'row-serpentine':
          dispenseRank[i] = r * cols + (r % 2 === 0 ? c : cols - 1 - c);
          break;
        case 'column-serpentine':
          dispenseRank[i] = c * rows + (c % 2 === 0 ? r : rows - 1 - r);
          break;
        default:
          dispenseRank[i] = 0;
          break;
      }
    }
  }

  return {
    rows,
    cols,
    n,
    wellIds,
    rowOf,
    colOf,
    edgeDistance,
    isEdge,
    dispenseRank,
    blockOf,
    blockCount: bRows * bCols,
    edgeRingDepth
  };
}

// ---------------------------------------------------------------------------
// Statistics (no scipy — everything implemented here)
// ---------------------------------------------------------------------------

const LANCZOS = [
  676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
  12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7
];

/** Natural log of the gamma function (Lanczos approximation, g = 7, n = 9). */
export function logGamma(x: number): number {
  if (x < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  }
  const z = x - 1;
  let a = 0.99999999999980993;
  const t = z + 7.5;
  for (let i = 0; i < LANCZOS.length; i++) a += LANCZOS[i] / (z + i + 1);
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(a);
}

/** Regularized lower incomplete gamma P(s, x). */
function gammaP(s: number, x: number): number {
  if (x <= 0 || s <= 0) return 0;
  if (x < s + 1) {
    // Series expansion.
    let term = 1 / s;
    let sum = term;
    for (let k = 1; k < 500; k++) {
      term *= x / (s + k);
      sum += term;
      if (Math.abs(term) < Math.abs(sum) * 1e-15) break;
    }
    return sum * Math.exp(-x + s * Math.log(x) - logGamma(s));
  }
  // Continued fraction for Q(s, x), then P = 1 - Q.
  const tiny = 1e-300;
  let b = x + 1 - s;
  let c = 1 / tiny;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i < 500; i++) {
    const an = -i * (i - s);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < tiny) d = tiny;
    c = b + an / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const delta = d * c;
    h *= delta;
    if (Math.abs(delta - 1) < 1e-15) break;
  }
  const q = Math.exp(-x + s * Math.log(x) - logGamma(s)) * h;
  return 1 - q;
}

/** Upper-tail p-value of a chi-square statistic. */
export function chiSquarePValue(chi2: number, df: number): number {
  if (!(df > 0) || !isFinite(chi2) || chi2 <= 0) return 1;
  return clampNumber(1 - gammaP(df / 2, chi2 / 2), 0, 1);
}

/** Continued fraction for the incomplete beta function (Lentz's method). */
function betacf(a: number, b: number, x: number): number {
  const tiny = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < tiny) d = tiny;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const delta = d * c;
    h *= delta;
    if (Math.abs(delta - 1) < 1e-14) break;
  }
  return h;
}

/** Regularized incomplete beta I_x(a, b). */
function betai(a: number, b: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(
    logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x)
  );
  if (x < (a + 1) / (a + b + 2)) return (bt * betacf(a, b, x)) / a;
  return 1 - (bt * betacf(b, a, 1 - x)) / b;
}

/** Upper-tail p-value P(F > f) for the F distribution. */
export function fPValue(f: number, df1: number, df2: number): number {
  if (!(df1 > 0) || !(df2 > 0) || !isFinite(f) || f <= 0) return 1;
  return clampNumber(betai(df2 / 2, df1 / 2, df2 / (df2 + df1 * f)), 0, 1);
}

/**
 * Verdict from a p-value where *large* p is the desirable outcome (no detected
 * confound / no detected imbalance).
 *
 * Note: for a deliberately balanced design p near 1 is expected and good — this
 * is a confound *detector*, not a randomness test.
 */
function verdictFromP(p: number): Verdict {
  if (p < 0.01) return 'confounded';
  if (p < 0.05) return 'borderline';
  return 'ok';
}

function worstVerdict(list: Verdict[]): Verdict {
  if (list.includes('confounded')) return 'confounded';
  if (list.includes('borderline')) return 'borderline';
  return 'ok';
}

// ---------------------------------------------------------------------------
// Defaults & configuration resolution
// ---------------------------------------------------------------------------

/**
 * Default cost-term weights.
 *
 * | term | meaning | default |
 * |---|---|---|
 * | `edgeCorrelation`         | η² of treatment vs distance-to-edge | 1.0 |
 * | `edgeStratumBalance`      | χ²/N imbalance edge-ring vs interior | 1.0 |
 * | `rowBalance`              | χ²/N imbalance of treatment counts across rows | 1.0 |
 * | `columnBalance`           | χ²/N imbalance of treatment counts across columns | 1.0 |
 * | `blockBalance`            | χ²/N imbalance across the coarse block grid | 0.5 |
 * | `dispenseOrder`           | η² of treatment vs dispense rank | 0.5 |
 * | `crossPlateDecorrelation` | above-chance agreement with earlier plates | 1.0 |
 * | `groupBalance`            | χ²/N imbalance of dose-curve counts across rows, columns, blocks and the edge ring | 0.75 |
 * | `doseGradient`            | mean r² of dose step vs position, within each curve | 1.5 |
 *
 * All terms are normalized to roughly the same O(1) scale so the weights are
 * directly comparable. Set any weight to 0 to disable that term.
 */
export const DEFAULT_COST_WEIGHTS: Readonly<CostWeights> = Object.freeze({
  edgeCorrelation: 1.0,
  edgeStratumBalance: 1.0,
  rowBalance: 1.0,
  columnBalance: 1.0,
  blockBalance: 0.5,
  dispenseOrder: 0.5,
  crossPlateDecorrelation: 1.0,
  groupBalance: 0.75,
  doseGradient: 1.5
});

/** Default annealing schedule: auto-calibrated temperature, 3 restarts. */
export const DEFAULT_ANNEALING: Readonly<AnnealingConfig> = Object.freeze({
  iterations: 'auto',
  restarts: 3,
  initialTemperature: 'auto',
  finalTemperature: 'auto'
});

const COST_TERM_KEYS: (keyof CostWeights)[] = [
  'edgeCorrelation',
  'edgeStratumBalance',
  'rowBalance',
  'columnBalance',
  'blockBalance',
  'dispenseOrder',
  'crossPlateDecorrelation',
  'groupBalance',
  'doseGradient'
];

/** Human labels for the cost terms, for UI rendering. */
export const COST_TERM_LABELS: Readonly<Record<keyof CostWeights, string>> = Object.freeze({
  edgeCorrelation: 'Treatment vs edge distance (η²)',
  edgeStratumBalance: 'Edge ring vs interior balance (χ²/N)',
  rowBalance: 'Row balance (χ²/N)',
  columnBalance: 'Column balance (χ²/N)',
  blockBalance: 'Block / clustering balance (χ²/N)',
  dispenseOrder: 'Treatment vs dispense order (η²)',
  crossPlateDecorrelation: 'Cross-plate decorrelation',
  groupBalance: 'Dose-curve spread across rows/columns/blocks (χ²/N)',
  doseGradient: 'Dose step vs position within a curve (mean r²)'
});

/**
 * Derives the treatment groups from `treatments[].groupId`.
 *
 * A treatment with no `groupId` forms its own single-member group, so the
 * grouped machinery degrades exactly to the ungrouped behaviour when nobody
 * supplies curves. Members are ordered by `groupOrder` (dose step) and then by
 * their position in the treatment list, so the dose ordering used by the
 * gradient term is the one the caller declared.
 *
 * @param treatments Resolved treatments, ids already filled in.
 * @returns One {@link TreatmentGroup} per distinct group id.
 */
export function deriveTreatmentGroups(treatments: TreatmentSpec[]): TreatmentGroup[] {
  const order = new Map<string, number>();
  const members = new Map<string, { id: string; rank: number; index: number }[]>();
  const labels = new Map<string, string>();

  treatments.forEach((t, i) => {
    const gid = t.groupId && t.groupId.trim() ? t.groupId.trim() : t.id;
    if (!order.has(gid)) {
      order.set(gid, order.size);
      members.set(gid, []);
      labels.set(gid, t.groupLabel?.trim() || (t.groupId ? gid : t.label));
    }
    if (t.groupLabel?.trim()) labels.set(gid, t.groupLabel.trim());
    members.get(gid)!.push({ id: t.id, rank: t.groupOrder ?? i, index: i });
  });

  return Array.from(order.keys()).map((id) => {
    const list = members.get(id)!.slice().sort((a, b) => a.rank - b.rank || a.index - b.index);
    return {
      id,
      label: labels.get(id) ?? id,
      treatmentIds: list.map((m) => m.id),
      isCurve: list.length > 1
    };
  });
}

/**
 * Level id of the spatially-balanced "empty" filler. Not a treatment: it is
 * excluded from cross-plate agreement, because two plates leaving the same well
 * blank is not the spatial aliasing that statistic exists to detect.
 */
const FILLER_LEVEL_ID = '__empty__';

function defaultBlockGrid(dims: PlateDimensions): PlateDimensions {
  return {
    rows: clampNumber(Math.round(dims.rows / 4), 1, dims.rows),
    cols: clampNumber(Math.round(dims.cols / 4), 1, dims.cols)
  };
}

/**
 * Fills every default so the returned object is a complete, serializable audit
 * record. Pair it with the seed and the layout is exactly regenerable.
 *
 * @param input caller configuration (only `treatments` is required)
 * @returns a fully-populated config
 */
export function resolveRandomizationConfig(
  input: RandomizationInput
): ResolvedRandomizationConfig {
  const dims: PlateDimensions = input.dimensions ?? { rows: 8, cols: 12 };
  const dimensions: PlateDimensions = {
    rows: Math.max(1, Math.round(dims.rows)),
    cols: Math.max(1, Math.round(dims.cols))
  };
  const plates = Math.max(1, Math.round(input.plates ?? 1));
  const treatments = (input.treatments ?? []).map((t, i) => ({
    ...t,
    id: t.id || `T${i + 1}`,
    label: t.label || t.id || `Treatment ${i + 1}`
  }));
  const controls = (input.controls ?? []).map((c, i) => ({
    ...c,
    id: c.id || `C${i + 1}`,
    label: c.label || c.id || `Control ${i + 1}`,
    wellsPerPlate: Math.max(0, Math.round(c.wellsPerPlate ?? 0))
  }));

  const plateLabels =
    input.plateLabels && input.plateLabels.length >= plates
      ? input.plateLabels.slice(0, plates)
      : range(plates).map((i) => input.plateLabels?.[i] ?? `Plate ${i + 1}`);

  const maxRing = Math.max(1, Math.floor(Math.min(dimensions.rows, dimensions.cols) / 2));
  const groups = deriveTreatmentGroups(treatments);

  return {
    plateType: input.plateType,
    dimensions,
    plates,
    plateLabels,
    treatments,
    controls,
    controlPlacement: input.controlPlacement ?? 'interleaved',
    controlsAvoidEdge: input.controlsAvoidEdge ?? false,
    varyControlPositions: input.varyControlPositions ?? false,
    excludedWells: input.excludedWells ? [...input.excludedWells] : [],
    edgeMode: input.edgeMode ?? 'both',
    edgeRingDepth: clampNumber(Math.round(input.edgeRingDepth ?? 1), 1, maxRing),
    dispenseOrder: input.dispenseOrder ?? 'column-major',
    seedDesign: input.seedDesign ?? 'cyclic-latin',
    blockMode: input.blockMode ?? 'complete',
    treatmentsPerPlate: Math.max(
      1,
      Math.round(input.treatmentsPerPlate ?? (treatments.length || 1))
    ),
    groups,
    groupPlacement: input.groupPlacement ?? (groups.some((g) => g.isCurve) ? 'keep-together' : 'free'),
    groupsPerPlate: clampNumber(
      Math.round(input.groupsPerPlate ?? (groups.length || 1)),
      1,
      Math.max(1, groups.length)
    ),
    platesPerCurve: clampNumber(Math.round(input.platesPerCurve ?? 0), 0, plates),
    replicateStrategy: input.replicateStrategy ?? 'reoptimized',
    blockGrid: input.blockGrid ?? defaultBlockGrid(dimensions),
    fillEmptyWells: input.fillEmptyWells ?? true,
    writeReplicateFromPlateIndex: input.writeReplicateFromPlateIndex ?? true,
    weights: { ...DEFAULT_COST_WEIGHTS, ...(input.weights ?? {}) },
    annealing: { ...DEFAULT_ANNEALING, ...(input.annealing ?? {}) }
  };
}

/**
 * Effective weights after the mode switches are applied. Terms that the current
 * configuration cannot use are zeroed so the annealer skips them, but their raw
 * values are still reported in diagnostics.
 */
function effectiveWeights(
  config: ResolvedRandomizationConfig,
  previousPlateCount: number
): CostWeights {
  const w = { ...config.weights };
  if (config.edgeMode === 'none' || config.edgeMode === 'stratified') w.edgeCorrelation = 0;
  if (config.edgeMode === 'none' || config.edgeMode === 'continuous') w.edgeStratumBalance = 0;
  if (config.dispenseOrder === 'none') w.dispenseOrder = 0;
  // Both group terms are meaningless when nothing is actually grouped.
  if (!config.groups.some((g) => g.isCurve)) {
    w.groupBalance = 0;
    w.doseGradient = 0;
  }
  if (previousPlateCount === 0 || config.replicateStrategy === 'independent') {
    w.crossPlateDecorrelation = 0;
  }
  for (const k of COST_TERM_KEYS) {
    if (!isFinite(w[k]) || w[k] < 0) w[k] = 0;
  }
  return w;
}

// ---------------------------------------------------------------------------
// Design levels (treatments + optional empty filler)
// ---------------------------------------------------------------------------

interface DesignLevel {
  id: string;
  label: string;
  isFiller: boolean;
  spec?: TreatmentSpec;
}

/**
 * Splits the assignable wells across treatments.
 *
 * Handling of counts that do not divide the plate:
 * - Treatments with an explicit `wellsPerPlate` take exactly that.
 * - Whatever is left is split evenly across the remaining treatments; the
 *   `A mod k` leftover wells are handed out one apiece in a **seeded random
 *   order**, so the treatments that get the extra well are not systematically
 *   the first ones in the list.
 * - If explicit allocations overrun the plate they are scaled down
 *   proportionally (largest-remainder) and a warning is emitted.
 * - Any residue that still cannot be allocated becomes a spatially-balanced
 *   "empty" filler level, so blanks are randomized too rather than piling up in
 *   one corner.
 */
function allocateWells(
  treatments: TreatmentSpec[],
  assignable: number,
  fillEmptyWells: boolean,
  rng: Rng,
  warnings: string[]
): { levels: DesignLevel[]; targets: number[] } {
  const levels: DesignLevel[] = treatments.map((t) => ({
    id: t.id,
    label: t.label,
    isFiller: false,
    spec: t
  }));
  const targets: number[] = new Array(treatments.length).fill(0);

  if (treatments.length === 0) {
    if (assignable > 0 && fillEmptyWells) {
      levels.push({ id: FILLER_LEVEL_ID, label: 'Empty', isFiller: true });
      targets.push(assignable);
    }
    return { levels, targets };
  }

  const explicitIdx: number[] = [];
  const autoIdx: number[] = [];
  treatments.forEach((t, i) => {
    if (typeof t.wellsPerPlate === 'number' && isFinite(t.wellsPerPlate)) {
      explicitIdx.push(i);
      targets[i] = Math.max(0, Math.round(t.wellsPerPlate));
    } else {
      autoIdx.push(i);
    }
  });

  let explicitTotal = explicitIdx.reduce((s, i) => s + targets[i], 0);

  if (explicitTotal > assignable) {
    warnings.push(
      `Requested ${explicitTotal} treatment wells but only ${assignable} are assignable; ` +
        `allocations were scaled down proportionally.`
    );
    const scale = assignable / explicitTotal;
    let used = 0;
    const remainders: { idx: number; frac: number }[] = [];
    for (const i of explicitIdx) {
      const exact = targets[i] * scale;
      targets[i] = Math.floor(exact);
      used += targets[i];
      remainders.push({ idx: i, frac: exact - targets[i] });
    }
    remainders.sort((a, b) => b.frac - a.frac);
    let leftover = assignable - used;
    for (const r of remainders) {
      if (leftover <= 0) break;
      targets[r.idx] += 1;
      leftover -= 1;
    }
    explicitTotal = assignable;
    for (const i of autoIdx) targets[i] = 0;
    return { levels, targets };
  }

  let remaining = assignable - explicitTotal;

  if (autoIdx.length > 0) {
    const base = Math.floor(remaining / autoIdx.length);
    let extra = remaining - base * autoIdx.length;
    // Seeded order decides who gets the extra well — never list order.
    const order = rng.shuffled(autoIdx);
    for (const i of order) {
      targets[i] = base + (extra > 0 ? 1 : 0);
      if (extra > 0) extra -= 1;
    }
    remaining = 0;
  }

  if (remaining > 0) {
    if (fillEmptyWells) {
      levels.push({ id: FILLER_LEVEL_ID, label: 'Empty', isFiller: true });
      targets.push(remaining);
    } else {
      // Spread the surplus over the treatments so nothing is left unassigned.
      const order = rng.shuffled(range(treatments.length));
      let left = remaining;
      let k = 0;
      while (left > 0) {
        targets[order[k % order.length]] += 1;
        left -= 1;
        k += 1;
      }
    }
  }

  return { levels, targets };
}

/**
 * Cyclic incomplete-block allocation: which treatments appear on which plate.
 * Plate p receives treatments `(p·k + i) mod T` for i in [0, k). Every
 * treatment therefore appears on `⌊Pk/T⌋` or `⌈Pk/T⌉` plates.
 */
function treatmentsForPlate(
  all: TreatmentSpec[],
  plateIndex: number,
  config: ResolvedRandomizationConfig,
  groupPlates: Map<string, Set<number>> | null
): TreatmentSpec[] {
  // An explicit `platesPerCurve` decides membership on its own — it is a
  // statement about replication, not about block size, so it applies whether or
  // not `blockMode` is `incomplete`.
  if (groupPlates) {
    const byId = new Map(all.map((t) => [t.id, t]));
    const picked: TreatmentSpec[] = [];
    for (const group of config.groups) {
      if (!groupPlates.get(group.id)?.has(plateIndex)) continue;
      for (const tid of group.treatmentIds) {
        const t = byId.get(tid);
        if (t) picked.push(t);
      }
    }
    return picked;
  }

  if (config.blockMode === 'complete') return all;

  // With curves kept together, the incomplete block is over *groups*: a plate
  // carries whole dose-response curves, never a truncated one. Splitting a
  // curve across plates would confound dose with plate, which is the one
  // comparison a dose-response run cannot afford to lose.
  if (config.groupPlacement !== 'free' && config.groups.length > 1) {
    const G = config.groups.length;
    const k = clampNumber(config.groupsPerPlate, 1, G);
    if (k >= G) return all;
    const byId = new Map(all.map((t) => [t.id, t]));
    const picked: TreatmentSpec[] = [];
    for (let i = 0; i < k; i++) {
      for (const tid of config.groups[(plateIndex * k + i) % G].treatmentIds) {
        const t = byId.get(tid);
        if (t) picked.push(t);
      }
    }
    return picked;
  }

  const T = all.length;
  const k = clampNumber(config.treatmentsPerPlate, 1, T);
  if (k >= T) return all;
  const picked: TreatmentSpec[] = [];
  for (let i = 0; i < k; i++) picked.push(all[(plateIndex * k + i) % T]);
  return picked;
}

/**
 * Decides which plates each curve appears on when `platesPerCurve` asks for
 * fewer than all of them.
 *
 * Curves are taken in seeded order and each one claims the `platesPerCurve`
 * least-loaded plates, ties broken by a seeded shuffle. That keeps plate loads
 * within one curve of each other and, because the tie-break is random, spreads
 * the plate *pairings* around instead of pairing every curve the same way — a
 * fixed pairing would confound curve with plate pair, which is the thing
 * replicating across plates is meant to avoid.
 *
 * @returns group id → plate indices, or null when every curve goes on every plate.
 */
function assignGroupsToPlates(
  config: ResolvedRandomizationConfig,
  rng: Rng,
  warnings: string[]
): Map<string, Set<number>> | null {
  const perCurve = Math.round(config.platesPerCurve);
  if (!(perCurve > 0) || perCurve >= config.plates) return null;
  if (config.groups.length === 0) return null;

  const load = new Array(config.plates).fill(0);
  const out = new Map<string, Set<number>>();
  for (const group of rng.shuffled(config.groups)) {
    // Stable sort keeps the shuffled order among plates of equal load.
    const order = rng.shuffled(range(config.plates)).sort((a, b) => load[a] - load[b]);
    const picked = order.slice(0, perCurve);
    for (const p of picked) load[p] += 1;
    out.set(group.id, new Set(picked));
  }

  const min = Math.min(...load);
  const max = Math.max(...load);
  warnings.push(
    `Each of the ${config.groups.length} curve(s) is placed on ${perCurve} of ${config.plates} plates; ` +
      `plates carry ${min === max ? String(min) : `${min}-${max}`} curve(s) each.`
  );
  return out;
}

/**
 * Applies `groupPlacement: 'split-across-plates'`.
 *
 * "Repeat the curve on another plate" means the replication of a dose response
 * *is* the plate series: each plate carries one well per dose point, and plate
 * index is the replicate number. Left to itself the allocator would instead
 * spread the spare wells evenly and put several wells of every dose on every
 * plate, which is within-plate replication — a different, weaker design.
 *
 * @param treatments This plate's treatments.
 * @param config Resolved config.
 * @returns The same treatments, with curve members pinned to one well each
 *   unless the caller pinned them explicitly.
 */
function applyGroupPlacement(
  treatments: TreatmentSpec[],
  config: ResolvedRandomizationConfig
): TreatmentSpec[] {
  if (config.groupPlacement !== 'split-across-plates') return treatments;
  const inCurve = new Set<string>();
  for (const g of config.groups) {
    if (g.isCurve) for (const id of g.treatmentIds) inCurve.add(id);
  }
  if (inCurve.size === 0) return treatments;
  return treatments.map((t) =>
    inCurve.has(t.id) && t.wellsPerPlate === undefined ? { ...t, wellsPerPlate: 1 } : t
  );
}

// ---------------------------------------------------------------------------
// Fixed control placement
// ---------------------------------------------------------------------------

function wellDistance(geom: PlateGeometry, a: number, b: number): number {
  const dr = geom.rowOf[a] - geom.rowOf[b];
  const dc = geom.colOf[a] - geom.colOf[b];
  return Math.sqrt(dr * dr + dc * dc);
}

/**
 * Farthest-point (maximin) sampling: greedily picks the candidate that is
 * farthest from everything already picked. Produces the interleaved, evenly
 * spread control lattice that B-score / median-polish spatial normalization
 * needs, and is deterministic given the seed.
 */
function maximinPositions(
  geom: PlateGeometry,
  candidates: number[],
  k: number,
  rng: Rng
): number[] {
  if (k <= 0 || candidates.length === 0) return [];
  const take = Math.min(k, candidates.length);
  const pool = rng.shuffled(candidates);
  const chosen: number[] = [pool[0]];
  const dist = new Float64Array(pool.length);
  for (let i = 0; i < pool.length; i++) dist[i] = wellDistance(geom, pool[i], pool[0]);

  const used = new Set<number>([pool[0]]);
  while (chosen.length < take) {
    let bestIdx = -1;
    let bestDist = -1;
    for (let i = 0; i < pool.length; i++) {
      if (used.has(pool[i])) continue;
      if (dist[i] > bestDist) {
        bestDist = dist[i];
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    const picked = pool[bestIdx];
    chosen.push(picked);
    used.add(picked);
    for (let i = 0; i < pool.length; i++) {
      const d = wellDistance(geom, pool[i], picked);
      if (d < dist[i]) dist[i] = d;
    }
  }
  return chosen;
}

/** Regular lattice with the control kinds alternating in a checkerboard. */
function checkerboardPositions(
  geom: PlateGeometry,
  candidateSet: Set<number>,
  total: number,
  rng: Rng
): { index: number; latticeR: number; latticeC: number }[] {
  const out: { index: number; latticeR: number; latticeC: number }[] = [];
  if (total <= 0) return out;
  let stride = Math.max(1, Math.floor(Math.sqrt(candidateSet.size / total)));
  for (; stride >= 1; stride--) {
    out.length = 0;
    const offR = rng.int(stride);
    const offC = rng.int(stride);
    let lr = 0;
    for (let r = offR; r < geom.rows; r += stride, lr++) {
      let lc = 0;
      for (let c = offC; c < geom.cols; c += stride, lc++) {
        const i = r * geom.cols + c;
        if (candidateSet.has(i)) out.push({ index: i, latticeR: lr, latticeC: lc });
      }
    }
    if (out.length >= total) break;
  }
  return out;
}

interface ControlPlan {
  /** well index → control spec index. */
  ownerOf: Map<number, number>;
  /** control spec index → well indices. */
  wellsByControl: number[][];
}

/**
 * Chooses the fixed control wells. These are removed from the swap move set
 * entirely, so their positions are known before any randomization happens.
 */
function planControls(
  geom: PlateGeometry,
  config: ResolvedRandomizationConfig,
  excluded: Set<number>,
  rng: Rng,
  warnings: string[]
): ControlPlan {
  const ownerOf = new Map<number, number>();
  const wellsByControl: number[][] = config.controls.map(() => []);
  const active = config.controls
    .map((c, i) => ({ c, i }))
    .filter((x) => x.c.wellsPerPlate > 0 || (x.c.wells && x.c.wells.length > 0));
  if (active.length === 0) return { ownerOf, wellsByControl };

  const idByWell = new Map<string, number>();
  geom.wellIds.forEach((id, i) => idByWell.set(id, i));

  if (config.controlPlacement === 'manual') {
    for (const { c, i } of active) {
      for (const wid of c.wells ?? []) {
        const idx = idByWell.get(wid.trim().toUpperCase());
        if (idx === undefined) {
          warnings.push(`Control "${c.label}": well ${wid} is not on this plate; ignored.`);
          continue;
        }
        if (excluded.has(idx) || ownerOf.has(idx)) {
          warnings.push(`Control "${c.label}": well ${wid} is already taken; ignored.`);
          continue;
        }
        ownerOf.set(idx, i);
        wellsByControl[i].push(idx);
      }
      if (wellsByControl[i].length === 0) {
        warnings.push(`Control "${c.label}" has no valid manual wells.`);
      }
    }
    return { ownerOf, wellsByControl };
  }

  // Candidate wells: everything not excluded, optionally off the edge ring.
  const candidates: number[] = [];
  for (let i = 0; i < geom.n; i++) {
    if (excluded.has(i)) continue;
    if (config.controlsAvoidEdge && geom.isEdge[i]) continue;
    candidates.push(i);
  }
  if (candidates.length === 0) {
    for (let i = 0; i < geom.n; i++) if (!excluded.has(i)) candidates.push(i);
    if (candidates.length > 0) {
      warnings.push('No non-edge wells available for controls; the edge ring was used.');
    }
  }

  const totalWanted = active.reduce((s, x) => s + x.c.wellsPerPlate, 0);
  if (totalWanted > candidates.length) {
    warnings.push(
      `Requested ${totalWanted} control wells but only ${candidates.length} candidates exist; ` +
        `control counts were truncated.`
    );
  }

  if (config.controlPlacement === 'perimeter-columns') {
    const firstCol = config.controlsAvoidEdge ? 1 : 0;
    const lastCol = config.controlsAvoidEdge ? geom.cols - 2 : geom.cols - 1;
    const ordered: number[] = [];
    const cols = firstCol === lastCol ? [firstCol] : [firstCol, lastCol];
    for (let r = 0; r < geom.rows; r++) {
      for (const c of cols) {
        if (c < 0 || c >= geom.cols) continue;
        const i = r * geom.cols + c;
        if (!excluded.has(i)) ordered.push(i);
      }
    }
    // Alternate the control kinds down the columns so they interleave.
    let cursor = 0;
    const remaining = active.map((x) => x.c.wellsPerPlate);
    while (ordered.length > cursor && remaining.some((v) => v > 0)) {
      for (let k = 0; k < active.length && cursor < ordered.length; k++) {
        if (remaining[k] <= 0) continue;
        const idx = ordered[cursor++];
        ownerOf.set(idx, active[k].i);
        wellsByControl[active[k].i].push(idx);
        remaining[k] -= 1;
      }
    }
    // Anything left over falls back to maximin over the rest of the plate.
    const leftover = remaining.reduce((s, v) => s + v, 0);
    if (leftover > 0) {
      const rest = candidates.filter((i) => !ownerOf.has(i));
      const extra = maximinPositions(geom, rest, leftover, rng.fork('control-overflow'));
      let e = 0;
      for (let k = 0; k < active.length; k++) {
        while (remaining[k] > 0 && e < extra.length) {
          ownerOf.set(extra[e], active[k].i);
          wellsByControl[active[k].i].push(extra[e]);
          e += 1;
          remaining[k] -= 1;
        }
      }
    }
    return { ownerOf, wellsByControl };
  }

  if (config.controlPlacement === 'checkerboard') {
    const candidateSet = new Set(candidates);
    const lattice = checkerboardPositions(geom, candidateSet, totalWanted, rng.fork('cb'));
    const remaining = active.map((x) => x.c.wellsPerPlate);
    for (const node of lattice) {
      if (!remaining.some((v) => v > 0)) break;
      // Checkerboard of kinds: (latticeR + latticeC) mod nKinds.
      let k = (node.latticeR + node.latticeC) % active.length;
      for (let tries = 0; tries < active.length && remaining[k] <= 0; tries++) {
        k = (k + 1) % active.length;
      }
      if (remaining[k] <= 0) break;
      ownerOf.set(node.index, active[k].i);
      wellsByControl[active[k].i].push(node.index);
      remaining[k] -= 1;
    }
    const leftover = remaining.reduce((s, v) => s + v, 0);
    if (leftover > 0) {
      const rest = candidates.filter((i) => !ownerOf.has(i));
      const extra = maximinPositions(geom, rest, leftover, rng.fork('cb-overflow'));
      let e = 0;
      for (let k = 0; k < active.length; k++) {
        while (remaining[k] > 0 && e < extra.length) {
          ownerOf.set(extra[e], active[k].i);
          wellsByControl[active[k].i].push(extra[e]);
          e += 1;
          remaining[k] -= 1;
        }
      }
    }
    return { ownerOf, wellsByControl };
  }

  // 'interleaved' (default): maximin sequence, kinds assigned round-robin.
  const take = Math.min(totalWanted, candidates.length);
  const sequence = maximinPositions(geom, candidates, take, rng.fork('controls'));
  const remaining = active.map((x) => x.c.wellsPerPlate);
  let k = 0;
  for (const idx of sequence) {
    let guard = 0;
    while (remaining[k % active.length] <= 0 && guard < active.length) {
      k += 1;
      guard += 1;
    }
    const slot = k % active.length;
    if (remaining[slot] <= 0) break;
    ownerOf.set(idx, active[slot].i);
    wellsByControl[active[slot].i].push(idx);
    remaining[slot] -= 1;
    k += 1;
  }
  return { ownerOf, wellsByControl };
}

// ---------------------------------------------------------------------------
// Seed layout: randomized cyclic Latin / Youden square
// ---------------------------------------------------------------------------

/**
 * Restores exact per-level counts after the square has been punched through by
 * control wells (or scrambled by a rotation). Surplus wells are taken from the
 * positions where their level is *most* over-represented in its row/column, and
 * given to deficit levels where they are *least* represented — so the repair
 * improves row/column balance rather than degrading it.
 *
 * Wells carrying `-1` are treated as unassigned and get filled by the same pass.
 */
function repairCounts(
  geom: PlateGeometry,
  slots: Int32Array,
  tAt: Int32Array,
  targets: number[],
  levelCount: number,
  rng: Rng
): void {
  const L = levelCount;
  if (L === 0) return;
  const rows = geom.rows;
  const cols = geom.cols;
  const rowCount = new Int32Array(L * rows);
  const colCount = new Int32Array(L * cols);
  const counts = new Int32Array(L);
  const unassigned: number[] = [];

  for (let s = 0; s < slots.length; s++) {
    const i = slots[s];
    const t = tAt[i];
    if (t < 0 || t >= L) {
      tAt[i] = -1;
      unassigned.push(i);
      continue;
    }
    counts[t] += 1;
    rowCount[t * rows + geom.rowOf[i]] += 1;
    colCount[t * cols + geom.colOf[i]] += 1;
  }

  // 1. Harvest surplus wells into the pool.
  const pool: number[] = rng.shuffled(unassigned);
  for (let t = 0; t < L; t++) {
    const surplus = counts[t] - (targets[t] ?? 0);
    if (surplus <= 0) continue;
    const owned: number[] = [];
    for (let s = 0; s < slots.length; s++) {
      if (tAt[slots[s]] === t) owned.push(slots[s]);
    }
    rng.shuffle(owned);
    // Most redundant first: where this level already dominates its row/column.
    owned.sort(
      (a, b) =>
        rowCount[t * rows + geom.rowOf[b]] +
        colCount[t * cols + geom.colOf[b]] -
        (rowCount[t * rows + geom.rowOf[a]] + colCount[t * cols + geom.colOf[a]])
    );
    for (let k = 0; k < surplus && k < owned.length; k++) {
      const i = owned[k];
      tAt[i] = -1;
      counts[t] -= 1;
      rowCount[t * rows + geom.rowOf[i]] -= 1;
      colCount[t * cols + geom.colOf[i]] -= 1;
      pool.push(i);
    }
  }

  // 2. Hand pool wells to the deficit levels, least-represented position first.
  const deficits: number[] = [];
  for (let t = 0; t < L; t++) {
    for (let k = counts[t]; k < (targets[t] ?? 0); k++) deficits.push(t);
  }
  rng.shuffle(deficits);

  const available = new Set(pool);
  for (const t of deficits) {
    let bestWell = -1;
    let bestScore = Infinity;
    for (const i of available) {
      const score =
        rowCount[t * rows + geom.rowOf[i]] * cols + colCount[t * cols + geom.colOf[i]] * rows;
      if (score < bestScore) {
        bestScore = score;
        bestWell = i;
      }
    }
    if (bestWell < 0) break;
    available.delete(bestWell);
    tAt[bestWell] = t;
    counts[t] += 1;
    rowCount[t * rows + geom.rowOf[bestWell]] += 1;
    colCount[t * cols + geom.colOf[bestWell]] += 1;
  }

  // 3. Anything still unassigned (targets under-specified) goes to the level
  //    that is furthest below its target, else round-robin.
  for (const i of available) {
    let best = 0;
    let bestGap = -Infinity;
    for (let t = 0; t < L; t++) {
      const gap = (targets[t] ?? 0) - counts[t];
      if (gap > bestGap) {
        bestGap = gap;
        best = t;
      }
    }
    tAt[i] = best;
    counts[best] += 1;
  }
}

/**
 * Builds the starting layout from a randomized cyclic Latin square tiled over
 * the plate, then repairs the counts. See the module docs for why the cyclic
 * tiling gives ±1 row/column balance for any L, R, C.
 */
function buildSeedLayout(
  geom: PlateGeometry,
  slots: Int32Array,
  targets: number[],
  levelCount: number,
  seedDesign: ResolvedRandomizationConfig['seedDesign'],
  rng: Rng
): Int32Array {
  const L = levelCount;
  const tAt = new Int32Array(geom.n).fill(-1);
  if (L === 0 || slots.length === 0) return tAt;

  if (seedDesign === 'random') {
    const pool: number[] = [];
    for (let t = 0; t < L; t++) for (let k = 0; k < (targets[t] ?? 0); k++) pool.push(t);
    rng.shuffle(pool);
    for (let s = 0; s < slots.length; s++) {
      tAt[slots[s]] = s < pool.length ? pool[s] : -1;
    }
    repairCounts(geom, slots, tAt, targets, L, rng);
    return tAt;
  }

  const labelPerm = rng.shuffled(range(L));
  const rowRank = rng.shuffled(range(geom.rows));
  const colRank = rng.shuffled(range(geom.cols));

  let a = 1;
  if (seedDesign === 'youden' && L > 2) {
    const coprime = range(L)
      .slice(1)
      .filter((x) => gcd(x, L) === 1);
    if (coprime.length > 0) a = rng.pick(coprime);
  }

  for (let s = 0; s < slots.length; s++) {
    const i = slots[s];
    const key = (a * rowRank[geom.rowOf[i]] + colRank[geom.colOf[i]]) % L;
    tAt[i] = labelPerm[((key % L) + L) % L];
  }

  repairCounts(geom, slots, tAt, targets, L, rng);
  return tAt;
}

/** Spatial transforms used by the `rotated` replicate strategy. */
const PLATE_TRANSFORMS: ((r: number, c: number, R: number, C: number) => [number, number])[] = [
  (r, c) => [r, c],
  (r, c, R, C) => [R - 1 - r, C - 1 - c], // 180° rotation
  (r, c, _R, C) => [r, C - 1 - c], // mirror across the vertical axis
  (r, c, R) => [R - 1 - r, c] // mirror across the horizontal axis
];

/**
 * Produces plate `p`'s layout by spatially transforming an earlier plate: a
 * 180° rotation / mirror combined with a seeded torus shift. Wells that land on
 * fixed controls or exclusions are freed and re-filled by `repairCounts`.
 */
function transformLayout(
  geom: PlateGeometry,
  source: Int32Array,
  slots: Int32Array,
  targets: number[],
  levelCount: number,
  plateIndex: number,
  rng: Rng
): Int32Array {
  const R = geom.rows;
  const C = geom.cols;
  const transform = PLATE_TRANSFORMS[plateIndex % PLATE_TRANSFORMS.length];
  const dr = rng.int(R);
  const dc = rng.int(C);
  const out = new Int32Array(geom.n).fill(-1);
  const slotSet = new Set<number>(Array.from(slots));

  for (let r = 0; r < R; r++) {
    for (let c = 0; c < C; c++) {
      const [tr, tc] = transform(r, c, R, C);
      const sr = (tr + dr) % R;
      const sc = (tc + dc) % C;
      const target = r * C + c;
      const src = sr * C + sc;
      if (!slotSet.has(target)) continue;
      const v = source[src];
      out[target] = v >= 0 && v < levelCount ? v : -1;
    }
  }

  repairCounts(geom, slots, out, targets, levelCount, rng);
  return out;
}

// ---------------------------------------------------------------------------
// Simulated annealing optimizer
// ---------------------------------------------------------------------------

/**
 * Positional covariates the dose-gradient term checks a curve against. A dose
 * ordering that correlates with any of these is a curve that will inherit the
 * corresponding plate artifact as a slope.
 */
const COVARIATE_COUNT = 4;

/** Labels for the four covariates, in index order. */
const COVARIATE_LABELS: DoseGradientStat['covariate'][] = [
  'row',
  'column',
  'edgeDistance',
  'dispenseOrder'
];

/** Value of covariate `c` at well index `i`. */
function covariateAt(geom: PlateGeometry, c: number, i: number): number {
  if (c === 0) return geom.rowOf[i];
  if (c === 1) return geom.colOf[i];
  if (c === 2) return geom.edgeDistance[i];
  return geom.dispenseRank[i];
}

/** A previously generated plate, mapped into the current plate's level space. */
interface PreviousPlate {
  /** well index → current-plate level index, or -1 if not comparable. */
  levelAt: Int32Array;
}

/**
 * Incremental cost model for one plate. Every term updates in O(1) per swap
 * (O(P) for the cross-plate term, P = number of earlier plates), which is what
 * makes 10^5 annealing proposals cheap enough to run inside a click handler.
 */
class PlateOptimizer {
  readonly geom: PlateGeometry;
  readonly slots: Int32Array;
  readonly N: number;
  readonly L: number;
  readonly weights: CostWeights;

  tAt: Int32Array;

  private nT: Float64Array;

  // Continuous covariates (η² terms).
  private sumEdge: Float64Array;
  private sumDisp: Float64Array;
  private ssqEdge = 0;
  private ssqDisp = 0;
  private corrEdge = 0; // grand² / N
  private corrDisp = 0;
  private sstEdge = 0;
  private sstDisp = 0;

  // Categorical balance (χ² terms).
  private rowCount: Float64Array;
  private colCount: Float64Array;
  private blkCount: Float64Array;
  private edgeCount: Float64Array;
  private eRow: Float64Array;
  private eCol: Float64Array;
  private eBlk: Float64Array;
  private eEdgeOn: Float64Array;
  private eEdgeOff: Float64Array;
  private chiRow = 0;
  private chiCol = 0;
  private chiBlk = 0;
  private chiEdge = 0;

  // Treatment-group balance (χ² over the curve factor, not the dose factor).
  private groupOf: Int32Array;
  private rankOf: Float64Array;
  private G: number;
  private nG: Float64Array;
  private gRowCount: Float64Array;
  private gColCount: Float64Array;
  private gBlkCount: Float64Array;
  private gEdgeCount: Float64Array;
  private geRow: Float64Array;
  private geCol: Float64Array;
  private geBlk: Float64Array;
  private geEdgeOn: Float64Array;
  private geEdgeOff: Float64Array;
  private gChiRow = 0;
  private gChiCol = 0;
  private gChiBlk = 0;
  private gChiEdge = 0;

  // Within-group dose gradient: Pearson r of dose step against position.
  private gN: Float64Array;
  private gSr: Float64Array;
  private gSrr: Float64Array;
  private gSx: Float64Array;
  private gSxx: Float64Array;
  private gSrx: Float64Array;
  private gCost: Float64Array;
  private gradTotal = 0;
  private gradGroups = 0;

  // Cross-plate decorrelation.
  private prev: PreviousPlate[];
  private prevMatch: Float64Array;
  private prevExpected: Float64Array;
  private pendingMatch: Float64Array;

  constructor(
    geom: PlateGeometry,
    slots: Int32Array,
    tAt: Int32Array,
    levelCount: number,
    weights: CostWeights,
    prev: PreviousPlate[],
    /** level index → treatment-group index, −1 for levels in no curve. */
    groupOf?: Int32Array,
    /** level index → dose step within its group. */
    rankOf?: Float64Array,
    /** Number of treatment groups. */
    groupCount = 0
  ) {
    this.geom = geom;
    this.slots = slots;
    this.N = slots.length;
    this.L = levelCount;
    this.weights = weights;
    this.tAt = tAt;
    this.prev = prev;

    const L = levelCount;
    this.nT = new Float64Array(L);
    this.sumEdge = new Float64Array(L);
    this.sumDisp = new Float64Array(L);
    this.rowCount = new Float64Array(L * geom.rows);
    this.colCount = new Float64Array(L * geom.cols);
    this.blkCount = new Float64Array(L * geom.blockCount);
    this.edgeCount = new Float64Array(L);
    this.eRow = new Float64Array(L * geom.rows);
    this.eCol = new Float64Array(L * geom.cols);
    this.eBlk = new Float64Array(L * geom.blockCount);
    this.eEdgeOn = new Float64Array(L);
    this.eEdgeOff = new Float64Array(L);
    this.prevMatch = new Float64Array(prev.length);
    this.prevExpected = new Float64Array(prev.length);
    this.pendingMatch = new Float64Array(prev.length);

    this.groupOf = groupOf ?? new Int32Array(L).fill(-1);
    this.rankOf = rankOf ?? new Float64Array(L);
    this.G = Math.max(0, groupCount);
    const G = this.G;
    this.nG = new Float64Array(G);
    this.gRowCount = new Float64Array(G * geom.rows);
    this.gColCount = new Float64Array(G * geom.cols);
    this.gBlkCount = new Float64Array(G * geom.blockCount);
    this.gEdgeCount = new Float64Array(G);
    this.geRow = new Float64Array(G * geom.rows);
    this.geCol = new Float64Array(G * geom.cols);
    this.geBlk = new Float64Array(G * geom.blockCount);
    this.geEdgeOn = new Float64Array(G);
    this.geEdgeOff = new Float64Array(G);
    this.gN = new Float64Array(G);
    this.gSr = new Float64Array(G);
    this.gSrr = new Float64Array(G);
    this.gSx = new Float64Array(COVARIATE_COUNT * G);
    this.gSxx = new Float64Array(COVARIATE_COUNT * G);
    this.gSrx = new Float64Array(COVARIATE_COUNT * G);
    this.gCost = new Float64Array(G);

    this.recompute();
  }

  /** Rebuilds every running statistic from `tAt`. Also fixes any float drift. */
  recompute(): void {
    const { geom, slots, L, N } = this;
    const rows = geom.rows;
    const cols = geom.cols;
    const nb = geom.blockCount;

    this.nT.fill(0);
    this.sumEdge.fill(0);
    this.sumDisp.fill(0);
    this.rowCount.fill(0);
    this.colCount.fill(0);
    this.blkCount.fill(0);
    this.edgeCount.fill(0);
    this.nG.fill(0);
    this.gRowCount.fill(0);
    this.gColCount.fill(0);
    this.gBlkCount.fill(0);
    this.gEdgeCount.fill(0);
    this.gN.fill(0);
    this.gSr.fill(0);
    this.gSrr.fill(0);
    this.gSx.fill(0);
    this.gSxx.fill(0);
    this.gSrx.fill(0);

    let grandEdge = 0;
    let grandDisp = 0;
    let sqEdge = 0;
    let sqDisp = 0;

    // Capacity of each row / column / block / stratum among the movable wells.
    const rowCap = new Float64Array(rows);
    const colCap = new Float64Array(cols);
    const blkCap = new Float64Array(nb);
    let edgeCap = 0;

    for (let s = 0; s < N; s++) {
      const i = slots[s];
      const t = this.tAt[i];
      const e = geom.edgeDistance[i];
      const d = geom.dispenseRank[i];
      grandEdge += e;
      grandDisp += d;
      sqEdge += e * e;
      sqDisp += d * d;
      rowCap[geom.rowOf[i]] += 1;
      colCap[geom.colOf[i]] += 1;
      blkCap[geom.blockOf[i]] += 1;
      if (geom.isEdge[i]) edgeCap += 1;
      if (t < 0) continue;
      this.nT[t] += 1;
      this.sumEdge[t] += e;
      this.sumDisp[t] += d;
      this.rowCount[t * rows + geom.rowOf[i]] += 1;
      this.colCount[t * cols + geom.colOf[i]] += 1;
      this.blkCount[t * nb + geom.blockOf[i]] += 1;
      if (geom.isEdge[i]) this.edgeCount[t] += 1;

      const g = this.groupOf[t];
      if (g < 0) continue;
      const rank = this.rankOf[t];
      this.nG[g] += 1;
      this.gRowCount[g * rows + geom.rowOf[i]] += 1;
      this.gColCount[g * cols + geom.colOf[i]] += 1;
      this.gBlkCount[g * nb + geom.blockOf[i]] += 1;
      if (geom.isEdge[i]) this.gEdgeCount[g] += 1;
      this.gN[g] += 1;
      this.gSr[g] += rank;
      this.gSrr[g] += rank * rank;
      for (let c = 0; c < COVARIATE_COUNT; c++) {
        const x = covariateAt(geom, c, i);
        const k = c * this.G + g;
        this.gSx[k] += x;
        this.gSxx[k] += x * x;
        this.gSrx[k] += rank * x;
      }
    }

    this.corrEdge = N > 0 ? (grandEdge * grandEdge) / N : 0;
    this.corrDisp = N > 0 ? (grandDisp * grandDisp) / N : 0;
    this.sstEdge = sqEdge - this.corrEdge;
    this.sstDisp = sqDisp - this.corrDisp;

    this.ssqEdge = 0;
    this.ssqDisp = 0;
    for (let t = 0; t < L; t++) {
      if (this.nT[t] <= 0) continue;
      this.ssqEdge += (this.sumEdge[t] * this.sumEdge[t]) / this.nT[t];
      this.ssqDisp += (this.sumDisp[t] * this.sumDisp[t]) / this.nT[t];
    }

    // Expected counts under perfect proportional balance.
    for (let t = 0; t < L; t++) {
      const share = N > 0 ? this.nT[t] / N : 0;
      for (let r = 0; r < rows; r++) this.eRow[t * rows + r] = share * rowCap[r];
      for (let c = 0; c < cols; c++) this.eCol[t * cols + c] = share * colCap[c];
      for (let b = 0; b < nb; b++) this.eBlk[t * nb + b] = share * blkCap[b];
      this.eEdgeOn[t] = share * edgeCap;
      this.eEdgeOff[t] = share * (N - edgeCap);
    }

    this.chiRow = this.fullChi(this.rowCount, this.eRow);
    this.chiCol = this.fullChi(this.colCount, this.eCol);
    this.chiBlk = this.fullChi(this.blkCount, this.eBlk);
    this.chiEdge = 0;
    for (let t = 0; t < L; t++) this.chiEdge += this.edgeCell(t, this.edgeCount[t]);

    // Group-factor expectations use the same proportional-allocation model as
    // the level terms, so the two χ² families stay on one scale.
    for (let g = 0; g < this.G; g++) {
      const share = N > 0 ? this.nG[g] / N : 0;
      for (let r = 0; r < rows; r++) this.geRow[g * rows + r] = share * rowCap[r];
      for (let c = 0; c < cols; c++) this.geCol[g * cols + c] = share * colCap[c];
      for (let b = 0; b < nb; b++) this.geBlk[g * nb + b] = share * blkCap[b];
      this.geEdgeOn[g] = share * edgeCap;
      this.geEdgeOff[g] = share * (N - edgeCap);
    }
    this.gChiRow = this.fullChi(this.gRowCount, this.geRow);
    this.gChiCol = this.fullChi(this.gColCount, this.geCol);
    this.gChiBlk = this.fullChi(this.gBlkCount, this.geBlk);
    this.gChiEdge = 0;
    for (let g = 0; g < this.G; g++) this.gChiEdge += this.groupEdgeCell(g, this.gEdgeCount[g]);

    this.gradTotal = 0;
    this.gradGroups = 0;
    for (let g = 0; g < this.G; g++) {
      this.gCost[g] = this.groupGradient(g);
      if (this.gN[g] >= 3) {
        this.gradTotal += this.gCost[g];
        this.gradGroups += 1;
      }
    }

    for (let p = 0; p < this.prev.length; p++) {
      const levelAt = this.prev[p].levelAt;
      let m = 0;
      const prevCounts = new Float64Array(L);
      for (let s = 0; s < N; s++) {
        const i = slots[s];
        const pv = levelAt[i];
        if (pv >= 0) prevCounts[pv] += 1;
        if (pv >= 0 && pv === this.tAt[i]) m += 1;
      }
      this.prevMatch[p] = m;
      let exp = 0;
      if (N > 0) {
        for (let t = 0; t < L; t++) exp += (prevCounts[t] / N) * (this.nT[t] / N);
      }
      this.prevExpected[p] = exp;
    }
  }

  private fullChi(count: Float64Array, expected: Float64Array): number {
    let total = 0;
    for (let k = 0; k < count.length; k++) {
      const e = expected[k];
      if (e <= 0) continue;
      const d = count[k] - e;
      total += (d * d) / e;
    }
    return total;
  }

  /** χ² contribution of one level's edge/interior split. */
  private edgeCell(t: number, edgeN: number): number {
    let v = 0;
    const on = this.eEdgeOn[t];
    const off = this.eEdgeOff[t];
    if (on > 0) {
      const d = edgeN - on;
      v += (d * d) / on;
    }
    if (off > 0) {
      const d = this.nT[t] - edgeN - off;
      v += (d * d) / off;
    }
    return v;
  }

  /** χ² contribution of one group's edge/interior split. */
  private groupEdgeCell(g: number, edgeN: number): number {
    let v = 0;
    const on = this.geEdgeOn[g];
    const off = this.geEdgeOff[g];
    if (on > 0) {
      const d = edgeN - on;
      v += (d * d) / on;
    }
    if (off > 0) {
      const d = this.nG[g] - edgeN - off;
      v += (d * d) / off;
    }
    return v;
  }

  /**
   * Mean r² of dose step against the positional covariates, for one group.
   *
   * Covariates with no variance across the group's wells (a one-row group, or
   * a constant dispense rank) are skipped rather than counted as perfectly
   * uncorrelated, which would dilute the term.
   */
  private groupGradient(g: number): number {
    const n = this.gN[g];
    if (n < 3) return 0;
    const varR = n * this.gSrr[g] - this.gSr[g] * this.gSr[g];
    if (!(varR > 1e-12)) return 0;
    let sum = 0;
    let used = 0;
    for (let c = 0; c < COVARIATE_COUNT; c++) {
      const k = c * this.G + g;
      const varX = n * this.gSxx[k] - this.gSx[k] * this.gSx[k];
      if (!(varX > 1e-12)) continue;
      const cov = n * this.gSrx[k] - this.gSr[g] * this.gSx[k];
      sum += (cov * cov) / (varR * varX);
      used += 1;
    }
    return used > 0 ? sum / used : 0;
  }

  /**
   * Move the dose-gradient accumulators for a swap of levels `t1` at well `i`
   * and `t2` at well `j`. `sign` of −1 undoes an application exactly, which is
   * how {@link evaluateSwap} scores a move without committing it.
   */
  private applyGradient(i: number, j: number, t1: number, t2: number, sign: number): void {
    const g1 = this.groupOf[t1];
    const g2 = this.groupOf[t2];
    if (g1 < 0 && g2 < 0) return;
    const r1 = this.rankOf[t1];
    const r2 = this.rankOf[t2];
    for (let c = 0; c < COVARIATE_COUNT; c++) {
      const xi = covariateAt(this.geom, c, i);
      const xj = covariateAt(this.geom, c, j);
      if (g1 === g2) {
        // Same group: the well set is unchanged, only which rank sits where.
        this.gSrx[c * this.G + g1] += (r1 - r2) * (xj - xi) * sign;
        continue;
      }
      const dx = (xj - xi) * sign;
      const dxx = (xj * xj - xi * xi) * sign;
      if (g1 >= 0) {
        const k = c * this.G + g1;
        this.gSx[k] += dx;
        this.gSxx[k] += dxx;
        this.gSrx[k] += r1 * dx;
      }
      if (g2 >= 0) {
        const k = c * this.G + g2;
        this.gSx[k] -= dx;
        this.gSxx[k] -= dxx;
        this.gSrx[k] -= r2 * dx;
      }
    }
  }

  /** Recompute and re-bank the gradient cost of the (up to two) groups a swap touched. */
  private refreshGradient(t1: number, t2: number): void {
    const g1 = this.groupOf[t1];
    const g2 = this.groupOf[t2];
    for (const g of g1 === g2 ? [g1] : [g1, g2]) {
      if (g < 0 || this.gN[g] < 3) continue;
      this.gradTotal += this.groupGradient(g) - this.gCost[g];
      this.gCost[g] = this.groupGradient(g);
    }
  }

  private cellDelta(
    count: Float64Array,
    expected: Float64Array,
    idx: number,
    delta: number
  ): number {
    const e = expected[idx];
    if (e <= 0) return 0;
    const o = count[idx];
    const before = o - e;
    const after = o + delta - e;
    return (after * after - before * before) / e;
  }

  /** Raw (unweighted) value of every cost term for the current layout. */
  terms(): Record<keyof CostWeights, number> {
    const N = this.N || 1;
    return {
      edgeCorrelation: this.sstEdge > 0 ? Math.max(0, this.ssqEdge - this.corrEdge) / this.sstEdge : 0,
      edgeStratumBalance: this.chiEdge / N,
      rowBalance: this.chiRow / N,
      columnBalance: this.chiCol / N,
      blockBalance: this.chiBlk / N,
      dispenseOrder: this.sstDisp > 0 ? Math.max(0, this.ssqDisp - this.corrDisp) / this.sstDisp : 0,
      crossPlateDecorrelation: this.crossCost(this.prevMatch),
      groupBalance:
        this.G > 1 ? (this.gChiRow + this.gChiCol + this.gChiBlk + this.gChiEdge) / (4 * N) : 0,
      doseGradient: this.gradGroups > 0 ? this.gradTotal / this.gradGroups : 0
    };
  }

  private crossCost(match: Float64Array): number {
    if (this.prev.length === 0 || this.N === 0) return 0;
    let total = 0;
    for (let p = 0; p < this.prev.length; p++) {
      const expected = this.prevExpected[p];
      const denom = 1 - expected;
      const rate = match[p] / this.N;
      total += denom > 1e-12 ? Math.max(0, (rate - expected) / denom) : 0;
    }
    return total / this.prev.length;
  }

  /** Weighted total cost. */
  cost(): number {
    const t = this.terms();
    let total = 0;
    for (const k of COST_TERM_KEYS) total += this.weights[k] * t[k];
    return total;
  }

  /** Full breakdown for the audit trail. */
  breakdown(): CostBreakdown {
    const raw = this.terms();
    const weighted = {} as Record<keyof CostWeights, number>;
    let total = 0;
    for (const k of COST_TERM_KEYS) {
      weighted[k] = this.weights[k] * raw[k];
      total += weighted[k];
    }
    return { total, terms: raw, weighted };
  }

  /**
   * Cost delta of swapping the treatments of slots `a` and `b`. Must be
   * followed by {@link commitSwap} with the same arguments if accepted.
   */
  evaluateSwap(a: number, b: number): number {
    const { geom } = this;
    const i = this.slots[a];
    const j = this.slots[b];
    const t1 = this.tAt[i];
    const t2 = this.tAt[j];
    if (t1 === t2 || t1 < 0 || t2 < 0) return 0;

    const rows = geom.rows;
    const cols = geom.cols;
    const nb = geom.blockCount;
    const w = this.weights;
    let delta = 0;

    // η² terms: counts are preserved, so only the group sums move.
    if (w.edgeCorrelation > 0 && this.sstEdge > 0) {
      const d = geom.edgeDistance[j] - geom.edgeDistance[i];
      const dSsq = this.sumSqDelta(this.sumEdge, t1, t2, d);
      delta += w.edgeCorrelation * (dSsq / this.sstEdge);
    }
    if (w.dispenseOrder > 0 && this.sstDisp > 0) {
      const d = geom.dispenseRank[j] - geom.dispenseRank[i];
      const dSsq = this.sumSqDelta(this.sumDisp, t1, t2, d);
      delta += w.dispenseOrder * (dSsq / this.sstDisp);
    }

    const N = this.N || 1;

    if (w.rowBalance > 0) {
      const r1 = geom.rowOf[i];
      const r2 = geom.rowOf[j];
      if (r1 !== r2) {
        let d = 0;
        d += this.cellDelta(this.rowCount, this.eRow, t1 * rows + r1, -1);
        d += this.cellDelta(this.rowCount, this.eRow, t1 * rows + r2, +1);
        d += this.cellDelta(this.rowCount, this.eRow, t2 * rows + r2, -1);
        d += this.cellDelta(this.rowCount, this.eRow, t2 * rows + r1, +1);
        delta += (w.rowBalance * d) / N;
      }
    }

    if (w.columnBalance > 0) {
      const c1 = geom.colOf[i];
      const c2 = geom.colOf[j];
      if (c1 !== c2) {
        let d = 0;
        d += this.cellDelta(this.colCount, this.eCol, t1 * cols + c1, -1);
        d += this.cellDelta(this.colCount, this.eCol, t1 * cols + c2, +1);
        d += this.cellDelta(this.colCount, this.eCol, t2 * cols + c2, -1);
        d += this.cellDelta(this.colCount, this.eCol, t2 * cols + c1, +1);
        delta += (w.columnBalance * d) / N;
      }
    }

    if (w.blockBalance > 0) {
      const b1 = geom.blockOf[i];
      const b2 = geom.blockOf[j];
      if (b1 !== b2) {
        let d = 0;
        d += this.cellDelta(this.blkCount, this.eBlk, t1 * nb + b1, -1);
        d += this.cellDelta(this.blkCount, this.eBlk, t1 * nb + b2, +1);
        d += this.cellDelta(this.blkCount, this.eBlk, t2 * nb + b2, -1);
        d += this.cellDelta(this.blkCount, this.eBlk, t2 * nb + b1, +1);
        delta += (w.blockBalance * d) / N;
      }
    }

    if (w.edgeStratumBalance > 0) {
      const e1 = geom.isEdge[i];
      const e2 = geom.isEdge[j];
      if (e1 !== e2) {
        const shift = e2 - e1;
        const d =
          this.edgeCell(t1, this.edgeCount[t1] + shift) -
          this.edgeCell(t1, this.edgeCount[t1]) +
          this.edgeCell(t2, this.edgeCount[t2] - shift) -
          this.edgeCell(t2, this.edgeCount[t2]);
        delta += (w.edgeStratumBalance * d) / N;
      }
    }

    if (w.groupBalance > 0 && this.G > 1) {
      const g1 = this.groupOf[t1];
      const g2 = this.groupOf[t2];
      // A swap inside one curve moves no group counts at all.
      if (g1 !== g2) {
        let d = 0;
        const r1 = geom.rowOf[i];
        const r2 = geom.rowOf[j];
        if (r1 !== r2) {
          if (g1 >= 0) {
            d += this.cellDelta(this.gRowCount, this.geRow, g1 * rows + r1, -1);
            d += this.cellDelta(this.gRowCount, this.geRow, g1 * rows + r2, +1);
          }
          if (g2 >= 0) {
            d += this.cellDelta(this.gRowCount, this.geRow, g2 * rows + r2, -1);
            d += this.cellDelta(this.gRowCount, this.geRow, g2 * rows + r1, +1);
          }
        }
        const c1 = geom.colOf[i];
        const c2 = geom.colOf[j];
        if (c1 !== c2) {
          if (g1 >= 0) {
            d += this.cellDelta(this.gColCount, this.geCol, g1 * cols + c1, -1);
            d += this.cellDelta(this.gColCount, this.geCol, g1 * cols + c2, +1);
          }
          if (g2 >= 0) {
            d += this.cellDelta(this.gColCount, this.geCol, g2 * cols + c2, -1);
            d += this.cellDelta(this.gColCount, this.geCol, g2 * cols + c1, +1);
          }
        }
        const b1 = geom.blockOf[i];
        const b2 = geom.blockOf[j];
        if (b1 !== b2) {
          if (g1 >= 0) {
            d += this.cellDelta(this.gBlkCount, this.geBlk, g1 * nb + b1, -1);
            d += this.cellDelta(this.gBlkCount, this.geBlk, g1 * nb + b2, +1);
          }
          if (g2 >= 0) {
            d += this.cellDelta(this.gBlkCount, this.geBlk, g2 * nb + b2, -1);
            d += this.cellDelta(this.gBlkCount, this.geBlk, g2 * nb + b1, +1);
          }
        }
        const ge1 = geom.isEdge[i];
        const ge2 = geom.isEdge[j];
        if (ge1 !== ge2) {
          const shift = ge2 - ge1;
          if (g1 >= 0) {
            d +=
              this.groupEdgeCell(g1, this.gEdgeCount[g1] + shift) -
              this.groupEdgeCell(g1, this.gEdgeCount[g1]);
          }
          if (g2 >= 0) {
            d +=
              this.groupEdgeCell(g2, this.gEdgeCount[g2] - shift) -
              this.groupEdgeCell(g2, this.gEdgeCount[g2]);
          }
        }
        delta += (w.groupBalance * d) / (4 * N);
      }
    }

    if (w.doseGradient > 0 && this.G > 0 && this.gradGroups > 0) {
      const g1 = this.groupOf[t1];
      const g2 = this.groupOf[t2];
      if (g1 >= 0 || g2 >= 0) {
        const before =
          (g1 >= 0 ? this.gCost[g1] : 0) + (g2 >= 0 && g2 !== g1 ? this.gCost[g2] : 0);
        this.applyGradient(i, j, t1, t2, 1);
        const after =
          (g1 >= 0 ? this.groupGradient(g1) : 0) +
          (g2 >= 0 && g2 !== g1 ? this.groupGradient(g2) : 0);
        this.applyGradient(i, j, t1, t2, -1);
        delta += (w.doseGradient * (after - before)) / this.gradGroups;
      }
    }

    if (w.crossPlateDecorrelation > 0 && this.prev.length > 0) {
      const before = this.crossCost(this.prevMatch);
      for (let p = 0; p < this.prev.length; p++) {
        const levelAt = this.prev[p].levelAt;
        let m = this.prevMatch[p];
        if (levelAt[i] === t1) m -= 1;
        if (levelAt[i] === t2) m += 1;
        if (levelAt[j] === t2) m -= 1;
        if (levelAt[j] === t1) m += 1;
        this.pendingMatch[p] = m;
      }
      delta += w.crossPlateDecorrelation * (this.crossCost(this.pendingMatch) - before);
    }

    return delta;
  }

  /** Δ of Σ sum²/n when level t1 gains `d` and t2 loses `d`. */
  private sumSqDelta(sums: Float64Array, t1: number, t2: number, d: number): number {
    let out = 0;
    if (this.nT[t1] > 0) {
      const s = sums[t1];
      out += ((s + d) * (s + d) - s * s) / this.nT[t1];
    }
    if (this.nT[t2] > 0) {
      const s = sums[t2];
      out += ((s - d) * (s - d) - s * s) / this.nT[t2];
    }
    return out;
  }

  /** Applies a swap previously scored by {@link evaluateSwap}. */
  commitSwap(a: number, b: number): void {
    const { geom } = this;
    const i = this.slots[a];
    const j = this.slots[b];
    const t1 = this.tAt[i];
    const t2 = this.tAt[j];
    if (t1 === t2 || t1 < 0 || t2 < 0) return;

    const rows = geom.rows;
    const cols = geom.cols;
    const nb = geom.blockCount;

    // η² sums.
    const de = geom.edgeDistance[j] - geom.edgeDistance[i];
    const dd = geom.dispenseRank[j] - geom.dispenseRank[i];
    this.ssqEdge += this.sumSqDelta(this.sumEdge, t1, t2, de);
    this.ssqDisp += this.sumSqDelta(this.sumDisp, t1, t2, dd);
    this.sumEdge[t1] += de;
    this.sumEdge[t2] -= de;
    this.sumDisp[t1] += dd;
    this.sumDisp[t2] -= dd;

    // Row / column / block χ².
    const r1 = geom.rowOf[i];
    const r2 = geom.rowOf[j];
    if (r1 !== r2) {
      this.chiRow += this.cellDelta(this.rowCount, this.eRow, t1 * rows + r1, -1);
      this.rowCount[t1 * rows + r1] -= 1;
      this.chiRow += this.cellDelta(this.rowCount, this.eRow, t1 * rows + r2, +1);
      this.rowCount[t1 * rows + r2] += 1;
      this.chiRow += this.cellDelta(this.rowCount, this.eRow, t2 * rows + r2, -1);
      this.rowCount[t2 * rows + r2] -= 1;
      this.chiRow += this.cellDelta(this.rowCount, this.eRow, t2 * rows + r1, +1);
      this.rowCount[t2 * rows + r1] += 1;
    }

    const c1 = geom.colOf[i];
    const c2 = geom.colOf[j];
    if (c1 !== c2) {
      this.chiCol += this.cellDelta(this.colCount, this.eCol, t1 * cols + c1, -1);
      this.colCount[t1 * cols + c1] -= 1;
      this.chiCol += this.cellDelta(this.colCount, this.eCol, t1 * cols + c2, +1);
      this.colCount[t1 * cols + c2] += 1;
      this.chiCol += this.cellDelta(this.colCount, this.eCol, t2 * cols + c2, -1);
      this.colCount[t2 * cols + c2] -= 1;
      this.chiCol += this.cellDelta(this.colCount, this.eCol, t2 * cols + c1, +1);
      this.colCount[t2 * cols + c1] += 1;
    }

    const b1 = geom.blockOf[i];
    const b2 = geom.blockOf[j];
    if (b1 !== b2) {
      this.chiBlk += this.cellDelta(this.blkCount, this.eBlk, t1 * nb + b1, -1);
      this.blkCount[t1 * nb + b1] -= 1;
      this.chiBlk += this.cellDelta(this.blkCount, this.eBlk, t1 * nb + b2, +1);
      this.blkCount[t1 * nb + b2] += 1;
      this.chiBlk += this.cellDelta(this.blkCount, this.eBlk, t2 * nb + b2, -1);
      this.blkCount[t2 * nb + b2] -= 1;
      this.chiBlk += this.cellDelta(this.blkCount, this.eBlk, t2 * nb + b1, +1);
      this.blkCount[t2 * nb + b1] += 1;
    }

    const e1 = geom.isEdge[i];
    const e2 = geom.isEdge[j];
    if (e1 !== e2) {
      const shift = e2 - e1;
      this.chiEdge -= this.edgeCell(t1, this.edgeCount[t1]);
      this.chiEdge -= this.edgeCell(t2, this.edgeCount[t2]);
      this.edgeCount[t1] += shift;
      this.edgeCount[t2] -= shift;
      this.chiEdge += this.edgeCell(t1, this.edgeCount[t1]);
      this.chiEdge += this.edgeCell(t2, this.edgeCount[t2]);
    }

    // Group-factor counts. A swap inside one curve leaves them untouched.
    const gg1 = this.groupOf[t1];
    const gg2 = this.groupOf[t2];
    if (this.G > 1 && gg1 !== gg2) {
      if (r1 !== r2) {
        if (gg1 >= 0) {
          this.gChiRow += this.cellDelta(this.gRowCount, this.geRow, gg1 * rows + r1, -1);
          this.gRowCount[gg1 * rows + r1] -= 1;
          this.gChiRow += this.cellDelta(this.gRowCount, this.geRow, gg1 * rows + r2, +1);
          this.gRowCount[gg1 * rows + r2] += 1;
        }
        if (gg2 >= 0) {
          this.gChiRow += this.cellDelta(this.gRowCount, this.geRow, gg2 * rows + r2, -1);
          this.gRowCount[gg2 * rows + r2] -= 1;
          this.gChiRow += this.cellDelta(this.gRowCount, this.geRow, gg2 * rows + r1, +1);
          this.gRowCount[gg2 * rows + r1] += 1;
        }
      }
      if (c1 !== c2) {
        if (gg1 >= 0) {
          this.gChiCol += this.cellDelta(this.gColCount, this.geCol, gg1 * cols + c1, -1);
          this.gColCount[gg1 * cols + c1] -= 1;
          this.gChiCol += this.cellDelta(this.gColCount, this.geCol, gg1 * cols + c2, +1);
          this.gColCount[gg1 * cols + c2] += 1;
        }
        if (gg2 >= 0) {
          this.gChiCol += this.cellDelta(this.gColCount, this.geCol, gg2 * cols + c2, -1);
          this.gColCount[gg2 * cols + c2] -= 1;
          this.gChiCol += this.cellDelta(this.gColCount, this.geCol, gg2 * cols + c1, +1);
          this.gColCount[gg2 * cols + c1] += 1;
        }
      }
      if (b1 !== b2) {
        if (gg1 >= 0) {
          this.gChiBlk += this.cellDelta(this.gBlkCount, this.geBlk, gg1 * nb + b1, -1);
          this.gBlkCount[gg1 * nb + b1] -= 1;
          this.gChiBlk += this.cellDelta(this.gBlkCount, this.geBlk, gg1 * nb + b2, +1);
          this.gBlkCount[gg1 * nb + b2] += 1;
        }
        if (gg2 >= 0) {
          this.gChiBlk += this.cellDelta(this.gBlkCount, this.geBlk, gg2 * nb + b2, -1);
          this.gBlkCount[gg2 * nb + b2] -= 1;
          this.gChiBlk += this.cellDelta(this.gBlkCount, this.geBlk, gg2 * nb + b1, +1);
          this.gBlkCount[gg2 * nb + b1] += 1;
        }
      }
      if (e1 !== e2) {
        const shift = e2 - e1;
        if (gg1 >= 0) {
          this.gChiEdge -= this.groupEdgeCell(gg1, this.gEdgeCount[gg1]);
          this.gEdgeCount[gg1] += shift;
          this.gChiEdge += this.groupEdgeCell(gg1, this.gEdgeCount[gg1]);
        }
        if (gg2 >= 0) {
          this.gChiEdge -= this.groupEdgeCell(gg2, this.gEdgeCount[gg2]);
          this.gEdgeCount[gg2] -= shift;
          this.gChiEdge += this.groupEdgeCell(gg2, this.gEdgeCount[gg2]);
        }
      }
    }

    if (this.G > 0) {
      this.applyGradient(i, j, t1, t2, 1);
      this.refreshGradient(t1, t2);
    }

    if (this.prev.length > 0 && this.weights.crossPlateDecorrelation > 0) {
      this.prevMatch.set(this.pendingMatch);
    } else if (this.prev.length > 0) {
      for (let p = 0; p < this.prev.length; p++) {
        const levelAt = this.prev[p].levelAt;
        let m = this.prevMatch[p];
        if (levelAt[i] === t1) m -= 1;
        if (levelAt[i] === t2) m += 1;
        if (levelAt[j] === t2) m -= 1;
        if (levelAt[j] === t1) m += 1;
        this.prevMatch[p] = m;
      }
    }

    this.tAt[i] = t2;
    this.tAt[j] = t1;
  }
}

/**
 * Maps the annealer's level indices onto the treatment-group factor: which
 * curve each level belongs to, and its dose step within that curve.
 */
interface LevelGrouping {
  /** level index → group index, −1 for filler levels and standalone treatments. */
  groupOf: Int32Array;
  /** level index → dose step within its group. */
  rankOf: Float64Array;
  groupCount: number;
  /** Group index → the group it came from, for diagnostics. */
  groups: TreatmentGroup[];
}

/**
 * Builds the level → group mapping for one plate's level list.
 *
 * Only multi-level groups (real dose curves) participate: a standalone
 * treatment is already handled by the per-level balance terms, and counting it
 * as a one-member group would just dilute the group statistics.
 *
 * @param levels The plate's design levels, in level-index order.
 * @param groups All groups from the resolved config.
 */
function buildLevelGrouping(levels: DesignLevel[], groups: TreatmentGroup[]): LevelGrouping {
  const curves = groups.filter((g) => g.isCurve);
  const indexById = new Map(curves.map((g, i) => [g.id, i]));
  const groupOf = new Int32Array(levels.length).fill(-1);
  const rankOf = new Float64Array(levels.length);

  levels.forEach((lv, i) => {
    const spec = lv.spec;
    if (!spec) return;
    const gid = spec.groupId && spec.groupId.trim() ? spec.groupId.trim() : spec.id;
    const gi = indexById.get(gid);
    if (gi === undefined) return;
    groupOf[i] = gi;
    const declared = spec.groupOrder;
    rankOf[i] =
      typeof declared === 'number' && isFinite(declared)
        ? declared
        : Math.max(0, curves[gi].treatmentIds.indexOf(spec.id));
  });

  return { groupOf, rankOf, groupCount: curves.length, groups: curves };
}

/** Result of one annealing run. */
interface AnnealOutcome {
  tAt: Int32Array;
  cost: number;
  seedCost: number;
  acceptedMoves: number;
  iterations: number;
}

function resolveIterations(annealing: AnnealingConfig, n: number): number {
  if (typeof annealing.iterations === 'number' && isFinite(annealing.iterations)) {
    return clampNumber(Math.round(annealing.iterations), 0, 5_000_000);
  }
  return clampNumber(Math.round(n * 400), 20_000, 400_000);
}

/**
 * Swap-based simulated annealing over the movable wells.
 *
 * A move picks two movable wells with different treatments and exchanges them,
 * which preserves every treatment's total count by construction. Fixed control
 * wells are not in `slots` and therefore can never move.
 */
function anneal(
  geom: PlateGeometry,
  slots: Int32Array,
  seedLayout: Int32Array,
  levelCount: number,
  weights: CostWeights,
  annealing: AnnealingConfig,
  prev: PreviousPlate[],
  rng: Rng,
  grouping: LevelGrouping
): AnnealOutcome {
  const opt = new PlateOptimizer(
    geom,
    slots,
    Int32Array.from(seedLayout),
    levelCount,
    weights,
    prev,
    grouping.groupOf,
    grouping.rankOf,
    grouping.groupCount
  );
  const seedCost = opt.cost();
  const N = slots.length;
  const iterations = resolveIterations(annealing, N);

  if (N < 2 || levelCount < 2 || iterations === 0) {
    return { tAt: opt.tAt, cost: seedCost, seedCost, acceptedMoves: 0, iterations: 0 };
  }

  // Temperature calibration from probe moves.
  let t0: number;
  if (typeof annealing.initialTemperature === 'number' && annealing.initialTemperature > 0) {
    t0 = annealing.initialTemperature;
  } else {
    let sum = 0;
    let count = 0;
    const probe = createRng(deriveSeed(rng.seed, 'probe'));
    for (let k = 0; k < 400; k++) {
      const a = probe.int(N);
      const b = probe.int(N);
      if (a === b || opt.tAt[slots[a]] === opt.tAt[slots[b]]) continue;
      sum += Math.abs(opt.evaluateSwap(a, b));
      count += 1;
    }
    t0 = count > 0 ? Math.max(sum / count, 1e-9) : 1e-6;
  }
  const tEnd =
    typeof annealing.finalTemperature === 'number' && annealing.finalTemperature > 0
      ? Math.min(annealing.finalTemperature, t0)
      : t0 / 1000;
  const cooling = Math.pow(tEnd / t0, 1 / Math.max(1, iterations));

  let current = seedCost;
  let best = current;
  let bestLayout = Int32Array.from(opt.tAt);
  let accepted = 0;
  let temperature = t0;

  for (let it = 0; it < iterations; it++) {
    temperature *= cooling;
    const a = rng.int(N);
    let b = rng.int(N);
    let tries = 0;
    while ((a === b || opt.tAt[slots[a]] === opt.tAt[slots[b]]) && tries < 8) {
      b = rng.int(N);
      tries += 1;
    }
    if (a === b || opt.tAt[slots[a]] === opt.tAt[slots[b]]) continue;

    const delta = opt.evaluateSwap(a, b);
    if (delta <= 0 || rng.next() < Math.exp(-delta / temperature)) {
      opt.commitSwap(a, b);
      current += delta;
      accepted += 1;
      if (current < best - 1e-12) {
        best = current;
        bestLayout = Int32Array.from(opt.tAt);
      }
    }
  }

  // Authoritative, drift-free cost for the layout we are returning.
  opt.tAt = bestLayout;
  opt.recompute();
  return {
    tAt: bestLayout,
    cost: opt.cost(),
    seedCost,
    acceptedMoves: accepted,
    iterations
  };
}

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

function associationStat(
  covariate: AssociationStat['covariate'],
  label: string,
  values: Float64Array,
  slots: Int32Array,
  tAt: Int32Array,
  levelCount: number
): AssociationStat {
  const N = slots.length;
  const sums = new Float64Array(levelCount);
  const counts = new Float64Array(levelCount);
  let grand = 0;
  let sq = 0;
  for (let s = 0; s < N; s++) {
    const i = slots[s];
    const t = tAt[i];
    const v = values[i];
    grand += v;
    sq += v * v;
    if (t < 0) continue;
    sums[t] += v;
    counts[t] += 1;
  }
  let groups = 0;
  let ssb = 0;
  for (let t = 0; t < levelCount; t++) {
    if (counts[t] <= 0) continue;
    groups += 1;
    ssb += (sums[t] * sums[t]) / counts[t];
  }
  const correction = N > 0 ? (grand * grand) / N : 0;
  ssb = Math.max(0, ssb - correction);
  const sst = Math.max(0, sq - correction);
  const ssw = Math.max(0, sst - ssb);
  const df1 = Math.max(0, groups - 1);
  const df2 = Math.max(0, N - groups);
  const eta2 = sst > 0 ? clampNumber(ssb / sst, 0, 1) : 0;
  const f = df1 > 0 && df2 > 0 && ssw > 0 ? ssb / df1 / (ssw / df2) : 0;
  const pValue = df1 > 0 && df2 > 0 ? fPValue(f, df1, df2) : 1;
  return { covariate, label, eta2, f, df1, df2, pValue, verdict: verdictFromP(pValue) };
}

function imbalanceStat(
  label: string,
  counts: Float64Array,
  expected: Float64Array,
  levelCount: number,
  cellCount: number
): ImbalanceStat {
  let chi2 = 0;
  let maxDev = 0;
  let usedCells = 0;
  let usedLevels = 0;
  const levelUsed = new Uint8Array(levelCount);
  const cellUsed = new Uint8Array(cellCount);
  for (let t = 0; t < levelCount; t++) {
    for (let c = 0; c < cellCount; c++) {
      const idx = t * cellCount + c;
      const e = expected[idx];
      if (e <= 0) continue;
      levelUsed[t] = 1;
      cellUsed[c] = 1;
      const d = counts[idx] - e;
      if (Math.abs(d) > maxDev) maxDev = Math.abs(d);
      chi2 += (d * d) / e;
    }
  }
  for (let t = 0; t < levelCount; t++) usedLevels += levelUsed[t];
  for (let c = 0; c < cellCount; c++) usedCells += cellUsed[c];
  const df = Math.max(1, (usedLevels - 1) * (usedCells - 1));
  const pValue = chiSquarePValue(chi2, df);
  return {
    label,
    chiSquare: chi2,
    df,
    pValue,
    normalized: chi2 / df,
    maxCellDeviation: maxDev,
    verdict: verdictFromP(pValue)
  };
}

function spreadPerCell(
  counts: Float64Array,
  levelCount: number,
  cellCount: number,
  labelFor: (c: number) => string
): { index: number; label: string; min: number; max: number }[] {
  const out: { index: number; label: string; min: number; max: number }[] = [];
  for (let c = 0; c < cellCount; c++) {
    let min = Infinity;
    let max = -Infinity;
    for (let t = 0; t < levelCount; t++) {
      const v = counts[t * cellCount + c];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    out.push({
      index: c,
      label: labelFor(c),
      min: isFinite(min) ? min : 0,
      max: isFinite(max) ? max : 0
    });
  }
  return out;
}

function controlSpacingStats(
  geom: PlateGeometry,
  controls: ControlSpec[],
  wellsByControl: number[][]
): ControlSpacingStat[] {
  return controls.map((c, i) => {
    const wells = wellsByControl[i] ?? [];
    let minPair = Infinity;
    let nnSum = 0;
    const rowsSeen = new Set<number>();
    const colsSeen = new Set<number>();
    for (let a = 0; a < wells.length; a++) {
      rowsSeen.add(geom.rowOf[wells[a]]);
      colsSeen.add(geom.colOf[wells[a]]);
      let nn = Infinity;
      for (let b = 0; b < wells.length; b++) {
        if (a === b) continue;
        const d = wellDistance(geom, wells[a], wells[b]);
        if (d < nn) nn = d;
        if (d < minPair) minPair = d;
      }
      if (isFinite(nn)) nnSum += nn;
    }
    return {
      controlId: c.id,
      label: c.label,
      kind: c.kind,
      count: wells.length,
      minPairDistance: isFinite(minPair) ? minPair : 0,
      meanNearestNeighbor: wells.length > 1 ? nnSum / wells.length : 0,
      rowCoverage: geom.rows > 0 ? rowsSeen.size / geom.rows : 0,
      columnCoverage: geom.cols > 0 ? colsSeen.size / geom.cols : 0
    };
  });
}

/** Classifies the row/column structure the layout was built from. */
/**
 * Two-sided p-value for a Pearson correlation, via the t transform
 * `t = r sqrt((n-2)/(1-r²))` on n − 2 degrees of freedom.
 */
function correlationPValue(r: number, n: number): number {
  if (n < 3) return 1;
  const rr = Math.min(0.9999999999, Math.abs(r));
  const denom = 1 - rr * rr;
  if (!(denom > 0)) return 0;
  const t = rr * Math.sqrt((n - 2) / denom);
  // The square of a t on df is an F(1, df), so the existing F tail serves.
  return fPValue(t * t, 1, n - 2);
}

/**
 * Per-curve diagnostics: does the dose ordering of each group carry positional
 * information, and are the group's wells spread over the plate?
 *
 * @param grouping Level → group mapping for this plate.
 * @param geom Plate geometry.
 * @param slots Movable well indices.
 * @param tAt Level occupying each well.
 * @param levels The plate's design levels.
 * @returns One entry per curve that actually placed wells on this plate.
 */
function groupDiagnostics(
  grouping: LevelGrouping,
  geom: PlateGeometry,
  slots: Int32Array,
  tAt: Int32Array,
  levels: DesignLevel[]
): GroupDiagnostics[] {
  const G = grouping.groupCount;
  if (G === 0) return [];

  const wells: number[][] = Array.from({ length: G }, () => []);
  const ranks: number[][] = Array.from({ length: G }, () => []);
  const levelsSeen: Set<number>[] = Array.from({ length: G }, () => new Set<number>());

  for (let sIdx = 0; sIdx < slots.length; sIdx++) {
    const i = slots[sIdx];
    const t = tAt[i];
    if (t < 0 || t >= levels.length) continue;
    const g = grouping.groupOf[t];
    if (g < 0) continue;
    wells[g].push(i);
    ranks[g].push(grouping.rankOf[t]);
    levelsSeen[g].add(t);
  }

  const out: GroupDiagnostics[] = [];
  for (let g = 0; g < G; g++) {
    const idx = wells[g];
    if (idx.length === 0) continue;
    const n = idx.length;

    const doseGradients: DoseGradientStat[] = [];
    for (let c = 0; c < COVARIATE_COUNT; c++) {
      let sr = 0;
      let sx = 0;
      let srr = 0;
      let sxx = 0;
      let srx = 0;
      for (let k = 0; k < n; k++) {
        const r = ranks[g][k];
        const x = covariateAt(geom, c, idx[k]);
        sr += r;
        sx += x;
        srr += r * r;
        sxx += x * x;
        srx += r * x;
      }
      const varR = n * srr - sr * sr;
      const varX = n * sxx - sx * sx;
      if (!(varR > 1e-12) || !(varX > 1e-12)) continue;
      const r = (n * srx - sr * sx) / Math.sqrt(varR * varX);
      const pValue = correlationPValue(r, n);
      doseGradients.push({
        covariate: COVARIATE_LABELS[c],
        label: `Dose step vs ${COVARIATE_LABELS[c] === 'edgeDistance' ? 'distance to edge' : COVARIATE_LABELS[c] === 'dispenseOrder' ? 'dispense order' : COVARIATE_LABELS[c]}`,
        r,
        n,
        pValue,
        verdict: verdictFromP(pValue)
      });
    }

    // Row / column spread of the whole curve, as a χ² against a flat expectation.
    const rowCount = new Float64Array(geom.rows);
    const colCount = new Float64Array(geom.cols);
    const rowCap = new Float64Array(geom.rows);
    const colCap = new Float64Array(geom.cols);
    for (const i of idx) {
      rowCount[geom.rowOf[i]] += 1;
      colCount[geom.colOf[i]] += 1;
    }
    for (let sIdx = 0; sIdx < slots.length; sIdx++) {
      rowCap[geom.rowOf[slots[sIdx]]] += 1;
      colCap[geom.colOf[slots[sIdx]]] += 1;
    }
    const share = slots.length > 0 ? n / slots.length : 0;
    const rowExpected = Array.from(rowCap, (cap) => share * cap);
    const colExpected = Array.from(colCap, (cap) => share * cap);

    const chi = (obs: Float64Array, exp: number[]) => {
      let chi2 = 0;
      let df = 0;
      let maxDev = 0;
      for (let k = 0; k < obs.length; k++) {
        if (exp[k] <= 0) continue;
        const d = obs[k] - exp[k];
        chi2 += (d * d) / exp[k];
        df += 1;
        if (Math.abs(d) > maxDev) maxDev = Math.abs(d);
      }
      df = Math.max(1, df - 1);
      const pValue = chiSquarePValue(chi2, df);
      return {
        chiSquare: chi2,
        df,
        pValue,
        normalized: chi2 / df,
        maxCellDeviation: maxDev,
        verdict: verdictFromP(pValue)
      };
    };

    const rowBalance: ImbalanceStat = { label: `${grouping.groups[g].label} across rows`, ...chi(rowCount, rowExpected) };
    const columnBalance: ImbalanceStat = {
      label: `${grouping.groups[g].label} across columns`,
      ...chi(colCount, colExpected)
    };

    let rowsHit = 0;
    let colsHit = 0;
    for (let k = 0; k < geom.rows; k++) if (rowCount[k] > 0) rowsHit += 1;
    for (let k = 0; k < geom.cols; k++) if (colCount[k] > 0) colsHit += 1;

    out.push({
      groupId: grouping.groups[g].id,
      label: grouping.groups[g].label,
      levelCount: levelsSeen[g].size,
      wellCount: n,
      doseGradients,
      rowBalance,
      columnBalance,
      rowCoverage: geom.rows > 0 ? rowsHit / geom.rows : 0,
      columnCoverage: geom.cols > 0 ? colsHit / geom.cols : 0,
      verdict: worstVerdict([
        ...doseGradients.map((d) => d.verdict),
        rowBalance.verdict,
        columnBalance.verdict
      ])
    });
  }
  return out;
}

function classifyDesign(
  levelCount: number,
  geom: PlateGeometry,
  seedDesign: ResolvedRandomizationConfig['seedDesign']
): { regime: PlateDiagnostics['designRegime']; note: string } {
  const L = levelCount;
  const { rows, cols } = geom;
  if (seedDesign === 'random') {
    return {
      regime: 'unstructured',
      note: 'Unstructured randomization; row/column balance is enforced by the annealer alone.'
    };
  }
  if (L === rows && L === cols) {
    return {
      regime: 'complete-latin',
      note: `Complete ${L}x${L} Latin square: every treatment occurs exactly once per row and column.`
    };
  }
  if (L > 0 && rows % L === 0 && cols % L === 0) {
    return {
      regime: 'replicated-latin',
      note:
        `Replicated Latin square: ${L} treatments tile the ${rows}x${cols} plate exactly, ` +
        `giving ${cols / L} occurrences per row and ${rows / L} per column.`
    };
  }
  const perRowLo = Math.floor(cols / L);
  const perColLo = Math.floor(rows / L);
  return {
    regime: 'youden-incomplete',
    note:
      `${L} treatments do not divide the ${rows}x${cols} plate, so an incomplete (Youden-type) ` +
      `cyclic rectangle is used: each treatment occurs ${perRowLo}-${perRowLo + 1} times per row ` +
      `and ${perColLo}-${perColLo + 1} times per column, which is the best achievable balance.`
  };
}

// ---------------------------------------------------------------------------
// Well construction
// ---------------------------------------------------------------------------

function buildWell(
  payload: WellPayload,
  plateIndex: number,
  writeReplicate: boolean
): Well {
  const well: Well = {};
  if (payload.cellType) well.cellType = payload.cellType;
  if (payload.compound) well.compound = payload.compound;
  if (payload.concentration) well.concentration = payload.concentration;
  if (payload.concentrationUnits) well.concentrationUnits = payload.concentrationUnits;
  if (typeof payload.dilutionStep === 'number') well.dilutionStep = payload.dilutionStep;
  if (typeof payload.replicate === 'number') well.replicate = payload.replicate;
  else if (writeReplicate) well.replicate = plateIndex + 1;
  if (payload.titrationId) well.titrationId = payload.titrationId;
  return well;
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Generates blocked, row-column balanced, edge-aware randomized layouts for one
 * or more assay plates.
 *
 * Deterministic: the same `(input, seed)` always yields the same result. Pass no
 * seed and one is generated with {@link generateSeed} and returned in
 * `result.seed`, so the run stays reproducible afterwards.
 *
 * @param input caller configuration; only `treatments` is required
 * @param seed master seed — omit to generate a fresh one
 * @returns layouts, per-plate diagnostics, cross-plate verification, the
 *   resolved config, and the seed
 *
 * @example
 * const result = randomizePlates({
 *   dimensions: { rows: 8, cols: 12 },
 *   plates: 3,
 *   treatments: [{ id: 'A', label: 'Cpd A' }, { id: 'B', label: 'Cpd B' }],
 *   controls: [{ id: 'pos', label: 'Positive', kind: 'positive', wellsPerPlate: 8 }],
 *   edgeMode: 'both'
 * }, 'k7q2-m3xd-9fpr');
 * result.plates[0].wells; // Record<string, Well>, drops into plate state
 */
export function randomizePlates(
  input: RandomizationInput,
  seed?: string
): RandomizationResult {
  const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const masterSeed = seed && seed.trim() ? seed.trim() : generateSeed();
  const config = resolveRandomizationConfig(input);
  const warnings: string[] = [];

  const geom = buildPlateGeometry(
    config.dimensions,
    config.edgeRingDepth,
    config.dispenseOrder,
    config.blockGrid
  );

  const idByWell = new Map<string, number>();
  geom.wellIds.forEach((id, i) => idByWell.set(id, i));
  const excluded = new Set<number>();
  for (const wid of config.excludedWells) {
    const idx = idByWell.get(wid.trim().toUpperCase());
    if (idx === undefined) {
      warnings.push(`Excluded well "${wid}" is not on this plate; ignored.`);
      continue;
    }
    excluded.add(idx);
  }

  if (config.treatments.length === 0) {
    warnings.push('No treatments supplied; the plate will contain only controls and blanks.');
  }

  const plates: PlateLayout[] = [];
  /** Per plate: the level id occupying each well, for cross-plate comparison. */
  const plateLevelIds: (string | null)[][] = [];
  const plateSlots: Int32Array[] = [];

  // Controls are planned once by default so their positions are identical on
  // every plate — a prerequisite for per-plate spatial (B-score) normalization.
  const sharedControlPlan = config.varyControlPositions
    ? null
    : planControls(geom, config, excluded, createRng(deriveSeed(masterSeed, 'controls')), warnings);

  // Which plates each curve appears on, when the caller asked for fewer than all.
  const groupPlates = assignGroupsToPlates(
    config,
    createRng(deriveSeed(masterSeed, 'group-plates')),
    warnings
  );

  const legendCounts = new Map<string, number>();

  for (let p = 0; p < config.plates; p++) {
    const plateSeed = deriveSeed(masterSeed, `plate-${p}`);

    const controlPlan =
      sharedControlPlan ??
      planControls(
        geom,
        config,
        excluded,
        createRng(deriveSeed(plateSeed, 'controls')),
        p === 0 ? warnings : []
      );

    // Movable wells: everything that is neither excluded nor a fixed control.
    const slotList: number[] = [];
    for (let i = 0; i < geom.n; i++) {
      if (excluded.has(i)) continue;
      if (controlPlan.ownerOf.has(i)) continue;
      slotList.push(i);
    }
    const slots = Int32Array.from(slotList);

    const plateTreatments = applyGroupPlacement(
      treatmentsForPlate(config.treatments, p, config, groupPlates),
      config
    );
    const { levels, targets } = allocateWells(
      plateTreatments,
      slots.length,
      config.fillEmptyWells,
      createRng(deriveSeed(plateSeed, 'alloc')),
      p === 0 ? warnings : []
    );
    const L = levels.length;
    const grouping = buildLevelGrouping(levels, config.groups);

    // Map already-generated plates into this plate's level index space.
    const levelIndexById = new Map<string, number>();
    levels.forEach((lv, i) => levelIndexById.set(lv.id, i));
    const prev: PreviousPlate[] = [];
    if (config.replicateStrategy !== 'independent') {
      for (const ids of plateLevelIds) {
        const levelAt = new Int32Array(geom.n).fill(-1);
        for (let i = 0; i < geom.n; i++) {
          const id = ids[i];
          if (id === null) continue;
          const mapped = levelIndexById.get(id);
          levelAt[i] = mapped === undefined ? -1 : mapped;
        }
        prev.push({ levelAt });
      }
    }

    const weights = effectiveWeights(config, prev.length);

    // --- Seed layout -------------------------------------------------------
    let seedLayout: Int32Array;
    if (config.replicateStrategy === 'rotated' && p > 0 && plates.length > 0) {
      const sourceIds = plateLevelIds[p - 1];
      const source = new Int32Array(geom.n).fill(-1);
      for (let i = 0; i < geom.n; i++) {
        const id = sourceIds[i];
        if (id === null) continue;
        const mapped = levelIndexById.get(id);
        source[i] = mapped === undefined ? -1 : mapped;
      }
      seedLayout = transformLayout(
        geom,
        source,
        slots,
        targets,
        L,
        p,
        createRng(deriveSeed(plateSeed, 'transform'))
      );
    } else {
      seedLayout = buildSeedLayout(
        geom,
        slots,
        targets,
        L,
        config.seedDesign,
        createRng(deriveSeed(plateSeed, 'square'))
      );
    }

    // --- Annealing (with restarts) ----------------------------------------
    const restarts = clampNumber(Math.round(config.annealing.restarts ?? 1), 1, 50);
    let bestOutcome: AnnealOutcome | null = null;
    for (let r = 0; r < restarts; r++) {
      const restartRng = createRng(deriveSeed(plateSeed, `anneal-${r}`));
      const start =
        r === 0
          ? seedLayout
          : config.replicateStrategy === 'rotated' && p > 0
            ? seedLayout
            : buildSeedLayout(
                geom,
                slots,
                targets,
                L,
                config.seedDesign,
                createRng(deriveSeed(plateSeed, `square-${r}`))
              );
      const outcome = anneal(
        geom,
        slots,
        start,
        L,
        weights,
        config.annealing,
        prev,
        restartRng,
        grouping
      );
      if (!bestOutcome || outcome.cost < bestOutcome.cost) bestOutcome = outcome;
    }
    const final = bestOutcome ?? {
      tAt: seedLayout,
      cost: 0,
      seedCost: 0,
      acceptedMoves: 0,
      iterations: 0
    };
    const tAt = final.tAt;

    // --- Materialize -------------------------------------------------------
    const wells: Record<string, Well> = {};
    const assignments: Record<string, string | null> = {};
    const controlWells: Record<string, string> = {};
    const fixedWells: string[] = [];
    const levelIds: (string | null)[] = new Array(geom.n).fill(null);

    for (let i = 0; i < geom.n; i++) {
      const wellId = geom.wellIds[i];
      const controlIdx = controlPlan.ownerOf.get(i);
      if (controlIdx !== undefined) {
        const spec = config.controls[controlIdx];
        wells[wellId] = buildWell(spec, p, config.writeReplicateFromPlateIndex);
        assignments[wellId] = spec.id;
        controlWells[wellId] = spec.id;
        fixedWells.push(wellId);
        legendCounts.set(spec.id, (legendCounts.get(spec.id) ?? 0) + 1);
        continue;
      }
      if (excluded.has(i)) {
        assignments[wellId] = null;
        fixedWells.push(wellId);
        continue;
      }
      const t = tAt[i];
      if (t < 0 || t >= L) {
        assignments[wellId] = null;
        continue;
      }
      const level = levels[t];
      levelIds[i] = level.id;
      if (level.isFiller || !level.spec) {
        assignments[wellId] = null;
        continue;
      }
      wells[wellId] = buildWell(level.spec, p, config.writeReplicateFromPlateIndex);
      assignments[wellId] = level.id;
      legendCounts.set(level.id, (legendCounts.get(level.id) ?? 0) + 1);
    }

    // --- Diagnostics -------------------------------------------------------
    const optimizer = new PlateOptimizer(
      geom,
      slots,
      Int32Array.from(tAt),
      L,
      weights,
      prev,
      grouping.groupOf,
      grouping.rankOf,
      grouping.groupCount
    );
    const cost = optimizer.breakdown();

    const rowValues = new Float64Array(geom.n);
    const colValues = new Float64Array(geom.n);
    for (let i = 0; i < geom.n; i++) {
      rowValues[i] = geom.rowOf[i];
      colValues[i] = geom.colOf[i];
    }

    const associations: AssociationStat[] = [
      associationStat('row', 'Treatment vs row', rowValues, slots, tAt, L),
      associationStat('column', 'Treatment vs column', colValues, slots, tAt, L),
      associationStat(
        'edgeDistance',
        'Treatment vs distance to edge',
        geom.edgeDistance,
        slots,
        tAt,
        L
      )
    ];
    if (config.dispenseOrder !== 'none') {
      associations.push(
        associationStat(
          'dispenseOrder',
          `Treatment vs dispense order (${config.dispenseOrder})`,
          geom.dispenseRank,
          slots,
          tAt,
          L
        )
      );
    }

    // Recount for the diagnostic tables (independent of the optimizer state).
    const rowCount = new Float64Array(L * geom.rows);
    const colCount = new Float64Array(L * geom.cols);
    const blkCount = new Float64Array(L * geom.blockCount);
    const edgeCount = new Float64Array(L);
    const levelTotals = new Float64Array(L);
    const rowCap = new Float64Array(geom.rows);
    const colCap = new Float64Array(geom.cols);
    const blkCap = new Float64Array(geom.blockCount);
    let edgeCap = 0;
    for (let s = 0; s < slots.length; s++) {
      const i = slots[s];
      rowCap[geom.rowOf[i]] += 1;
      colCap[geom.colOf[i]] += 1;
      blkCap[geom.blockOf[i]] += 1;
      if (geom.isEdge[i]) edgeCap += 1;
      const t = tAt[i];
      if (t < 0) continue;
      levelTotals[t] += 1;
      rowCount[t * geom.rows + geom.rowOf[i]] += 1;
      colCount[t * geom.cols + geom.colOf[i]] += 1;
      blkCount[t * geom.blockCount + geom.blockOf[i]] += 1;
      if (geom.isEdge[i]) edgeCount[t] += 1;
    }
    const N = slots.length || 1;
    const eRow = new Float64Array(L * geom.rows);
    const eCol = new Float64Array(L * geom.cols);
    const eBlk = new Float64Array(L * geom.blockCount);
    const eEdge = new Float64Array(L * 2);
    const edgeObs = new Float64Array(L * 2);
    for (let t = 0; t < L; t++) {
      const share = levelTotals[t] / N;
      for (let r = 0; r < geom.rows; r++) eRow[t * geom.rows + r] = share * rowCap[r];
      for (let c = 0; c < geom.cols; c++) eCol[t * geom.cols + c] = share * colCap[c];
      for (let b = 0; b < geom.blockCount; b++) eBlk[t * geom.blockCount + b] = share * blkCap[b];
      eEdge[t * 2] = share * edgeCap;
      eEdge[t * 2 + 1] = share * (N - edgeCap);
      edgeObs[t * 2] = edgeCount[t];
      edgeObs[t * 2 + 1] = levelTotals[t] - edgeCount[t];
    }

    const rowBalance = imbalanceStat('Row balance', rowCount, eRow, L, geom.rows);
    const columnBalance = imbalanceStat('Column balance', colCount, eCol, L, geom.cols);
    const blockBalance = imbalanceStat('Block balance', blkCount, eBlk, L, geom.blockCount);
    const edgeBalance = imbalanceStat(
      `Edge ring (depth ${config.edgeRingDepth}) vs interior`,
      edgeObs,
      eEdge,
      L,
      2
    );

    const edgeRows: EdgeBalanceRow[] = levels.map((lv, t) => ({
      treatmentId: lv.id,
      label: lv.label,
      edgeCount: edgeCount[t],
      interiorCount: levelTotals[t] - edgeCount[t],
      expectedEdgeCount: eEdge[t * 2],
      deviation: edgeCount[t] - eEdge[t * 2]
    }));

    const treatmentCounts: Record<string, number> = {};
    levels.forEach((lv, t) => {
      treatmentCounts[lv.id] = levelTotals[t];
    });

    const { regime, note } = classifyDesign(L, geom, config.seedDesign);
    let emptyWells = 0;
    for (let t = 0; t < L; t++) if (levels[t].isFiller) emptyWells += levelTotals[t];

    const heatmap: HeatmapCell[][] = [];
    for (let r = 0; r < geom.rows; r++) {
      const rowCells: HeatmapCell[] = [];
      for (let c = 0; c < geom.cols; c++) {
        const i = r * geom.cols + c;
        const wellId = geom.wellIds[i];
        const controlIdx = controlPlan.ownerOf.get(i);
        const isExcluded = excluded.has(i);
        const t = tAt[i];
        const level = t >= 0 && t < L ? levels[t] : undefined;
        const isControl = controlIdx !== undefined;
        const control = isControl ? config.controls[controlIdx] : undefined;
        const colorIndex = isControl
          ? config.treatments.length + controlIdx
          : level && !level.isFiller
            ? config.treatments.findIndex((tr) => tr.id === level.id)
            : -1;
        rowCells.push({
          wellId,
          row: r,
          col: c,
          entityId: isControl ? control!.id : level && !level.isFiller ? level.id : null,
          label: isControl ? control!.label : level ? level.label : '',
          colorIndex,
          isControl,
          controlKind: control?.kind,
          isEdge: geom.isEdge[i] === 1,
          edgeDistance: geom.edgeDistance[i],
          dispenseRank: geom.dispenseRank[i],
          excluded: isExcluded,
          empty: !isControl && (isExcluded || !level || level.isFiller)
        });
      }
      heatmap.push(rowCells);
    }

    const diagnostics: PlateDiagnostics = {
      plateIndex: p,
      plateLabel: config.plateLabels[p],
      designRegime: regime,
      designNote: note,
      assignableWells: slots.length,
      controlWells: controlPlan.ownerOf.size,
      emptyWells,
      excludedWells: excluded.size,
      treatmentCounts,
      associations,
      rowBalance,
      columnBalance,
      blockBalance,
      edgeBalance,
      edgeRows,
      groups: groupDiagnostics(grouping, geom, slots, tAt, levels),
      rowSpread: spreadPerCell(rowCount, L, geom.rows, (c) => wellIdFor(c, 0).replace(/\d+$/, '')),
      columnSpread: spreadPerCell(colCount, L, geom.cols, (c) => String(c + 1)),
      controlSpacing: controlSpacingStats(geom, config.controls, controlPlan.wellsByControl),
      cost,
      verdict: worstVerdict([
        ...associations.map((a) => a.verdict),
        rowBalance.verdict,
        columnBalance.verdict,
        config.edgeMode === 'none' ? 'ok' : edgeBalance.verdict
      ])
    };

    plates.push({
      plateIndex: p,
      plateLabel: config.plateLabels[p],
      wells,
      assignments,
      controlWells,
      fixedWells,
      heatmap,
      diagnostics,
      plateSeed
    });
    plateLevelIds.push(levelIds);
    plateSlots.push(slots);
  }

  const crossPlate = computeCrossPlateDiagnostics(
    geom,
    plateLevelIds,
    plateSlots,
    config.groups.filter((g) => g.isCurve)
  );

  for (const plate of plates) {
    if (plate.diagnostics.verdict === 'confounded') {
      warnings.push(
        `${plate.plateLabel}: a residual treatment-position association was detected ` +
          `after optimization — try more iterations or fewer fixed constraints.`
      );
    }
  }
  if (crossPlate.verdict !== 'ok' && plates.length > 1) {
    warnings.push(
      'Replicate plates are more similar than chance; increase the ' +
        'crossPlateDecorrelation weight or the annealing iterations.'
    );
  }

  const legend: LegendEntry[] = [
    ...config.treatments.map((t, i) => ({
      id: t.id,
      label: t.label,
      colorIndex: i,
      isControl: false,
      wellsPerPlate: (legendCounts.get(t.id) ?? 0) / config.plates
    })),
    ...config.controls.map((c, i) => ({
      id: c.id,
      label: c.label,
      colorIndex: config.treatments.length + i,
      isControl: true,
      kind: c.kind,
      wellsPerPlate: (legendCounts.get(c.id) ?? 0) / config.plates
    }))
  ];

  const finished = typeof performance !== 'undefined' ? performance.now() : Date.now();

  return {
    seed: masterSeed,
    config,
    plates,
    crossPlate,
    legend,
    warnings,
    elapsedMs: finished - started
  };
}

/**
 * Regenerates a layout from an audit record. Exactly equivalent to
 * `randomizePlates(config, seed)` — provided as a named, self-documenting call
 * for the "reproduce this experiment" path.
 */
export function reproduceLayout(
  seed: string,
  config: ResolvedRandomizationConfig
): RandomizationResult {
  return randomizePlates(config, seed);
}

/**
 * Verifies that replicate plates do not carry the same spatial pattern.
 * Reports Cohen's κ per plate pair — κ ≈ 0 means the plates agree no more than
 * chance, which is exactly what prevents a spatial artifact from aliasing
 * identically with a treatment effect across replicates.
 */
function computeCrossPlateDiagnostics(
  geom: PlateGeometry,
  plateLevelIds: (string | null)[][],
  plateSlots: Int32Array[],
  groups: TreatmentGroup[]
): CrossPlateDiagnostics {
  const pairs: PlatePairAgreement[] = [];
  const P = plateLevelIds.length;

  for (let a = 0; a < P; a++) {
    for (let b = a + 1; b < P; b++) {
      const idsA = plateLevelIds[a];
      const idsB = plateLevelIds[b];
      const slotsA = new Set<number>(Array.from(plateSlots[a]));
      const shared: number[] = [];
      for (const i of Array.from(plateSlots[b])) {
        // Filler is not a treatment; counting two plates that are both blank at
        // a well as "agreement" makes a sparse design look aliased when it is
        // not — and a design that repeats each curve on a subset of the plates
        // is mostly filler by construction.
        if (
          slotsA.has(i) &&
          idsA[i] !== null &&
          idsB[i] !== null &&
          idsA[i] !== FILLER_LEVEL_ID &&
          idsB[i] !== FILLER_LEVEL_ID
        ) {
          shared.push(i);
        }
      }
      const n = shared.length;
      if (n === 0) {
        pairs.push({ plateA: a, plateB: b, agreement: 0, expected: 0, kappa: 0, verdict: 'ok' });
        continue;
      }
      let match = 0;
      const countA = new Map<string, number>();
      const countB = new Map<string, number>();
      for (const i of shared) {
        const ida = idsA[i] as string;
        const idb = idsB[i] as string;
        if (ida === idb) match += 1;
        countA.set(ida, (countA.get(ida) ?? 0) + 1);
        countB.set(idb, (countB.get(idb) ?? 0) + 1);
      }
      const agreement = match / n;
      let expected = 0;
      for (const [id, ca] of countA) {
        const cb = countB.get(id) ?? 0;
        expected += (ca / n) * (cb / n);
      }
      const kappa = expected < 1 ? (agreement - expected) / (1 - expected) : 0;
      // Standard error of κ under the null, used for the verdict.
      const se = expected < 1 ? Math.sqrt(expected / (n * (1 - expected))) : 0;
      const z = se > 0 ? kappa / se : 0;
      pairs.push({
        plateA: a,
        plateB: b,
        agreement,
        expected,
        kappa,
        verdict: z > 3 ? 'confounded' : z > 2 ? 'borderline' : 'ok'
      });
    }
  }

  const kappas = pairs.map((p) => p.kappa);
  const meanKappa = kappas.length ? kappas.reduce((s, v) => s + v, 0) / kappas.length : 0;
  const maxKappa = kappas.length ? Math.max(...kappas) : 0;

  // Replication: on how many plates does each treatment appear?
  const seen = new Map<string, Set<number>>();
  plateLevelIds.forEach((ids, p) => {
    for (const id of ids) {
      if (id === null || id === FILLER_LEVEL_ID) continue;
      if (!seen.has(id)) seen.set(id, new Set());
      seen.get(id)!.add(p);
    }
  });
  const reps = Array.from(seen.values()).map((s) => s.size);
  const meanTreatmentReplication = reps.length
    ? reps.reduce((s, v) => s + v, 0) / reps.length
    : 0;

  // How each dose curve was spread over the plate series — the evidence for
  // "the curve is repeated on another plate" (or deliberately is not).
  const groupCoverage: GroupPlateCoverage[] = groups.map((g) => {
    const wellsPerPlate = plateLevelIds.map((ids) => {
      let n = 0;
      for (const id of ids) if (id !== null && g.treatmentIds.includes(id)) n += 1;
      return n;
    });
    const levelsPerPlate = plateLevelIds.map((ids) => {
      const present = new Set<string>();
      for (const id of ids) if (id !== null && g.treatmentIds.includes(id)) present.add(id);
      return present.size;
    });
    const platesUsed = wellsPerPlate
      .map((n, i) => (n > 0 ? i : -1))
      .filter((i) => i >= 0);
    return {
      groupId: g.id,
      label: g.label,
      plates: platesUsed,
      wellsPerPlate,
      completeOnEveryPlate:
        platesUsed.length > 0 &&
        platesUsed.every((i) => levelsPerPlate[i] === g.treatmentIds.length)
    };
  });

  return {
    pairs,
    meanKappa,
    maxKappa,
    meanTreatmentReplication,
    groupCoverage,
    verdict: worstVerdict(pairs.map((p) => p.verdict))
  };
}

/**
 * Renders a compact, copy-pasteable audit summary of a run — the seed, the
 * config hash-relevant fields, and the headline diagnostics per plate.
 */
export function summarizeResult(result: RandomizationResult): string {
  const lines: string[] = [];
  lines.push(`Seed: ${result.seed}`);
  lines.push(
    `Plate: ${result.config.dimensions.rows}x${result.config.dimensions.cols}` +
      ` (${result.config.dimensions.rows * result.config.dimensions.cols} wells)` +
      ` x ${result.config.plates} plate(s)`
  );
  lines.push(
    `Design: ${result.config.seedDesign}, blocking=${result.config.blockMode}, ` +
      `replicates=${result.config.replicateStrategy}, edge=${result.config.edgeMode}` +
      ` (ring depth ${result.config.edgeRingDepth}), dispense=${result.config.dispenseOrder}`
  );
  lines.push(`Treatments: ${result.config.treatments.length}, controls: ${result.config.controls.length}`);
  const curves = result.config.groups.filter((g) => g.isCurve);
  if (curves.length > 0) {
    lines.push(
      `Dose curves: ${curves.length} (${curves.map((g) => `${g.label} x${g.treatmentIds.length}`).join(', ')}), ` +
        `placement=${result.config.groupPlacement}` +
        (result.config.blockMode === 'incomplete' ? `, ${result.config.groupsPerPlate} curve(s)/plate` : '')
    );
  }
  for (const plate of result.plates) {
    const d = plate.diagnostics;
    lines.push('');
    lines.push(`${plate.plateLabel} [${d.verdict}] — ${d.designNote}`);
    lines.push(
      `  wells: ${d.assignableWells} randomized, ${d.controlWells} fixed controls, ` +
        `${d.emptyWells} empty, ${d.excludedWells} excluded`
    );
    for (const a of d.associations) {
      lines.push(
        `  ${a.label}: eta2=${a.eta2.toFixed(4)} F(${a.df1},${a.df2})=${a.f.toFixed(3)} p=${a.pValue.toFixed(3)}`
      );
    }
    lines.push(
      `  row chi2=${d.rowBalance.chiSquare.toFixed(2)} (p=${d.rowBalance.pValue.toFixed(3)}), ` +
        `col chi2=${d.columnBalance.chiSquare.toFixed(2)} (p=${d.columnBalance.pValue.toFixed(3)}), ` +
        `edge chi2=${d.edgeBalance.chiSquare.toFixed(2)} (p=${d.edgeBalance.pValue.toFixed(3)})`
    );
    for (const g of d.groups) {
      const worst = g.doseGradients.reduce(
        (m, x) => (Math.abs(x.r) > Math.abs(m.r) ? x : m),
        { r: 0, covariate: 'row', label: 'none', n: 0, pValue: 1, verdict: 'ok' as Verdict }
      );
      lines.push(
        `  curve ${g.label} [${g.verdict}]: ${g.wellCount} wells, ${g.levelCount} dose(s), ` +
          `worst dose gradient r=${worst.r.toFixed(3)} vs ${worst.covariate} (p=${worst.pValue.toFixed(3)}), ` +
          `row/col coverage ${(g.rowCoverage * 100).toFixed(0)}%/${(g.columnCoverage * 100).toFixed(0)}%`
      );
    }
    lines.push(`  cost=${d.cost.total.toFixed(5)}`);
  }
  if (result.plates.length > 1) {
    lines.push('');
    lines.push(
      `Cross-plate: mean kappa=${result.crossPlate.meanKappa.toFixed(4)}, ` +
        `max kappa=${result.crossPlate.maxKappa.toFixed(4)} [${result.crossPlate.verdict}]`
    );
    for (const g of result.crossPlate.groupCoverage) {
      lines.push(
        `  ${g.label}: plates ${g.plates.map((i) => i + 1).join('/') || 'none'}, ` +
          `wells/plate ${g.wellsPerPlate.join('/')}` +
          (g.completeOnEveryPlate ? ', complete on every plate it uses' : ', SPLIT across plates')
      );
    }
  }
  if (result.warnings.length) {
    lines.push('');
    lines.push('Warnings:');
    for (const w of result.warnings) lines.push(`  - ${w}`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Dose-curve construction
// ---------------------------------------------------------------------------

/** One dose–response curve, as the caller describes it. */
export interface DoseCurveInput {
  /** Compound / peptide identifier. One curve per entry. */
  compoundId: string;
  /** Display label for the curve. Defaults to `compoundId`. */
  label?: string;
  /**
   * Dose points, highest first. Each becomes its own treatment, so the engine
   * randomizes doses independently while still treating the curve as a unit.
   */
  concentrations: number[];
  /** Units written to every well of the curve, e.g. `µM`. */
  concentrationUnits?: string;
  /** Optional cell type stamped on every well of the curve. */
  cellType?: string;
  /**
   * Wells each dose point occupies on a plate. Omit to let the allocator
   * decide, or leave it to `groupPlacement: 'split-across-plates'`, which pins
   * it to one well per plate.
   */
  wellsPerDose?: number;
}

/**
 * Expands dose–response curves into grouped {@link TreatmentSpec}s.
 *
 * This is the bridge between "four peptides at eight doses" and the design
 * engine's level model: it produces 32 treatments carrying `groupId`,
 * `groupOrder`, `concentration` and `dilutionStep`, so every dose is randomized
 * on its own while the curve stays a unit for blocking, balance and the
 * dose-gradient term.
 *
 * @param curves One entry per compound.
 * @returns Treatments, ordered curve by curve, dose by dose.
 *
 * @example
 * const treatments = buildDoseCurveTreatments([
 *   { compoundId: 'PEP-001', concentrations: [10, 3.3, 1.1, 0.37], concentrationUnits: 'µM' }
 * ]);
 * treatments.length;          // 4
 * treatments[0].groupId;      // 'PEP-001'
 * treatments[3].groupOrder;   // 3
 */
export function buildDoseCurveTreatments(curves: DoseCurveInput[]): TreatmentSpec[] {
  const out: TreatmentSpec[] = [];
  for (const curve of curves) {
    const groupId = curve.compoundId.trim();
    if (!groupId) continue;
    const groupLabel = curve.label?.trim() || groupId;
    const doses = curve.concentrations.filter((c) => Number.isFinite(c) && c > 0);
    doses.forEach((concentration, step) => {
      out.push({
        id: `${groupId}@${step}`,
        label: `${groupLabel} ${concentration}${curve.concentrationUnits ? ` ${curve.concentrationUnits}` : ''}`,
        groupId,
        groupLabel,
        groupOrder: step,
        compound: groupId,
        concentration: String(concentration),
        ...(curve.concentrationUnits ? { concentrationUnits: curve.concentrationUnits } : {}),
        ...(curve.cellType ? { cellType: curve.cellType } : {}),
        dilutionStep: step,
        ...(curve.wellsPerDose !== undefined && curve.wellsPerDose > 0
          ? { wellsPerPlate: Math.round(curve.wellsPerDose) }
          : {})
      });
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Self-check
// ---------------------------------------------------------------------------

function makeTreatments(n: number): TreatmentSpec[] {
  return range(n).map((i) => ({
    id: `T${i + 1}`,
    label: `Treatment ${i + 1}`,
    compound: `Cpd-${i + 1}`
  }));
}

/**
 * Runs the engine's built-in validation suite. There is no test runner in this
 * project, so this ships as a callable export: `selfCheck()` returns a list of
 * named assertions with pass/fail and a detail string.
 *
 * Covers determinism, seed sensitivity, exact treatment counts, ±1 row/column
 * balance, control wells staying fixed, edge stratification, cross-plate
 * decorrelation, and the statistical helpers.
 */
export function selfCheck(): SelfCheckResult {
  const checks: SelfCheckItem[] = [];
  const add = (name: string, passed: boolean, detail: string) =>
    checks.push({ name, passed, detail });

  // --- PRNG --------------------------------------------------------------
  {
    const a = createRng('abc');
    const b = createRng('abc');
    const c = createRng('abd');
    const va = range(5).map(() => a.next());
    const vb = range(5).map(() => b.next());
    const vc = range(5).map(() => c.next());
    add(
      'PRNG is reproducible',
      va.every((v, i) => v === vb[i]),
      `same seed -> ${va.map((v) => v.toFixed(6)).join(', ')}`
    );
    add(
      'PRNG is seed-sensitive',
      va.some((v, i) => v !== vc[i]),
      'different seeds produce different streams'
    );
    const inRange = range(2000).every(() => {
      const v = a.next();
      return v >= 0 && v < 1;
    });
    add('PRNG output stays in [0,1)', inRange, '2000 draws checked');
  }

  // --- Statistics --------------------------------------------------------
  {
    const p95 = chiSquarePValue(3.841, 1);
    const okChi = Math.abs(p95 - 0.05) < 0.005;
    add('chiSquarePValue matches the table', okChi, `chi2=3.841 df=1 -> p=${p95.toFixed(4)} (expect 0.05)`);
    const pf = fPValue(4.351, 1, 10);
    const okF = Math.abs(pf - 0.0635) < 0.01;
    add('fPValue matches the table', okF, `F(1,10)=4.351 -> p=${pf.toFixed(4)} (expect ~0.063)`);
  }

  // --- Determinism -------------------------------------------------------
  const baseConfig: RandomizationInput = {
    dimensions: { rows: 8, cols: 12 },
    plates: 3,
    treatments: makeTreatments(7),
    controls: [
      { id: 'pos', label: 'Positive', kind: 'positive', wellsPerPlate: 6, compound: 'POS' },
      { id: 'neg', label: 'Negative', kind: 'negative', wellsPerPlate: 6, compound: 'NEG' }
    ],
    edgeMode: 'both',
    edgeRingDepth: 1,
    dispenseOrder: 'column-major',
    annealing: { iterations: 12000, restarts: 1, initialTemperature: 'auto', finalTemperature: 'auto' }
  };

  const r1 = randomizePlates(baseConfig, 'self-check-seed');
  const r2 = randomizePlates(baseConfig, 'self-check-seed');
  const r3 = randomizePlates(baseConfig, 'a-different-seed');

  const sameLayout =
    JSON.stringify(r1.plates.map((p) => p.assignments)) ===
    JSON.stringify(r2.plates.map((p) => p.assignments));
  add('Same seed reproduces the layout exactly', sameLayout, 'assignments deep-equal across two runs');

  const differsBySeed =
    JSON.stringify(r1.plates[0].assignments) !== JSON.stringify(r3.plates[0].assignments);
  add('Different seed yields a different layout', differsBySeed, 'plate 1 assignments differ');

  // --- Treatment counts --------------------------------------------------
  {
    const counts = r1.plates[0].diagnostics.treatmentCounts;
    const values = r1.config.treatments.map((t) => counts[t.id] ?? 0);
    const min = Math.min(...values);
    const max = Math.max(...values);
    add(
      'Treatments split evenly when the count does not divide the plate',
      max - min <= 1,
      `7 treatments over ${r1.plates[0].diagnostics.assignableWells} wells -> counts ${values.join(',')}`
    );
    const total = values.reduce((s, v) => s + v, 0) + r1.plates[0].diagnostics.emptyWells;
    add(
      'Every assignable well is accounted for',
      total === r1.plates[0].diagnostics.assignableWells,
      `${total} == ${r1.plates[0].diagnostics.assignableWells}`
    );
  }

  // --- Row / column balance ----------------------------------------------
  {
    const d = r1.plates[0].diagnostics;
    const worstRow = Math.max(...d.rowSpread.map((s) => s.max - s.min));
    const worstCol = Math.max(...d.columnSpread.map((s) => s.max - s.min));
    add(
      'Row balance stays within the achievable spread',
      worstRow <= 2,
      `max per-row (max-min) treatment count spread = ${worstRow}`
    );
    add(
      'Column balance stays within the achievable spread',
      worstCol <= 2,
      `max per-column (max-min) treatment count spread = ${worstCol}`
    );
    add(
      'No residual treatment-position confound',
      d.associations.every((a) => a.verdict !== 'confounded'),
      d.associations.map((a) => `${a.covariate} eta2=${a.eta2.toFixed(4)} p=${a.pValue.toFixed(3)}`).join('; ')
    );
  }

  // --- Controls are fixed ------------------------------------------------
  {
    const ctrl0 = Object.keys(r1.plates[0].controlWells).sort();
    const ctrl1 = Object.keys(r1.plates[1].controlWells).sort();
    add(
      'Control wells are identical across plates',
      ctrl0.length > 0 && JSON.stringify(ctrl0) === JSON.stringify(ctrl1),
      `${ctrl0.length} control wells, e.g. ${ctrl0.slice(0, 4).join(', ')}`
    );
    const countOk =
      Object.values(r1.plates[0].controlWells).filter((v) => v === 'pos').length === 6 &&
      Object.values(r1.plates[0].controlWells).filter((v) => v === 'neg').length === 6;
    add('Control counts match the request', countOk, '6 positive + 6 negative per plate');
    const noOverlap = ctrl0.every((w) => !r1.plates[0].fixedWells.includes(w) === false);
    add('Control wells are excluded from the move set', noOverlap, 'all controls listed as fixed');
    const spacing = r1.plates[0].diagnostics.controlSpacing;
    add(
      'Control wells are spatially interleaved, not clustered',
      spacing.every((s) => s.count < 2 || s.minPairDistance >= 1.4),
      spacing
        .map((s) => `${s.label}: minPair=${s.minPairDistance.toFixed(2)} rowCov=${(s.rowCoverage * 100).toFixed(0)}%`)
        .join('; ')
    );
  }

  // --- Cross-plate decorrelation -----------------------------------------
  {
    const cp = r1.crossPlate;
    add(
      'Replicate plates are decorrelated',
      cp.maxKappa < 0.2,
      `max kappa=${cp.maxKappa.toFixed(4)}, mean=${cp.meanKappa.toFixed(4)} over ${cp.pairs.length} pair(s)`
    );
    const distinct =
      JSON.stringify(r1.plates[0].assignments) !== JSON.stringify(r1.plates[1].assignments);
    add('Replicate plates are not a reused fixed map', distinct, 'plate 1 != plate 2');
  }

  // --- Edge stratification -----------------------------------------------
  {
    const d = r1.plates[0].diagnostics;
    const worst = Math.max(...d.edgeRows.map((r) => Math.abs(r.deviation)));
    add(
      'Edge ring / interior counts are balanced per treatment',
      worst <= 1.5,
      `max |observed - expected| edge count = ${worst.toFixed(2)}`
    );
  }

  // --- Optimization actually improves the layout -------------------------
  {
    const optimized = randomizePlates(
      { ...baseConfig, plates: 1, annealing: { iterations: 20000, restarts: 1, initialTemperature: 'auto', finalTemperature: 'auto' } },
      'improvement-check'
    );
    const unoptimized = randomizePlates(
      {
        ...baseConfig,
        plates: 1,
        seedDesign: 'random',
        annealing: { iterations: 0, restarts: 1, initialTemperature: 'auto', finalTemperature: 'auto' }
      },
      'improvement-check'
    );
    add(
      'Annealing lowers the cost versus unoptimized randomization',
      optimized.plates[0].diagnostics.cost.total <= unoptimized.plates[0].diagnostics.cost.total,
      `optimized=${optimized.plates[0].diagnostics.cost.total.toFixed(5)} vs ` +
        `random=${unoptimized.plates[0].diagnostics.cost.total.toFixed(5)}`
    );
  }

  // --- 384-well plate, non-divisible treatment count ----------------------
  {
    const big = randomizePlates(
      {
        dimensions: { rows: 16, cols: 24 },
        plates: 2,
        treatments: makeTreatments(11),
        controls: [
          { id: 'pos', label: 'Positive', kind: 'positive', wellsPerPlate: 16 },
          { id: 'neg', label: 'Negative', kind: 'negative', wellsPerPlate: 16 }
        ],
        edgeMode: 'both',
        edgeRingDepth: 2,
        dispenseOrder: 'column-serpentine',
        annealing: { iterations: 30000, restarts: 1, initialTemperature: 'auto', finalTemperature: 'auto' }
      },
      '384-check'
    );
    const d = big.plates[0].diagnostics;
    add(
      '384-well plate with 11 treatments stays balanced',
      d.designRegime === 'youden-incomplete' && d.associations.every((a) => a.verdict !== 'confounded'),
      `${d.designRegime}; ` +
        d.associations.map((a) => `${a.covariate} p=${a.pValue.toFixed(3)}`).join('; ')
    );
    const wellCount = Object.keys(big.plates[0].wells).length;
    add(
      '384-well output fills the plate',
      wellCount > 350,
      `${wellCount} wells written (384 total, minus blanks)`
    );
  }

  // --- Dose curves --------------------------------------------------------
  {
    const curves = buildDoseCurveTreatments([
      { compoundId: 'PEP-A', concentrations: [10, 1, 0.1, 0.01], concentrationUnits: 'µM' },
      { compoundId: 'PEP-B', concentrations: [10, 1, 0.1, 0.01], concentrationUnits: 'µM' }
    ]);
    const groups = deriveTreatmentGroups(curves);
    add(
      'Dose curves expand into grouped treatments',
      curves.length === 8 && groups.length === 2 && groups.every((g) => g.isCurve && g.treatmentIds.length === 4),
      `${curves.length} treatments in ${groups.length} curve(s)`
    );

    // The incremental cost model has to agree with a full recompute, or the
    // annealer optimises a number that drifts away from the reported one. This
    // exercises every term, group terms included, over random swaps.
    const geom = buildPlateGeometry({ rows: 8, cols: 12 }, 1, 'column-major', { rows: 2, cols: 3 });
    const levels: DesignLevel[] = curves.map((t) => ({
      id: t.id,
      label: t.label,
      isFiller: false,
      spec: t
    }));
    const grouping = buildLevelGrouping(levels, groups);
    const slots = Int32Array.from(range(geom.n));
    const tAt = new Int32Array(geom.n);
    for (let i = 0; i < geom.n; i++) tAt[i] = i % levels.length;
    const opt = new PlateOptimizer(
      geom,
      slots,
      tAt,
      levels.length,
      DEFAULT_COST_WEIGHTS,
      [],
      grouping.groupOf,
      grouping.rankOf,
      grouping.groupCount
    );
    const rng = createRng('incremental-consistency');
    let incremental = opt.cost();
    let worstDrift = 0;
    for (let k = 0; k < 400; k++) {
      const a = rng.int(slots.length);
      const b = rng.int(slots.length);
      if (a === b || opt.tAt[slots[a]] === opt.tAt[slots[b]]) continue;
      incremental += opt.evaluateSwap(a, b);
      opt.commitSwap(a, b);
    }
    const reference = new PlateOptimizer(
      geom,
      slots,
      Int32Array.from(opt.tAt),
      levels.length,
      DEFAULT_COST_WEIGHTS,
      [],
      grouping.groupOf,
      grouping.rankOf,
      grouping.groupCount
    ).cost();
    worstDrift = Math.abs(incremental - reference);
    add(
      'Incremental swap cost matches a full recompute',
      worstDrift < 1e-6,
      `after 400 swaps: incremental ${incremental.toFixed(9)} vs recomputed ${reference.toFixed(9)} (drift ${worstDrift.toExponential(2)})`
    );
  }

  // --- Dose gradient ------------------------------------------------------
  {
    const treatments = buildDoseCurveTreatments(
      ['C1', 'C2', 'C3', 'C4'].map((id) => ({
        compoundId: id,
        concentrations: [10, 3, 1, 0.3, 0.1, 0.03, 0.01, 0.003],
        concentrationUnits: 'µM'
      }))
    );
    const withTerm = randomizePlates(
      { dimensions: { rows: 16, cols: 24 }, plates: 1, treatments },
      'dose-gradient-check'
    );
    const worst = Math.max(
      ...withTerm.plates[0].diagnostics.groups.flatMap((g) =>
        g.doseGradients.map((d) => Math.abs(d.r))
      )
    );
    add(
      'Dose step carries no positional signal',
      worst < 0.15,
      `worst |r| over ${withTerm.plates[0].diagnostics.groups.length} curve(s) x 4 covariates: ${worst.toFixed(4)}`
    );
    add(
      'Every dose level of a curve lands on every plate',
      withTerm.crossPlate.groupCoverage.every((g) => g.completeOnEveryPlate),
      withTerm.crossPlate.groupCoverage.map((g) => `${g.label}:${g.wellsPerPlate.join('/')}`).join(' ')
    );
  }

  // --- Curve blocking -----------------------------------------------------
  {
    const treatments = buildDoseCurveTreatments(
      ['B1', 'B2', 'B3', 'B4'].map((id) => ({
        compoundId: id,
        concentrations: [10, 1, 0.1, 0.01],
        concentrationUnits: 'µM'
      }))
    );
    const res = randomizePlates(
      {
        dimensions: { rows: 8, cols: 12 },
        plates: 2,
        treatments,
        blockMode: 'incomplete',
        groupsPerPlate: 2,
        groupPlacement: 'keep-together'
      },
      'curve-blocking'
    );
    const perPlate = res.plates.map(
      (pl) => pl.diagnostics.groups.filter((g) => g.wellCount > 0).length
    );
    const noneTruncated = res.crossPlate.groupCoverage.every((g) => g.completeOnEveryPlate);
    add(
      'Incomplete blocking allocates whole curves',
      perPlate.every((n) => n === 2) && noneTruncated,
      `curves per plate: ${perPlate.join(', ')}; no curve split across a plate boundary: ${noneTruncated}`
    );
  }

  // --- Curves repeated on a subset of the plates --------------------------
  {
    // 47 curves, each on 2 of 4 plates: the shape that "run every curve in
    // duplicate on separate plates" actually asks for. 47 does not divide 4, so
    // this also pins the behaviour when the numbers do not come out even.
    const treatments = buildDoseCurveTreatments(
      range(47).map((i) => ({
        compoundId: `CPD-${i + 1}`,
        concentrations: [10, 2.5, 0.625, 0.156, 0.039],
        concentrationUnits: 'µM'
      }))
    );
    const res = randomizePlates(
      {
        dimensions: { rows: 16, cols: 24 },
        plates: 4,
        treatments,
        platesPerCurve: 2,
        groupPlacement: 'split-across-plates',
        annealing: { iterations: 2000, restarts: 1, initialTemperature: 'auto', finalTemperature: 'auto' }
      },
      'plates-per-curve'
    );
    const cov = res.crossPlate.groupCoverage;
    add(
      'each curve lands on exactly the requested number of plates',
      cov.length === 47 && cov.every((g) => g.plates.length === 2),
      `plate counts: ${Array.from(new Set(cov.map((g) => g.plates.length))).join(', ')}`
    );
    add(
      'a curve is never split across the plates it uses',
      cov.every((g) => g.completeOnEveryPlate),
      `${cov.filter((g) => !g.completeOnEveryPlate).length} truncated curve(s)`
    );
    const load = [0, 0, 0, 0];
    for (const g of cov) g.plates.forEach((p) => (load[p] += 1));
    add(
      'curves are spread evenly over the plate series',
      Math.max(...load) - Math.min(...load) <= 1 &&
        load.reduce((a, b) => a + b, 0) === 47 * 2,
      `curves per plate: ${load.join(', ')}`
    );
    const pairings = new Set(cov.map((g) => g.plates.join('+')));
    add(
      'plate pairings vary rather than repeating one pair',
      pairings.size > 2,
      `${pairings.size} distinct pairing(s): ${Array.from(pairings).join(' ')}`
    );
    add(
      'empty filler does not inflate cross-plate agreement',
      res.crossPlate.maxKappa < 0.15,
      `max kappa=${res.crossPlate.maxKappa.toFixed(4)} over ${res.crossPlate.pairs.length} pair(s)`
    );
  }

  // --- Well ID round trip -------------------------------------------------
  {
    const ok =
      wellIdFor(0, 0) === 'A1' &&
      wellIdFor(7, 11) === 'H12' &&
      wellIdFor(15, 23) === 'P24' &&
      JSON.stringify(parseWellId('P24')) === JSON.stringify({ row: 15, col: 23 });
    add('Well IDs match the app format', ok, 'A1 / H12 / P24 round-trip');
  }

  const failures = checks.filter((c) => !c.passed).map((c) => `${c.name}: ${c.detail}`);
  return { passed: failures.length === 0, checks, failures };
}
