/**
 * qPCR model helpers: dyes, well enumeration, colours, and migration of
 * plates saved before the app became a qPCR planner.
 */

import {
  PLATE_CONFIGURATIONS,
  WELL_TASKS,
  type PlateFormat,
  type TargetDef,
  type TargetMap,
  type Well,
  type WellTask,
} from '../types';

/** Reporter dyes offered in the UI. Any other string is accepted as a custom dye. */
export const REPORTERS = ['SYBR', 'FAM', 'VIC', 'HEX', 'ABY', 'JUN', 'TAMRA', 'Cy5'] as const;

/** Quenchers offered in the UI. */
export const QUENCHERS = ['NFQ-MGB', 'QSY', 'BHQ', 'TAMRA', 'None'] as const;

/** Intercalating dyes bind any double-stranded DNA, so they cannot be multiplexed. */
export function isIntercalatingDye(reporter: string): boolean {
  return /^(sybr|eva ?green|bryt)/i.test(reporter.trim());
}

/** A sensible definition for a target typed in by name. */
export function defaultTarget(name: string, reporter = 'SYBR'): TargetDef {
  return {
    name,
    reporter,
    quencher: isIntercalatingDye(reporter) ? 'None' : 'NFQ-MGB',
    reference: false,
  };
}

/** Short display codes for tasks. */
export const TASK_LABELS: Record<WellTask, string> = {
  unknown: 'Sample',
  ntc: 'NTC',
  nrt: 'No-RT',
  standard: 'Standard',
};

/** Badge text drawn in a well; samples get none. */
export const TASK_BADGES: Record<WellTask, string> = {
  unknown: '',
  ntc: 'NTC',
  nrt: '-RT',
  standard: 'STD',
};

/* -------------------------------------------------------------------------- */
/* Wells                                                                       */
/* -------------------------------------------------------------------------- */

export function rowLabel(row: number): string {
  return String.fromCharCode(65 + row);
}

export function wellIdAt(row: number, col: number): string {
  return `${rowLabel(row)}${col + 1}`;
}

/** Zero-based row/column of a compact well id (`B7`). */
export function wellCoords(wellId: string): { row: number; col: number } {
  return { row: wellId.charCodeAt(0) - 65, col: parseInt(wellId.slice(1), 10) - 1 };
}

/**
 * Every well of a plate in fill order.
 *
 * @param direction `row` fills A1, A2, A3…; `column` fills A1, B1, C1…
 */
export function enumerateWells(format: PlateFormat, direction: 'row' | 'column' = 'row'): string[] {
  const { rows, cols } = PLATE_CONFIGURATIONS[format];
  const out: string[] = [];
  if (direction === 'row') {
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) out.push(wellIdAt(r, c));
  } else {
    for (let c = 0; c < cols; c++) for (let r = 0; r < rows; r++) out.push(wellIdAt(r, c));
  }
  return out;
}

/** The outer ring of a plate, which the edge-exclusion toggle keeps empty. */
export function edgeWells(format: PlateFormat): Set<string> {
  const { rows, cols } = PLATE_CONFIGURATIONS[format];
  const out = new Set<string>();
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (r === 0 || c === 0 || r === rows - 1 || c === cols - 1) out.add(wellIdAt(r, c));
    }
  }
  return out;
}

/** Sort compact well ids row-major (A1, A2 … A12, B1 …). */
export function compareWellIds(a: string, b: string): number {
  const pa = wellCoords(a);
  const pb = wellCoords(b);
  return pa.row - pb.row || pa.col - pb.col;
}

export function wellTask(well: Well | undefined): WellTask {
  return well?.task ?? 'unknown';
}

/** True when a well carries nothing worth drawing, saving, or exporting. */
export function isEmptyWell(well: Well | undefined): boolean {
  return !well || (!well.sample && !(well.targets && well.targets.length) && !well.task);
}

