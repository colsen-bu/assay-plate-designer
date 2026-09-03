/**
 * Labcyte / Beckman Coulter Echo acoustic-dispenser export for the Assay Plate
 * Designer.
 *
 * Turns an imported compound list (see `./compound-import`) plus a set of
 * destination-plate parameters into:
 *
 *  1. an **Echo Cherry Pick** transfer CSV (the file Echo Cherry Pick / Echo
 *     Plate Reformat loads as a pick list),
 *  2. a **survey / mapping CSV** describing what ends up in every destination
 *     well (compound, nominal + achieved concentration, replicate, dose step),
 *  3. a **human-readable transfer summary** with per-source-well draw volumes,
 *     per-plate transfer counts, and flagged problems.
 *
 * All volume math is unit-aware and quantised to the Echo droplet size. A
 * transfer that cannot be executed (below the droplet minimum, above the
 * configured maximum, or beyond the volume available in the source well) is
 * never written to the pick list — it is moved to `rejected` with an
 * explanatory `EchoIssue` so the UI can show it.
 *
 * This module is DOM-free apart from `downloadTextFile`, which is guarded.
 */

import type { Well } from './types';
import {
  type CompoundEntry,
  type ConcentrationUnit,
  type SelfCheckResult,
  type VolumeUnit,
  type WellFormat,
  enumerateWells,
  formatWellId,
  normalizeWellId,
  parseConcentrationUnit,
  parseWellLabel,
  splitValueAndUnit,
} from './compound-import';
import { PLATE_CONFIGURATIONS } from './types';
import {
  DEFAULT_DEAD_VOLUME_UL,
  DEFAULT_DESTINATION_PLATE_TYPES,
  DEFAULT_MAX_TRANSFER_NL,
  DEFAULT_MIN_TRANSFER_NL,
  ECHO_DROPLET_VOLUME_NL,
  computeRawTransferVolumeNl,
  concentrationToMolar,
  convertConcentration,
  fix,
  formatVolumeNl,
  isDropletMultiple,
  molarToUnit,
  nanolitersToUnit,
  roundToDroplet,
  volumeToNanoliters,
} from './echo-units';
import {
  type DilutionDemand,
  type IntermediateDilutionConfig,
  type IntermediateDilutionPlan,
  createDefaultIntermediateDilutionConfig,
  demandKey,
  emptyDilutionPlan,
  planIntermediateDilutions,
  summarizeDilutionPlan,
} from './intermediate-dilution';

/* -------------------------------------------------------------------------- */
/* Instrument constants and unit math                                          */
/* -------------------------------------------------------------------------- */

/*
 * These live in `./echo-units` so that `./intermediate-dilution` can use them
 * without importing this module (which imports the planner in turn). They are
 * re-exported here unchanged, so `@/lib/echo-export` remains the single import
 * site for callers.
 */
export {
  ECHO_DROPLET_VOLUME_NL,
  DEFAULT_MIN_TRANSFER_NL,
  DEFAULT_MAX_TRANSFER_NL,
  ECHO_SOURCE_PLATE_TYPES,
  DEFAULT_DESTINATION_PLATE_TYPES,
  DESTINATION_PLATE_TYPE_SUGGESTIONS,
  DEFAULT_DEAD_VOLUME_UL,
  DEFAULT_MAX_WELL_VOLUME_UL,
  lookupPlateTypeDefault,
  concentrationToMolar,
  molarToUnit,
  convertConcentration,
  volumeToNanoliters,
  nanolitersToUnit,
  roundToDroplet,
  isDropletMultiple,
  formatVolumeNl,
  computeRawTransferVolumeNl,
} from './echo-units';


/* -------------------------------------------------------------------------- */
/* Run parameters                                                              */
/* -------------------------------------------------------------------------- */

/** How the dose series for each compound is generated. */
export interface DoseSpec {
  /** `fixed` uses `fixedConcentrations`; `titration` generates a dilution series. */
  mode: 'fixed' | 'titration';
  /** Units for every concentration in this spec. */
  units: ConcentrationUnit;
  /** One or more explicit final concentrations (used when `mode === 'fixed'`). */
  fixedConcentrations: number[];
  /** Top concentration of the titration (used when `mode === 'titration'`). */
  startConcentration: number;
  /** Fold-dilution between adjacent steps, e.g. 3 for 3-fold. */
  dilutionFactor: number;
  /** Number of points in the titration, including the top dose. */
  steps: number;
}

/** One expanded dose point. */
export interface DosePoint {
  /** Zero-based index within the series. */
  step: number;
  concentration: number;
  units: ConcentrationUnit;
}

/** DMSO / vehicle normalisation settings. */
export interface BackfillConfig {
  /** When false, no backfill transfers are generated. */
  enabled: boolean;
  sourcePlateBarcode: string;
  sourcePlateType: string;
  /** Backfill reservoir wells, used round-robin. */
  sourceWells: string[];
  /** Every destination well is topped up to this total transferred volume. */
  targetVolume: number;
  targetVolumeUnits: VolumeUnit;
  /** Written to the Sample ID column for backfill rows. */
  sampleId: string;
  /** Available volume in each backfill well (0 = unlimited / not tracked). */
  wellVolume: number;
  wellVolumeUnits: VolumeUnit;
}

/** Everything needed to generate a pick list. */
export interface EchoRunParameters {
  /** Destination plate format. Only 96 and 384 are supported. */
  destinationPlateType: 96 | 384;
  /** Echo plate library name written to the `Destination Plate Type` column. */
  destinationPlateTypeName: string;
  /** Explicit destination barcodes; extras are auto-generated from `barcodePrefix`. */
  destinationPlateBarcodes: string[];
  /** Used to synthesise barcodes when fewer are supplied than plates needed. */
  barcodePrefix: string;
  /** How many destination plates may be filled. */
  numberOfDestinationPlates: number;
  /** Final assay volume per destination well. */
  destinationWellVolume: number;
  destinationWellVolumeUnits: VolumeUnit;
  /** Fallback Echo source plate / fluid type when a compound row has none. */
  defaultSourcePlateType: string;
  /** Droplet quantum in nL. */
  dropletVolumeNl: number;
  /** Minimum transfer, in nL. */
  minTransferVolumeNl: number;
  /** Maximum single transfer, in nL. */
  maxTransferVolumeNl: number;
  /** Split volumes above the maximum into several droplet-exact transfers. */
  splitLargeTransfers: boolean;
  /** Unusable volume at the bottom of every source well. */
  sourceDeadVolume: number;
  sourceDeadVolumeUnits: VolumeUnit;
  /** Well label format written to the CSV (`padded` → `A01`). */
  wellFormat: WellFormat;
  /** Replicate destination wells per compound × dose. */
  replicates: number;
  /** Dose series definition. */
  dose: DoseSpec;
  /** DMSO backfill / normalisation. */
  backfill: BackfillConfig;
  /** Destination fill traversal. */
  fillDirection: 'row' | 'column';
  /** First destination well to use (compact or padded form). */
  startWell: string;
  /** Destination wells to leave empty, e.g. reserved control columns. */
  excludedWells: string[];
  /** Outer loop of destination assignment. */
  groupBy: 'compound' | 'dose';
  /** Which compound field feeds the Sample ID column. */
  sampleIdSource: 'compoundId' | 'compoundName';
  /** Warn when the achieved concentration deviates from target by more than this %. */
  concentrationTolerancePercent: number;
  /** Warn when transferred volume exceeds this fraction of the well volume (vehicle load). */
  maxVehicleFractionPercent: number;
  /**
   * Automatic intermediate dilution plates. The Echo dilutes only by varying
   * transfer volume, so a dose series wider than `maxTransfer / minTransfer`
   * cannot come off one stock; when enabled, the low end of each curve is
   * routed through pre-diluted wells planned by `./intermediate-dilution`.
   */
  intermediateDilution: IntermediateDilutionConfig;
}

/**
 * Build a sane default parameter set for a plate format.
 *
 * @param plateType 96 or 384.
 * @returns Fully populated `EchoRunParameters`.
 */
export function createDefaultEchoParameters(plateType: 96 | 384 = 384): EchoRunParameters {
  return {
    destinationPlateType: plateType,
    destinationPlateTypeName: DEFAULT_DESTINATION_PLATE_TYPES[plateType],
    destinationPlateBarcodes: [],
    barcodePrefix: 'DEST',
    numberOfDestinationPlates: 1,
    destinationWellVolume: plateType === 384 ? 40 : 200,
    destinationWellVolumeUnits: 'µL',
    defaultSourcePlateType: '384PP_DMSO',
    dropletVolumeNl: ECHO_DROPLET_VOLUME_NL,
    minTransferVolumeNl: DEFAULT_MIN_TRANSFER_NL,
    maxTransferVolumeNl: DEFAULT_MAX_TRANSFER_NL,
    splitLargeTransfers: false,
    sourceDeadVolume: 15,
    sourceDeadVolumeUnits: 'µL',
    wellFormat: 'padded',
    replicates: 1,
    dose: {
      mode: 'titration',
      units: 'µM',
      fixedConcentrations: [10],
      startConcentration: 10,
      dilutionFactor: 3,
      steps: 8,
    },
    backfill: {
      enabled: false,
      sourcePlateBarcode: 'DMSO_SRC',
      sourcePlateType: '384PP_DMSO',
      sourceWells: ['A1'],
      targetVolume: 100,
      targetVolumeUnits: 'nL',
      sampleId: 'DMSO',
      wellVolume: 0,
      wellVolumeUnits: 'µL',
    },
    fillDirection: 'column',
    startWell: 'A1',
    excludedWells: [],
    groupBy: 'compound',
    sampleIdSource: 'compoundId',
    concentrationTolerancePercent: 5,
    maxVehicleFractionPercent: 1,
    intermediateDilution: createDefaultIntermediateDilutionConfig(),
  };
}

/**
 * Expand a `DoseSpec` into concrete dose points.
 *
 * For `titration`, point *n* is `startConcentration / dilutionFactor^n`, which
 * matches the series produced by `src/lib/titration_calculation.tsx`.
 *
 * @param spec Dose specification.
 * @returns Dose points ordered high → low (titration) or as listed (fixed).
 */
