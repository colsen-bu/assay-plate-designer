/**
 * Instrument constants and unit math shared by the Echo pick-list exporter
 * (`./echo-export`) and the intermediate-dilution planner
 * (`./intermediate-dilution`).
 *
 * This module exists purely to break the import cycle between those two: the
 * exporter calls the planner, the planner needs the same volume/concentration
 * primitives, and neither may import the other's runtime bindings. Everything
 * here is pure, DOM-free and dependency-free apart from the unit *types*.
 *
 * `./echo-export` re-exports every symbol below, so existing import sites keep
 * working unchanged.
 */

import type { ConcentrationUnit, VolumeUnit } from './compound-import';

/* -------------------------------------------------------------------------- */
/* Instrument constants                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Echo droplet quantum in nanolitres. Every transfer volume must be an integer
 * multiple of this. 2.5 nL is the standard 525/550/555/650 droplet; some 5xx
 * configurations use 25 nL for aqueous surveys — it is configurable per run.
 */
export const ECHO_DROPLET_VOLUME_NL = 2.5;

/** Smallest transfer the instrument can make: one droplet. */
export const DEFAULT_MIN_TRANSFER_NL = ECHO_DROPLET_VOLUME_NL;

/**
 * Default per-transfer ceiling. This is a *site policy* number, not a hardware
 * limit — the Echo happily dispenses larger volumes as many droplets. It is
 * exposed in the UI so a site can raise it or enable `splitLargeTransfers`.
 */
export const DEFAULT_MAX_TRANSFER_NL = 1000;

/** Common Echo source plate / fluid type identifiers. */
export const ECHO_SOURCE_PLATE_TYPES = [
  '384PP_AQ_BP',
  '384PP_AQ_BP2',
  '384PP_AQ_CP',
  '384PP_AQ_GP2',
  '384PP_DMSO',
  '384PP_DMSO2',
  '384PP_Plus_AQ_BP',
  '384PP_Plus_GPSA',
  '384LDV_AQ_B2',
  '384LDV_AQ_GP',
  '384LDV_DMSO',
  '384LDV_DMSO2',
  '6RES_AQ_BP',
  '6RES_AQ_BP2',
] as const;

/**
 * Default destination plate type names by plate format. These are Echo plate
 * library names and **vary by site and software version** — confirm them
 * against the plate list in your Echo software before running a pick list.
 */
export const DEFAULT_DESTINATION_PLATE_TYPES: Record<96 | 384, string> = {
  96: '96_Greiner_781201',
  384: '384_Greiner_781201',
};

/** Suggested destination plate type names offered in the UI. */
export const DESTINATION_PLATE_TYPE_SUGGESTIONS: Record<96 | 384, string[]> = {
  96: ['96_Greiner_781201', '96well_Corning3596', 'Greiner_96_655090', 'Custom'],
  384: [
    '384_Greiner_781201',
    '384_Corning_3570',
    '384LDV_Plus_AQ_SP',
    '1536LDV_AQ_SP',
    'Custom',
  ],
};

/** Default source dead volume by fluid type family, in µL. */
export const DEFAULT_DEAD_VOLUME_UL: Record<string, number> = {
  '384PP': 15,
  '384LDV': 2.5,
  '6RES': 250,
};

/**
 * Nominal maximum working volume of a source well, by fluid-type family, in µL.
 * Used by the intermediate-dilution planner to check that a requested
 * preparation volume physically fits in the well it is dispensed into.
 */
export const DEFAULT_MAX_WELL_VOLUME_UL: Record<string, number> = {
  '384PP': 65,
  '384LDV': 14,
  '6RES': 2800,
};

/**
 * Look up a per-plate-type default by matching the longest fluid-type prefix
 * (`384LDV_DMSO` → `384LDV`).
 *
 * @param plateTypeName Echo plate / fluid type name.
 * @param table One of the `DEFAULT_*_UL` tables above.
 * @param fallback Value returned when nothing matches.
 */
export function lookupPlateTypeDefault(
  plateTypeName: string,
  table: Record<string, number>,
  fallback: number
): number {
  const name = (plateTypeName || '').toUpperCase();
  let best: string | undefined;
  for (const key of Object.keys(table)) {
    if (!name.startsWith(key.toUpperCase())) continue;
    if (best === undefined || key.length > best.length) best = key;
  }
  return best ? table[best] : fallback;
}

/* -------------------------------------------------------------------------- */
/* Unit math                                                                   */
/* -------------------------------------------------------------------------- */

const CONCENTRATION_TO_MOLAR: Record<ConcentrationUnit, number> = {
  M: 1,
  mM: 1e-3,
  'µM': 1e-6,
  nM: 1e-9,
  pM: 1e-12,
};

