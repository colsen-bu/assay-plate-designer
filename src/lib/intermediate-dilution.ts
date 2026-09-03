/**
 * Intermediate dilution-plate planner.
 *
 * The Echo dilutes by *varying the transfer volume*, so a single source stock
 * can only reach final concentrations inside one window:
 *
 * ```
 *   [ minTransfer × C_stock / V_assay ,  maxTransfer × C_stock / V_assay ]
 * ```
 *
 * From a 10 mM stock into 40 µL with a 2.5 nL droplet and a 1 % DMSO ceiling
 * that window is ≈ 0.625 µM → 100 µM: about 160-fold, or seven 2-fold steps.
 * Any dose-response curve wider than that — which is most of them — cannot be
 * executed by the Echo from neat stock alone. The standard answer, and what
 * Echo Dose Response does, is to acoustically build an **intermediate dilution
 * plate**: a handful of wells holding pre-diluted compound, which then act as
 * the source for the low end of the curve.
 *
 * This module plans those plates:
 *
 *  1. It works out, per compound, which requested doses fall below the neat
 *     stock's window.
 *  2. It picks the smallest set of dilution *tiers* that brings every one of
 *     those doses back inside an executable transfer window, cascading tier →
 *     tier when a single dilution step cannot span the required fold.
 *  3. It lays the tiers out on one or more intermediate plates and emits the
 *     **preparation transfers** (compound + diluent) that build them.
 *  4. It reports the concentration each intermediate well *actually* reaches
 *     after droplet rounding, so the downstream assay transfers are computed
 *     from the real concentration rather than the nominal one.
 *
 * The output is consumed by `./echo-export`, which swaps the planned
 * intermediate wells in as the source for the doses they serve. Everything here
 * is pure and DOM-free.
 */

import {
  type CompoundEntry,
  type ConcentrationUnit,
  type VolumeUnit,
  type WellFormat,
  enumerateWells,
  normalizeWellId,
} from './compound-import';
import {
  DEFAULT_DEAD_VOLUME_UL,
  DEFAULT_MAX_WELL_VOLUME_UL,
  concentrationToMolar,
  fix,
  formatVolumeNl,
  lookupPlateTypeDefault,
  molarToUnit,
  nanolitersToUnit,
  roundToDroplet,
  volumeToNanoliters,
} from './echo-units';
import type { EchoIssue, EchoRunParameters, EchoTransfer } from './echo-export';

/* -------------------------------------------------------------------------- */
/* Configuration                                                               */
/* -------------------------------------------------------------------------- */

/** Vehicle source used to make an intermediate dilution up to volume. */
export interface DiluentSource {
  sourcePlateBarcode: string;
  sourcePlateType: string;
  /** Reservoir wells, used round-robin across preparation transfers. */
  sourceWells: string[];
  /** Written to the Sample ID column for diluent rows. */
  sampleId: string;
  /** Volume available in each diluent well (0 = unlimited / not tracked). */
  wellVolume: number;
  wellVolumeUnits: VolumeUnit;
}

/** How the run may build intermediate dilutions, and where they live. */
export interface IntermediateDilutionConfig {
  /**
   * When true, doses that fall below the neat stock's minimum-transfer window
   * are routed through automatically planned intermediate wells instead of
   * being rejected.
   */
  enabled: boolean;
  /**
   * `echo` emits acoustic preparation transfers that build the plate on the
   * instrument. `manual` plans the identical plate but marks the preparation as
   * off-instrument, for a liquid handler or a hand-pipetted worksheet.
   */
  prepMode: 'echo' | 'manual';
  /** Echo source plate / fluid type of the intermediate plate when drawn *from*. */
  plateType: string;
  /** Plate format used to enumerate intermediate wells. */
  plateFormat: 96 | 384;
  /** Echo plate-library name used when the intermediate plate is dispensed *into*. */
  destinationPlateTypeName: string;
  /** Used to synthesise intermediate plate barcodes. */
  barcodePrefix: string;
  /** Explicit intermediate plate barcodes; extras come from `barcodePrefix`. */
  barcodes: string[];
  /**
   * Total volume placed in each intermediate well, dead volume included. The
   * usable volume is this minus the plate type's dead volume, so a 5 µL prep in
   * a 384LDV plate (2.5 µL dead) supplies 2.5 µL of downstream transfers.
   */
  prepVolume: number;
  prepVolumeUnits: VolumeUnit;
  /** First intermediate well to use. */
  startWell: string;
  /** Intermediate-plate fill traversal. */
  fillDirection: 'row' | 'column';
  /** Intermediate wells to leave empty. */
  excludedWells: string[];
  /** Vehicle used to dilute. */
  diluent: DiluentSource;
  /** Hard cap on dilution tiers created per compound. */
  maxTiersPerCompound: number;
  /**
   * Smallest number of droplets any planned assay transfer may use — the single
   * knob that sets how accurate the bottom of a curve is allowed to be.
   *
   * Nearest-droplet rounding moves a transfer by at most half a droplet, so a
   * transfer of `N` droplets carries at most `50 / N` percent concentration
   * error. N = 2 permits 25 %, which is enough to shift a fitted EC50; N = 10
   * holds every dose inside 5 %, matching the default
   * `concentrationTolerancePercent`. Raising it makes each tier's usable window
   * narrower and so costs more tiers.
   */
  minDropletsPerTransfer: number;
  /**
   * Keep planned assay transfers inside `maxVehicleFractionPercent` of the
   * destination well volume. Leaving this on is what forces a genuinely
   * separate tier rather than one enormous transfer.
   */
  respectVehicleCeiling: boolean;
  /**
   * Snap tier dilutions to legible fold factors (10×, 25×, 100×, …) instead of
   * whatever exact number maximises headroom. Never at the cost of legality:
   * a rounded fold is only used when it stays inside the executable window.
   */
  roundFolds: boolean;
}

/**
 * Default intermediate-dilution settings: enabled, Echo-built, on a 384LDV
 * plate at 5 µL per well (2.5 µL usable), diluted with DMSO.
 */