export function expandDoseSeries(spec: DoseSpec): DosePoint[] {
  if (spec.mode === 'fixed') {
    return spec.fixedConcentrations
      .filter((c) => Number.isFinite(c) && c > 0)
      .map((concentration, step) => ({ step, concentration, units: spec.units }));
  }
  const points: DosePoint[] = [];
  const steps = Math.max(1, Math.floor(spec.steps));
  const factor = spec.dilutionFactor > 0 ? spec.dilutionFactor : 1;
  for (let i = 0; i < steps; i++) {
    points.push({
      step: i,
      concentration: fix(spec.startConcentration * Math.pow(1 / factor, i), 12),
      units: spec.units,
    });
  }
  return points;
}

/* -------------------------------------------------------------------------- */
/* Pick list model                                                             */
/* -------------------------------------------------------------------------- */

/** Severity of an export observation. */
export type EchoIssueLevel = 'error' | 'warning' | 'info';

/** A structured, user-facing observation produced while building a pick list. */
export interface EchoIssue {
  level: EchoIssueLevel;
  /** Stable machine-readable code. */
  code: string;
  message: string;
  compoundId?: string;
  sourcePlateBarcode?: string;
  sourceWell?: string;
  destinationPlateBarcode?: string;
  destinationWell?: string;
}

/** One row of the Echo pick list plus the metadata used by the survey file. */
export interface EchoTransfer {
  sourcePlateBarcode: string;
  sourcePlateType: string;
  /** Destination-format-normalised source well (e.g. `A01`). */
  sourceWell: string;
  destinationPlateBarcode: string;
  destinationPlateTypeName: string;
  destinationWell: string;
  /** Droplet-exact transfer volume in nanolitres. */
  transferVolumeNl: number;
  /** Sample ID / Sample Name column value. */
  sampleId: string;
  sampleName?: string;
  /**
   * `compound` rows come from the compound list and `backfill` rows are vehicle;
   * both belong to the assay pick list. `intermediate-prep` and
   * `intermediate-diluent` rows build an intermediate dilution plate and belong
   * to the *preparation* pick list, which runs first.
   */
  kind: 'compound' | 'backfill' | 'intermediate-prep' | 'intermediate-diluent';
  compoundId?: string;
  /** Stock concentration of the source well, for the survey file. */
  sourceConcentration?: number;
  sourceConcentrationUnits?: ConcentrationUnit;
  /** Nominal target concentration requested by the user. */
  targetConcentration?: number;
  targetConcentrationUnits?: ConcentrationUnit;
  /** Concentration actually achieved after droplet rounding, same units. */
  achievedConcentration?: number;
  /** Signed % deviation of achieved vs target. */
  concentrationErrorPercent?: number;
  /** Zero-based dose index. */
  dilutionStep?: number;
  /** One-based replicate index. */
  replicate?: number;
  /** Set when a large transfer was split; 1-based index / count. */
  splitIndex?: number;
  splitCount?: number;
}

/** A transfer that was computed but must not be executed. */
export interface RejectedTransfer {
  compoundId: string;
  sourcePlateBarcode: string;
  sourceWell: string;
  destinationPlateBarcode: string;
  destinationWell: string;
  requestedVolumeNl: number;
  targetConcentration?: number;
  targetConcentrationUnits?: ConcentrationUnit;
  reason: string;
  code: string;
}

/** Per-source-well draw accounting. */
export interface SourceWellUsage {
  sourcePlateBarcode: string;
  sourcePlateType: string;
  sourceWell: string;
  compoundId?: string;
  transferCount: number;
  totalVolumeNl: number;
  /** Stock volume declared in the compound list, in nL (undefined if not supplied). */
  stockVolumeNl?: number;
  /** Dead volume subtracted from stock, in nL. */
  deadVolumeNl: number;
  /** Usable volume = stock − dead, in nL. */
  availableVolumeNl?: number;
  /** True when the required draw exceeds `availableVolumeNl`. */
  overdrawn: boolean;
  /** How much more volume would be needed, in nL. */
  shortfallNl?: number;
}

/** Per-destination-plate rollup. */
export interface DestinationPlateSummary {
  destinationPlateBarcode: string;
  destinationPlateTypeName: string;
  transferCount: number;
  wellsUsed: number;
  totalVolumeNl: number;
  compoundTransferCount: number;
  backfillTransferCount: number;
}

/** Aggregate rollup for the human-readable summary file. */
export interface EchoSummary {
  totalTransfers: number;
  compoundTransfers: number;
  backfillTransfers: number;
  /** Transfers in the intermediate-plate preparation run, not the assay run. */
  preparationTransfers: number;
  /** Physical wells prepared across all intermediate dilution plates. */
  intermediateWells: number;
  totalVolumeNl: number;
  destinationPlates: DestinationPlateSummary[];
  sourceWells: SourceWellUsage[];
  overdrawnSourceWells: SourceWellUsage[];
  rejectedCount: number;
  errorCount: number;
  warningCount: number;
}

/** Everything the UI needs after a pick-list build. */
export interface EchoPickListResult {
  /** Valid, executable transfers — the only rows written to the pick list CSV. */
  transfers: EchoTransfer[];
  /**
   * Transfers that build the intermediate dilution plate(s). These are a
   * *separate* Echo run and must be executed, mixed and spun before
   * `transfers`. Empty when no intermediate plate was needed.
   */
  preparationTransfers: EchoTransfer[];
  /** The dilution plan behind `preparationTransfers`; `active: false` when unused. */
  dilutionPlan: IntermediateDilutionPlan;
  /** Transfers that were computed but are not executable. Never exported. */
  rejected: RejectedTransfer[];
  issues: EchoIssue[];
  summary: EchoSummary;
  /** Barcodes actually used, in fill order. */
  destinationPlateBarcodes: string[];
}

/* -------------------------------------------------------------------------- */
/* Building the pick list                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Resolve the destination barcodes for a run, synthesising any that the user
 * did not type (`PREFIX-01`, `PREFIX-02`, …).
 *
 * @param params Run parameters.
 * @returns One barcode per destination plate.
 */
export function resolveDestinationBarcodes(params: EchoRunParameters): string[] {
  const supplied = params.destinationPlateBarcodes.map((b) => b.trim()).filter(Boolean);
  const count = Math.max(1, Math.floor(params.numberOfDestinationPlates));
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    out.push(supplied[i] ?? `${params.barcodePrefix || 'DEST'}-${String(i + 1).padStart(2, '0')}`);
  }
  return out;
}

/**
 * Build the ordered list of usable destination wells for one plate.
 *
 * @param params Run parameters (plate type, fill direction, start well, exclusions).
 * @returns Well IDs in `params.wellFormat`, starting at `params.startWell`.
 */
export function buildDestinationWellOrder(params: EchoRunParameters): string[] {
  const all = enumerateWells(params.destinationPlateType, params.fillDirection, params.wellFormat);
  const excluded = new Set(
    params.excludedWells
      .map((w) => normalizeWellId(w, params.wellFormat))
      .filter((w): w is string => Boolean(w))
  );
  const start = normalizeWellId(params.startWell, params.wellFormat);
  const startIdx = start ? Math.max(0, all.indexOf(start)) : 0;
  return all.slice(startIdx).filter((w) => !excluded.has(w));
}

/** Dead volume for a source plate type, in µL. */
function deadVolumeUlFor(plateTypeName: string, fallbackUl: number): number {
  const key = Object.keys(DEFAULT_DEAD_VOLUME_UL).find((k) => plateTypeName.toUpperCase().startsWith(k.toUpperCase()));
  return key ? DEFAULT_DEAD_VOLUME_UL[key] : fallbackUl;
}

interface TransferPlan {
  compound: CompoundEntry;
  dose: DosePoint;
  replicate: number;
  destinationPlateBarcode: string;
  destinationWell: string;
}

/**
 * Generate an Echo Cherry Pick list from a compound list plus run parameters.
 *
 * Every compound in `compounds` is dosed at every point of the expanded dose
 * series, in `params.replicates` replicate wells, laid out across
 * `params.numberOfDestinationPlates` destination plates.
 *
 * @param compounds Imported compound stock wells.
 * @param params Run parameters (see {@link createDefaultEchoParameters}).
 * @returns Valid transfers, rejected transfers, issues, and a summary rollup.
 */
export function buildPickList(compounds: CompoundEntry[], params: EchoRunParameters): EchoPickListResult {
  const issues: EchoIssue[] = [];
  const barcodes = resolveDestinationBarcodes(params);
  const wellOrder = buildDestinationWellOrder(params);
  const doses = expandDoseSeries(params.dose);
  const replicates = Math.max(1, Math.floor(params.replicates));

  if (compounds.length === 0) {
    issues.push({ level: 'error', code: 'no-compounds', message: 'No compounds supplied — import a compound list first.' });
  }
  if (doses.length === 0) {
    issues.push({ level: 'error', code: 'no-doses', message: 'The dose specification produced no concentrations.' });
  }
  if (wellOrder.length === 0) {
    issues.push({
      level: 'error',
      code: 'no-destination-wells',
      message: 'No destination wells available — check the start well and the excluded-well list.',
    });
  }

  // ---- Plan destination assignments -------------------------------------
  const plans: TransferPlan[] = [];
  const overflow: { compound: CompoundEntry; dose: DosePoint; replicate: number }[] = [];
  const capacity = wellOrder.length * barcodes.length;

  const jobs: { compound: CompoundEntry; dose: DosePoint; replicate: number }[] = [];
  if (params.groupBy === 'compound') {
    for (const compound of compounds) {
      for (const dose of doses) {
        for (let r = 1; r <= replicates; r++) jobs.push({ compound, dose, replicate: r });
      }
    }
  } else {
    for (const dose of doses) {
      for (const compound of compounds) {
        for (let r = 1; r <= replicates; r++) jobs.push({ compound, dose, replicate: r });
      }
    }
  }

  jobs.forEach((job, i) => {
    if (i >= capacity) {
      overflow.push(job);
      return;
    }
    const plateIdx = Math.floor(i / wellOrder.length);
    const wellIdx = i % wellOrder.length;
    plans.push({
      ...job,
      destinationPlateBarcode: barcodes[plateIdx],
      destinationWell: wellOrder[wellIdx],
    });
  });

  if (overflow.length > 0) {
    issues.push({
      level: 'error',
      code: 'insufficient-destination-wells',
      message:
        `${jobs.length} wells are required but only ${capacity} are available ` +
        `(${barcodes.length} × ${params.destinationPlateType}-well plate, ${wellOrder.length} usable wells each). ` +
        `${overflow.length} compound/dose/replicate combinations were not placed — increase the plate count or reduce doses/replicates.`,
    });
  }

  return assemblePickList(plans, params, issues, barcodes);
}