const VOLUME_TO_NL: Record<VolumeUnit, number> = {
  L: 1e9,
  mL: 1e6,
  'µL': 1e3,
  nL: 1,
};

/**
 * Convert a concentration to molar (mol/L).
 *
 * @param value Numeric magnitude.
 * @param unit Canonical concentration unit.
 */
export function concentrationToMolar(value: number, unit: ConcentrationUnit): number {
  return value * CONCENTRATION_TO_MOLAR[unit];
}

/**
 * Convert a molar concentration into the requested unit.
 *
 * @param molar Concentration in mol/L.
 * @param unit Target unit.
 */
export function molarToUnit(molar: number, unit: ConcentrationUnit): number {
  return molar / CONCENTRATION_TO_MOLAR[unit];
}

/**
 * Convert a concentration between two units.
 *
 * @param value Numeric magnitude in `from`.
 * @param from Source unit.
 * @param to Target unit.
 */
export function convertConcentration(value: number, from: ConcentrationUnit, to: ConcentrationUnit): number {
  return molarToUnit(concentrationToMolar(value, from), to);
}

/**
 * Convert a volume to nanolitres.
 *
 * @param value Numeric magnitude.
 * @param unit Canonical volume unit.
 */
export function volumeToNanoliters(value: number, unit: VolumeUnit): number {
  return value * VOLUME_TO_NL[unit];
}

/**
 * Convert nanolitres into the requested volume unit.
 *
 * @param nl Volume in nanolitres.
 * @param unit Target unit.
 */
export function nanolitersToUnit(nl: number, unit: VolumeUnit): number {
  return nl / VOLUME_TO_NL[unit];
}

/** Round to a fixed number of decimals, killing binary-float dust. */
export function fix(value: number, decimals = 6): number {
  const f = Math.pow(10, decimals);
  return Math.round(value * f) / f;
}

/**
 * Quantise a volume to the Echo droplet size.
 *
 * @param nl Desired volume in nanolitres.
 * @param dropletNl Droplet quantum, default {@link ECHO_DROPLET_VOLUME_NL}.
 * @param mode `nearest` (default), `down` (never overshoot), or `up`.
 * @returns A volume that is an exact multiple of `dropletNl`.
 */
export function roundToDroplet(
  nl: number,
  dropletNl: number = ECHO_DROPLET_VOLUME_NL,
  mode: 'nearest' | 'down' | 'up' = 'nearest'
): number {
  if (!Number.isFinite(nl) || dropletNl <= 0) return 0;
  const droplets = nl / dropletNl;
  const n =
    mode === 'down' ? Math.floor(fix(droplets, 9)) : mode === 'up' ? Math.ceil(fix(droplets, 9)) : Math.round(fix(droplets, 9));
  return fix(n * dropletNl, 6);
}

/**
 * True when a volume is an exact multiple of the droplet quantum.
 *
 * @param nl Volume in nanolitres.
 * @param dropletNl Droplet quantum.
 */
export function isDropletMultiple(nl: number, dropletNl: number = ECHO_DROPLET_VOLUME_NL): boolean {
  if (dropletNl <= 0) return false;
  return Math.abs(fix(nl / dropletNl, 6) - Math.round(fix(nl / dropletNl, 6))) < 1e-6;
}

/**
 * Format a nanolitre volume for display / CSV output. Integers stay integers;
 * droplet fractions keep one decimal place.
 *
 * @param nl Volume in nanolitres.
 */
export function formatVolumeNl(nl: number): string {
  const rounded = fix(nl, 3);
  return Number.isInteger(rounded) ? String(rounded) : String(fix(rounded, 2));
}

/**
 * Core Echo volume equation, unit-safe.
 *
 * `transferVolume = (targetConc × destinationVolume) / sourceConc`
 *
 * @param targetConcentration Desired final concentration in the destination well.
 * @param targetUnits Units of `targetConcentration`.
 * @param destinationVolume Final assay volume in the destination well.
 * @param destinationVolumeUnits Units of `destinationVolume`.
 * @param sourceConcentration Stock concentration in the source well.
 * @param sourceUnits Units of `sourceConcentration`.
 * @returns Required transfer volume in nanolitres, before droplet rounding.
 */
export function computeRawTransferVolumeNl(
  targetConcentration: number,
  targetUnits: ConcentrationUnit,
  destinationVolume: number,
  destinationVolumeUnits: VolumeUnit,
  sourceConcentration: number,
  sourceUnits: ConcentrationUnit
): number {
  const targetM = concentrationToMolar(targetConcentration, targetUnits);
  const sourceM = concentrationToMolar(sourceConcentration, sourceUnits);
  if (!(sourceM > 0)) return Number.POSITIVE_INFINITY;
  const destNl = volumeToNanoliters(destinationVolume, destinationVolumeUnits);
  return (targetM * destNl) / sourceM;
}
