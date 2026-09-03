/**
 * Run-template support for the Assay Plate Designer.
 *
 * A *design template* is a single JSON document that specifies every setting
 * the app otherwise collects through drop-downs: plate format, compound list,
 * dose series, Echo transfer limits, DMSO backfill, pick-list columns, and the
 * randomized-design parameters. Uploading one configures the whole run at once,
 * which also makes the configuration something an LLM can generate.
 *
 * The canonical, fully-annotated example lives in `./design-template.example.json`
 * and is the single source of truth for the field documentation: its `_docs`
 * block is re-attached to every template this module serializes, and the build
 * copies it to `public/assay-plate-design-template.json` so it has a stable URL.
 *
 * The parser is deliberately forgiving about *form* and strict about *meaning*:
 * `A01`/`A1`, `uM`/`µM` and string-wrapped numbers are all accepted, while an
 * out-of-range value, an unknown enum member, or a misspelled key is reported
 * as a structured {@link TemplateIssue} rather than silently dropped.
 *
 * DOM-free apart from {@link downloadTemplateFile}, which is guarded.
 */

import EXAMPLE_TEMPLATE_JSON from './design-template.example.json';
import {
  CONCENTRATION_UNITS,
  VOLUME_UNITS,
  type CompoundEntry,
  type ConcentrationUnit,
  type VolumeUnit,
  type WellFormat,
  isWellWithinPlate,
  normalizeWellId,
  parseConcentrationUnit,
  parseVolumeUnit,
} from './compound-import';
import {
  DEFAULT_DESTINATION_PLATE_TYPES,
  ECHO_COLUMN_KEYS,
  ECHO_COLUMN_PRESETS,
  createDefaultEchoParameters,
  type EchoColumnKey,
  type EchoRunParameters,
} from './echo-export';
import { DEFAULT_COST_WEIGHTS } from './plate-randomization';
import type {
  ControlKind,
  ControlPlacement,
  CostWeights,
  DispenseOrder,
  EdgeMode,
  GroupPlacement,
  ReplicateStrategy,
  SeedDesign,
} from './plate-randomization-types';

/* -------------------------------------------------------------------------- */
/* Document model                                                              */
/* -------------------------------------------------------------------------- */

/** Value of the required `kind` discriminator. */
export const TEMPLATE_KIND = 'assay-plate-design-template';

/** Schema version this module reads and writes. */
export const TEMPLATE_VERSION = 1;

/** Suggested filename for a downloaded template. */
export const TEMPLATE_FILENAME = 'assay-plate-design-template.json';

/** Descriptive, non-functional header fields. */
export interface TemplateMeta {
  name: string;
  description: string;
  author: string;
  created: string;
}

/** Destination plate geometry and traversal. */
export interface TemplatePlate {
  format: 96 | 384;
  destinationPlateTypeName: string;
  numberOfPlates: number;
  barcodePrefix: string;
  barcodes: string[];
  wellVolume: number;
  wellVolumeUnits: VolumeUnit;
  fillDirection: 'row' | 'column';
  startWell: string;
  excludedWells: string[];
}

/** One row of the source compound list. */
export interface TemplateCompound {
  compoundId: string;
  compoundName?: string;
  sourcePlateBarcode: string;
  sourceWell: string;
  sourceConcentration: number;
  sourceConcentrationUnits: ConcentrationUnit;
  stockVolume?: number;
  stockVolumeUnits?: VolumeUnit;
  sourcePlateType?: string;
  molecularWeight?: number;
  notes?: string;
}

/** Dose series definition; mirrors `DoseSpec` in `./echo-export`. */
export interface TemplateDose {
  mode: 'fixed' | 'titration';
  units: ConcentrationUnit;
  startConcentration: number;
  dilutionFactor: number;
  steps: number;
  fixedConcentrations: number[];
}

/** Instrument limits and transfer policy. */
export interface TemplateEcho {
  defaultSourcePlateType: string;
  dropletVolumeNl: number;
  minTransferVolumeNl: number;
  maxTransferVolumeNl: number;
  splitLargeTransfers: boolean;
  sourceDeadVolume: number;
  sourceDeadVolumeUnits: VolumeUnit;
  wellFormat: WellFormat;
  replicates: number;
  groupBy: 'compound' | 'dose';
  sampleIdSource: 'compoundId' | 'compoundName';
  concentrationTolerancePercent: number;
  maxVehicleFractionPercent: number;
}

/**
 * Automatic intermediate dilution plates; mirrors `IntermediateDilutionConfig`
 * in `./intermediate-dilution`.
 */
export interface TemplateIntermediate {
  enabled: boolean;
  prepMode: 'echo' | 'manual';
  plateType: string;
  plateFormat: 96 | 384;
  destinationPlateTypeName: string;
  barcodePrefix: string;
  barcodes: string[];
  prepVolume: number;
  prepVolumeUnits: VolumeUnit;
  startWell: string;
  fillDirection: 'row' | 'column';
  excludedWells: string[];
  maxTiersPerCompound: number;
  minDropletsPerTransfer: number;
  respectVehicleCeiling: boolean;
  roundFolds: boolean;
  diluentSourcePlateBarcode: string;
  diluentSourcePlateType: string;
  diluentSourceWells: string[];
  diluentSampleId: string;
  diluentWellVolume: number;
  diluentWellVolumeUnits: VolumeUnit;
}

/** Vehicle normalisation; mirrors `BackfillConfig` in `./echo-export`. */
export interface TemplateBackfill {
  enabled: boolean;
  targetVolume: number;
  targetVolumeUnits: VolumeUnit;
  sourcePlateBarcode: string;
  sourcePlateType: string;
  sourceWells: string[];
  sampleId: string;
  wellVolume: number;
  wellVolumeUnits: VolumeUnit;
}

/** File-level export options that are not run parameters. */
export interface TemplateExport {
  sourceMode: 'compounds' | 'layout';
  columnPreset: string;
  columns: EchoColumnKey[];
  filePrefix: string;
  volumeHeaderIncludesUnit: boolean;
}

/** A randomized condition: one level of the design, i.e. one dose of one curve. */
export interface TemplateTreatment {
  id?: string;
  label: string;
  wellsPerPlate?: number;
  compound?: string;
  cellType?: string;
  concentration?: string;
  concentrationUnits?: string;
  /** Curve this level belongs to. Levels sharing a group are blocked together. */
  group?: string;
  /** Display label for the group. */
  groupLabel?: string;
  /** Dose step inside the group, 0 for the top dose. */
  groupOrder?: number;
}

/**
 * Generate the randomized treatments from the compound list and the dose
 * series, instead of listing every compound × dose by hand.
 *
 * This is what makes a dose-response run expressible in a template: without it
 * a 4-compound, 8-point curve needs 32 hand-written `treatments` entries, and
 * anyone who writes 4 instead gets a design that randomizes compounds while
 * leaving the doses inside each curve unconstrained.
 */
export interface TemplateDoseCurves {
  /** true builds the treatment list from `compounds` × `dose`. */
  enabled: boolean;
  /** Compound IDs to build curves for. Empty means every imported compound. */
  compounds: string[];
  /** Wells each dose point occupies per plate. 0 lets the allocator decide. */
  wellsPerDose: number;
  /** Optional cell type stamped on every curve well. */
  cellType: string;
}

/** A control set with fixed wells. */
export interface TemplateControl {
  id?: string;
  label: string;
  kind: ControlKind;
  wellsPerPlate: number;
  compound?: string;
  wells?: string[];
}

/** Everything the Design panel needs, pre-loaded. */
export interface TemplateRandomization {
  enabled: boolean;
  seed: string;
  plates: number;
  replicateStrategy: ReplicateStrategy;
  blockMode: 'complete' | 'incomplete';
  treatmentsPerPlate: number;
  seedDesign: SeedDesign;
  edgeMode: EdgeMode;
  edgeRingDepth: number;
  dispenseOrder: DispenseOrder;
  controlPlacement: ControlPlacement;
  controlsAvoidEdge: boolean;
  varyControlPositions: boolean;
  excludedWells: string[];
  fillEmptyWells: boolean;
  groupPlacement: GroupPlacement;
  groupsPerPlate: number;
  platesPerCurve: number;
  doseCurves: TemplateDoseCurves;
  treatments: TemplateTreatment[];
  controls: TemplateControl[];
  weights: CostWeights;
  annealing: { iterations: number | 'auto'; restarts: number };
}

/** A fully-resolved template: every section present, defaults filled in. */
export interface DesignTemplate {
  kind: typeof TEMPLATE_KIND;
  templateVersion: number;
  meta: TemplateMeta;
  plate: TemplatePlate;
  compounds: TemplateCompound[];
  dose: TemplateDose;
  echo: TemplateEcho;
  intermediate: TemplateIntermediate;
  backfill: TemplateBackfill;
  export: TemplateExport;
  randomization: TemplateRandomization;
}

/* -------------------------------------------------------------------------- */
/* Issues                                                                      */
/* -------------------------------------------------------------------------- */

/** Severity of a template observation. */
export type TemplateIssueLevel = 'error' | 'warning' | 'info';

/** A structured, user-facing problem found while reading a template. */
export interface TemplateIssue {
  level: TemplateIssueLevel;
  /** Dotted path of the offending value, e.g. `plate.wellVolume`. */
  path: string;
  message: string;
}

/** Outcome of {@link parseDesignTemplate}. */
export interface TemplateParseResult {
  /** True when no `error`-level issue was raised. */
  ok: boolean;
  /**
   * The resolved template. Always present so the UI can preview what *would* be
   * applied; only trust it when `ok` is true.
   */
  template: DesignTemplate;
  issues: TemplateIssue[];
}

/* -------------------------------------------------------------------------- */
/* Defaults                                                                    */
/* -------------------------------------------------------------------------- */