/**
 * Generate an Echo Cherry Pick list from an existing designer plate layout.
 *
 * Each well in `wells` that names a compound and a concentration becomes one
 * destination well; the source well is looked up in `compounds` by compound ID
 * (case-insensitive). The same layout is replicated across every destination
 * plate barcode.
 *
 * @param wells Designer plate state, keyed by compact well ID (`A1`).
 * @param compounds Imported compound stock wells used as the source lookup.
 * @param params Run parameters. `dose`, `replicates`, and layout options are
 *   ignored — concentrations and positions come from the plate map.
 */
export function buildPickListFromPlateLayout(
  wells: Record<string, Well>,
  compounds: CompoundEntry[],
  params: EchoRunParameters
): EchoPickListResult {
  const issues: EchoIssue[] = [];
  const barcodes = resolveDestinationBarcodes(params);
  const byId = new Map<string, CompoundEntry>();
  for (const c of compounds) {
    const k = c.compoundId.trim().toUpperCase();
    if (!byId.has(k)) byId.set(k, c);
    const n = (c.compoundName ?? '').trim().toUpperCase();
    if (n && !byId.has(n)) byId.set(n, c);
  }

  const { rows, cols } = PLATE_CONFIGURATIONS[params.destinationPlateType];
  const plans: TransferPlan[] = [];
  const missing = new Set<string>();

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const compactId = formatWellId(r, c, 'compact');
      const well = wells[compactId];
      if (!well || !well.compound || !String(well.compound).trim()) continue;

      const compoundKey = String(well.compound).trim().toUpperCase();
      const entry = byId.get(compoundKey);
      if (!entry) {
        missing.add(String(well.compound).trim());
        continue;
      }

      const { value } = splitValueAndUnit(String(well.concentration ?? ''));
      if (value === null || value <= 0) {
        issues.push({
          level: 'warning',
          code: 'layout-well-no-concentration',
          destinationWell: compactId,
          compoundId: String(well.compound),
          message: `Destination well ${compactId} names "${well.compound}" but has no usable concentration — skipped.`,
        });
        continue;
      }
      const units = parseConcentrationUnit(well.concentrationUnits) ?? params.dose.units;

      for (const barcode of barcodes) {
        plans.push({
          compound: entry,
          dose: { step: well.dilutionStep ?? 0, concentration: value, units },
          replicate: well.replicate ?? 1,
          destinationPlateBarcode: barcode,
          destinationWell: formatWellId(r, c, params.wellFormat),
        });
      }
    }
  }

  for (const name of missing) {
    issues.push({
      level: 'error',
      code: 'compound-not-in-list',
      compoundId: name,
      message: `Plate layout uses compound "${name}" which is not in the imported compound list — those wells were skipped.`,
    });
  }
  if (plans.length === 0) {
    issues.push({
      level: 'error',
      code: 'no-layout-transfers',
      message: 'No destination wells in the current layout could be matched to a compound with a concentration.',
    });
  }

  return assemblePickList(plans, params, issues, barcodes);
}

/**
 * Shared back end for both builders: computes volumes, validates, applies
 * backfill, and rolls up the summary.
 */