/** Split "GAPDH, ACTB + TP53" into target names. Commas, semicolons and plus signs all separate. */
export function parseTargetList(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of text.split(/[,;+]/)) {
    const name = part.trim();
    if (name && !seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

/**
 * Bring a stored well into the current shape.
 *
 * Plates saved before the qPCR pivot used `cellType` for the sample and
 * `compound` for what was dispensed; the closest qPCR reading is sample and
 * target. Concentration and titration fields have no qPCR meaning and are dropped.
 */
export function migrateWell(raw: unknown): Well {
  if (!raw || typeof raw !== 'object') return {};
  const r = raw as Record<string, unknown>;
  const well: Well = {};

  const sample = typeof r.sample === 'string' ? r.sample : typeof r.cellType === 'string' ? r.cellType : '';
  if (sample.trim()) well.sample = sample.trim();

  let targets: string[] = [];
  if (Array.isArray(r.targets)) {
    targets = r.targets.filter((t): t is string => typeof t === 'string' && t.trim() !== '').map((t) => t.trim());
  } else if (typeof r.compound === 'string' && r.compound.trim()) {
    targets = [r.compound.trim()];
  }
  if (targets.length) well.targets = targets;

  if (typeof r.task === 'string' && (WELL_TASKS as readonly string[]).includes(r.task)) {
    well.task = r.task as WellTask;
  }
  if (typeof r.quantity === 'number' && Number.isFinite(r.quantity)) well.quantity = r.quantity;
  if (typeof r.replicate === 'number' && Number.isFinite(r.replicate)) well.replicate = r.replicate;
  return well;
}

/** Migrate every well of a stored plate, dropping wells that end up empty. */
export function migrateWells(raw: unknown): Record<string, Well> {
  const out: Record<string, Well> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    const well = migrateWell(value);
    if (!isEmptyWell(well)) out[id] = well;
  }
  return out;
}

/**
 * Make sure every target used on a plate has a definition. Targets that were
 * typed in by hand, or came from a pre-qPCR plate, get the SYBR default.
 */
export function ensureTargetDefs(wells: Record<string, Well>, targets: TargetMap): TargetMap {
  let out = targets;
  for (const well of Object.values(wells)) {
    for (const name of well.targets ?? []) {
      if (!out[name]) {
        if (out === targets) out = { ...targets };
        out[name] = defaultTarget(name);
      }
    }
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Colours                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Categorical palette, light enough to draw dark text on. Used both on screen
 * and as the QuantStudio `RGB(r,g,b)` colours, so the instrument software shows
 * the same colours as the planner.
 */
export const PALETTE: readonly [number, number, number][] = [
  [141, 211, 199],
  [251, 180, 174],
  [179, 205, 227],
  [253, 205, 172],
  [204, 235, 197],
  [222, 203, 228],
  [255, 237, 111],
  [229, 216, 189],
  [190, 186, 218],
  [252, 205, 229],
  [217, 217, 217],
  [188, 128, 189],
];

/** Colour of the i-th key in a stable list of keys. */
export function paletteColor(index: number): [number, number, number] {
  return PALETTE[((index % PALETTE.length) + PALETTE.length) % PALETTE.length];
}

export function rgbCss([r, g, b]: [number, number, number]): string {
  return `rgb(${r}, ${g}, ${b})`;
}

/** Fixed colours for tasks, so controls stand out whatever the colour-by mode. */
export const TASK_COLORS: Record<WellTask, [number, number, number]> = {
  unknown: [179, 205, 227],
  ntc: [230, 230, 230],
  nrt: [255, 224, 178],
  standard: [204, 235, 197],
};

/** Sample names in first-appearance (row-major) order. */
export function samplesInOrder(wells: Record<string, Well>): string[] {
  const seen = new Set<string>();
  for (const id of Object.keys(wells).sort(compareWellIds)) {
    const s = wells[id].sample;
    if (s) seen.add(s);
  }
  return [...seen];
}

/** Target names: defined targets first, in definition order, then any undefined ones in plate order. */
export function targetsInOrder(wells: Record<string, Well>, targets: TargetMap): string[] {
  const seen = new Set<string>(Object.keys(targets));
  for (const id of Object.keys(wells).sort(compareWellIds)) {
    for (const t of wells[id].targets ?? []) seen.add(t);
  }
  return [...seen];
}