export function createDefaultIntermediateDilutionConfig(): IntermediateDilutionConfig {
  return {
    enabled: true,
    prepMode: 'echo',
    plateType: '384LDV_DMSO',
    plateFormat: 384,
    destinationPlateTypeName: '384LDV_Plus_AQ_SP',
    barcodePrefix: 'INT',
    barcodes: [],
    prepVolume: 5,
    prepVolumeUnits: 'µL',
    startWell: 'A1',
    fillDirection: 'column',
    excludedWells: [],
    diluent: {
      sourcePlateBarcode: 'DMSO_SRC',
      sourcePlateType: '384PP_DMSO',
      sourceWells: ['A1'],
      sampleId: 'DMSO',
      wellVolume: 0,
      wellVolumeUnits: 'µL',
    },
    maxTiersPerCompound: 8,
    minDropletsPerTransfer: 10,
    respectVehicleCeiling: true,
    roundFolds: true,
  };
}

/* -------------------------------------------------------------------------- */
/* Plan model                                                                  */
/* -------------------------------------------------------------------------- */

/** One destination-well demand the planner has to satisfy. */
export interface DilutionDemand {
  compound: CompoundEntry;
  /** Requested final concentration. */
  concentration: number;
  units: ConcentrationUnit;
  /** How many destination wells want this compound at this concentration. */
  wellCount: number;
}

/** One pre-diluted stock created on an intermediate plate. */
export interface IntermediateTier {
  id: string;
  compoundId: string;
  compoundName?: string;
  /** 1-based; tier 0 would be the neat stock, which is never a tier. */
  tierIndex: number;
  /**
   * Preparation pass this tier belongs to. Tiers made from the neat stock are
   * stage 1; a tier made from another tier is one stage later, and the plate
   * must be re-seated between stages.
   */
  stage: number;
  /** Dilution relative to the neat stock. */
  foldFromStock: number;
  /** Dilution relative to whatever this tier is made from. */
  foldFromParent: number;
  /** Undefined when made directly from the neat stock. */
  parentTierId?: string;
  parentPlateBarcode: string;
  parentPlateType: string;
  parentWell: string;
  /** Concentration of the thing this tier is diluted from, in `units`. */
  parentConcentration: number;
  /** Concentration the tier was aiming for. */
  nominalConcentration: number;
  /** Concentration after droplet rounding of the preparation transfers. */
  achievedConcentration: number;
  units: ConcentrationUnit;
  plateBarcode: string;
  /** Every physical well holding this tier — more than one when demand needs it. */
  wells: string[];
  /** Parent volume dispensed into each well, in nL. */
  parentVolumeNl: number;
  /** Diluent volume dispensed into each well, in nL. */
  diluentVolumeNl: number;
  /** Actual total volume per well after rounding, in nL. */
  prepVolumeNl: number;
  /** Dead volume of the intermediate plate type, in nL. */
  deadVolumeNl: number;
  /** Volume drawable from each well, in nL. */
  usableVolumeNl: number;
  /** Total volume downstream transfers draw from this tier, in nL. */
  drawVolumeNl: number;
  /** Requested concentrations this tier is the source for, in `units`. */
  servesConcentrations: number[];
}

/** Where one requested (compound, dose) pair is sourced from. */
export interface DoseRouting {
  compoundId: string;
  concentration: number;
  units: ConcentrationUnit;
  wellCount: number;
  /** `direct` draws from the neat stock; `intermediate` from a planned tier. */
  route: 'direct' | 'intermediate' | 'unreachable';
  tierId?: string;
  foldFromStock?: number;
  /** Volume one destination well draws from the resolved source, in nL. */
  transferVolumeNl?: number;
  reason?: string;
}

/** Everything `./echo-export` needs to route transfers through intermediates. */
export interface IntermediateDilutionPlan {
  /** False when the planner was disabled or found nothing that needed diluting. */
  active: boolean;
  tiers: IntermediateTier[];
  /**
   * Transfers that build the intermediate plates. These must be executed —
   * and the plate mixed and spun — **before** the assay pick list runs.
   */
  prepTransfers: EchoTransfer[];
  /** Number of preparation passes; > 1 means a cascade that re-seats the plate. */
  stages: number;
  /**
   * `demandKey(compound, concentration, units)` → the physical source wells for
   * that dose, one entry per well of the serving tier, to be used round-robin.
   */
  sourceByDemand: Map<string, CompoundEntry[]>;
  routing: DoseRouting[];
  plateBarcodes: string[];
  issues: EchoIssue[];
}

/** An empty, inactive plan — what callers get when the feature is off. */
export function emptyDilutionPlan(): IntermediateDilutionPlan {
  return {
    active: false,
    tiers: [],
    prepTransfers: [],
    stages: 0,
    sourceByDemand: new Map(),
    routing: [],
    plateBarcodes: [],
    issues: [],
  };
}

/**
 * Stable key for one (compound, concentration) demand. Concentration is
 * canonicalised to molar so the same dose expressed in different units
 * resolves to the same source.
 *
 * @param compoundKey `CompoundEntry.key` of the *original* stock well.
 * @param concentration Requested final concentration.
 * @param units Units of `concentration`.
 */
export function demandKey(
  compoundKey: string,
  concentration: number,
  units: ConcentrationUnit
): string {
  const molar = concentrationToMolar(concentration, units);
  return `${compoundKey}|${molar > 0 ? molar.toExponential(9) : '0'}`;
}

/* -------------------------------------------------------------------------- */
/* Fold selection                                                              */
/* -------------------------------------------------------------------------- */

/** Legible dilution mantissas, ×10^k, used when `roundFolds` is on. */
const FOLD_MANTISSAS = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8];

/**
 * Largest legible fold that is still ≤ `maxFold` and ≥ `minFold`.
 *
 * Rounding *down* from the maximum legal fold is deliberate: a smaller fold
 * gives a more concentrated intermediate, which keeps every transfer drawn from
 * it comfortably above the droplet minimum.
 *
 * @returns A legible fold, or `null` when no ladder value fits the window.
 */