function assemblePickList(
  plans: TransferPlan[],
  params: EchoRunParameters,
  seedIssues: EchoIssue[],
  barcodes: string[]
): EchoPickListResult {
  const issues: EchoIssue[] = [...seedIssues];
  const transfers: EchoTransfer[] = [];
  const rejected: RejectedTransfer[] = [];

  const droplet = params.dropletVolumeNl > 0 ? params.dropletVolumeNl : ECHO_DROPLET_VOLUME_NL;
  const minNl = Math.max(droplet, params.minTransferVolumeNl);
  const maxNl = params.maxTransferVolumeNl > 0 ? params.maxTransferVolumeNl : Number.POSITIVE_INFINITY;
  const destVolNl = volumeToNanoliters(params.destinationWellVolume, params.destinationWellVolumeUnits);

  if (!(destVolNl > 0)) {
    issues.push({
      level: 'error',
      code: 'bad-destination-volume',
      message: 'Destination well volume must be greater than zero.',
    });
  }
  if (!isDropletMultiple(minNl, droplet)) {
    issues.push({
      level: 'warning',
      code: 'min-not-droplet-multiple',
      message: `Minimum transfer ${minNl} nL is not a multiple of the ${droplet} nL droplet.`,
    });
  }

  // Source volume accounting -------------------------------------------------
  const usage = new Map<string, SourceWellUsage>();
  const usageKey = (barcode: string, well: string) => `${barcode.toUpperCase()}|${well.toUpperCase()}`;

  const ensureUsage = (
    barcode: string,
    plateType: string,
    well: string,
    compoundId: string | undefined,
    stockVolumeNl: number | undefined
  ): SourceWellUsage => {
    const key = usageKey(barcode, well);
    let u = usage.get(key);
    if (!u) {
      const deadUl = deadVolumeUlFor(plateType, nanolitersToUnit(volumeToNanoliters(params.sourceDeadVolume, params.sourceDeadVolumeUnits), 'µL'));
      const deadNl = volumeToNanoliters(deadUl, 'µL');
      u = {
        sourcePlateBarcode: barcode,
        sourcePlateType: plateType,
        sourceWell: well,
        compoundId,
        transferCount: 0,
        totalVolumeNl: 0,
        stockVolumeNl,
        deadVolumeNl: deadNl,
        availableVolumeNl: stockVolumeNl === undefined ? undefined : Math.max(0, fix(stockVolumeNl - deadNl, 3)),
        overdrawn: false,
      };
      usage.set(key, u);
    }
    return u;
  };

  // Intermediate dilution ----------------------------------------------------
  // The Echo can only reach concentrations inside one transfer window per
  // stock, so any dose below that window is routed through a pre-diluted well.
  // Planning happens here, from the fully expanded plan list, because the
  // volume each intermediate well must supply depends on how many destination
  // wells draw from it.
  const demands = new Map<string, DilutionDemand>();
  for (const plan of plans) {
    const k = demandKey(plan.compound.key, plan.dose.concentration, plan.dose.units);
    const existing = demands.get(k);
    if (existing) existing.wellCount += 1;
    else
      demands.set(k, {
        compound: plan.compound,
        concentration: plan.dose.concentration,
        units: plan.dose.units,
        wellCount: 1,
      });
  }
  const dilutionPlan =
    params.intermediateDilution.enabled && plans.length > 0
      ? planIntermediateDilutions(Array.from(demands.values()), params)
      : emptyDilutionPlan();
  issues.push(...dilutionPlan.issues);

  // Preparation draws come out of the same physical wells as the assay
  // transfers, so they are booked against the volume budget before anything
  // else is committed.
  if (dilutionPlan.prepTransfers.length > 0) {
    const stockByWell = new Map<string, CompoundEntry>();
    for (const plan of plans) {
      const w = normalizeWellId(plan.compound.sourceWell, params.wellFormat) ?? plan.compound.sourceWell;
      stockByWell.set(usageKey(plan.compound.sourcePlateBarcode, w), plan.compound);
    }
    for (const t of dilutionPlan.prepTransfers) {
      const src = stockByWell.get(usageKey(t.sourcePlateBarcode, t.sourceWell));
      const stockNl =
        src && src.stockVolume !== undefined && src.stockVolumeUnits
          ? volumeToNanoliters(src.stockVolume, src.stockVolumeUnits)
          : t.kind === 'intermediate-diluent' && params.intermediateDilution.diluent.wellVolume > 0
            ? volumeToNanoliters(
                params.intermediateDilution.diluent.wellVolume,
                params.intermediateDilution.diluent.wellVolumeUnits
              )
            : undefined;
      const pu = ensureUsage(
        t.sourcePlateBarcode,
        t.sourcePlateType,
        t.sourceWell,
        src?.compoundId ?? t.compoundId ?? t.sampleId,
        stockNl
      );
      pu.transferCount += 1;
      pu.totalVolumeNl = fix(pu.totalVolumeNl + t.transferVolumeNl, 3);
    }
  }

  /** Round-robin cursor over the wells of a tier that has more than one. */
  const dilutionCursor = new Map<string, number>();

  // Compound transfers -------------------------------------------------------
  /** Total compound volume already placed into each destination well. */
  const destVolumeUsed = new Map<string, number>();
  const destKey = (barcode: string, well: string) => `${barcode}|${well}`;

  for (const plan of plans) {
    const { dose, replicate } = plan;
    // Draw from the planned intermediate well when this dose has one, so every
    // volume below is computed from the concentration actually achieved there.
    const demandK = demandKey(plan.compound.key, dose.concentration, dose.units);
    const pool = dilutionPlan.sourceByDemand.get(demandK);
    let compound = plan.compound;
    if (pool && pool.length > 0) {
      const c = dilutionCursor.get(demandK) ?? 0;
      compound = pool[c % pool.length];
      dilutionCursor.set(demandK, c + 1);
    }
    const sourcePlateType = compound.sourcePlateType || params.defaultSourcePlateType;
    const sourceWell = normalizeWellId(compound.sourceWell, params.wellFormat) ?? compound.sourceWell;
    const stockNl =
      compound.stockVolume !== undefined && compound.stockVolumeUnits
        ? volumeToNanoliters(compound.stockVolume, compound.stockVolumeUnits)
        : undefined;
    const u = ensureUsage(compound.sourcePlateBarcode, sourcePlateType, sourceWell, compound.compoundId, stockNl);

    const rawNl = computeRawTransferVolumeNl(
      dose.concentration,
      dose.units,
      params.destinationWellVolume,
      params.destinationWellVolumeUnits,
      compound.sourceConcentration,
      compound.sourceConcentrationUnits
    );

    const reject = (code: string, reason: string) => {
      rejected.push({
        compoundId: compound.compoundId,
        sourcePlateBarcode: compound.sourcePlateBarcode,
        sourceWell,
        destinationPlateBarcode: plan.destinationPlateBarcode,
        destinationWell: plan.destinationWell,
        requestedVolumeNl: Number.isFinite(rawNl) ? fix(rawNl, 3) : 0,
        targetConcentration: dose.concentration,
        targetConcentrationUnits: dose.units,
        reason,
        code,
      });
      issues.push({
        level: 'error',
        code,
        compoundId: compound.compoundId,
        sourcePlateBarcode: compound.sourcePlateBarcode,
        sourceWell,
        destinationPlateBarcode: plan.destinationPlateBarcode,
        destinationWell: plan.destinationWell,
        message: reason,
      });
    };

    if (!Number.isFinite(rawNl) || rawNl <= 0) {
      reject(
        'invalid-volume',
        `${compound.compoundId} → ${plan.destinationWell}: could not compute a transfer volume (source ${compound.sourceConcentration} ${compound.sourceConcentrationUnits}, target ${dose.concentration} ${dose.units}).`
      );
      continue;
    }
    if (rawNl > destVolNl) {
      reject(
        'target-exceeds-source',
        `${compound.compoundId} → ${plan.destinationWell}: ${formatVolumeNl(rawNl)} nL needed for ${dose.concentration} ${dose.units}, which is more than the ${formatVolumeNl(destVolNl)} nL well volume. The stock (${compound.sourceConcentration} ${compound.sourceConcentrationUnits}) is too dilute for this dose.`
      );
      continue;
    }

    const roundedNl = roundToDroplet(rawNl, droplet, 'nearest');
    if (roundedNl < minNl) {
      const minConc = molarToUnit(
        (concentrationToMolar(compound.sourceConcentration, compound.sourceConcentrationUnits) * minNl) / destVolNl,
        dose.units
      );
      reject(
        'below-min-transfer',
        `${compound.compoundId} → ${plan.destinationWell}: ${dose.concentration} ${dose.units} needs ${formatVolumeNl(rawNl)} nL, below the ${minNl} nL minimum. Lowest achievable dose from this source is ${fix(minConc, 4)} ${dose.units} — ` +
          (params.intermediateDilution.enabled
            ? 'automatic intermediate dilution could not reach it; raise the tier limit or the intermediate prep volume.'
            : 'enable automatic intermediate dilution plates, or supply a pre-diluted source.')
      );
      continue;
    }
    if (roundedNl > maxNl && !params.splitLargeTransfers) {
      reject(
        'above-max-transfer',
        `${compound.compoundId} → ${plan.destinationWell}: ${formatVolumeNl(roundedNl)} nL exceeds the ${maxNl} nL maximum transfer. Raise the maximum or enable transfer splitting.`
      );
      continue;
    }

    // Source volume check (cumulative, in plan order).
    if (u.availableVolumeNl !== undefined && fix(u.totalVolumeNl + roundedNl, 3) > u.availableVolumeNl) {
      u.overdrawn = true;
      u.shortfallNl = fix((u.shortfallNl ?? 0) + roundedNl, 3);
      reject(
        'insufficient-source-volume',
        `${compound.compoundId} (${compound.sourcePlateBarcode} ${sourceWell}) → ${plan.destinationWell}: only ${formatVolumeNl(u.availableVolumeNl)} nL usable in the source well (stock ${formatVolumeNl(u.stockVolumeNl ?? 0)} nL − ${formatVolumeNl(u.deadVolumeNl)} nL dead volume) and ${formatVolumeNl(u.totalVolumeNl)} nL is already committed.`
      );
      continue;
    }

    const achieved = molarToUnit(
      (concentrationToMolar(compound.sourceConcentration, compound.sourceConcentrationUnits) * roundedNl) / destVolNl,
      dose.units
    );
    const errPct = dose.concentration > 0 ? fix(((achieved - dose.concentration) / dose.concentration) * 100, 3) : 0;
    if (Math.abs(errPct) > params.concentrationTolerancePercent) {
      issues.push({
        level: 'warning',
        code: 'concentration-rounding',
        compoundId: compound.compoundId,
        destinationPlateBarcode: plan.destinationPlateBarcode,
        destinationWell: plan.destinationWell,
        message: `${compound.compoundId} → ${plan.destinationWell}: droplet rounding gives ${fix(achieved, 4)} ${dose.units} instead of ${dose.concentration} ${dose.units} (${errPct > 0 ? '+' : ''}${errPct}%).`,
      });
    }

    const sampleId =
      (params.sampleIdSource === 'compoundName' ? compound.compoundName : compound.compoundId) || compound.compoundId;

    const pieces = splitVolume(roundedNl, maxNl, droplet, params.splitLargeTransfers);
    pieces.forEach((piece, idx) => {
      transfers.push({
        sourcePlateBarcode: compound.sourcePlateBarcode,
        sourcePlateType,
        sourceWell,
        destinationPlateBarcode: plan.destinationPlateBarcode,
        destinationPlateTypeName: params.destinationPlateTypeName,
        destinationWell: plan.destinationWell,
        transferVolumeNl: piece,
        sampleId,
        sampleName: compound.compoundName,
        kind: 'compound',
        compoundId: compound.compoundId,
        sourceConcentration: compound.sourceConcentration,
        sourceConcentrationUnits: compound.sourceConcentrationUnits,
        targetConcentration: dose.concentration,
        targetConcentrationUnits: dose.units,
        achievedConcentration: fix(achieved, 6),
        concentrationErrorPercent: errPct,
        dilutionStep: dose.step,
        replicate,
        splitIndex: pieces.length > 1 ? idx + 1 : undefined,
        splitCount: pieces.length > 1 ? pieces.length : undefined,
      });
    });

    u.transferCount += pieces.length;
    u.totalVolumeNl = fix(u.totalVolumeNl + roundedNl, 3);
    const dk = destKey(plan.destinationPlateBarcode, plan.destinationWell);
    destVolumeUsed.set(dk, fix((destVolumeUsed.get(dk) ?? 0) + roundedNl, 3));
  }

  // Vehicle-load warning per destination well.
  const vehicleLimitNl = (params.maxVehicleFractionPercent / 100) * destVolNl;
  for (const [dk, vol] of destVolumeUsed) {
    if (destVolNl > 0 && vol > vehicleLimitNl) {
      const [barcode, well] = dk.split('|');
      issues.push({
        level: 'warning',
        code: 'high-vehicle-load',
        destinationPlateBarcode: barcode,
        destinationWell: well,
        message: `${barcode} ${well}: ${formatVolumeNl(vol)} nL transferred into ${formatVolumeNl(destVolNl)} nL (${fix((vol / destVolNl) * 100, 2)}% vehicle), above the ${params.maxVehicleFractionPercent}% limit.`,
      });
    }
  }

  // Backfill -----------------------------------------------------------------
  if (params.backfill.enabled) {
    const bf = params.backfill;
    const targetNl = volumeToNanoliters(bf.targetVolume, bf.targetVolumeUnits);
    const bfWells = (bf.sourceWells.length > 0 ? bf.sourceWells : ['A1'])
      .map((w) => normalizeWellId(w, params.wellFormat))
      .filter((w): w is string => Boolean(w));
    if (bfWells.length === 0) {
      issues.push({
        level: 'error',
        code: 'bad-backfill-wells',
        message: 'Backfill is enabled but no valid backfill source wells were provided.',
      });
    } else if (!isDropletMultiple(targetNl, droplet)) {
      issues.push({
        level: 'warning',
        code: 'backfill-target-not-droplet',
        message: `Backfill target ${formatVolumeNl(targetNl)} nL is not a multiple of the ${droplet} nL droplet; backfill volumes are rounded down.`,
      });
    }

    const bfStockNl = bf.wellVolume > 0 ? volumeToNanoliters(bf.wellVolume, bf.wellVolumeUnits) : undefined;
    /** Wells whose compound volume already exceeds the backfill target. */
    const overTargetWells: { barcode: string; well: string; used: number }[] = [];
    let cursor = 0;
    const keys = Array.from(destVolumeUsed.keys()).sort();
    for (const dk of keys) {
      const used = destVolumeUsed.get(dk) ?? 0;
      const [barcode, well] = dk.split('|');
      const deficitRaw = targetNl - used;
      if (deficitRaw <= 0) {
        // Reported once at the end rather than per well: a target set below the
        // largest compound transfer misses every well above it, and hundreds of
        // identical warnings bury the one line that says what to change.
        if (deficitRaw < 0) {
          overTargetWells.push({ barcode, well, used });
        }
        continue;
      }
      const deficit = roundToDroplet(deficitRaw, droplet, 'down');
      if (deficit < minNl) {
        issues.push({
          level: 'warning',
          code: 'backfill-below-min',
          destinationPlateBarcode: barcode,
          destinationWell: well,
          message: `${barcode} ${well}: backfill of ${formatVolumeNl(deficitRaw)} nL is below the ${minNl} nL minimum — skipped, well total is ${formatVolumeNl(used)} nL instead of ${formatVolumeNl(targetNl)} nL.`,
        });
        continue;
      }

      const bfWell = bfWells[cursor % bfWells.length];
      cursor++;
      const bu = ensureUsage(bf.sourcePlateBarcode, bf.sourcePlateType, bfWell, bf.sampleId, bfStockNl);
      if (bu.availableVolumeNl !== undefined && fix(bu.totalVolumeNl + deficit, 3) > bu.availableVolumeNl) {
        bu.overdrawn = true;
        bu.shortfallNl = fix((bu.shortfallNl ?? 0) + deficit, 3);
        rejected.push({
          compoundId: bf.sampleId,
          sourcePlateBarcode: bf.sourcePlateBarcode,
          sourceWell: bfWell,
          destinationPlateBarcode: barcode,
          destinationWell: well,
          requestedVolumeNl: deficit,
          reason: `Backfill reservoir ${bf.sourcePlateBarcode} ${bfWell} does not have enough volume for ${formatVolumeNl(deficit)} nL.`,
          code: 'insufficient-backfill-volume',
        });
        issues.push({
          level: 'error',
          code: 'insufficient-backfill-volume',
          sourcePlateBarcode: bf.sourcePlateBarcode,
          sourceWell: bfWell,
          destinationPlateBarcode: barcode,
          destinationWell: well,
          message: `Backfill reservoir ${bf.sourcePlateBarcode} ${bfWell} is out of volume for ${barcode} ${well}.`,
        });
        continue;
      }

      const pieces = splitVolume(deficit, maxNl, droplet, params.splitLargeTransfers);
      if (deficit > maxNl && !params.splitLargeTransfers) {
        issues.push({
          level: 'error',
          code: 'backfill-above-max',
          destinationPlateBarcode: barcode,
          destinationWell: well,
          message: `${barcode} ${well}: backfill of ${formatVolumeNl(deficit)} nL exceeds the ${maxNl} nL maximum transfer. Raise the maximum or enable transfer splitting.`,
        });
        rejected.push({
          compoundId: bf.sampleId,
          sourcePlateBarcode: bf.sourcePlateBarcode,
          sourceWell: bfWell,
          destinationPlateBarcode: barcode,
          destinationWell: well,
          requestedVolumeNl: deficit,
          reason: `Backfill exceeds maximum transfer volume.`,
          code: 'backfill-above-max',
        });
        continue;
      }

      pieces.forEach((piece, idx) => {
        transfers.push({
          sourcePlateBarcode: bf.sourcePlateBarcode,
          sourcePlateType: bf.sourcePlateType,
          sourceWell: bfWell,
          destinationPlateBarcode: barcode,
          destinationPlateTypeName: params.destinationPlateTypeName,
          destinationWell: well,
          transferVolumeNl: piece,
          sampleId: bf.sampleId,
          kind: 'backfill',
          splitIndex: pieces.length > 1 ? idx + 1 : undefined,
          splitCount: pieces.length > 1 ? pieces.length : undefined,
        });
      });
      bu.transferCount += pieces.length;
      bu.totalVolumeNl = fix(bu.totalVolumeNl + deficit, 3);
    }

    if (overTargetWells.length > 0) {
      const largest = overTargetWells.reduce((m, w) => (w.used > m.used ? w : m));
      const needed = roundToDroplet(largest.used, droplet, 'up');
      issues.push({
        level: 'warning',
        code: 'backfill-target-too-low',
        destinationPlateBarcode: largest.barcode,
        destinationWell: largest.well,
        message:
          `${overTargetWells.length} well(s) already receive more compound volume than the ` +
          `${formatVolumeNl(targetNl)} nL backfill target, so they get no backfill and the plate is not ` +
          `normalised. The largest is ${largest.barcode} ${largest.well} at ${formatVolumeNl(largest.used)} nL — ` +
          `raise the backfill target to at least ${formatVolumeNl(needed)} nL.`,
      });
    }
  }

  // Summary ------------------------------------------------------------------
  const sourceWells = Array.from(usage.values()).sort(
    (a, b) =>
      a.sourcePlateBarcode.localeCompare(b.sourcePlateBarcode) ||
      compareWells(a.sourceWell, b.sourceWell)
  );
  for (const u of sourceWells) {
    if (u.availableVolumeNl !== undefined && u.totalVolumeNl > u.availableVolumeNl) u.overdrawn = true;
    if (u.overdrawn) {
      issues.push({
        level: 'error',
        code: 'source-well-overdrawn',
        compoundId: u.compoundId,
        sourcePlateBarcode: u.sourcePlateBarcode,
        sourceWell: u.sourceWell,
        message: `Source well ${u.sourcePlateBarcode} ${u.sourceWell}${u.compoundId ? ` (${u.compoundId})` : ''} needs more than the ${formatVolumeNl(u.availableVolumeNl ?? 0)} nL available; ${formatVolumeNl(u.shortfallNl ?? 0)} nL of transfers were dropped.`,
      });
    }
  }

  const plateMap = new Map<string, DestinationPlateSummary>();
  const wellsSeen = new Map<string, Set<string>>();
  for (const t of transfers) {
    let p = plateMap.get(t.destinationPlateBarcode);
    if (!p) {
      p = {
        destinationPlateBarcode: t.destinationPlateBarcode,
        destinationPlateTypeName: t.destinationPlateTypeName,
        transferCount: 0,
        wellsUsed: 0,
        totalVolumeNl: 0,
        compoundTransferCount: 0,
        backfillTransferCount: 0,
      };
      plateMap.set(t.destinationPlateBarcode, p);
      wellsSeen.set(t.destinationPlateBarcode, new Set());
    }
    p.transferCount++;
    p.totalVolumeNl = fix(p.totalVolumeNl + t.transferVolumeNl, 3);
    if (t.kind === 'compound') p.compoundTransferCount++;
    else p.backfillTransferCount++;
    wellsSeen.get(t.destinationPlateBarcode)!.add(t.destinationWell);
  }
  for (const [barcode, set] of wellsSeen) plateMap.get(barcode)!.wellsUsed = set.size;

  const summary: EchoSummary = {
    totalTransfers: transfers.length,
    compoundTransfers: transfers.filter((t) => t.kind === 'compound').length,
    backfillTransfers: transfers.filter((t) => t.kind === 'backfill').length,
    preparationTransfers: dilutionPlan.prepTransfers.length,
    intermediateWells: dilutionPlan.tiers.reduce((n, t) => n + t.wells.length, 0),
    totalVolumeNl: fix(
      transfers.reduce((s, t) => s + t.transferVolumeNl, 0),
      3
    ),
    destinationPlates: Array.from(plateMap.values()),
    sourceWells,
    overdrawnSourceWells: sourceWells.filter((u) => u.overdrawn),
    rejectedCount: rejected.length,
    errorCount: issues.filter((i) => i.level === 'error').length,
    warningCount: issues.filter((i) => i.level === 'warning').length,
  };

  return {
    transfers,
    preparationTransfers: dilutionPlan.prepTransfers,
    dilutionPlan,
    rejected,
    issues,
    summary,
    destinationPlateBarcodes: barcodes,
  };
}