/** Enum member lists, kept next to the parser so errors can name the options. */
const FILL_DIRECTIONS = ['row', 'column'] as const;
const WELL_FORMATS: readonly WellFormat[] = ['compact', 'padded'];
const GROUP_BY = ['compound', 'dose'] as const;
const SAMPLE_ID_SOURCES = ['compoundId', 'compoundName'] as const;
const DOSE_MODES = ['fixed', 'titration'] as const;
const SOURCE_MODES = ['compounds', 'layout'] as const;
const PREP_MODES = ['echo', 'manual'] as const;
const GROUP_PLACEMENTS: readonly GroupPlacement[] = ['free', 'keep-together', 'split-across-plates'];
const BLOCK_MODES = ['complete', 'incomplete'] as const;
const REPLICATE_STRATEGIES: readonly ReplicateStrategy[] = ['reoptimized', 'rotated', 'independent'];
const SEED_DESIGNS: readonly SeedDesign[] = ['cyclic-latin', 'youden', 'random'];
const EDGE_MODES: readonly EdgeMode[] = ['none', 'stratified', 'continuous', 'both'];
const DISPENSE_ORDERS: readonly DispenseOrder[] = [
  'none',
  'row-major',
  'column-major',
  'row-serpentine',
  'column-serpentine',
];
const CONTROL_PLACEMENTS: readonly ControlPlacement[] = [
  'interleaved',
  'checkerboard',
  'perimeter-columns',
  'manual',
];
const CONTROL_KINDS: readonly ControlKind[] = [
  'positive',
  'negative',
  'vehicle',
  'blank',
  'reference',
  'custom',
];
const COST_WEIGHT_KEYS: readonly (keyof CostWeights)[] = [
  'edgeCorrelation',
  'edgeStratumBalance',
  'rowBalance',
  'columnBalance',
  'blockBalance',
  'dispenseOrder',
  'crossPlateDecorrelation',
  'groupBalance',
  'doseGradient',
];

/**
 * Every field the schema defines, by dotted section path. This is the single
 * definition of the document's shape: the parser rejects keys that are not
 * listed here, and {@link runDesignTemplateSelfChecks} asserts that this list
 * and the `_docs` block in the bundled example describe exactly the same set of
 * fields, so a field can never be added without being documented.
 *
 * A section path ending in `[]` describes the elements of an array.
 */
export const TEMPLATE_SECTION_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  '': ['kind', 'templateVersion'],
  meta: ['name', 'description', 'author', 'created'],
  plate: [
    'format',
    'destinationPlateTypeName',
    'numberOfPlates',
    'barcodePrefix',
    'barcodes',
    'wellVolume',
    'wellVolumeUnits',
    'fillDirection',
    'startWell',
    'excludedWells',
  ],
  'compounds[]': [
    'compoundId',
    'compoundName',
    'sourcePlateBarcode',
    'sourceWell',
    'sourceConcentration',
    'sourceConcentrationUnits',
    'stockVolume',
    'stockVolumeUnits',
    'sourcePlateType',
    'molecularWeight',
    'notes',
  ],
  dose: ['mode', 'units', 'startConcentration', 'dilutionFactor', 'steps', 'fixedConcentrations'],
  echo: [
    'defaultSourcePlateType',
    'dropletVolumeNl',
    'minTransferVolumeNl',
    'maxTransferVolumeNl',
    'splitLargeTransfers',
    'sourceDeadVolume',
    'sourceDeadVolumeUnits',
    'wellFormat',
    'replicates',
    'groupBy',
    'sampleIdSource',
    'concentrationTolerancePercent',
    'maxVehicleFractionPercent',
  ],
  intermediate: [
    'enabled',
    'prepMode',
    'plateType',
    'plateFormat',
    'destinationPlateTypeName',
    'barcodePrefix',
    'barcodes',
    'prepVolume',
    'prepVolumeUnits',
    'startWell',
    'fillDirection',
    'excludedWells',
    'maxTiersPerCompound',
    'minDropletsPerTransfer',
    'respectVehicleCeiling',
    'roundFolds',
    'diluentSourcePlateBarcode',
    'diluentSourcePlateType',
    'diluentSourceWells',
    'diluentSampleId',
    'diluentWellVolume',
    'diluentWellVolumeUnits',
  ],
  backfill: [
    'enabled',
    'targetVolume',
    'targetVolumeUnits',
    'sourcePlateBarcode',
    'sourcePlateType',
    'sourceWells',
    'sampleId',
    'wellVolume',
    'wellVolumeUnits',
  ],
  export: ['sourceMode', 'columnPreset', 'columns', 'filePrefix', 'volumeHeaderIncludesUnit'],
  randomization: [
    'enabled',
    'seed',
    'plates',
    'replicateStrategy',
    'blockMode',
    'treatmentsPerPlate',
    'seedDesign',
    'edgeMode',
    'edgeRingDepth',
    'dispenseOrder',
    'controlPlacement',
    'controlsAvoidEdge',
    'varyControlPositions',
    'excludedWells',
    'fillEmptyWells',
    'groupPlacement',
    'groupsPerPlate',
    'platesPerCurve',
    'doseCurves',
    'treatments',
    'controls',
    'weights',
    'annealing',
  ],
  'randomization.doseCurves': ['enabled', 'compounds', 'wellsPerDose', 'cellType'],
  'randomization.treatments[]': [
    'id',
    'label',
    'wellsPerPlate',
    'compound',
    'cellType',
    'concentration',
    'concentrationUnits',
    'group',
    'groupLabel',
    'groupOrder',
  ],
  'randomization.controls[]': ['id', 'label', 'kind', 'wellsPerPlate', 'compound', 'wells'],
  'randomization.weights': COST_WEIGHT_KEYS,
  'randomization.annealing': ['iterations', 'restarts'],
});

/** Fields documented at the section level rather than per key. */
const SECTION_LEVEL_DOCS: readonly string[] = ['compounds', 'randomization.weights'];

/** Look up a section's field list, for both the parser and the self-checks. */
function keysOf(sectionPath: string): readonly string[] {
  return TEMPLATE_SECTION_KEYS[sectionPath] ?? [];
}

/**
 * Build a fully-populated template from the application defaults.
 *
 * @param plateType Destination plate format, 96 or 384.
 * @returns A template equivalent to opening the app and changing nothing.
 */