export function chooseLegibleFold(minFold: number, maxFold: number): number | null {
  if (!(maxFold >= minFold) || !(maxFold > 0)) return null;
  const topDecade = Math.floor(Math.log10(maxFold));
  for (let k = topDecade; k >= topDecade - 12; k--) {
    const scale = Math.pow(10, k);
    for (let m = FOLD_MANTISSAS.length - 1; m >= 0; m--) {
      const candidate = fix(FOLD_MANTISSAS[m] * scale, 9);
      if (candidate <= maxFold && candidate >= minFold) return candidate;
    }
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Planner                                                                     */
/* -------------------------------------------------------------------------- */

/** Executable transfer window for the assay plate, in nL. */
interface TransferWindow {
  minNl: number;
  maxNl: number;
  destVolNl: number;
}

/** Working record for one compound while tiers are being chosen. */
interface CompoundPlan {
  compound: CompoundEntry;
  /** Requested concentrations in molar, descending, with their well counts. */
  demands: { molar: number; wellCount: number; concentration: number; units: ConcentrationUnit }[];
  tiers: IntermediateTier[];
}

/**
 * Resolve the intermediate plate barcodes, synthesising any the user did not
 * supply (`INT-01`, `INT-02`, …).
 */
function resolveIntermediateBarcodes(config: IntermediateDilutionConfig, count: number): string[] {
  const supplied = config.barcodes.map((b) => b.trim()).filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < Math.max(1, count); i++) {
    out.push(supplied[i] ?? `${config.barcodePrefix || 'INT'}-${String(i + 1).padStart(2, '0')}`);
  }
  return out;
}

/**
 * Compute the executable transfer window for the assay plate: no smaller than
 * one droplet / the configured minimum, no larger than the per-transfer maximum,
 * the vehicle ceiling (when enforced), or the destination well itself.
 */
function transferWindow(params: EchoRunParameters): TransferWindow {
  const droplet = params.dropletVolumeNl > 0 ? params.dropletVolumeNl : 2.5;
  const destVolNl = volumeToNanoliters(params.destinationWellVolume, params.destinationWellVolumeUnits);
  const minNl = Math.max(droplet, params.minTransferVolumeNl);
  const hardMax = params.maxTransferVolumeNl > 0 ? params.maxTransferVolumeNl : Number.POSITIVE_INFINITY;
  const vehicleMax =
    params.intermediateDilution.respectVehicleCeiling && params.maxVehicleFractionPercent > 0
      ? (params.maxVehicleFractionPercent / 100) * destVolNl
      : Number.POSITIVE_INFINITY;
  // Round the ceiling down to a droplet so a transfer placed exactly at the top
  // of the window cannot round past it.
  const maxNl = roundToDroplet(Math.min(hardMax, vehicleMax, destVolNl), droplet, 'down');
  return { minNl, maxNl, destVolNl };
}

/**
 * Plan the intermediate dilution plates needed to make every demanded dose
 * executable.
 *
 * @param demands One entry per distinct (compound, concentration) pair, with
 *   the number of destination wells that want it.
 * @param params Run parameters, including `intermediateDilution`.
 * @returns A plan. `active` is false when nothing needed diluting.
 *
 * @example
 * const plan = planIntermediateDilutions(
 *   [{ compound: stock10mM, concentration: 0.01, units: 'µM', wellCount: 3 }],
 *   params
 * );
 * plan.tiers[0].foldFromStock; // e.g. 1000
 */
export function planIntermediateDilutions(
  demands: DilutionDemand[],
  params: EchoRunParameters
): IntermediateDilutionPlan {
  const config = params.intermediateDilution;
  const issues: EchoIssue[] = [];
  if (!config.enabled || demands.length === 0) return emptyDilutionPlan();

  const droplet = params.dropletVolumeNl > 0 ? params.dropletVolumeNl : 2.5;
  const win = transferWindow(params);
  // Planning floor: the exporter will execute a single droplet, but a curve
  // planned that close to the quantum rounds badly, so tier coverage is decided
  // against a stricter floor.
  const planMinNl = Math.max(win.minNl, Math.max(1, Math.floor(config.minDropletsPerTransfer)) * droplet);
  if (!(win.destVolNl > 0) || !(win.maxNl >= win.minNl)) {
    issues.push({
      level: 'error',
      code: 'dilution-window-empty',
      message:
        `No executable transfer window: the minimum transfer (${formatVolumeNl(win.minNl)} nL) is larger than the ` +
        `${formatVolumeNl(win.maxNl)} nL ceiling imposed by the maximum transfer, the vehicle limit and the well volume. ` +
        `Intermediate dilutions cannot be planned.`,
    });
    return { ...emptyDilutionPlan(), issues };
  }

  const prepVolNl = roundToDroplet(volumeToNanoliters(config.prepVolume, config.prepVolumeUnits), droplet, 'down');
  const deadNl = volumeToNanoliters(
    lookupPlateTypeDefault(config.plateType, DEFAULT_DEAD_VOLUME_UL, 2.5),
    'µL'
  );
  const maxWellNl = volumeToNanoliters(
    lookupPlateTypeDefault(config.plateType, DEFAULT_MAX_WELL_VOLUME_UL, 14),
    'µL'
  );
  const usablePerWellNl = fix(prepVolNl - deadNl, 3);

  if (!(prepVolNl > 0) || usablePerWellNl <= 0) {
    issues.push({
      level: 'error',
      code: 'dilution-prep-volume-too-small',
      message:
        `Intermediate preparation volume ${formatVolumeNl(prepVolNl)} nL leaves nothing above the ` +
        `${formatVolumeNl(deadNl)} nL dead volume of a ${config.plateType} well. Raise intermediate prep volume.`,
    });
    return { ...emptyDilutionPlan(), issues };
  }
  if (prepVolNl > maxWellNl) {
    issues.push({
      level: 'warning',
      code: 'dilution-prep-volume-over-capacity',
      message:
        `Intermediate preparation volume ${formatVolumeNl(prepVolNl)} nL exceeds the nominal ` +
        `${formatVolumeNl(maxWellNl)} nL working volume of a ${config.plateType} well.`,
    });
  }

  const impliedErrorPercent = 50 / Math.max(1, Math.floor(config.minDropletsPerTransfer));
  if (params.concentrationTolerancePercent > 0 && impliedErrorPercent > params.concentrationTolerancePercent) {
    issues.push({
      level: 'warning',
      code: 'dilution-precision-below-tolerance',
      message:
        `Intermediate planning allows transfers as small as ${config.minDropletsPerTransfer} droplet(s), which can be ` +
        `up to ${fix(impliedErrorPercent, 1)}% off target — looser than the ${params.concentrationTolerancePercent}% ` +
        `tolerance for this run. Raise "min droplets per transfer" to ` +
        `${Math.ceil(50 / params.concentrationTolerancePercent)} to hold every dose inside it.`,
    });
  }

  // Preparation transfers are held to the same precision rule as assay
  // transfers: an intermediate made from a 1-droplet draw is no more accurate
  // than a 1-droplet dose, and its error compounds into everything below it.
  // The deepest single dilution step is therefore one precision-floor draw of
  // parent into a full intermediate well.
  const prepMinNl = Math.max(win.minNl, Math.max(1, Math.floor(config.minDropletsPerTransfer)) * droplet);
  const maxStepFold = prepVolNl / prepMinNl;

  // ---- Group demands per compound -----------------------------------------
  const byCompound = new Map<string, CompoundPlan>();
  for (const d of demands) {
    if (!(d.concentration > 0)) continue;
    let cp = byCompound.get(d.compound.key);
    if (!cp) {
      cp = { compound: d.compound, demands: [], tiers: [] };
      byCompound.set(d.compound.key, cp);
    }
    const molar = concentrationToMolar(d.concentration, d.units);
    const existing = cp.demands.find((x) => Math.abs(x.molar - molar) <= molar * 1e-12);
    if (existing) existing.wellCount += d.wellCount;
    else cp.demands.push({ molar, wellCount: d.wellCount, concentration: d.concentration, units: d.units });
  }

  const routing: DoseRouting[] = [];
  const allTiers: IntermediateTier[] = [];

  // ---- Choose tiers, compound by compound ---------------------------------
  for (const cp of Array.from(byCompound.values())) {
    const stockMolar = concentrationToMolar(
      cp.compound.sourceConcentration,
      cp.compound.sourceConcentrationUnits
    );
    const stockUnits = cp.compound.sourceConcentrationUnits;
    cp.demands.sort((a, b) => b.molar - a.molar);

    if (!(stockMolar > 0)) {
      for (const d of cp.demands) {
        routing.push({
          compoundId: cp.compound.compoundId,
          concentration: d.concentration,
          units: d.units,
          wellCount: d.wellCount,
          route: 'unreachable',
          reason: 'Source concentration is not usable.',
        });
      }
      continue;
    }

    /** One concentration available to dilute from: the stock, or a built tier. */
    interface ChainLink {
      /** Dilution vs the neat stock. 1 is the stock itself. */
      fold: number;
      molar: number;
      tier?: IntermediateTier;
    }

    /** Build a tier at `fold` relative to the neat stock, out of `parent`. */
    const makeTierFrom = (parent: ChainLink, fold: number, index: number): ChainLink => {
      const tier = buildTier({
        config,
        compound: cp.compound,
        tierIndex: index,
        stage: (parent.tier?.stage ?? 0) + 1,
        parentTier: parent.tier,
        parentMolar: parent.molar,
        stockMolar,
        stockUnits,
        foldFromStock: fold,
        droplet,
        prepVolNl,
        deadNl,
        wellFormat: params.wellFormat,
      });
      const molar = concentrationToMolar(tier.achievedConcentration, stockUnits);
      return { fold: molar > 0 ? fix(stockMolar / molar, 9) : fold, molar, tier };
    };

    /**
     * Build a tier at (approximately) `targetFold`, then verify it against the
     * dose that has to sit at the top of its window. Droplet rounding of the
     * preparation transfers moves the achieved concentration off the nominal
     * one, so a tier aimed exactly at the ceiling can land just past it; when
     * that happens the fold is nudged back and the tier rebuilt.
     */
    const fitTier = (
      parent: ChainLink,
      targetFold: number,
      index: number,
      ceilingDoseMolar: number
    ): ChainLink => {
      let fold = targetFold;
      let built = makeTierFrom(parent, fold, index);
      for (let k = 0; k < 8; k++) {
        if (!(built.molar > 0)) break;
        const v = (ceilingDoseMolar * win.destVolNl) / built.molar;
        if (v <= win.maxNl) break;
        const next = Math.max(parent.fold * 1.0000001, fold * (win.maxNl / v) * 0.999);
        if (!(next < fold)) break;
        fold = next;
        built = makeTierFrom(parent, fold, index);
      }
      return built;
    };

    /** Lowest dose the neat stock can reach at the planning floor. */
    const stockFloor = (planMinNl * stockMolar) / win.destVolNl;
    /** Highest dose the neat stock can reach without breaching the ceiling. */
    const stockCeiling = (win.maxNl * stockMolar) / win.destVolNl;

    const needsDilution: typeof cp.demands = [];
    for (const d of cp.demands) {
      if (d.molar > stockCeiling) {
        // More concentrated than the stock can deliver — diluting makes this
        // strictly worse, so it stays a direct transfer and the exporter
        // rejects it with its own, accurate message.
        routing.push({
          compoundId: cp.compound.compoundId,
          concentration: d.concentration,
          units: d.units,
          wellCount: d.wellCount,
          route: 'direct',
          reason: 'Above the stock ceiling — needs a more concentrated stock, not a dilution.',
        });
      } else if (d.molar >= stockFloor) {
        routing.push({
          compoundId: cp.compound.compoundId,
          concentration: d.concentration,
          units: d.units,
          wellCount: d.wellCount,
          route: 'direct',
          transferVolumeNl: roundToDroplet((d.molar * win.destVolNl) / stockMolar, droplet, 'nearest'),
        });
      } else {
        needsDilution.push(d);
      }
    }
    if (needsDilution.length === 0) continue;

    // Tiers are chosen top-down: each is placed so the highest still-unreachable
    // dose sits at the top of its transfer window, which both maximises how far
    // down the curve that tier reaches and — since transfer volume scales with
    // the fold — maximises droplet resolution for every dose it serves.
    //
    // `chain` holds every concentration available to dilute from, neat stock
    // first. A tier is made from the *shallowest* member that can span the
    // required fold in one step — preferring the neat stock over an existing
    // intermediate whenever it can reach. Every extra preparation stage means
    // re-seating, mixing and spinning the intermediate plate between passes, so
    // depth is the expensive axis; among equally shallow parents the most
    // dilute wins, since that makes the largest preparation transfer.
    let remaining = needsDilution.slice().sort((a, b) => b.molar - a.molar);
    const chain: ChainLink[] = [{ fold: 1, molar: stockMolar }];
    let tierIndex = 0;

    /** Which of the remaining doses a tier at `tierMolar` can actually serve. */
    const splitServed = (tierMolar: number) => {
      const served: typeof remaining = [];
      const still: typeof remaining = [];
      let worstErrorPercent = 0;
      for (const d of remaining) {
        const rawNl = tierMolar > 0 ? (d.molar * win.destVolNl) / tierMolar : Number.POSITIVE_INFINITY;
        if (rawNl < planMinNl || rawNl > win.maxNl) {
          still.push(d);
          continue;
        }
        served.push(d);
        const err = Math.abs((roundToDroplet(rawNl, droplet, 'nearest') - rawNl) / rawNl) * 100;
        if (err > worstErrorPercent) worstErrorPercent = err;
      }
      return { served, still, worstErrorPercent };
    };

    while (remaining.length > 0 && tierIndex < Math.max(1, Math.floor(config.maxTiersPerCompound))) {
      const top = remaining[0];
      /** Total folds vs the neat stock that put `top` inside the window. */
      const foldMin = (planMinNl * stockMolar) / (top.molar * win.destVolNl);
      const foldMax = (win.maxNl * stockMolar) / (top.molar * win.destVolNl);

      // Shallowest link that can reach the window in a single dilution step;
      // among equally shallow candidates, the most dilute.
      let parent: ChainLink | null = null;
      for (const link of chain) {
        const lo = Math.max(foldMin, link.fold * 1.0000001);
        const hi = Math.min(foldMax, link.fold * maxStepFold);
        if (!(hi >= lo)) continue;
        const linkStage = link.tier?.stage ?? 0;
        const bestStage = parent ? (parent.tier?.stage ?? 0) : Number.POSITIVE_INFINITY;
        if (linkStage < bestStage || (linkStage === bestStage && link.fold > parent!.fold)) {
          parent = link;
        }
      }

      if (!parent) {
        // Nothing on hand can span the gap in one step: add a pure cascade well
        // at the deepest dilution the most dilute link supports, then retry.
        const deepest = chain[chain.length - 1];
        const cascade = fitTier(
          deepest,
          fix(deepest.fold * maxStepFold, 9),
          tierIndex + 1,
          top.molar
        );
        if (!cascade.tier || !(cascade.fold > deepest.fold)) break;
        cascade.tier.servesConcentrations = [];
        cp.tiers.push(cascade.tier);
        chain.push(cascade);
        tierIndex += 1;
        continue;
      }

      const foldCap = Math.min(foldMax, parent.fold * maxStepFold);
      const foldFloor = Math.max(foldMin, parent.fold * 1.0000001);

      // The exact cap is always the most accurate choice: it maximises every
      // transfer drawn from the tier. A legible fold is preferred only when it
      // serves exactly as many doses and stays inside the run's tolerance.
      const exact = fitTier(parent, foldCap, tierIndex + 1, top.molar);
      let choice = { link: exact, ...splitServed(exact.molar) };
      if (config.roundFolds) {
        const legible = chooseLegibleFold(foldFloor, foldCap);
        if (legible !== null) {
          const altLink = fitTier(parent, legible, tierIndex + 1, top.molar);
          const alt = { link: altLink, ...splitServed(altLink.molar) };
          if (
            alt.served.length === choice.served.length &&
            alt.worstErrorPercent <= Math.max(params.concentrationTolerancePercent, 0)
          ) {
            choice = alt;
          }
        }
      }

      const tier = choice.link.tier;
      if (!tier || choice.served.length === 0) break;

      cp.tiers.push(tier);
      chain.push(choice.link);
      chain.sort((a, b) => a.fold - b.fold);
      tier.servesConcentrations = choice.served.map((d) => d.concentration);
      for (const d of choice.served) {
        const volNl = roundToDroplet((d.molar * win.destVolNl) / choice.link.molar, droplet, 'nearest');
        tier.drawVolumeNl = fix(tier.drawVolumeNl + volNl * d.wellCount, 3);
        routing.push({
          compoundId: cp.compound.compoundId,
          concentration: d.concentration,
          units: d.units,
          wellCount: d.wellCount,
          route: 'intermediate',
          tierId: tier.id,
          foldFromStock: tier.foldFromStock,
          transferVolumeNl: volNl,
        });
      }
      remaining = choice.still;
      tierIndex += 1;
    }


    for (const d of remaining) {
      routing.push({
        compoundId: cp.compound.compoundId,
        concentration: d.concentration,
        units: d.units,
        wellCount: d.wellCount,
        route: 'unreachable',
        reason:
          `Needs more than the ${config.maxTiersPerCompound}-tier limit to reach from ` +
          `${cp.compound.sourceConcentration} ${stockUnits}.`,
      });
      issues.push({
        level: 'error',
        code: 'dilution-tier-limit',
        compoundId: cp.compound.compoundId,
        message:
          `${cp.compound.compoundId}: ${d.concentration} ${d.units} still cannot be reached after ` +
          `${config.maxTiersPerCompound} dilution tiers. Raise the tier limit or the intermediate prep volume.`,
      });
    }

    allTiers.push(...cp.tiers);
  }

  if (allTiers.length === 0) {
    return { ...emptyDilutionPlan(), routing, issues };
  }

  // ---- Size each tier: how many wells its draw demands --------------------
  // Walked deepest-first so a parent's well count includes the volume its
  // children draw out of it during preparation.
  for (const cp of Array.from(byCompound.values())) {
    for (let i = cp.tiers.length - 1; i >= 0; i--) {
      const tier = cp.tiers[i];
      const child = cp.tiers[i + 1];
      if (child) {
        tier.drawVolumeNl = fix(tier.drawVolumeNl + child.parentVolumeNl * child.wells.length, 3);
      }
      const wellsNeeded = Math.max(1, Math.ceil(fix(tier.drawVolumeNl / usablePerWellNl, 6)));
      // `wells` is filled in with real IDs below; size it here.
      tier.wells = new Array(wellsNeeded).fill('');
      tier.usableVolumeNl = usablePerWellNl;
      if (wellsNeeded > 1) {
        issues.push({
          level: 'info',
          code: 'dilution-tier-replicated',
          compoundId: tier.compoundId,
          message:
            `${tier.compoundId} ${tier.foldFromStock}× intermediate needs ${formatVolumeNl(tier.drawVolumeNl)} nL, ` +
            `more than one ${formatVolumeNl(usablePerWellNl)} nL well supplies — ${wellsNeeded} wells will be prepared.`,
        });
      }
    }
  }

  // ---- Lay the tiers out on intermediate plates ---------------------------
  const wellOrder = (() => {
    const all = enumerateWells(config.plateFormat, config.fillDirection, params.wellFormat);
    const excluded = new Set(
      config.excludedWells
        .map((w) => normalizeWellId(w, params.wellFormat))
        .filter((w): w is string => Boolean(w))
    );
    const start = normalizeWellId(config.startWell, params.wellFormat);
    const startIdx = start ? Math.max(0, all.indexOf(start)) : 0;
    return all.slice(startIdx).filter((w) => !excluded.has(w));
  })();

  const totalWells = allTiers.reduce((s, t) => s + t.wells.length, 0);
  const plateCount = wellOrder.length > 0 ? Math.ceil(totalWells / wellOrder.length) : 1;
  const plateBarcodes = resolveIntermediateBarcodes(config, plateCount);

  if (wellOrder.length === 0) {
    issues.push({
      level: 'error',
      code: 'dilution-no-wells',
      message: 'No usable intermediate-plate wells — check the intermediate start well and exclusions.',
    });
    return { ...emptyDilutionPlan(), routing, issues };
  }

  let cursor = 0;
  for (const tier of allTiers) {
    tier.wells = tier.wells.map(() => {
      const plateIdx = Math.floor(cursor / wellOrder.length);
      const wellIdx = cursor % wellOrder.length;
      cursor += 1;
      tier.plateBarcode = plateBarcodes[Math.min(plateIdx, plateBarcodes.length - 1)];
      return wellOrder[wellIdx];
    });
  }

  // Now that wells are known, point cascade tiers at their parent's first well.
  const tierById = new Map(allTiers.map((t) => [t.id, t]));
  for (const tier of allTiers) {
    if (!tier.parentTierId) continue;
    const parent = tierById.get(tier.parentTierId);
    if (!parent) continue;
    tier.parentPlateBarcode = parent.plateBarcode;
    tier.parentWell = parent.wells[0];
    tier.parentPlateType = config.plateType;
  }

  // ---- Preparation transfers ---------------------------------------------
  const prepTransfers: EchoTransfer[] = [];
  const diluentWells = (config.diluent.sourceWells.length > 0 ? config.diluent.sourceWells : ['A1'])
    .map((w) => normalizeWellId(w, params.wellFormat))
    .filter((w): w is string => Boolean(w));
  let diluentCursor = 0;

  const ordered = allTiers.slice().sort((a, b) => a.stage - b.stage || a.tierIndex - b.tierIndex);
  for (const tier of ordered) {
    for (const well of tier.wells) {
      prepTransfers.push({
        sourcePlateBarcode: tier.parentPlateBarcode,
        sourcePlateType: tier.parentPlateType,
        sourceWell: tier.parentWell,
        destinationPlateBarcode: tier.plateBarcode,
        destinationPlateTypeName: config.destinationPlateTypeName,
        destinationWell: well,
        transferVolumeNl: tier.parentVolumeNl,
        sampleId:
          (params.sampleIdSource === 'compoundName' ? tier.compoundName : tier.compoundId) || tier.compoundId,
        sampleName: tier.compoundName,
        kind: 'intermediate-prep',
        compoundId: tier.compoundId,
        sourceConcentration: tier.parentConcentration,
        sourceConcentrationUnits: tier.units,
        targetConcentration: tier.nominalConcentration,
        targetConcentrationUnits: tier.units,
        achievedConcentration: fix(tier.achievedConcentration, 6),
        concentrationErrorPercent:
          tier.nominalConcentration > 0
            ? fix(((tier.achievedConcentration - tier.nominalConcentration) / tier.nominalConcentration) * 100, 3)
            : 0,
      });
      if (tier.diluentVolumeNl > 0 && diluentWells.length > 0) {
        prepTransfers.push({
          sourcePlateBarcode: config.diluent.sourcePlateBarcode,
          sourcePlateType: config.diluent.sourcePlateType,
          sourceWell: diluentWells[diluentCursor % diluentWells.length],
          destinationPlateBarcode: tier.plateBarcode,
          destinationPlateTypeName: config.destinationPlateTypeName,
          destinationWell: well,
          transferVolumeNl: tier.diluentVolumeNl,
          sampleId: config.diluent.sampleId,
          kind: 'intermediate-diluent',
        });
        diluentCursor += 1;
      } else if (tier.diluentVolumeNl > 0) {
        issues.push({
          level: 'error',
          code: 'dilution-no-diluent-well',
          message: 'Intermediate dilutions are needed but no valid diluent source well was configured.',
        });
      }
    }
  }

  // ---- Source entries handed back to the exporter -------------------------
  const sourceByDemand = new Map<string, CompoundEntry[]>();
  for (const route of routing) {
    if (route.route !== 'intermediate' || !route.tierId) continue;
    const tier = tierById.get(route.tierId);
    if (!tier) continue;
    const compound = Array.from(byCompound.values()).find(
      (cp) => cp.compound.compoundId === route.compoundId
    )?.compound;
    if (!compound) continue;
    const entries = tier.wells.map<CompoundEntry>((well, i) => ({
      key: `intermediate:${tier.id}:${well}`,
      compoundId: compound.compoundId,
      compoundName: compound.compoundName,
      sourcePlateBarcode: tier.plateBarcode,
      sourceWell: well,
      sourceWellRaw: well,
      sourceConcentration: tier.achievedConcentration,
      sourceConcentrationUnits: tier.units,
      stockVolume: tier.prepVolumeNl,
      stockVolumeUnits: 'nL',
      sourcePlateType: config.plateType,
      molecularWeight: compound.molecularWeight,
      notes: `${tier.foldFromStock}× intermediate dilution of ${compound.compoundId}${
        i > 0 ? ` (well ${i + 1} of ${tier.wells.length})` : ''
      }`,
      sourceLine: 0,
    }));
    sourceByDemand.set(demandKey(compound.key, route.concentration, route.units), entries);
  }

  const stages = ordered.reduce((m, t) => Math.max(m, t.stage), 0);
  if (stages > 1) {
    issues.push({
      level: 'warning',
      code: 'dilution-cascade-stages',
      message:
        `The intermediate plate is built in ${stages} passes: some dilutions are made from other intermediate ` +
        `wells. Run the preparation transfers stage by stage, mixing and spinning the plate between passes.`,
    });
  }
  if (config.prepMode === 'manual') {
    issues.push({
      level: 'info',
      code: 'dilution-manual-prep',
      message:
        `Intermediate preparation is set to manual: the ${allTiers.length} intermediate well(s) must be made off ` +
        `the instrument before the assay pick list runs. Use the intermediate prep worksheet for the volumes.`,
    });
  }

  return {
    active: true,
    tiers: allTiers,
    prepTransfers: config.prepMode === 'echo' ? prepTransfers : [],
    stages,
    sourceByDemand,
    routing,
    plateBarcodes: plateBarcodes.slice(0, plateCount),
    issues,
  };
}

/** Arguments for {@link buildTier}. */
interface BuildTierArgs {
  config: IntermediateDilutionConfig;
  compound: CompoundEntry;
  tierIndex: number;
  stage: number;
  parentTier?: IntermediateTier;
  parentMolar: number;
  stockMolar: number;
  stockUnits: ConcentrationUnit;
  foldFromStock: number;
  droplet: number;
  prepVolNl: number;
  deadNl: number;
  /** Well-label form used by the run, so usage accounting keys line up. */
  wellFormat: WellFormat;
}

/**
 * Build one tier record, doing the droplet-exact preparation arithmetic so the
 * *achieved* concentration is known before anything downstream uses it.
 */
function buildTier(args: BuildTierArgs): IntermediateTier {
  const {
    config,
    compound,
    tierIndex,
    stage,
    parentTier,
    parentMolar,
    stockMolar,
    stockUnits,
    foldFromStock,
    droplet,
    prepVolNl,
    deadNl,
    wellFormat,
  } = args;

  const nominalMolar = stockMolar / foldFromStock;
  const foldFromParent = parentMolar / nominalMolar;

  // Nearest rounding keeps the achieved concentration as close to nominal as
  // the droplet allows; the caller re-fits the fold when the residual error
  // matters. Never below one droplet — that transfer has to be executable.
  let parentVolumeNl = roundToDroplet(prepVolNl / foldFromParent, droplet, 'nearest');
  if (parentVolumeNl < droplet) parentVolumeNl = droplet;
  const diluentVolumeNl = roundToDroplet(prepVolNl - parentVolumeNl, droplet, 'nearest');
  const actualPrepNl = fix(parentVolumeNl + diluentVolumeNl, 3);
  const achievedMolar = actualPrepNl > 0 ? (parentMolar * parentVolumeNl) / actualPrepNl : 0;

  return {
    id: `${compound.key}#t${tierIndex}`,
    compoundId: compound.compoundId,
    compoundName: compound.compoundName,
    tierIndex,
    stage,
    foldFromStock: fix(stockMolar / achievedMolar, 4),
    foldFromParent: fix(parentMolar / achievedMolar, 4),
    parentTierId: parentTier?.id,
    parentPlateBarcode: parentTier ? parentTier.plateBarcode : compound.sourcePlateBarcode,
    parentPlateType: parentTier ? config.plateType : compound.sourcePlateType || '',
    parentWell: parentTier
      ? parentTier.wells[0] ?? ''
      : normalizeWellId(compound.sourceWell, wellFormat) ?? compound.sourceWell,
    parentConcentration: fix(molarToUnit(parentMolar, stockUnits), 9),
    nominalConcentration: fix(molarToUnit(nominalMolar, stockUnits), 9),
    achievedConcentration: fix(molarToUnit(achievedMolar, stockUnits), 9),
    units: stockUnits,
    plateBarcode: '',
    wells: [''],
    parentVolumeNl,
    diluentVolumeNl,
    prepVolumeNl: actualPrepNl,
    deadVolumeNl: deadNl,
    usableVolumeNl: fix(actualPrepNl - deadNl, 3),
    drawVolumeNl: 0,
    servesConcentrations: [],
  };
}

/* -------------------------------------------------------------------------- */
/* Reporting                                                                   */
/* -------------------------------------------------------------------------- */

/** CSV escaping identical to the pick-list serialiser. */
function csvField(value: string): string {
  const s = value ?? '';
  return s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')
    ? `"${s.replace(/"/g, '""')}"`
    : s;
}

/**
 * Serialise the intermediate plate map: one row per prepared well, with the
 * nominal and achieved concentration and the volume accounting.
 *
 * @param plan A plan from {@link planIntermediateDilutions}.
 * @param newline Line terminator. Default `\r\n`.
 */
export function serializeIntermediateMapCsv(plan: IntermediateDilutionPlan, newline = '\r\n'): string {
  const headers = [
    'Intermediate Plate Barcode',
    'Intermediate Well',
    'Compound ID',
    'Compound Name',
    'Tier',
    'Prep Stage',
    'Fold From Stock',
    'Fold From Parent',
    'Parent Plate Barcode',
    'Parent Well',
    'Parent Concentration',
    'Nominal Concentration',
    'Achieved Concentration',
    'Concentration Units',
    'Parent Volume (nL)',
    'Diluent Volume (nL)',
    'Prepared Volume (nL)',
    'Dead Volume (nL)',
    'Usable Volume (nL)',
    'Drawn Volume (nL)',
    'Serves Concentrations',
  ];
  const lines = [headers.join(',')];
  for (const tier of plan.tiers) {
    const perWellDraw = tier.wells.length > 0 ? fix(tier.drawVolumeNl / tier.wells.length, 3) : 0;
    for (const well of tier.wells) {
      lines.push(
        [
          tier.plateBarcode,
          well,
          tier.compoundId,
          tier.compoundName ?? '',
          String(tier.tierIndex),
          String(tier.stage),
          String(tier.foldFromStock),
          String(tier.foldFromParent),
          tier.parentPlateBarcode,
          tier.parentWell,
          String(tier.parentConcentration),
          String(tier.nominalConcentration),
          String(tier.achievedConcentration),
          tier.units,
          formatVolumeNl(tier.parentVolumeNl),
          formatVolumeNl(tier.diluentVolumeNl),
          formatVolumeNl(tier.prepVolumeNl),
          formatVolumeNl(tier.deadVolumeNl),
          formatVolumeNl(tier.usableVolumeNl),
          formatVolumeNl(perWellDraw),
          tier.servesConcentrations.join(' | '),
        ]
          .map(csvField)
          .join(',')
      );
    }
  }
  return lines.join(newline) + newline;
}

/**
 * Serialise a hand-pipetting / liquid-handler worksheet for the intermediate
 * plate, in µL rather than nL. Used when `prepMode` is `manual`, and useful as
 * a bench record even when the Echo builds the plate.
 *
 * @param plan A plan from {@link planIntermediateDilutions}.
 * @param diluentName Name of the vehicle, for the column header.
 * @param newline Line terminator. Default `\r\n`.
 */
export function serializeIntermediatePrepWorksheet(
  plan: IntermediateDilutionPlan,
  diluentName = 'DMSO',
  newline = '\r\n'
): string {
  const headers = [
    'Prep Stage',
    'Plate Barcode',
    'Well',
    'Compound ID',
    'Take From (Plate)',
    'Take From (Well)',
    'Source Concentration',
    `Compound Volume (µL)`,
    `${diluentName} Volume (µL)`,
    'Final Volume (µL)',
    'Final Concentration',
    'Units',
    'Fold From Stock',
  ];
  const lines = [headers.join(',')];
  const ordered = plan.tiers.slice().sort((a, b) => a.stage - b.stage || a.tierIndex - b.tierIndex);
  for (const tier of ordered) {
    for (const well of tier.wells) {
      lines.push(
        [
          String(tier.stage),
          tier.plateBarcode,
          well,
          tier.compoundId,
          tier.parentPlateBarcode,
          tier.parentWell,
          String(tier.parentConcentration),
          String(fix(nanolitersToUnit(tier.parentVolumeNl, 'µL'), 4)),
          String(fix(nanolitersToUnit(tier.diluentVolumeNl, 'µL'), 4)),
          String(fix(nanolitersToUnit(tier.prepVolumeNl, 'µL'), 4)),
          String(tier.achievedConcentration),
          tier.units,
          String(tier.foldFromStock),
        ]
          .map(csvField)
          .join(',')
      );
    }
  }
  return lines.join(newline) + newline;
}

/**
 * Human-readable summary of the dilution plan for the transfer-summary file.
 *
 * @param plan A plan from {@link planIntermediateDilutions}.
 */
export function summarizeDilutionPlan(plan: IntermediateDilutionPlan): string[] {
  if (!plan.active) return [];
  const lines: string[] = [];
  const wellCount = plan.tiers.reduce((s, t) => s + t.wells.length, 0);
  lines.push('INTERMEDIATE DILUTION PLATES');
  lines.push(
    `  ${plan.tiers.length} dilution tier(s) in ${wellCount} well(s) on ${plan.plateBarcodes.length} plate(s): ` +
      `${plan.plateBarcodes.join(', ')}`
  );
  lines.push(`  Preparation transfers: ${plan.prepTransfers.length} (run before the assay pick list)`);
  if (plan.stages > 1) lines.push(`  Preparation passes: ${plan.stages} (cascade — re-seat the plate between passes)`);
  for (const tier of plan.tiers) {
    lines.push(
      `  ${tier.compoundId} tier ${tier.tierIndex}: ${tier.foldFromStock}× → ` +
        `${tier.achievedConcentration} ${tier.units} in ${tier.plateBarcode} ${tier.wells.join('/')} ` +
        `(${formatVolumeNl(tier.parentVolumeNl)} nL from ${tier.parentWell} + ` +
        `${formatVolumeNl(tier.diluentVolumeNl)} nL diluent)`
    );
    if (tier.servesConcentrations.length > 0) {
      lines.push(`      serves: ${tier.servesConcentrations.join(', ')} ${tier.units}`);
    } else {
      lines.push('      cascade step only (no doses drawn directly from this well)');
    }
  }
  const unreachable = plan.routing.filter((r) => r.route === 'unreachable');
  if (unreachable.length > 0) {
    lines.push(`  ${unreachable.length} dose(s) remain unreachable even with dilution.`);
  }
  return lines;
}