/**
 * Split a droplet-exact volume into pieces no larger than `maxNl`.
 *
 * @param nl Total volume, already droplet-quantised.
 * @param maxNl Per-transfer ceiling.
 * @param droplet Droplet quantum.
 * @param enabled When false, the volume is returned as a single piece.
 * @returns One or more droplet-exact volumes summing to `nl`.
 */
export function splitVolume(nl: number, maxNl: number, droplet: number, enabled: boolean): number[] {
  if (!enabled || !Number.isFinite(maxNl) || nl <= maxNl) return [fix(nl, 6)];
  // Work in whole droplets so every piece is droplet-exact and ≤ maxNl.
  const totalDroplets = Math.round(fix(nl / droplet, 9));
  const maxDroplets = Math.max(1, Math.floor(fix(maxNl / droplet, 9)));
  const pieceCount = Math.ceil(totalDroplets / maxDroplets);
  const base = Math.floor(totalDroplets / pieceCount);
  const remainder = totalDroplets - base * pieceCount;
  const pieces: number[] = [];
  for (let i = 0; i < pieceCount; i++) {
    pieces.push(fix((base + (i < remainder ? 1 : 0)) * droplet, 6));
  }
  return pieces;
}

/** Sort helper for well labels: row letter, then numeric column. */
function compareWells(a: string, b: string): number {
  const pa = parseWellLabel(a);
  const pb = parseWellLabel(b);
  if (!pa || !pb) return a.localeCompare(b);
  return pa.row - pb.row || pa.col - pb.col;
}

/* -------------------------------------------------------------------------- */
/* CSV serialisation                                                           */
/* -------------------------------------------------------------------------- */

/** Every column the pick-list serialiser knows how to emit. */
export const ECHO_COLUMN_KEYS = [
  'sourcePlateBarcode',
  'sourcePlateType',
  'sourceWell',
  'destinationPlateBarcode',
  'destinationPlateType',
  'destinationWell',
  'transferVolume',
  'sampleId',
  'sampleName',
  'compoundId',
  'targetConcentration',
  'targetConcentrationUnits',
  'achievedConcentration',
  'dilutionStep',
  'replicate',
  'transferType',
] as const;

/** A column identifier for the pick-list serialiser. */
export type EchoColumnKey = (typeof ECHO_COLUMN_KEYS)[number];

interface EchoColumnDef {
  /** Default header text written to the CSV. */
  header: string;
  /** Value extractor. */
  get: (t: EchoTransfer) => string;
}

/**
 * Column definitions. `header` values are the defaults used by Echo Cherry Pick
 * and Echo Plate Reformat; override them per-run via `serializePickListCsv`.
 */
export const ECHO_COLUMN_DEFS: Record<EchoColumnKey, EchoColumnDef> = {
  sourcePlateBarcode: { header: 'Source Plate Barcode', get: (t) => t.sourcePlateBarcode },
  sourcePlateType: { header: 'Source Plate Type', get: (t) => t.sourcePlateType },
  sourceWell: { header: 'Source Well', get: (t) => t.sourceWell },
  destinationPlateBarcode: { header: 'Destination Plate Barcode', get: (t) => t.destinationPlateBarcode },
  destinationPlateType: { header: 'Destination Plate Type', get: (t) => t.destinationPlateTypeName },
  destinationWell: { header: 'Destination Well', get: (t) => t.destinationWell },
  transferVolume: { header: 'Transfer Volume', get: (t) => formatVolumeNl(t.transferVolumeNl) },
  sampleId: { header: 'Sample ID', get: (t) => t.sampleId ?? '' },
  sampleName: { header: 'Sample Name', get: (t) => t.sampleName ?? t.sampleId ?? '' },
  compoundId: { header: 'Compound ID', get: (t) => t.compoundId ?? '' },
  targetConcentration: {
    header: 'Target Concentration',
    get: (t) => (t.targetConcentration === undefined ? '' : String(t.targetConcentration)),
  },
  targetConcentrationUnits: { header: 'Concentration Units', get: (t) => t.targetConcentrationUnits ?? '' },
  achievedConcentration: {
    header: 'Achieved Concentration',
    get: (t) => (t.achievedConcentration === undefined ? '' : String(fix(t.achievedConcentration, 4))),
  },
  dilutionStep: { header: 'Dilution Step', get: (t) => (t.dilutionStep === undefined ? '' : String(t.dilutionStep)) },
  replicate: { header: 'Replicate', get: (t) => (t.replicate === undefined ? '' : String(t.replicate)) },
  transferType: { header: 'Transfer Type', get: (t) => t.kind },
};

/** The seven-column set most Echo Cherry Pick installs expect. */
export const DEFAULT_ECHO_COLUMNS: EchoColumnKey[] = [
  'sourcePlateBarcode',
  'sourcePlateType',
  'sourceWell',
  'destinationPlateBarcode',
  'destinationPlateType',
  'destinationWell',
  'transferVolume',
];