export function createDefaultTemplate(plateType: 96 | 384 = 384): DesignTemplate {
  const p = createDefaultEchoParameters(plateType);
  return {
    kind: TEMPLATE_KIND,
    templateVersion: TEMPLATE_VERSION,
    meta: { name: '', description: '', author: '', created: '' },
    plate: {
      format: plateType,
      destinationPlateTypeName: p.destinationPlateTypeName,
      numberOfPlates: p.numberOfDestinationPlates,
      barcodePrefix: p.barcodePrefix,
      barcodes: [...p.destinationPlateBarcodes],
      wellVolume: p.destinationWellVolume,
      wellVolumeUnits: p.destinationWellVolumeUnits,
      fillDirection: p.fillDirection,
      startWell: p.startWell,
      excludedWells: [...p.excludedWells],
    },
    compounds: [],
    dose: {
      mode: p.dose.mode,
      units: p.dose.units,
      startConcentration: p.dose.startConcentration,
      dilutionFactor: p.dose.dilutionFactor,
      steps: p.dose.steps,
      fixedConcentrations: [...p.dose.fixedConcentrations],
    },
    echo: {
      defaultSourcePlateType: p.defaultSourcePlateType,
      dropletVolumeNl: p.dropletVolumeNl,
      minTransferVolumeNl: p.minTransferVolumeNl,
      maxTransferVolumeNl: p.maxTransferVolumeNl,
      splitLargeTransfers: p.splitLargeTransfers,
      sourceDeadVolume: p.sourceDeadVolume,
      sourceDeadVolumeUnits: p.sourceDeadVolumeUnits,
      wellFormat: p.wellFormat,
      replicates: p.replicates,
      groupBy: p.groupBy,
      sampleIdSource: p.sampleIdSource,
      concentrationTolerancePercent: p.concentrationTolerancePercent,
      maxVehicleFractionPercent: p.maxVehicleFractionPercent,
    },
    intermediate: {
      enabled: p.intermediateDilution.enabled,
      prepMode: p.intermediateDilution.prepMode,
      plateType: p.intermediateDilution.plateType,
      plateFormat: p.intermediateDilution.plateFormat,
      destinationPlateTypeName: p.intermediateDilution.destinationPlateTypeName,
      barcodePrefix: p.intermediateDilution.barcodePrefix,
      barcodes: [...p.intermediateDilution.barcodes],
      prepVolume: p.intermediateDilution.prepVolume,
      prepVolumeUnits: p.intermediateDilution.prepVolumeUnits,
      startWell: p.intermediateDilution.startWell,
      fillDirection: p.intermediateDilution.fillDirection,
      excludedWells: [...p.intermediateDilution.excludedWells],
      maxTiersPerCompound: p.intermediateDilution.maxTiersPerCompound,
      minDropletsPerTransfer: p.intermediateDilution.minDropletsPerTransfer,
      respectVehicleCeiling: p.intermediateDilution.respectVehicleCeiling,
      roundFolds: p.intermediateDilution.roundFolds,
      diluentSourcePlateBarcode: p.intermediateDilution.diluent.sourcePlateBarcode,
      diluentSourcePlateType: p.intermediateDilution.diluent.sourcePlateType,
      diluentSourceWells: [...p.intermediateDilution.diluent.sourceWells],
      diluentSampleId: p.intermediateDilution.diluent.sampleId,
      diluentWellVolume: p.intermediateDilution.diluent.wellVolume,
      diluentWellVolumeUnits: p.intermediateDilution.diluent.wellVolumeUnits,
    },
    backfill: {
      enabled: p.backfill.enabled,
      targetVolume: p.backfill.targetVolume,
      targetVolumeUnits: p.backfill.targetVolumeUnits,
      sourcePlateBarcode: p.backfill.sourcePlateBarcode,
      sourcePlateType: p.backfill.sourcePlateType,
      sourceWells: [...p.backfill.sourceWells],
      sampleId: p.backfill.sampleId,
      wellVolume: p.backfill.wellVolume,
      wellVolumeUnits: p.backfill.wellVolumeUnits,
    },
    export: {
      sourceMode: 'compounds',
      columnPreset: 'standard',
      columns: [...ECHO_COLUMN_PRESETS.standard.columns],
      filePrefix: 'echo_cherry_pick',
      volumeHeaderIncludesUnit: false,
    },
    randomization: {
      enabled: false,
      seed: '',
      plates: 1,
      replicateStrategy: 'reoptimized',
      blockMode: 'complete',
      treatmentsPerPlate: 4,
      seedDesign: 'cyclic-latin',
      edgeMode: 'both',
      edgeRingDepth: 1,
      dispenseOrder: 'column-major',
      controlPlacement: 'interleaved',
      controlsAvoidEdge: false,
      varyControlPositions: false,
      excludedWells: [],
      fillEmptyWells: false,
      groupPlacement: 'keep-together',
      groupsPerPlate: 4,
      platesPerCurve: 0,
      doseCurves: { enabled: false, compounds: [], wellsPerDose: 0, cellType: '' },
      treatments: [],
      controls: [],
      weights: { ...DEFAULT_COST_WEIGHTS },
      annealing: { iterations: 'auto', restarts: 3 },
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Field documentation                                                         */
/* -------------------------------------------------------------------------- */

interface ExampleDocument {
  _readme: string[];
  _docs: Record<string, string>;
  [key: string]: unknown;
}

const EXAMPLE = EXAMPLE_TEMPLATE_JSON as unknown as ExampleDocument;

/** Per-path field documentation, keyed by dotted path (`plate.wellVolume`). */
export const TEMPLATE_FIELD_DOCS: Readonly<Record<string, string>> = Object.freeze({
  ...EXAMPLE._docs,
});

/** The header comment block shown at the top of every downloaded template. */
export const TEMPLATE_README: readonly string[] = Object.freeze([...EXAMPLE._readme]);

/**
 * The bundled worked example, parsed and resolved.
 *
 * Re-parsing rather than casting is deliberate: it keeps the shipped example
 * honest, because {@link runDesignTemplateSelfChecks} asserts it loads clean.
 */
export function getExampleTemplate(): DesignTemplate {
  return parseDesignTemplate(EXAMPLE_TEMPLATE_JSON).template;
}

/* -------------------------------------------------------------------------- */
/* Readers                                                                     */
/* -------------------------------------------------------------------------- */

/** Accumulates issues while walking the document. */
class Reader {
  readonly issues: TemplateIssue[] = [];

  error(path: string, message: string): void {
    this.issues.push({ level: 'error', path, message });
  }

  warn(path: string, message: string): void {
    this.issues.push({ level: 'warning', path, message });
  }

  info(path: string, message: string): void {
    this.issues.push({ level: 'info', path, message });
  }
}

type Bag = Record<string, unknown>;

/** True for a plain object (not null, not an array). */
function isBag(value: unknown): value is Bag {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Read a nested section, reporting a wrong type. Missing sections give `{}`. */
function section(r: Reader, parent: Bag, key: string, path: string): Bag {
  const raw = parent[key];
  if (raw === undefined || raw === null) return {};
  if (!isBag(raw)) {
    r.error(path, `Expected an object, got ${describe(raw)}. Section ignored.`);
    return {};
  }
  return raw;
}

/** Short human description of a value's type, for error messages. */
function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  return `a ${typeof value}`;
}

/**
 * Flag keys the schema does not define, so a typo surfaces instead of turning
 * into a silently-missing setting. Keys starting with `_` are documentation.
 */
function checkKeys(r: Reader, obj: Bag, known: readonly string[], path: string): void {
  for (const key of Object.keys(obj)) {
    if (key.startsWith('_')) continue;
    if (!known.includes(key)) {
      r.warn(path ? `${path}.${key}` : key, `Unknown field "${key}". It was ignored.`);
    }
  }
}

/** Read a string, trimming. Absent/blank values fall back. */
function str(r: Reader, obj: Bag, key: string, path: string, fallback: string): string {
  const raw = obj[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string') {
    if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
    r.error(`${path}.${key}`, `Expected a string, got ${describe(raw)}.`);
    return fallback;
  }
  return raw.trim();
}

/** Read a number, accepting numeric strings, and range-check it. */
function num(
  r: Reader,
  obj: Bag,
  key: string,
  path: string,
  fallback: number,
  opts: { min?: number; max?: number; integer?: boolean } = {}
): number {
  const raw = obj[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN;
  if (!Number.isFinite(value)) {
    r.error(`${path}.${key}`, `Expected a number, got ${JSON.stringify(raw)}.`);
    return fallback;
  }
  const { min, max, integer } = opts;
  if (min !== undefined && value < min) {
    r.error(`${path}.${key}`, `${value} is below the minimum of ${min}. Using ${fallback}.`);
    return fallback;
  }
  if (max !== undefined && value > max) {
    r.error(`${path}.${key}`, `${value} is above the maximum of ${max}. Using ${fallback}.`);
    return fallback;
  }
  if (integer && !Number.isInteger(value)) {
    r.warn(`${path}.${key}`, `${value} is not a whole number; rounded to ${Math.round(value)}.`);
    return Math.round(value);
  }
  return value;
}

/** Read a boolean, accepting the strings `true`/`false`/`yes`/`no`/`1`/`0`. */
function bool(r: Reader, obj: Bag, key: string, path: string, fallback: boolean): boolean {
  const raw = obj[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const t = raw.trim().toLowerCase();
    if (['true', 'yes', 'y', '1'].includes(t)) return true;
    if (['false', 'no', 'n', '0'].includes(t)) return false;
  }
  if (typeof raw === 'number') return raw !== 0;
  r.error(`${path}.${key}`, `Expected true or false, got ${JSON.stringify(raw)}.`);
  return fallback;
}

/** Read one member of a closed set, case-insensitively. */
function pick<T extends string>(
  r: Reader,
  obj: Bag,
  key: string,
  path: string,
  allowed: readonly T[],
  fallback: T
): T {
  const raw = obj[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string') {
    r.error(`${path}.${key}`, `Expected one of ${allowed.join(', ')}, got ${describe(raw)}.`);
    return fallback;
  }
  const t = raw.trim();
  const hit = allowed.find((a) => a.toLowerCase() === t.toLowerCase());
  if (!hit) {
    r.error(`${path}.${key}`, `"${t}" is not valid. Expected one of: ${allowed.join(', ')}. Using "${fallback}".`);
    return fallback;
  }
  return hit;
}

/** Read a list of strings, tolerating a single comma/whitespace-separated string. */
function strList(r: Reader, obj: Bag, key: string, path: string, fallback: string[]): string[] {
  const raw = obj[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw === 'string') {
    return raw
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (!Array.isArray(raw)) {
    r.error(`${path}.${key}`, `Expected a list of strings, got ${describe(raw)}.`);
    return fallback;
  }
  return raw
    .map((v, i) => {
      if (typeof v === 'string') return v.trim();
      if (typeof v === 'number') return String(v);
      r.warn(`${path}.${key}[${i}]`, `Expected a string, got ${describe(v)}. Entry skipped.`);
      return '';
    })
    .filter(Boolean);
}

/** Read a list of positive numbers. */
function numList(r: Reader, obj: Bag, key: string, path: string, fallback: number[]): number[] {
  const raw = obj[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const items = typeof raw === 'string' ? raw.split(/[,\s]+/) : Array.isArray(raw) ? raw : null;
  if (!items) {
    r.error(`${path}.${key}`, `Expected a list of numbers, got ${describe(raw)}.`);
    return fallback;
  }
  const out: number[] = [];
  items.forEach((v, i) => {
    if (v === '' || v === null || v === undefined) return;
    const n = typeof v === 'number' ? v : Number(String(v).trim());
    if (!Number.isFinite(n)) {
      r.error(`${path}.${key}[${i}]`, `Expected a number, got ${JSON.stringify(v)}. Entry skipped.`);
      return;
    }
    out.push(n);
  });
  return out.length ? out : fallback;
}

/** Read a concentration unit, accepting `uM`/`um`/`µM` and friends. */
function concUnit(
  r: Reader,
  obj: Bag,
  key: string,
  path: string,
  fallback: ConcentrationUnit
): ConcentrationUnit {
  const raw = obj[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const parsed = parseConcentrationUnit(typeof raw === 'string' ? raw : String(raw));
  if (!parsed) {
    r.error(
      `${path}.${key}`,
      `"${String(raw)}" is not a concentration unit. Expected one of: ${CONCENTRATION_UNITS.join(', ')}.`
    );
    return fallback;
  }
  return parsed;
}

/** Read a volume unit, accepting `uL`/`ul`/`µL` and friends. */
function volUnit(r: Reader, obj: Bag, key: string, path: string, fallback: VolumeUnit): VolumeUnit {
  const raw = obj[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const parsed = parseVolumeUnit(typeof raw === 'string' ? raw : String(raw));
  if (!parsed) {
    r.error(`${path}.${key}`, `"${String(raw)}" is not a volume unit. Expected one of: ${VOLUME_UNITS.join(', ')}.`);
    return fallback;
  }
  return parsed;
}

/** Read an array section, reporting a wrong type. */
function list(r: Reader, parent: Bag, key: string, path: string): unknown[] {
  const raw = parent[key];
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    r.error(path, `Expected a list, got ${describe(raw)}. Section ignored.`);
    return [];
  }
  return raw;
}

/** Normalize a well label, reporting anything unparseable. */
function wellId(r: Reader, raw: string, path: string, plateType?: 96 | 384): string | null {
  const id = normalizeWellId(raw, 'compact');
  if (!id) {
    r.error(path, `"${raw}" is not a well label. Use a form like A1 or A01.`);
    return null;
  }
  if (plateType && !isWellWithinPlate(id, plateType)) {
    r.error(path, `Well ${id} is outside a ${plateType}-well plate.`);
    return null;
  }
  return id;
}

/* -------------------------------------------------------------------------- */
/* Parser                                                                      */
/* -------------------------------------------------------------------------- */

/** Top-level keys: the scalar header fields plus every section name. */
const TOP_KEYS = [
  ...keysOf(''),
  ...Object.keys(TEMPLATE_SECTION_KEYS)
    .filter((k) => k !== '' && !k.includes('.'))
    .map((k) => k.replace('[]', '')),
];

/**
 * Parse and validate a design template.
 *
 * Accepts either raw JSON text or an already-parsed value, so the same code
 * path serves file uploads and the bundled example.
 *
 * @param input JSON text, or a parsed object.
 * @returns The resolved template plus every issue found. Sections that fail
 *   validation fall back to application defaults, so `template` is always
 *   usable for a preview even when `ok` is false.
 */
export function parseDesignTemplate(input: string | unknown): TemplateParseResult {
  const r = new Reader();

  let doc: unknown = input;
  if (typeof input === 'string') {
    const text = input.replace(/^﻿/, '').trim();
    if (!text) {
      r.error('', 'The file is empty.');
      return { ok: false, template: createDefaultTemplate(), issues: r.issues };
    }
    try {
      doc = JSON.parse(text);
    } catch (e) {
      r.error('', `Not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
      return { ok: false, template: createDefaultTemplate(), issues: r.issues };
    }
  }

  if (!isBag(doc)) {
    r.error('', `Expected a JSON object at the top level, got ${describe(doc)}.`);
    return { ok: false, template: createDefaultTemplate(), issues: r.issues };
  }

  checkKeys(r, doc, TOP_KEYS, '');

  const kind = str(r, doc, 'kind', '', '');
  if (kind && kind !== TEMPLATE_KIND) {
    r.error('kind', `Expected "${TEMPLATE_KIND}", got "${kind}". This does not look like a design template.`);
  } else if (!kind) {
    r.warn('kind', `Missing. A template should declare "kind": "${TEMPLATE_KIND}".`);
  }

  const version = num(r, doc, 'templateVersion', '', TEMPLATE_VERSION, { min: 1, integer: true });
  if (version > TEMPLATE_VERSION) {
    r.warn(
      'templateVersion',
      `Template version ${version} is newer than this app understands (${TEMPLATE_VERSION}). Unknown settings will be ignored.`
    );
  }

  // --- plate ---------------------------------------------------------------
  const plateBag = section(r, doc, 'plate', 'plate');
  checkKeys(r, plateBag, keysOf('plate'), 'plate');

  const formatRaw = num(r, plateBag, 'format', 'plate', 384, { integer: true });
  let format: 96 | 384 = 384;
  if (formatRaw === 96 || formatRaw === 384) {
    format = formatRaw;
  } else if (plateBag.format !== undefined && plateBag.format !== null && plateBag.format !== '') {
    r.error('plate.format', `${formatRaw} is not supported. The Echo export handles 96 or 384 only. Using 384.`);
  }

  const base = createDefaultTemplate(format);

  const plate: TemplatePlate = {
    format,
    destinationPlateTypeName: str(
      r,
      plateBag,
      'destinationPlateTypeName',
      'plate',
      DEFAULT_DESTINATION_PLATE_TYPES[format]
    ),
    numberOfPlates: num(r, plateBag, 'numberOfPlates', 'plate', base.plate.numberOfPlates, {
      min: 1,
      max: 200,
      integer: true,
    }),
    barcodePrefix: str(r, plateBag, 'barcodePrefix', 'plate', base.plate.barcodePrefix),
    barcodes: strList(r, plateBag, 'barcodes', 'plate', base.plate.barcodes),
    wellVolume: num(r, plateBag, 'wellVolume', 'plate', base.plate.wellVolume, { min: 0 }),
    wellVolumeUnits: volUnit(r, plateBag, 'wellVolumeUnits', 'plate', base.plate.wellVolumeUnits),
    fillDirection: pick(r, plateBag, 'fillDirection', 'plate', FILL_DIRECTIONS, base.plate.fillDirection),
    startWell: base.plate.startWell,
    excludedWells: [],
  };

  const startRaw = str(r, plateBag, 'startWell', 'plate', base.plate.startWell);
  plate.startWell = wellId(r, startRaw, 'plate.startWell', format) ?? base.plate.startWell;

  plate.excludedWells = strList(r, plateBag, 'excludedWells', 'plate', [])
    .map((w, i) => wellId(r, w, `plate.excludedWells[${i}]`, format))
    .filter((w): w is string => w !== null);

  if (plate.barcodes.length > plate.numberOfPlates) {
    r.warn(
      'plate.barcodes',
      `${plate.barcodes.length} barcodes supplied but only ${plate.numberOfPlates} plate(s) will be filled. The extras are unused.`
    );
  }

  // --- compounds -----------------------------------------------------------
  const compounds: TemplateCompound[] = [];
  const compoundRows = list(r, doc, 'compounds', 'compounds');
  const seenSourceWells = new Set<string>();
  const seenCompoundIds = new Set<string>();

  compoundRows.forEach((row, i) => {
    const p = `compounds[${i}]`;
    if (!isBag(row)) {
      r.error(p, `Expected an object, got ${describe(row)}. Row skipped.`);
      return;
    }
    checkKeys(r, row, keysOf('compounds[]'), p);

    const compoundId = str(r, row, 'compoundId', p, '');
    if (!compoundId) {
      r.error(`${p}.compoundId`, 'Required. Every compound needs an identifier. Row skipped.');
      return;
    }
    const sourcePlateBarcode = str(r, row, 'sourcePlateBarcode', p, '');
    if (!sourcePlateBarcode) {
      r.error(`${p}.sourcePlateBarcode`, `Required for ${compoundId}. Row skipped.`);
      return;
    }
    const wellRaw = str(r, row, 'sourceWell', p, '');
    if (!wellRaw) {
      r.error(`${p}.sourceWell`, `Required for ${compoundId}. Row skipped.`);
      return;
    }
    const sourceWell = wellId(r, wellRaw, `${p}.sourceWell`);
    if (!sourceWell) return;

    const sourceConcentration = num(r, row, 'sourceConcentration', p, 0, { min: 0 });
    if (!(sourceConcentration > 0)) {
      r.error(`${p}.sourceConcentration`, `Required and must be greater than zero for ${compoundId}. Row skipped.`);
      return;
    }
    if (row.sourceConcentrationUnits === undefined || row.sourceConcentrationUnits === '') {
      r.error(
        `${p}.sourceConcentrationUnits`,
        `Required for ${compoundId}. Concentrations are never assumed — state the unit explicitly.`
      );
      return;
    }

    const entry: TemplateCompound = {
      compoundId,
      sourcePlateBarcode,
      sourceWell,
      sourceConcentration,
      sourceConcentrationUnits: concUnit(r, row, 'sourceConcentrationUnits', p, 'mM'),
    };

    const compoundName = str(r, row, 'compoundName', p, '');
    if (compoundName) entry.compoundName = compoundName;

    if (row.stockVolume !== undefined && row.stockVolume !== null && row.stockVolume !== '') {
      entry.stockVolume = num(r, row, 'stockVolume', p, 0, { min: 0 });
      entry.stockVolumeUnits = volUnit(r, row, 'stockVolumeUnits', p, 'µL');
      if (row.stockVolumeUnits === undefined || row.stockVolumeUnits === '') {
        r.warn(`${p}.stockVolumeUnits`, `Not given for ${compoundId}; assuming µL.`);
      }
    }

    const sourcePlateType = str(r, row, 'sourcePlateType', p, '');
    if (sourcePlateType) entry.sourcePlateType = sourcePlateType;

    if (row.molecularWeight !== undefined && row.molecularWeight !== null && row.molecularWeight !== '') {
      entry.molecularWeight = num(r, row, 'molecularWeight', p, 0, { min: 0 });
    }

    const notes = str(r, row, 'notes', p, '');
    if (notes) entry.notes = notes;

    const wellKey = `${sourcePlateBarcode}:${sourceWell}`;
    if (seenSourceWells.has(wellKey)) {
      r.warn(`${p}.sourceWell`, `${sourcePlateBarcode} ${sourceWell} is already used by an earlier compound.`);
    }
    seenSourceWells.add(wellKey);
    if (seenCompoundIds.has(compoundId)) {
      r.warn(`${p}.compoundId`, `"${compoundId}" appears more than once.`);
    }
    seenCompoundIds.add(compoundId);

    compounds.push(entry);
  });

  // --- dose ----------------------------------------------------------------
  const doseBag = section(r, doc, 'dose', 'dose');
  checkKeys(r, doseBag, keysOf('dose'), 'dose');
  const dose: TemplateDose = {
    mode: pick(r, doseBag, 'mode', 'dose', DOSE_MODES, base.dose.mode),
    units: concUnit(r, doseBag, 'units', 'dose', base.dose.units),
    startConcentration: num(r, doseBag, 'startConcentration', 'dose', base.dose.startConcentration, { min: 0 }),
    dilutionFactor: num(r, doseBag, 'dilutionFactor', 'dose', base.dose.dilutionFactor, { min: 1 }),
    steps: num(r, doseBag, 'steps', 'dose', base.dose.steps, { min: 1, max: 32, integer: true }),
    fixedConcentrations: numList(r, doseBag, 'fixedConcentrations', 'dose', base.dose.fixedConcentrations),
  };
  if (dose.mode === 'titration' && !(dose.startConcentration > 0)) {
    r.error('dose.startConcentration', 'A titration needs a top concentration greater than zero.');
  }
  if (dose.mode === 'titration' && dose.dilutionFactor === 1 && dose.steps > 1) {
    r.warn('dose.dilutionFactor', 'A dilution factor of 1 repeats the same concentration at every step.');
  }
  if (dose.mode === 'fixed' && !dose.fixedConcentrations.some((c) => c > 0)) {
    r.error('dose.fixedConcentrations', 'Fixed-dose mode needs at least one concentration greater than zero.');
  }

  // --- echo ----------------------------------------------------------------
  const echoBag = section(r, doc, 'echo', 'echo');
  checkKeys(r, echoBag, keysOf('echo'), 'echo');
  const echo: TemplateEcho = {
    defaultSourcePlateType: str(r, echoBag, 'defaultSourcePlateType', 'echo', base.echo.defaultSourcePlateType),
    dropletVolumeNl: num(r, echoBag, 'dropletVolumeNl', 'echo', base.echo.dropletVolumeNl, { min: 0.1, max: 1000 }),
    minTransferVolumeNl: num(r, echoBag, 'minTransferVolumeNl', 'echo', base.echo.minTransferVolumeNl, { min: 0 }),
    maxTransferVolumeNl: num(r, echoBag, 'maxTransferVolumeNl', 'echo', base.echo.maxTransferVolumeNl, { min: 0 }),
    splitLargeTransfers: bool(r, echoBag, 'splitLargeTransfers', 'echo', base.echo.splitLargeTransfers),
    sourceDeadVolume: num(r, echoBag, 'sourceDeadVolume', 'echo', base.echo.sourceDeadVolume, { min: 0 }),
    sourceDeadVolumeUnits: volUnit(r, echoBag, 'sourceDeadVolumeUnits', 'echo', base.echo.sourceDeadVolumeUnits),
    wellFormat: pick(r, echoBag, 'wellFormat', 'echo', WELL_FORMATS, base.echo.wellFormat),
    replicates: num(r, echoBag, 'replicates', 'echo', base.echo.replicates, { min: 1, max: 96, integer: true }),
    groupBy: pick(r, echoBag, 'groupBy', 'echo', GROUP_BY, base.echo.groupBy),
    sampleIdSource: pick(r, echoBag, 'sampleIdSource', 'echo', SAMPLE_ID_SOURCES, base.echo.sampleIdSource),
    concentrationTolerancePercent: num(
      r,
      echoBag,
      'concentrationTolerancePercent',
      'echo',
      base.echo.concentrationTolerancePercent,
      { min: 0, max: 100 }
    ),
    maxVehicleFractionPercent: num(
      r,
      echoBag,
      'maxVehicleFractionPercent',
      'echo',
      base.echo.maxVehicleFractionPercent,
      { min: 0, max: 100 }
    ),
  };
  if (echo.maxTransferVolumeNl < echo.minTransferVolumeNl) {
    r.error(
      'echo.maxTransferVolumeNl',
      `The maximum transfer (${echo.maxTransferVolumeNl} nL) is below the minimum (${echo.minTransferVolumeNl} nL). No transfer could be emitted.`
    );
  }
  if (echo.minTransferVolumeNl > 0 && echo.minTransferVolumeNl < echo.dropletVolumeNl) {
    r.warn(
      'echo.minTransferVolumeNl',
      `A minimum of ${echo.minTransferVolumeNl} nL is below one droplet (${echo.dropletVolumeNl} nL); the droplet size is the real floor.`
    );
  }

  // --- intermediate dilution -----------------------------------------------
  const intBag = section(r, doc, 'intermediate', 'intermediate');
  checkKeys(r, intBag, keysOf('intermediate'), 'intermediate');
  const intermediate: TemplateIntermediate = {
    enabled: bool(r, intBag, 'enabled', 'intermediate', base.intermediate.enabled),
    prepMode: pick(r, intBag, 'prepMode', 'intermediate', PREP_MODES, base.intermediate.prepMode),
    plateType: str(r, intBag, 'plateType', 'intermediate', base.intermediate.plateType),
    plateFormat: num(r, intBag, 'plateFormat', 'intermediate', base.intermediate.plateFormat, {
      integer: true,
    }) as 96 | 384,
    destinationPlateTypeName: str(
      r,
      intBag,
      'destinationPlateTypeName',
      'intermediate',
      base.intermediate.destinationPlateTypeName
    ),
    barcodePrefix: str(r, intBag, 'barcodePrefix', 'intermediate', base.intermediate.barcodePrefix),
    barcodes: strList(r, intBag, 'barcodes', 'intermediate', base.intermediate.barcodes),
    prepVolume: num(r, intBag, 'prepVolume', 'intermediate', base.intermediate.prepVolume, { min: 0 }),
    prepVolumeUnits: volUnit(r, intBag, 'prepVolumeUnits', 'intermediate', base.intermediate.prepVolumeUnits),
    startWell: base.intermediate.startWell,
    fillDirection: pick(
      r,
      intBag,
      'fillDirection',
      'intermediate',
      FILL_DIRECTIONS,
      base.intermediate.fillDirection
    ),
    excludedWells: [],
    maxTiersPerCompound: num(
      r,
      intBag,
      'maxTiersPerCompound',
      'intermediate',
      base.intermediate.maxTiersPerCompound,
      { min: 1, max: 12, integer: true }
    ),
    minDropletsPerTransfer: num(
      r,
      intBag,
      'minDropletsPerTransfer',
      'intermediate',
      base.intermediate.minDropletsPerTransfer,
      { min: 1, max: 100, integer: true }
    ),
    respectVehicleCeiling: bool(
      r,
      intBag,
      'respectVehicleCeiling',
      'intermediate',
      base.intermediate.respectVehicleCeiling
    ),
    roundFolds: bool(r, intBag, 'roundFolds', 'intermediate', base.intermediate.roundFolds),
    diluentSourcePlateBarcode: str(
      r,
      intBag,
      'diluentSourcePlateBarcode',
      'intermediate',
      base.intermediate.diluentSourcePlateBarcode
    ),
    diluentSourcePlateType: str(
      r,
      intBag,
      'diluentSourcePlateType',
      'intermediate',
      base.intermediate.diluentSourcePlateType
    ),
    diluentSourceWells: [],
    diluentSampleId: str(r, intBag, 'diluentSampleId', 'intermediate', base.intermediate.diluentSampleId),
    diluentWellVolume: num(
      r,
      intBag,
      'diluentWellVolume',
      'intermediate',
      base.intermediate.diluentWellVolume,
      { min: 0 }
    ),
    diluentWellVolumeUnits: volUnit(
      r,
      intBag,
      'diluentWellVolumeUnits',
      'intermediate',
      base.intermediate.diluentWellVolumeUnits
    ),
  };
  if (intermediate.plateFormat !== 96 && intermediate.plateFormat !== 384) {
    r.error(
      'intermediate.plateFormat',
      `Intermediate plate format must be 96 or 384, got ${intermediate.plateFormat}. Using ${base.intermediate.plateFormat}.`
    );
    intermediate.plateFormat = base.intermediate.plateFormat;
  }
  intermediate.startWell =
    wellId(r, str(r, intBag, 'startWell', 'intermediate', base.intermediate.startWell), 'intermediate.startWell') ??
    base.intermediate.startWell;
  intermediate.excludedWells = strList(r, intBag, 'excludedWells', 'intermediate', [])
    .map((w, i) => wellId(r, w, `intermediate.excludedWells[${i}]`))
    .filter((w): w is string => w !== null);
  intermediate.diluentSourceWells = strList(
    r,
    intBag,
    'diluentSourceWells',
    'intermediate',
    base.intermediate.diluentSourceWells
  )
    .map((w, i) => wellId(r, w, `intermediate.diluentSourceWells[${i}]`))
    .filter((w): w is string => w !== null);
  if (intermediate.enabled && intermediate.diluentSourceWells.length === 0) {
    r.error(
      'intermediate.diluentSourceWells',
      'Intermediate dilution is enabled but no diluent source wells were given — nothing can be diluted with.'
    );
  }
  if (intermediate.enabled && !(intermediate.prepVolume > 0)) {
    r.error(
      'intermediate.prepVolume',
      'Intermediate dilution is enabled but the preparation volume is zero.'
    );
  }

  // --- backfill ------------------------------------------------------------
  const backBag = section(r, doc, 'backfill', 'backfill');
  checkKeys(r, backBag, keysOf('backfill'), 'backfill');
  const backfill: TemplateBackfill = {
    enabled: bool(r, backBag, 'enabled', 'backfill', base.backfill.enabled),
    targetVolume: num(r, backBag, 'targetVolume', 'backfill', base.backfill.targetVolume, { min: 0 }),
    targetVolumeUnits: volUnit(r, backBag, 'targetVolumeUnits', 'backfill', base.backfill.targetVolumeUnits),
    sourcePlateBarcode: str(r, backBag, 'sourcePlateBarcode', 'backfill', base.backfill.sourcePlateBarcode),
    sourcePlateType: str(r, backBag, 'sourcePlateType', 'backfill', base.backfill.sourcePlateType),
    sourceWells: [],
    sampleId: str(r, backBag, 'sampleId', 'backfill', base.backfill.sampleId),
    wellVolume: num(r, backBag, 'wellVolume', 'backfill', base.backfill.wellVolume, { min: 0 }),
    wellVolumeUnits: volUnit(r, backBag, 'wellVolumeUnits', 'backfill', base.backfill.wellVolumeUnits),
  };
  backfill.sourceWells = strList(r, backBag, 'sourceWells', 'backfill', base.backfill.sourceWells)
    .map((w, i) => wellId(r, w, `backfill.sourceWells[${i}]`))
    .filter((w): w is string => w !== null);
  if (backfill.enabled && backfill.sourceWells.length === 0) {
    r.error('backfill.sourceWells', 'Backfill is enabled but no vehicle source wells were given.');
  }
  if (backfill.enabled && !(backfill.targetVolume > 0)) {
    r.error('backfill.targetVolume', 'Backfill is enabled but the target volume is zero.');
  }

  // --- export --------------------------------------------------------------
  const exportBag = section(r, doc, 'export', 'export');
  checkKeys(r, exportBag, keysOf('export'), 'export');
  const presetNames = [...Object.keys(ECHO_COLUMN_PRESETS), 'custom'];
  const columnPreset = pick(r, exportBag, 'columnPreset', 'export', presetNames, base.export.columnPreset);
  const rawColumns = strList(r, exportBag, 'columns', 'export', []);
  const columns: EchoColumnKey[] = [];
  rawColumns.forEach((c, i) => {
    const hit = ECHO_COLUMN_KEYS.find((k) => k.toLowerCase() === c.toLowerCase());
    if (!hit) {
      r.error(
        `export.columns[${i}]`,
        `"${c}" is not a pick-list column. Valid keys: ${ECHO_COLUMN_KEYS.join(', ')}.`
      );
      return;
    }
    columns.push(hit);
  });
  if (columnPreset === 'custom' && columns.length === 0) {
    r.error('export.columns', 'columnPreset is "custom" but no columns were listed.');
  }
  const templateExport: TemplateExport = {
    sourceMode: pick(r, exportBag, 'sourceMode', 'export', SOURCE_MODES, base.export.sourceMode),
    columnPreset,
    columns: columns.length ? columns : [...(ECHO_COLUMN_PRESETS[columnPreset]?.columns ?? base.export.columns)],
    filePrefix: str(r, exportBag, 'filePrefix', 'export', base.export.filePrefix),
    volumeHeaderIncludesUnit: bool(
      r,
      exportBag,
      'volumeHeaderIncludesUnit',
      'export',
      base.export.volumeHeaderIncludesUnit
    ),
  };

  // --- randomization -------------------------------------------------------
  const randBag = section(r, doc, 'randomization', 'randomization');
  checkKeys(r, randBag, keysOf('randomization'), 'randomization');

  const weightsBag = section(r, randBag, 'weights', 'randomization.weights');
  checkKeys(r, weightsBag, keysOf('randomization.weights'), 'randomization.weights');
  const weights = { ...DEFAULT_COST_WEIGHTS } as CostWeights;
  for (const key of COST_WEIGHT_KEYS) {
    weights[key] = num(r, weightsBag, key, 'randomization.weights', DEFAULT_COST_WEIGHTS[key], { min: 0, max: 100 });
  }

  const annealBag = section(r, randBag, 'annealing', 'randomization.annealing');
  checkKeys(r, annealBag, keysOf('randomization.annealing'), 'randomization.annealing');
  let iterations: number | 'auto' = 'auto';
  const rawIterations = annealBag.iterations;
  if (rawIterations !== undefined && rawIterations !== null && rawIterations !== '' && rawIterations !== 'auto') {
    iterations = num(r, annealBag, 'iterations', 'randomization.annealing', 0, {
      min: 1,
      max: 5_000_000,
      integer: true,
    });
    if (iterations === 0) iterations = 'auto';
  }

  const treatments: TemplateTreatment[] = [];
  list(r, randBag, 'treatments', 'randomization.treatments').forEach((row, i) => {
    const p = `randomization.treatments[${i}]`;
    if (!isBag(row)) {
      if (typeof row === 'string' && row.trim()) {
        treatments.push({ label: row.trim() });
        return;
      }
      r.error(p, `Expected an object or a label string, got ${describe(row)}. Entry skipped.`);
      return;
    }
    checkKeys(r, row, keysOf('randomization.treatments[]'), p);
    const label = str(r, row, 'label', p, '');
    if (!label) {
      r.error(`${p}.label`, 'Required. Every treatment needs a label. Entry skipped.');
      return;
    }
    const t: TemplateTreatment = { label };
    const id = str(r, row, 'id', p, '');
    if (id) t.id = id;
    if (row.wellsPerPlate !== undefined && row.wellsPerPlate !== null && row.wellsPerPlate !== '') {
      t.wellsPerPlate = num(r, row, 'wellsPerPlate', p, 1, { min: 1, max: 1536, integer: true });
    }
    const compound = str(r, row, 'compound', p, '');
    if (compound) t.compound = compound;
    const cellType = str(r, row, 'cellType', p, '');
    if (cellType) t.cellType = cellType;
    const concentration = str(r, row, 'concentration', p, '');
    if (concentration) t.concentration = concentration;
    const concentrationUnits = str(r, row, 'concentrationUnits', p, '');
    if (concentrationUnits) t.concentrationUnits = concentrationUnits;
    const group = str(r, row, 'group', p, '');
    if (group) t.group = group;
    const groupLabel = str(r, row, 'groupLabel', p, '');
    if (groupLabel) t.groupLabel = groupLabel;
    if (row.groupOrder !== undefined && row.groupOrder !== null && row.groupOrder !== '') {
      t.groupOrder = num(r, row, 'groupOrder', p, 0, { min: 0, max: 1535, integer: true });
    }
    treatments.push(t);
  });

  const controls: TemplateControl[] = [];
  list(r, randBag, 'controls', 'randomization.controls').forEach((row, i) => {
    const p = `randomization.controls[${i}]`;
    if (!isBag(row)) {
      r.error(p, `Expected an object, got ${describe(row)}. Entry skipped.`);
      return;
    }
    checkKeys(r, row, keysOf('randomization.controls[]'), p);
    const label = str(r, row, 'label', p, '');
    if (!label) {
      r.error(`${p}.label`, 'Required. Every control needs a label. Entry skipped.');
      return;
    }
    const c: TemplateControl = {
      label,
      kind: pick(r, row, 'kind', p, CONTROL_KINDS, 'custom'),
      wellsPerPlate: num(r, row, 'wellsPerPlate', p, 0, { min: 0, max: 1536, integer: true }),
    };
    if (row.kind === undefined || row.kind === '') {
      r.warn(`${p}.kind`, `Not given for "${label}"; treated as "custom".`);
    }
    if (!(c.wellsPerPlate > 0)) {
      r.error(`${p}.wellsPerPlate`, `Required and must be at least 1 for "${label}". Entry skipped.`);
      return;
    }
    const id = str(r, row, 'id', p, '');
    if (id) c.id = id;
    const compound = str(r, row, 'compound', p, '');
    if (compound) c.compound = compound;
    const wells = strList(r, row, 'wells', p, [])
      .map((w, j) => wellId(r, w, `${p}.wells[${j}]`, format))
      .filter((w): w is string => w !== null);
    if (wells.length) c.wells = wells;
    controls.push(c);
  });

  const curvesBag = section(r, randBag, 'doseCurves', 'randomization.doseCurves');
  checkKeys(r, curvesBag, keysOf('randomization.doseCurves'), 'randomization.doseCurves');
  const doseCurves: TemplateDoseCurves = {
    enabled: bool(r, curvesBag, 'enabled', 'randomization.doseCurves', base.randomization.doseCurves.enabled),
    compounds: strList(r, curvesBag, 'compounds', 'randomization.doseCurves', []),
    wellsPerDose: num(
      r,
      curvesBag,
      'wellsPerDose',
      'randomization.doseCurves',
      base.randomization.doseCurves.wellsPerDose,
      { min: 0, max: 1536, integer: true }
    ),
    cellType: str(r, curvesBag, 'cellType', 'randomization.doseCurves', base.randomization.doseCurves.cellType),
  };
  if (doseCurves.enabled && treatments.length > 0) {
    r.warn(
      'randomization.doseCurves.enabled',
      `doseCurves is enabled, so the ${treatments.length} hand-written treatment(s) will be replaced by the compound x dose expansion.`
    );
  }

  const randomization: TemplateRandomization = {
    enabled: bool(r, randBag, 'enabled', 'randomization', base.randomization.enabled),
    groupPlacement: pick(
      r,
      randBag,
      'groupPlacement',
      'randomization',
      GROUP_PLACEMENTS,
      base.randomization.groupPlacement
    ),
    groupsPerPlate: num(r, randBag, 'groupsPerPlate', 'randomization', base.randomization.groupsPerPlate, {
      min: 1,
      max: 1536,
      integer: true,
    }),
    platesPerCurve: num(r, randBag, 'platesPerCurve', 'randomization', base.randomization.platesPerCurve, {
      min: 0,
      max: 96,
      integer: true,
    }),
    doseCurves,
    seed: str(r, randBag, 'seed', 'randomization', ''),
    plates: num(r, randBag, 'plates', 'randomization', base.randomization.plates, { min: 1, max: 96, integer: true }),
    replicateStrategy: pick(
      r,
      randBag,
      'replicateStrategy',
      'randomization',
      REPLICATE_STRATEGIES,
      base.randomization.replicateStrategy
    ),
    blockMode: pick(r, randBag, 'blockMode', 'randomization', BLOCK_MODES, base.randomization.blockMode),
    treatmentsPerPlate: num(r, randBag, 'treatmentsPerPlate', 'randomization', base.randomization.treatmentsPerPlate, {
      min: 1,
      max: 1536,
      integer: true,
    }),
    seedDesign: pick(r, randBag, 'seedDesign', 'randomization', SEED_DESIGNS, base.randomization.seedDesign),
    edgeMode: pick(r, randBag, 'edgeMode', 'randomization', EDGE_MODES, base.randomization.edgeMode),
    edgeRingDepth: num(r, randBag, 'edgeRingDepth', 'randomization', base.randomization.edgeRingDepth, {
      min: 0,
      max: 8,
      integer: true,
    }),
    dispenseOrder: pick(
      r,
      randBag,
      'dispenseOrder',
      'randomization',
      DISPENSE_ORDERS,
      base.randomization.dispenseOrder
    ),
    controlPlacement: pick(
      r,
      randBag,
      'controlPlacement',
      'randomization',
      CONTROL_PLACEMENTS,
      base.randomization.controlPlacement
    ),
    controlsAvoidEdge: bool(r, randBag, 'controlsAvoidEdge', 'randomization', base.randomization.controlsAvoidEdge),
    varyControlPositions: bool(
      r,
      randBag,
      'varyControlPositions',
      'randomization',
      base.randomization.varyControlPositions
    ),
    excludedWells: strList(r, randBag, 'excludedWells', 'randomization', [])
      .map((w, i) => wellId(r, w, `randomization.excludedWells[${i}]`, format))
      .filter((w): w is string => w !== null),
    fillEmptyWells: bool(r, randBag, 'fillEmptyWells', 'randomization', base.randomization.fillEmptyWells),
    treatments,
    controls,
    weights,
    annealing: {
      iterations,
      restarts: num(r, annealBag, 'restarts', 'randomization.annealing', base.randomization.annealing.restarts, {
        min: 1,
        max: 50,
        integer: true,
      }),
    },
  };

  if (randomization.controlPlacement === 'manual' && !randomization.controls.some((c) => c.wells?.length)) {
    r.error(
      'randomization.controlPlacement',
      'Placement is "manual" but no control lists explicit wells. Give each control a "wells" list or choose another placement.'
    );
  }
  if (randomization.blockMode === 'incomplete' && randomization.treatmentsPerPlate > randomization.treatments.length) {
    r.warn(
      'randomization.treatmentsPerPlate',
      `${randomization.treatmentsPerPlate} requested but only ${randomization.treatments.length} treatment(s) are defined.`
    );
  }
  if (randomization.enabled && randomization.treatments.length === 0 && randomization.controls.length === 0) {
    r.warn(
      'randomization.treatments',
      'Randomization is enabled but no treatments or controls are defined; the Design panel will seed itself from the current plate.'
    );
  }

  // --- capacity sanity -----------------------------------------------------
  const wellsPerPlate = format;
  const usable = wellsPerPlate - plate.excludedWells.length;
  if (templateExport.sourceMode === 'compounds' && compounds.length > 0) {
    const dosePoints = dose.mode === 'fixed' ? dose.fixedConcentrations.filter((c) => c > 0).length : dose.steps;
    const needed = compounds.length * dosePoints * echo.replicates;
    const capacity = usable * plate.numberOfPlates;
    if (needed > capacity) {
      r.warn(
        'plate.numberOfPlates',
        `${compounds.length} compound(s) x ${dosePoints} dose(s) x ${echo.replicates} replicate(s) = ${needed} wells, but ${plate.numberOfPlates} plate(s) hold ${capacity}. Raise numberOfPlates to ${Math.ceil(needed / usable)} or the layout will be truncated.`
      );
    }
  }
  // Curves generated from `compounds x dose` claim `wellsPerDose` wells each.
  // Wells per plate, not wells in total: a curve that is repeated on some of the
  // plates only occupies those, so counting every curve against every plate
  // would reject designs that fit comfortably.
  const curveCount = randomization.doseCurves.compounds.length || compounds.length;
  const dosePoints = dose.mode === 'titration' ? dose.steps : dose.fixedConcentrations.length;
  const wellsPerDose =
    randomization.groupPlacement === 'split-across-plates'
      ? 1
      : Math.max(randomization.doseCurves.wellsPerDose, 1);

  /** How many curves land on any one plate. */
  let curvesPerPlate = curveCount;
  if (randomization.platesPerCurve > 0 && randomization.platesPerCurve < randomization.plates) {
    curvesPerPlate = Math.ceil((curveCount * randomization.platesPerCurve) / randomization.plates);
  } else if (randomization.blockMode === 'incomplete' && randomization.groupPlacement !== 'free') {
    curvesPerPlate = Math.min(curveCount, randomization.groupsPerPlate);
  }

  const generatedWells = randomization.doseCurves.enabled ? curvesPerPlate * dosePoints * wellsPerDose : 0;
  // Hand-written treatments are already stated per plate; scale them by the same
  // share when the curves they belong to are spread over a subset of plates.
  const listedShare =
    randomization.platesPerCurve > 0 && randomization.platesPerCurve < randomization.plates
      ? randomization.platesPerCurve / randomization.plates
      : 1;
  const listedWells = randomization.doseCurves.enabled
    ? 0
    : Math.ceil(randomization.treatments.reduce((s, t) => s + (t.wellsPerPlate ?? 0), 0) * listedShare);

  const randWells =
    generatedWells + listedWells + randomization.controls.reduce((s, c) => s + c.wellsPerPlate, 0);
  if (randomization.enabled && randWells > usable) {
    const how = randomization.doseCurves.enabled
      ? `${curvesPerPlate} curve(s) x ${dosePoints} dose(s) x ${wellsPerDose} well(s), plus controls`
      : 'treatments plus controls';
    const advice =
      randomization.platesPerCurve > 0
        ? 'Raise randomization.plates, or lower platesPerCurve / wellsPerDose.'
        : `Set randomization.platesPerCurve (e.g. 2 of ${randomization.plates}) so each curve is repeated on a subset of the plates, raise randomization.plates, or lower doseCurves.wellsPerDose.`;
    r.error(
      'randomization.treatments',
      `This design needs ${randWells} wells on every plate (${how}) but only ${usable} are available on a ${format}-well plate. ${advice}`
    );
  }

  const template: DesignTemplate = {
    kind: TEMPLATE_KIND,
    templateVersion: TEMPLATE_VERSION,
    meta: readMeta(r, doc),
    plate,
    compounds,
    dose,
    echo,
    intermediate,
    backfill,
    export: templateExport,
    randomization,
  };

  return { ok: !r.issues.some((i) => i.level === 'error'), template, issues: r.issues };
}

/** Read the descriptive header block. */
function readMeta(r: Reader, doc: Bag): TemplateMeta {
  const bag = section(r, doc, 'meta', 'meta');
  checkKeys(r, bag, keysOf('meta'), 'meta');
  return {
    name: str(r, bag, 'name', 'meta', ''),
    description: str(r, bag, 'description', 'meta', ''),
    author: str(r, bag, 'author', 'meta', ''),
    created: str(r, bag, 'created', 'meta', ''),
  };
}

/* -------------------------------------------------------------------------- */
/* Mapping into application configuration                                      */
/* -------------------------------------------------------------------------- */

/**
 * Project a template onto the Echo exporter's run parameters.
 *
 * @param t A resolved template.
 * @returns Parameters equivalent to filling in the whole export form by hand.
 */
export function templateToEchoParameters(t: DesignTemplate): EchoRunParameters {
  return {
    destinationPlateType: t.plate.format,
    destinationPlateTypeName: t.plate.destinationPlateTypeName,
    destinationPlateBarcodes: [...t.plate.barcodes],
    barcodePrefix: t.plate.barcodePrefix,
    numberOfDestinationPlates: t.plate.numberOfPlates,
    destinationWellVolume: t.plate.wellVolume,
    destinationWellVolumeUnits: t.plate.wellVolumeUnits,
    defaultSourcePlateType: t.echo.defaultSourcePlateType,
    dropletVolumeNl: t.echo.dropletVolumeNl,
    minTransferVolumeNl: t.echo.minTransferVolumeNl,
    maxTransferVolumeNl: t.echo.maxTransferVolumeNl,
    splitLargeTransfers: t.echo.splitLargeTransfers,
    sourceDeadVolume: t.echo.sourceDeadVolume,
    sourceDeadVolumeUnits: t.echo.sourceDeadVolumeUnits,
    wellFormat: t.echo.wellFormat,
    replicates: t.echo.replicates,
    dose: {
      mode: t.dose.mode,
      units: t.dose.units,
      fixedConcentrations: [...t.dose.fixedConcentrations],
      startConcentration: t.dose.startConcentration,
      dilutionFactor: t.dose.dilutionFactor,
      steps: t.dose.steps,
    },
    backfill: {
      enabled: t.backfill.enabled,
      sourcePlateBarcode: t.backfill.sourcePlateBarcode,
      sourcePlateType: t.backfill.sourcePlateType,
      sourceWells: [...t.backfill.sourceWells],
      targetVolume: t.backfill.targetVolume,
      targetVolumeUnits: t.backfill.targetVolumeUnits,
      sampleId: t.backfill.sampleId,
      wellVolume: t.backfill.wellVolume,
      wellVolumeUnits: t.backfill.wellVolumeUnits,
    },
    fillDirection: t.plate.fillDirection,
    startWell: t.plate.startWell,
    excludedWells: [...t.plate.excludedWells],
    groupBy: t.echo.groupBy,
    sampleIdSource: t.echo.sampleIdSource,
    concentrationTolerancePercent: t.echo.concentrationTolerancePercent,
    maxVehicleFractionPercent: t.echo.maxVehicleFractionPercent,
    intermediateDilution: {
      enabled: t.intermediate.enabled,
      prepMode: t.intermediate.prepMode,
      plateType: t.intermediate.plateType,
      plateFormat: t.intermediate.plateFormat,
      destinationPlateTypeName: t.intermediate.destinationPlateTypeName,
      barcodePrefix: t.intermediate.barcodePrefix,
      barcodes: [...t.intermediate.barcodes],
      prepVolume: t.intermediate.prepVolume,
      prepVolumeUnits: t.intermediate.prepVolumeUnits,
      startWell: t.intermediate.startWell,
      fillDirection: t.intermediate.fillDirection,
      excludedWells: [...t.intermediate.excludedWells],
      diluent: {
        sourcePlateBarcode: t.intermediate.diluentSourcePlateBarcode,
        sourcePlateType: t.intermediate.diluentSourcePlateType,
        sourceWells: [...t.intermediate.diluentSourceWells],
        sampleId: t.intermediate.diluentSampleId,
        wellVolume: t.intermediate.diluentWellVolume,
        wellVolumeUnits: t.intermediate.diluentWellVolumeUnits,
      },
      maxTiersPerCompound: t.intermediate.maxTiersPerCompound,
      minDropletsPerTransfer: t.intermediate.minDropletsPerTransfer,
      respectVehicleCeiling: t.intermediate.respectVehicleCeiling,
      roundFolds: t.intermediate.roundFolds,
    },
  };
}

/**
 * Project a template's compound list onto importer entries, so a templated run
 * needs no CSV import at all.
 *
 * @param t A resolved template.
 * @returns Entries shaped exactly like `parseCompoundFile` output.
 */
export function templateToCompoundEntries(t: DesignTemplate): CompoundEntry[] {
  return t.compounds.map((c, i) => {
    const entry: CompoundEntry = {
      key: `${c.sourcePlateBarcode}:${c.sourceWell}:${i}`,
      compoundId: c.compoundId,
      sourcePlateBarcode: c.sourcePlateBarcode,
      sourceWell: c.sourceWell,
      sourceWellRaw: c.sourceWell,
      sourceConcentration: c.sourceConcentration,
      sourceConcentrationUnits: c.sourceConcentrationUnits,
      sourceLine: i + 1,
    };
    if (c.compoundName) entry.compoundName = c.compoundName;
    if (c.stockVolume !== undefined) {
      entry.stockVolume = c.stockVolume;
      entry.stockVolumeUnits = c.stockVolumeUnits ?? 'µL';
    }
    entry.sourcePlateType = c.sourcePlateType ?? t.echo.defaultSourcePlateType;
    if (c.molecularWeight !== undefined) entry.molecularWeight = c.molecularWeight;
    if (c.notes) entry.notes = c.notes;
    return entry;
  });
}

/* -------------------------------------------------------------------------- */
/* Building a template from live state                                         */
/* -------------------------------------------------------------------------- */

/** Live application state a template can be captured from. */
export interface TemplateCaptureInput {
  params: EchoRunParameters;
  compounds?: CompoundEntry[];
  export?: Partial<TemplateExport>;
  randomization?: Partial<TemplateRandomization>;
  meta?: Partial<TemplateMeta>;
}

/**
 * Capture the current configuration as a template, so a run set up by clicking
 * can be saved, edited by hand or by an LLM, and replayed later.
 *
 * @param input Current run parameters plus any optional extras.
 * @returns A resolved template ready for {@link serializeDesignTemplate}.
 */
export function createTemplateFromState(input: TemplateCaptureInput): DesignTemplate {
  const p = input.params;
  const t = createDefaultTemplate(p.destinationPlateType);

  t.meta = { ...t.meta, created: new Date().toISOString().slice(0, 10), ...input.meta };
  t.plate = {
    format: p.destinationPlateType,
    destinationPlateTypeName: p.destinationPlateTypeName,
    numberOfPlates: p.numberOfDestinationPlates,
    barcodePrefix: p.barcodePrefix,
    barcodes: [...p.destinationPlateBarcodes],
    wellVolume: p.destinationWellVolume,
    wellVolumeUnits: p.destinationWellVolumeUnits,
    fillDirection: p.fillDirection,
    startWell: p.startWell,
    excludedWells: [...p.excludedWells],
  };
  t.dose = {
    mode: p.dose.mode,
    units: p.dose.units,
    startConcentration: p.dose.startConcentration,
    dilutionFactor: p.dose.dilutionFactor,
    steps: p.dose.steps,
    fixedConcentrations: [...p.dose.fixedConcentrations],
  };
  t.echo = {
    defaultSourcePlateType: p.defaultSourcePlateType,
    dropletVolumeNl: p.dropletVolumeNl,
    minTransferVolumeNl: p.minTransferVolumeNl,
    maxTransferVolumeNl: p.maxTransferVolumeNl,
    splitLargeTransfers: p.splitLargeTransfers,
    sourceDeadVolume: p.sourceDeadVolume,
    sourceDeadVolumeUnits: p.sourceDeadVolumeUnits,
    wellFormat: p.wellFormat,
    replicates: p.replicates,
    groupBy: p.groupBy,
    sampleIdSource: p.sampleIdSource,
    concentrationTolerancePercent: p.concentrationTolerancePercent,
    maxVehicleFractionPercent: p.maxVehicleFractionPercent,
  };
  t.intermediate = {
    enabled: p.intermediateDilution.enabled,
    prepMode: p.intermediateDilution.prepMode,
    plateType: p.intermediateDilution.plateType,
    plateFormat: p.intermediateDilution.plateFormat,
    destinationPlateTypeName: p.intermediateDilution.destinationPlateTypeName,
    barcodePrefix: p.intermediateDilution.barcodePrefix,
    barcodes: [...p.intermediateDilution.barcodes],
    prepVolume: p.intermediateDilution.prepVolume,
    prepVolumeUnits: p.intermediateDilution.prepVolumeUnits,
    startWell: p.intermediateDilution.startWell,
    fillDirection: p.intermediateDilution.fillDirection,
    excludedWells: [...p.intermediateDilution.excludedWells],
    maxTiersPerCompound: p.intermediateDilution.maxTiersPerCompound,
    minDropletsPerTransfer: p.intermediateDilution.minDropletsPerTransfer,
    respectVehicleCeiling: p.intermediateDilution.respectVehicleCeiling,
    roundFolds: p.intermediateDilution.roundFolds,
    diluentSourcePlateBarcode: p.intermediateDilution.diluent.sourcePlateBarcode,
    diluentSourcePlateType: p.intermediateDilution.diluent.sourcePlateType,
    diluentSourceWells: [...p.intermediateDilution.diluent.sourceWells],
    diluentSampleId: p.intermediateDilution.diluent.sampleId,
    diluentWellVolume: p.intermediateDilution.diluent.wellVolume,
    diluentWellVolumeUnits: p.intermediateDilution.diluent.wellVolumeUnits,
  };
  t.backfill = {
    enabled: p.backfill.enabled,
    targetVolume: p.backfill.targetVolume,
    targetVolumeUnits: p.backfill.targetVolumeUnits,
    sourcePlateBarcode: p.backfill.sourcePlateBarcode,
    sourcePlateType: p.backfill.sourcePlateType,
    sourceWells: [...p.backfill.sourceWells],
    sampleId: p.backfill.sampleId,
    wellVolume: p.backfill.wellVolume,
    wellVolumeUnits: p.backfill.wellVolumeUnits,
  };
  if (input.export) t.export = { ...t.export, ...input.export };
  if (input.randomization) t.randomization = { ...t.randomization, ...input.randomization };
  t.compounds = (input.compounds ?? []).map((c) => {
    const row: TemplateCompound = {
      compoundId: c.compoundId,
      sourcePlateBarcode: c.sourcePlateBarcode,
      sourceWell: c.sourceWell,
      sourceConcentration: c.sourceConcentration,
      sourceConcentrationUnits: c.sourceConcentrationUnits,
    };
    if (c.compoundName) row.compoundName = c.compoundName;
    if (c.stockVolume !== undefined) {
      row.stockVolume = c.stockVolume;
      row.stockVolumeUnits = c.stockVolumeUnits ?? 'µL';
    }
    if (c.sourcePlateType) row.sourcePlateType = c.sourcePlateType;
    if (c.molecularWeight !== undefined) row.molecularWeight = c.molecularWeight;
    if (c.notes) row.notes = c.notes;
    return row;
  });
  return t;
}

/* -------------------------------------------------------------------------- */
/* Serialization                                                               */
/* -------------------------------------------------------------------------- */

/** Options for {@link serializeDesignTemplate}. */
export interface SerializeTemplateOptions {
  /**
   * Attach the `_readme` and `_docs` blocks so the file explains itself to a
   * human or an LLM. Default true; the parser ignores both.
   */
  annotated?: boolean;
}

/**
 * Render a template as JSON text.
 *
 * @param t Template to write.
 * @param options See {@link SerializeTemplateOptions}.
 * @returns Pretty-printed JSON, documentation first.
 */
export function serializeDesignTemplate(t: DesignTemplate, options: SerializeTemplateOptions = {}): string {
  const annotated = options.annotated !== false;
  const doc: Record<string, unknown> = {
    kind: t.kind,
    templateVersion: t.templateVersion,
  };
  if (annotated) {
    doc._readme = TEMPLATE_README;
    doc._docs = TEMPLATE_FIELD_DOCS;
  }
  doc.meta = t.meta;
  doc.plate = t.plate;
  doc.compounds = t.compounds;
  doc.dose = t.dose;
  doc.echo = t.echo;
  doc.intermediate = t.intermediate;
  doc.backfill = t.backfill;
  doc.export = t.export;
  doc.randomization = t.randomization;
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** The bundled example, verbatim, including its documentation blocks. */
export function serializeExampleTemplate(): string {
  return `${JSON.stringify(EXAMPLE_TEMPLATE_JSON, null, 2)}\n`;
}

/**
 * A minimal starting point: the required scaffolding, application defaults, and
 * an empty compound list, with the documentation attached.
 *
 * @param plateType Destination plate format.
 */
export function serializeStarterTemplate(plateType: 96 | 384 = 384): string {
  return serializeDesignTemplate(createDefaultTemplate(plateType), { annotated: true });
}

/**
 * Trigger a browser download of a template. No-op outside the browser.
 *
 * @param filename Suggested file name.
 * @param content JSON text.
 */
export function downloadTemplateFile(filename: string, content: string): void {
  if (typeof document === 'undefined') return;
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/* -------------------------------------------------------------------------- */
/* Self-checks                                                                 */
/* -------------------------------------------------------------------------- */

/** One self-check outcome. */
export interface TemplateSelfCheck {
  name: string;
  passed: boolean;
  detail: string;
}

/**
 * Assertions that keep the bundled example, the parser, and the application
 * defaults in agreement. Run from the template panel's diagnostics.
 */
export function runDesignTemplateSelfChecks(): TemplateSelfCheck[] {
  const checks: TemplateSelfCheck[] = [];
  const add = (name: string, passed: boolean, detail: string) => checks.push({ name, passed, detail });

  const parsed = parseDesignTemplate(EXAMPLE_TEMPLATE_JSON);
  const errors = parsed.issues.filter((i) => i.level === 'error');
  const warnings = parsed.issues.filter((i) => i.level === 'warning');
  add(
    'bundled example loads without errors',
    errors.length === 0,
    errors.length === 0 ? 'clean' : errors.map((e) => `${e.path}: ${e.message}`).join('; ')
  );
  add(
    'bundled example has no unknown fields',
    !warnings.some((w) => w.message.startsWith('Unknown field')),
    warnings
      .filter((w) => w.message.startsWith('Unknown field'))
      .map((w) => w.path)
      .join(', ') || 'clean'
  );
  const documented = new Set(Object.keys(TEMPLATE_FIELD_DOCS));
  const schemaPaths = new Set<string>();
  for (const [sectionPath, keys] of Object.entries(TEMPLATE_SECTION_KEYS)) {
    for (const key of keys) schemaPaths.add(sectionPath ? `${sectionPath}.${key}` : key);
  }
  const undocumented = [...schemaPaths].filter(
    (path) => !documented.has(path) && !SECTION_LEVEL_DOCS.some((s) => path.startsWith(`${s}.`) || path === s)
  );
  add(
    'every schema field is documented',
    undocumented.length === 0,
    undocumented.length === 0 ? `${schemaPaths.size} fields` : undocumented.join(', ')
  );
  const orphaned = [...documented].filter((path) => !schemaPaths.has(path) && !SECTION_LEVEL_DOCS.includes(path));
  add(
    'every documented path is a real field',
    orphaned.length === 0,
    orphaned.length === 0 ? `${documented.size} documented fields` : orphaned.join(', ')
  );

  const roundTrip = parseDesignTemplate(serializeDesignTemplate(parsed.template));
  add(
    'serialize → parse round-trips',
    roundTrip.ok && JSON.stringify(roundTrip.template) === JSON.stringify(parsed.template),
    roundTrip.ok ? 'identical' : roundTrip.issues.map((i) => `${i.path}: ${i.message}`).join('; ')
  );

  const defaults = createDefaultTemplate(384);
  const defaultParams = createDefaultEchoParameters(384);
  add(
    'default template matches the exporter defaults',
    JSON.stringify(templateToEchoParameters(defaults)) === JSON.stringify(defaultParams),
    'echo run parameters equal createDefaultEchoParameters(384)'
  );

  const unitTolerant = parseDesignTemplate({
    kind: TEMPLATE_KIND,
    templateVersion: 1,
    plate: { format: 384, wellVolume: '40', wellVolumeUnits: 'uL', startWell: 'a01' },
    dose: { units: 'uM' },
  });
  add(
    'accepts uM / uL / A01 / numeric strings',
    unitTolerant.ok &&
      unitTolerant.template.plate.wellVolumeUnits === 'µL' &&
      unitTolerant.template.dose.units === 'µM' &&
      unitTolerant.template.plate.startWell === 'A1',
    unitTolerant.issues.map((i) => `${i.path}: ${i.message}`).join('; ') || 'clean'
  );

  const typo = parseDesignTemplate({ kind: TEMPLATE_KIND, plate: { formatt: 384 } });
  add(
    'reports a misspelled key',
    typo.issues.some((i) => i.path === 'plate.formatt'),
    typo.issues.map((i) => i.path).join(', ')
  );

  const badEnum = parseDesignTemplate({ kind: TEMPLATE_KIND, echo: { groupBy: 'nonsense' } });
  add(
    'rejects an invalid enum value',
    badEnum.issues.some((i) => i.level === 'error' && i.path === 'echo.groupBy'),
    badEnum.issues.map((i) => i.message).join('; ')
  );

  return checks;
}