/** Ready-made column sets offered in the export UI. */
export const ECHO_COLUMN_PRESETS: Record<string, { label: string; columns: EchoColumnKey[] }> = {
  standard: { label: 'Standard Cherry Pick (7 columns)', columns: DEFAULT_ECHO_COLUMNS },
  withSampleId: {
    label: 'Cherry Pick + Sample ID',
    columns: [...DEFAULT_ECHO_COLUMNS, 'sampleId'],
  },
  minimal: {
    label: 'Minimal (source/destination/volume)',
    columns: ['sourcePlateBarcode', 'sourceWell', 'destinationPlateBarcode', 'destinationWell', 'transferVolume'],
  },
  annotated: {
    label: 'Annotated (all metadata)',
    columns: [...ECHO_COLUMN_KEYS] as EchoColumnKey[],
  },
};

/** Options for `serializePickListCsv`. */
export interface SerializeOptions {
  /** Column order. Defaults to {@link DEFAULT_ECHO_COLUMNS}. */
  columns?: EchoColumnKey[];
  /** Per-column header text overrides, for sites with custom Echo templates. */
  headerOverrides?: Partial<Record<EchoColumnKey, string>>;
  /** Field delimiter. Default `,`. */
  delimiter?: string;
  /** Line terminator. Default `\r\n` (Echo software is Windows-native). */
  newline?: string;
  /** Emit the header row. Default true. */
  includeHeader?: boolean;
  /** Append the unit to the transfer-volume header, e.g. `Transfer Volume (nL)`. */
  volumeHeaderIncludesUnit?: boolean;
}

/** Quote a CSV field when it contains the delimiter, a quote, or a newline. */
function csvField(value: string, delimiter: string): string {
  const s = value ?? '';
  if (s.includes(delimiter) || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/**
 * Serialise transfers as an Echo Cherry Pick CSV.
 *
 * @param transfers Valid transfers from {@link buildPickList}.
 * @param options Column set/order, header overrides, delimiter, newline.
 * @returns CSV text ready to hand to Echo Cherry Pick.
 */
export function serializePickListCsv(transfers: EchoTransfer[], options: SerializeOptions = {}): string {
  const {
    columns = DEFAULT_ECHO_COLUMNS,
    headerOverrides = {},
    delimiter = ',',
    newline = '\r\n',
    includeHeader = true,
    volumeHeaderIncludesUnit = false,
  } = options;

  const lines: string[] = [];
  if (includeHeader) {
    const headers = columns.map((key) => {
      let h = headerOverrides[key] ?? ECHO_COLUMN_DEFS[key].header;
      if (key === 'transferVolume' && volumeHeaderIncludesUnit && !/\(/.test(h)) h = `${h} (nL)`;
      return csvField(h, delimiter);
    });
    lines.push(headers.join(delimiter));
  }
  for (const t of transfers) {
    lines.push(columns.map((key) => csvField(ECHO_COLUMN_DEFS[key].get(t), delimiter)).join(delimiter));
  }
  return lines.join(newline) + newline;
}

/**
 * Serialise the companion survey / mapping CSV: one row per destination well
 * describing what will be in it. This is the file to hand to the analysis side
 * so plate maps and dose–response curves line up with the physical plate.
 *
 * @param result Output of {@link buildPickList}.
 * @param params Run parameters (for the final assay volume column).
 * @param options Delimiter / newline overrides.
 */
export function serializeSurveyCsv(
  result: EchoPickListResult,
  params: EchoRunParameters,
  options: Pick<SerializeOptions, 'delimiter' | 'newline'> = {}
): string {
  const delimiter = options.delimiter ?? ',';
  const newline = options.newline ?? '\r\n';
  const destVolNl = volumeToNanoliters(params.destinationWellVolume, params.destinationWellVolumeUnits);

  const header = [
    'Destination Plate Barcode',
    'Destination Plate Type',
    'Destination Well',
    'Compound ID',
    'Compound Name',
    'Source Plate Barcode',
    'Source Well',
    'Source Concentration',
    'Source Concentration Units',
    'Target Concentration',
    'Achieved Concentration',
    'Concentration Units',
    'Concentration Error %',
    'Compound Volume (nL)',
    'Backfill Volume (nL)',
    'Total Transferred (nL)',
    'Assay Volume (nL)',
    'Vehicle %',
    'Dilution Step',
    'Replicate',
  ];

  interface Row {
    barcode: string;
    plateTypeName: string;
    well: string;
    compoundId: string;
    compoundName: string;
    sourceBarcode: string;
    sourceWell: string;
    sourceConc?: number;
    sourceConcUnits?: string;
    target?: number;
    achieved?: number;
    units: string;
    errorPct?: number;
    compoundNl: number;
    backfillNl: number;
    step?: number;
    replicate?: number;
  }

  const rows = new Map<string, Row>();
  for (const t of result.transfers) {
    const key = `${t.destinationPlateBarcode}|${t.destinationWell}`;
    let row = rows.get(key);
    if (!row) {
      row = {
        barcode: t.destinationPlateBarcode,
        plateTypeName: t.destinationPlateTypeName,
        well: t.destinationWell,
        compoundId: '',
        compoundName: '',
        sourceBarcode: '',
        sourceWell: '',
        units: '',
        compoundNl: 0,
        backfillNl: 0,
      };
      rows.set(key, row);
    }
    if (t.kind === 'compound') {
      row.compoundId = t.compoundId ?? row.compoundId;
      row.compoundName = t.sampleName ?? row.compoundName;
      row.sourceBarcode = t.sourcePlateBarcode;
      row.sourceWell = t.sourceWell;
      row.sourceConc = t.sourceConcentration;
      row.sourceConcUnits = t.sourceConcentrationUnits;
      row.target = t.targetConcentration;
      // Split pieces of one logical transfer all carry the same achieved value.
      row.achieved = t.achievedConcentration;
      row.units = t.targetConcentrationUnits ?? row.units;
      row.errorPct = t.concentrationErrorPercent;
      row.step = t.dilutionStep;
      row.replicate = t.replicate;
      row.compoundNl = fix(row.compoundNl + t.transferVolumeNl, 3);
    } else {
      row.backfillNl = fix(row.backfillNl + t.transferVolumeNl, 3);
    }
  }

  const lines = [header.map((h) => csvField(h, delimiter)).join(delimiter)];
  const sorted = Array.from(rows.values()).sort(
    (a, b) => a.barcode.localeCompare(b.barcode) || compareWells(a.well, b.well)
  );
  for (const r of sorted) {
    const total = fix(r.compoundNl + r.backfillNl, 3);
    lines.push(
      [
        r.barcode,
        r.plateTypeName,
        r.well,
        r.compoundId,
        r.compoundName,
        r.sourceBarcode,
        r.sourceWell,
        r.sourceConc === undefined ? '' : String(r.sourceConc),
        r.sourceConcUnits ?? '',
        r.target === undefined ? '' : String(r.target),
        r.achieved === undefined ? '' : String(fix(r.achieved, 4)),
        r.units,
        r.errorPct === undefined ? '' : String(r.errorPct),
        formatVolumeNl(r.compoundNl),
        formatVolumeNl(r.backfillNl),
        formatVolumeNl(total),
        formatVolumeNl(destVolNl),
        destVolNl > 0 ? String(fix((total / destVolNl) * 100, 3)) : '',
        r.step === undefined ? '' : String(r.step),
        r.replicate === undefined ? '' : String(r.replicate),
      ]
        .map((v) => csvField(String(v), delimiter))
        .join(delimiter)
    );
  }
  return lines.join(newline) + newline;
}

/**
 * Render a human-readable transfer summary: run parameters, per-plate counts,
 * per-source-well draw volumes with overdraw flags, rejected transfers, and all
 * errors/warnings. Downloaded as a `.txt` companion to the CSVs.
 *
 * @param result Output of {@link buildPickList}.
 * @param params Run parameters used to produce it.
 */
export function serializeTransferSummary(result: EchoPickListResult, params: EchoRunParameters): string {
  const L: string[] = [];
  const destVolNl = volumeToNanoliters(params.destinationWellVolume, params.destinationWellVolumeUnits);
  const doses = expandDoseSeries(params.dose);

  L.push('Echo Cherry Pick — Transfer Summary');
  L.push(`Generated: ${new Date().toISOString()}`);
  L.push('');
  L.push('RUN PARAMETERS');
  L.push(`  Destination plate format : ${params.destinationPlateType}-well (${params.destinationPlateTypeName})`);
  L.push(`  Destination barcodes     : ${result.destinationPlateBarcodes.join(', ')}`);
  L.push(`  Assay volume per well    : ${params.destinationWellVolume} ${params.destinationWellVolumeUnits} (${formatVolumeNl(destVolNl)} nL)`);
  L.push(`  Default source plate type: ${params.defaultSourcePlateType}`);
  L.push(`  Droplet / min / max      : ${params.dropletVolumeNl} nL / ${params.minTransferVolumeNl} nL / ${params.maxTransferVolumeNl} nL`);
  L.push(`  Split large transfers    : ${params.splitLargeTransfers ? 'yes' : 'no'}`);
  L.push(`  Source dead volume       : ${params.sourceDeadVolume} ${params.sourceDeadVolumeUnits} (per fluid-type default where known)`);
  L.push(`  Well label format        : ${params.wellFormat === 'padded' ? 'zero-padded (A01)' : 'compact (A1)'}`);
  L.push(`  Replicates               : ${params.replicates}`);
  L.push(
    `  Dose series              : ${
      params.dose.mode === 'titration'
        ? `${params.dose.steps}-point, ${params.dose.dilutionFactor}-fold from ${params.dose.startConcentration} ${params.dose.units}`
        : `${params.dose.fixedConcentrations.join(', ')} ${params.dose.units}`
    }`
  );
  L.push(`  Dose points              : ${doses.map((d) => `${fix(d.concentration, 6)}`).join(', ')} ${params.dose.units}`);
  L.push(
    `  Backfill                 : ${
      params.backfill.enabled
        ? `to ${params.backfill.targetVolume} ${params.backfill.targetVolumeUnits} from ${params.backfill.sourcePlateBarcode} ${params.backfill.sourceWells.join('/')} (${params.backfill.sampleId})`
        : 'disabled'
    }`
  );
  L.push(
    `  Intermediate plates      : ${
      params.intermediateDilution.enabled
        ? `${params.intermediateDilution.prepMode === 'echo' ? 'Echo-built' : 'prepared off-instrument'}, ` +
          `${params.intermediateDilution.prepVolume} ${params.intermediateDilution.prepVolumeUnits} per well ` +
          `in ${params.intermediateDilution.plateType}, up to ${params.intermediateDilution.maxTiersPerCompound} tiers/compound`
        : 'disabled'
    }`
  );
  L.push('');

  const dilutionLines = summarizeDilutionPlan(result.dilutionPlan);
  if (dilutionLines.length > 0) {
    L.push(...dilutionLines);
    L.push('');
  }

  L.push('TOTALS');
  L.push(`  Transfers written : ${result.summary.totalTransfers} (${result.summary.compoundTransfers} compound, ${result.summary.backfillTransfers} backfill)`);
  if (result.summary.preparationTransfers > 0) {
    L.push(
      `  Preparation run   : ${result.summary.preparationTransfers} transfers into ${result.summary.intermediateWells} intermediate well(s) — run first`
    );
  }
  L.push(`  Total volume      : ${formatVolumeNl(result.summary.totalVolumeNl)} nL (${fix(result.summary.totalVolumeNl / 1000, 3)} µL)`);
  L.push(`  Rejected transfers: ${result.summary.rejectedCount}`);
  L.push(`  Errors / warnings : ${result.summary.errorCount} / ${result.summary.warningCount}`);
  L.push('');

  L.push('DESTINATION PLATES');
  for (const p of result.summary.destinationPlates) {
    L.push(
      `  ${p.destinationPlateBarcode.padEnd(16)} ${String(p.transferCount).padStart(5)} transfers  ${String(p.wellsUsed).padStart(4)} wells  ${formatVolumeNl(p.totalVolumeNl).padStart(10)} nL  (${p.compoundTransferCount} compound / ${p.backfillTransferCount} backfill)`
    );
  }
  L.push('');

  L.push('SOURCE WELL USAGE');
  L.push('  Plate            Well   Compound              Draws   Required nL   Available nL   Status');
  for (const u of result.summary.sourceWells) {
    const status = u.overdrawn
      ? `OVER by ${formatVolumeNl(u.shortfallNl ?? 0)} nL`
      : u.availableVolumeNl === undefined
        ? 'no stock volume given'
        : 'ok';
    L.push(
      `  ${u.sourcePlateBarcode.padEnd(16)} ${u.sourceWell.padEnd(6)} ${(u.compoundId ?? '').padEnd(20)} ${String(u.transferCount).padStart(5)}   ${formatVolumeNl(u.totalVolumeNl).padStart(11)}   ${(u.availableVolumeNl === undefined ? '-' : formatVolumeNl(u.availableVolumeNl)).padStart(12)}   ${status}`
    );
  }
  L.push('');

  if (result.rejected.length > 0) {
    L.push(`REJECTED TRANSFERS (${result.rejected.length}) — NOT written to the pick list`);
    for (const r of result.rejected) {
      L.push(`  [${r.code}] ${r.compoundId} ${r.sourcePlateBarcode}:${r.sourceWell} → ${r.destinationPlateBarcode}:${r.destinationWell} (${formatVolumeNl(r.requestedVolumeNl)} nL) — ${r.reason}`);
    }
    L.push('');
  }

  const errors = result.issues.filter((i) => i.level === 'error');
  const warnings = result.issues.filter((i) => i.level === 'warning');
  if (errors.length > 0) {
    L.push(`ERRORS (${errors.length})`);
    for (const e of errors) L.push(`  [${e.code}] ${e.message}`);
    L.push('');
  }
  if (warnings.length > 0) {
    L.push(`WARNINGS (${warnings.length})`);
    for (const w of warnings) L.push(`  [${w.code}] ${w.message}`);
    L.push('');
  }

  return L.join('\r\n') + '\r\n';
}

/**
 * Serialise the summary as CSV (per-source-well rollup), for sites that prefer
 * to load the reconciliation into a spreadsheet.
 *
 * @param result Output of {@link buildPickList}.
 * @param options Delimiter / newline overrides.
 */
export function serializeSourceUsageCsv(
  result: EchoPickListResult,
  options: Pick<SerializeOptions, 'delimiter' | 'newline'> = {}
): string {
  const delimiter = options.delimiter ?? ',';
  const newline = options.newline ?? '\r\n';
  const header = [
    'Source Plate Barcode',
    'Source Plate Type',
    'Source Well',
    'Compound ID',
    'Transfer Count',
    'Required Volume (nL)',
    'Stock Volume (nL)',
    'Dead Volume (nL)',
    'Available Volume (nL)',
    'Shortfall (nL)',
    'Status',
  ];
  const lines = [header.map((h) => csvField(h, delimiter)).join(delimiter)];
  for (const u of result.summary.sourceWells) {
    lines.push(
      [
        u.sourcePlateBarcode,
        u.sourcePlateType,
        u.sourceWell,
        u.compoundId ?? '',
        String(u.transferCount),
        formatVolumeNl(u.totalVolumeNl),
        u.stockVolumeNl === undefined ? '' : formatVolumeNl(u.stockVolumeNl),
        formatVolumeNl(u.deadVolumeNl),
        u.availableVolumeNl === undefined ? '' : formatVolumeNl(u.availableVolumeNl),
        u.shortfallNl === undefined ? '' : formatVolumeNl(u.shortfallNl),
        u.overdrawn ? 'INSUFFICIENT' : u.availableVolumeNl === undefined ? 'UNKNOWN' : 'OK',
      ]
        .map((v) => csvField(String(v), delimiter))
        .join(delimiter)
    );
  }
  return lines.join(newline) + newline;
}

/* -------------------------------------------------------------------------- */
/* Download helper                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Trigger a browser download of text content. Mirrors the Blob/anchor pattern
 * used by `exportToCSV` in `AssayPlateDesigner.tsx`. No-op on the server.
 *
 * @param filename Suggested file name.
 * @param content File contents.
 * @param mimeType MIME type; defaults to `text/csv`.
 */
export function downloadTextFile(filename: string, content: string, mimeType = 'text/csv;charset=utf-8'): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const blob = new Blob([content], { type: mimeType });
  const url = window.URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  window.URL.revokeObjectURL(url);
}

/* -------------------------------------------------------------------------- */
/* Self-checks                                                                 */
/* -------------------------------------------------------------------------- */

function check(name: string, condition: boolean, detail?: string): SelfCheckResult {
  return { name, passed: condition, detail: condition ? undefined : detail };
}

/**
 * Run built-in validation of the volume math and pick-list builder. There is no
 * test runner in this project; call this from a console or scratch script:
 * `runEchoExportSelfChecks().filter(r => !r.passed)`.
 *
 * @returns One result per assertion.
 */
export function runEchoExportSelfChecks(): SelfCheckResult[] {
  const out: SelfCheckResult[] = [];

  // --- unit math ---
  out.push(check('mM → µM', convertConcentration(10, 'mM', 'µM') === 10000, String(convertConcentration(10, 'mM', 'µM'))));
  out.push(check('µL → nL', volumeToNanoliters(40, 'µL') === 40000, String(volumeToNanoliters(40, 'µL'))));

  // 10 µM final in 40 µL from a 10 mM stock → 40 nL.
  const raw = computeRawTransferVolumeNl(10, 'µM', 40, 'µL', 10, 'mM');
  out.push(check('10 µM in 40 µL from 10 mM = 40 nL', Math.abs(raw - 40) < 1e-9, String(raw)));

  // 1 µM final in 25 µL from 10 mM → 2.5 nL (exactly one droplet).
  const raw2 = computeRawTransferVolumeNl(1, 'µM', 25, 'µL', 10, 'mM');
  out.push(check('1 µM in 25 µL from 10 mM = 2.5 nL', Math.abs(raw2 - 2.5) < 1e-9, String(raw2)));

  // --- droplet rounding ---
  out.push(check('round 41 → 40', roundToDroplet(41) === 40, String(roundToDroplet(41))));
  out.push(check('round 44 → 45', roundToDroplet(44) === 45, String(roundToDroplet(44))));
  out.push(check('round 1.2 → 0', roundToDroplet(1.2) === 0, String(roundToDroplet(1.2))));
  out.push(check('round-down 44 → 42.5', roundToDroplet(44, 2.5, 'down') === 42.5, String(roundToDroplet(44, 2.5, 'down'))));
  out.push(check('7.5 is droplet multiple', isDropletMultiple(7.5)));
  out.push(check('7.6 is not droplet multiple', !isDropletMultiple(7.6)));

  // --- dose expansion ---
  const series = expandDoseSeries({
    mode: 'titration',
    units: 'µM',
    fixedConcentrations: [],
    startConcentration: 10,
    dilutionFactor: 10,
    steps: 3,
  });
  out.push(check('3-point 10-fold series', series.map((s) => s.concentration).join(',') === '10,1,0.1', series.map((s) => s.concentration).join(',')));

  // --- end-to-end pick list ---
  const compounds: CompoundEntry[] = [
    {
      key: 'k1',
      compoundId: 'CMP-1',
      sourcePlateBarcode: 'SRC001',
      sourceWell: 'A1',
      sourceWellRaw: 'A1',
      sourceConcentration: 10,
      sourceConcentrationUnits: 'mM',
      stockVolume: 40,
      stockVolumeUnits: 'µL',
      sourcePlateType: '384LDV_DMSO',
      sourceLine: 2,
    },
    {
      key: 'k2',
      compoundId: 'CMP-2',
      sourcePlateBarcode: 'SRC001',
      sourceWell: 'B2',
      sourceWellRaw: 'B02',
      sourceConcentration: 10,
      sourceConcentrationUnits: 'mM',
      stockVolume: 40,
      stockVolumeUnits: 'µL',
      sourcePlateType: '384LDV_DMSO',
      sourceLine: 3,
    },
  ];

  const defaults = createDefaultEchoParameters(384);
  // Base parameters with automatic dilution OFF: these checks pin the direct
  // transfer path, where an out-of-range dose is rejected rather than routed.
  const params: EchoRunParameters = {
    ...defaults,
    intermediateDilution: { ...defaults.intermediateDilution, enabled: false },
    destinationPlateBarcodes: ['ASSAY001'],
    destinationWellVolume: 40,
    destinationWellVolumeUnits: 'µL',
    dose: { mode: 'titration', units: 'µM', fixedConcentrations: [], startConcentration: 10, dilutionFactor: 10, steps: 3 },
    replicates: 2,
  };

  const result = buildPickList(compounds, params);
  // 2 compounds × 3 doses × 2 replicates = 12 wells; 0.1 µM needs 0.4 nL → below min.
  out.push(check('12 jobs, 8 valid transfers', result.transfers.length === 8, `${result.transfers.length} transfers`));
  out.push(check('4 rejected below-minimum', result.rejected.filter((r) => r.code === 'below-min-transfer').length === 4, JSON.stringify(result.rejected.map((r) => r.code))));
  out.push(check('all volumes droplet-exact', result.transfers.every((t) => isDropletMultiple(t.transferVolumeNl)), JSON.stringify(result.transfers.map((t) => t.transferVolumeNl))));
  out.push(check('top dose is 40 nL', result.transfers[0].transferVolumeNl === 40, String(result.transfers[0]?.transferVolumeNl)));
  out.push(check('source wells padded to A01', result.transfers[0].sourceWell === 'A01', result.transfers[0]?.sourceWell));
  out.push(check('destination wells padded', result.transfers[0].destinationWell === 'A01', result.transfers[0]?.destinationWell));

  const csv = serializePickListCsv(result.transfers);
  const headerLine = csv.split('\r\n')[0];
  out.push(
    check(
      'default CSV header matches Echo Cherry Pick',
      headerLine === 'Source Plate Barcode,Source Plate Type,Source Well,Destination Plate Barcode,Destination Plate Type,Destination Well,Transfer Volume',
      headerLine
    )
  );
  out.push(check('CSV has one line per transfer', csv.trim().split('\r\n').length === result.transfers.length + 1, String(csv.trim().split('\r\n').length)));

  const withSample = serializePickListCsv(result.transfers, { columns: ECHO_COLUMN_PRESETS.withSampleId.columns });
  out.push(check('Sample ID column appended', withSample.split('\r\n')[0].endsWith('Sample ID'), withSample.split('\r\n')[0]));

  // --- insufficient source volume ---
  const tiny: CompoundEntry[] = [
    { ...compounds[0], stockVolume: 2.55, stockVolumeUnits: 'µL', sourcePlateType: '384LDV_DMSO' },
  ];
  const tinyResult = buildPickList(tiny, {
    ...params,
    replicates: 4,
    dose: { mode: 'fixed', units: 'µM', fixedConcentrations: [10], startConcentration: 10, dilutionFactor: 2, steps: 1 },
  });
  // 2.55 µL stock − 2.5 µL LDV dead volume = 50 nL usable → only 1 × 40 nL transfer fits.
  out.push(check('overdraw stops after available volume', tinyResult.transfers.length === 1, `${tinyResult.transfers.length} transfers`));
  out.push(check('overdraw is reported', tinyResult.summary.overdrawnSourceWells.length === 1, JSON.stringify(tinyResult.summary.overdrawnSourceWells)));
  out.push(
    check(
      'overdraw rejections carry a reason',
      tinyResult.rejected.length === 3 && tinyResult.rejected.every((r) => r.code === 'insufficient-source-volume'),
      JSON.stringify(tinyResult.rejected.map((r) => r.code))
    )
  );

  // --- backfill ---
  const bfResult = buildPickList(compounds, {
    ...params,
    replicates: 1,
    dose: { mode: 'fixed', units: 'µM', fixedConcentrations: [10, 1], startConcentration: 10, dilutionFactor: 10, steps: 2 },
    backfill: {
      enabled: true,
      sourcePlateBarcode: 'DMSO_SRC',
      sourcePlateType: '6RES_AQ_BP2',
      sourceWells: ['A1'],
      targetVolume: 40,
      targetVolumeUnits: 'nL',
      sampleId: 'DMSO',
      wellVolume: 0,
      wellVolumeUnits: 'µL',
    },
  });
  const bfTransfers = bfResult.transfers.filter((t) => t.kind === 'backfill');
  out.push(check('backfill only tops up the low dose', bfTransfers.length === 2, `${bfTransfers.length} backfill rows`));
  out.push(
    check(
      'backfill tops 5 nL compound up to the 40 nL target',
      bfTransfers.every((t) => t.transferVolumeNl === 35),
      JSON.stringify(bfTransfers.map((t) => t.transferVolumeNl))
    )
  );

  // --- max transfer / split ---
  const bigParams: EchoRunParameters = {
    ...params,
    replicates: 1,
    maxTransferVolumeNl: 25,
    splitLargeTransfers: true,
    dose: { mode: 'fixed', units: 'µM', fixedConcentrations: [10], startConcentration: 10, dilutionFactor: 2, steps: 1 },
  };
  const bigResult = buildPickList([compounds[0]], bigParams);
  out.push(check('40 nL split into 2 × 20 nL', bigResult.transfers.length === 2 && bigResult.transfers.every((t) => t.transferVolumeNl === 20), JSON.stringify(bigResult.transfers.map((t) => t.transferVolumeNl))));

  const noSplit = buildPickList([compounds[0]], { ...bigParams, splitLargeTransfers: false });
  out.push(check('over-max transfer is rejected when splitting is off', noSplit.transfers.length === 0 && noSplit.rejected[0]?.code === 'above-max-transfer', JSON.stringify(noSplit.rejected.map((r) => r.code))));

  // --- survey csv ---
  const survey = serializeSurveyCsv(result, params);
  out.push(check('survey has one row per used destination well', survey.trim().split('\r\n').length === 8 + 1, String(survey.trim().split('\r\n').length)));

  // --- intermediate dilution -----------------------------------------------
  // The same run as above, with automatic dilution on: the four doses that were
  // rejected as below-minimum must now execute through a planned intermediate.
  const dilResult = buildPickList(compounds, {
    ...params,
    intermediateDilution: { ...defaults.intermediateDilution, enabled: true },
  });
  out.push(
    check(
      'intermediate dilution rescues the out-of-range doses',
      dilResult.transfers.length === 12 && dilResult.rejected.length === 0,
      `${dilResult.transfers.length} transfers, ${dilResult.rejected.length} rejected`
    )
  );
  out.push(
    check(
      'a preparation run is emitted for the intermediate plate',
      dilResult.preparationTransfers.length > 0 &&
        dilResult.dilutionPlan.tiers.length > 0 &&
        dilResult.preparationTransfers.every(
          (t) => t.kind === 'intermediate-prep' || t.kind === 'intermediate-diluent'
        ),
      `${dilResult.preparationTransfers.length} prep transfers, ${dilResult.dilutionPlan.tiers.length} tier(s)`
    )
  );
  out.push(
    check(
      'preparation transfers are droplet-exact and sum to the prep volume',
      dilResult.dilutionPlan.tiers.every(
        (t) =>
          isDropletMultiple(t.parentVolumeNl) &&
          isDropletMultiple(t.diluentVolumeNl) &&
          Math.abs(t.parentVolumeNl + t.diluentVolumeNl - t.prepVolumeNl) < 1e-6
      ),
      JSON.stringify(
        dilResult.dilutionPlan.tiers.map((t) => [t.parentVolumeNl, t.diluentVolumeNl, t.prepVolumeNl])
      )
    )
  );
  {
    // Doses drawn from an intermediate must be costed against the concentration
    // the well actually reaches, not the nominal one it was aimed at.
    const viaTier = dilResult.transfers.filter(
      (t) => t.kind === 'compound' && t.sourcePlateBarcode.startsWith('INT')
    );
    const exact = viaTier.every((t) => {
      const tier = dilResult.dilutionPlan.tiers.find(
        (x) => x.plateBarcode === t.sourcePlateBarcode && x.wells.includes(t.sourceWell)
      );
      if (!tier) return false;
      const expected = molarToUnit(
        (concentrationToMolar(tier.achievedConcentration, tier.units) * t.transferVolumeNl) / 40000,
        t.targetConcentrationUnits ?? 'µM'
      );
      return Math.abs(expected - (t.achievedConcentration ?? 0)) < 1e-6;
    });
    out.push(
      check(
        'achieved concentrations follow the intermediate well, not the nominal fold',
        viaTier.length > 0 && exact,
        `${viaTier.length} transfer(s) drawn from an intermediate`
      )
    );
  }
  {
    // Building the intermediate draws real volume out of the stock well; that
    // draw has to be visible in the source accounting.
    const stock = dilResult.summary.sourceWells.find(
      (u) => u.sourcePlateBarcode === 'SRC001' && u.sourceWell === 'A01'
    );
    const direct = dilResult.transfers
      .filter((t) => t.sourcePlateBarcode === 'SRC001' && t.sourceWell === 'A01')
      .reduce((sum, t) => sum + t.transferVolumeNl, 0);
    const prep = dilResult.preparationTransfers
      .filter((t) => t.sourcePlateBarcode === 'SRC001' && t.sourceWell === 'A01')
      .reduce((sum, t) => sum + t.transferVolumeNl, 0);
    out.push(
      check(
        'preparation draws are booked against the stock well',
        !!stock && prep > 0 && Math.abs(stock.totalVolumeNl - (direct + prep)) < 1e-6,
        `usage ${stock?.totalVolumeNl} nL = ${direct} nL assay + ${prep} nL prep`
      )
    );
  }
  {
    // A curve far below the stock window needs more than one dilution step; the
    // planner must cascade rather than give up.
    const deep = buildPickList([compounds[0]], {
      ...params,
      replicates: 1,
      intermediateDilution: { ...defaults.intermediateDilution, enabled: true },
      dose: {
        mode: 'titration',
        units: 'µM',
        fixedConcentrations: [],
        startConcentration: 100,
        dilutionFactor: 3,
        steps: 10,
      },
    });
    out.push(
      check(
        'a 10-point 3-fold curve from one stock executes end to end',
        deep.transfers.filter((t) => t.kind === 'compound').length === 10 && deep.rejected.length === 0,
        `${deep.transfers.filter((t) => t.kind === 'compound').length}/10 doses, ${deep.rejected.length} rejected`
      )
    );
    out.push(
      check(
        'cascaded tiers are ordered by preparation pass',
        deep.dilutionPlan.tiers.every((t, i, all) => i === 0 || t.stage >= all[i - 1].stage) &&
          deep.dilutionPlan.stages >= 1,
        `stages: ${deep.dilutionPlan.tiers.map((t) => t.stage).join(',')}`
      )
    );
  }

  return out;
}
