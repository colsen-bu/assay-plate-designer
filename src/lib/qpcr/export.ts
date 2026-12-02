/**
 * Plate file formats: a generic CSV (export and import) and the QuantStudio
 * plate-setup text file.
 */

import { PLATE_CONFIGURATIONS, type PlateFormat, type TargetMap, type Well, type WellTask } from '../types';
import { isWellWithinPlate, normalizeWellId } from '../wells';
import {
  compareWellIds,
  defaultTarget,
  isEmptyWell,
  isIntercalatingDye,
  paletteColor,
  samplesInOrder,
  targetsInOrder,
  wellCoords,
  wellTask,
} from './model';

/* -------------------------------------------------------------------------- */
/* CSV primitives                                                              */
/* -------------------------------------------------------------------------- */

/** Quote a CSV field when it needs it, doubling embedded quotes. */
export function csvField(value: string | number | undefined): string {
  const s = value === undefined ? '' : String(value);
  return /[",\r\n]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Split CSV text into rows of fields. Handles quoted fields, doubled quotes, and newlines inside quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const src = text.replace(/^﻿/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((f) => f.trim() !== ''));
}

/* -------------------------------------------------------------------------- */
/* Generic CSV                                                                 */
/* -------------------------------------------------------------------------- */

export const CSV_COLUMNS = [
  'Plate',
  'Well',
  'Sample',
  'Target',
  'Task',
  'Reporter',
  'Quencher',
  'Reference',
  'Quantity',
  'Replicate',
] as const;

/**
 * One row per well × target, so a multiplex well appears once per target.
 * A well with no target still gets one row.
 */
export function exportPlateCsv(wells: Record<string, Well>, targets: TargetMap, plateName = 'Plate 1'): string {
  const lines = [CSV_COLUMNS.join(',')];
  for (const id of Object.keys(wells).sort(compareWellIds)) {
    const w = wells[id];
    if (isEmptyWell(w)) continue;
    const names = w.targets?.length ? w.targets : [''];
    for (const name of names) {
      const def = name ? targets[name] : undefined;
      lines.push(
        [
          plateName,
          id,
          w.sample ?? '',
          name,
          wellTask(w),
          def?.reporter ?? '',
          def?.quencher ?? '',
          def ? (def.reference ? 'yes' : 'no') : '',
          w.quantity ?? '',
          w.replicate ?? '',
        ]
          .map(csvField)
          .join(',')
      );
    }
  }
  return `${lines.join('\r\n')}\r\n`;
}

export interface CsvImportResult {
  wells: Record<string, Well>;
  targets: TargetMap;
  /** 384 when any well lies outside a 96-well plate, else 96. */
  format: PlateFormat;
  /** Problems worth telling the user about; the import still succeeds. */
  warnings: string[];
  /** Set when nothing could be imported. */
  error?: string;
}

const TASK_ALIASES: Record<string, WellTask> = {
  unknown: 'unknown',
  sample: 'unknown',
  ntc: 'ntc',
  'no template': 'ntc',
  'no-template': 'ntc',
  nrt: 'nrt',
  'no-rt': 'nrt',
  'no rt': 'nrt',
  '-rt': 'nrt',
  nort: 'nrt',
  standard: 'standard',
  std: 'standard',
};

function parseBool(raw: string): boolean {
  return /^(y|yes|true|1|x|✓)$/i.test(raw.trim());
}

/**
 * Read a plate CSV written by {@link exportPlateCsv}.
 *
 * Also reads the column layout the app exported before it became a qPCR
 * planner (`Cell Type` / `Compound`), mapped to sample / target.
 */
export function importPlateCsv(text: string): CsvImportResult {
  const empty: CsvImportResult = { wells: {}, targets: {}, format: 96, warnings: [] };
  const rows = parseCsv(text);
  if (rows.length < 2) return { ...empty, error: 'The file needs a header row and at least one data row.' };

  const header = rows[0].map((h) => h.trim().toLowerCase());
  const col = (...names: string[]) => header.findIndex((h) => names.includes(h));
  const iWell = col('well', 'well position');
  const iSample = col('sample', 'sample name', 'cell type');
  const iTarget = col('target', 'target name', 'compound');
  const iTask = col('task');
  const iReporter = col('reporter');
  const iQuencher = col('quencher');
  const iReference = col('reference');
  const iQuantity = col('quantity');
  const iReplicate = col('replicate');
  const iPlate = col('plate');

  if (iWell === -1) return { ...empty, error: 'Missing a "Well" column.' };
  if (iSample === -1 && iTarget === -1) return { ...empty, error: 'Missing both "Sample" and "Target" columns.' };

  const wells: Record<string, Well> = {};
  const targets: TargetMap = {};
  const warnings: string[] = [];
  const badWells: string[] = [];
  const badTasks = new Set<string>();
  const plates = new Set<string>();
  let format: PlateFormat = 96;

  for (const row of rows.slice(1)) {
    const cell = (i: number) => (i >= 0 ? (row[i] ?? '').trim() : '');
    const id = normalizeWellId(cell(iWell));
    if (!id || !isWellWithinPlate(id, 384)) {
      if (cell(iWell)) badWells.push(cell(iWell));
      continue;
    }
    if (!isWellWithinPlate(id, 96)) format = 384;
    if (iPlate >= 0 && cell(iPlate)) plates.add(cell(iPlate));

    const well = wells[id] ?? (wells[id] = {});
    const sample = cell(iSample);
    if (sample && !well.sample) well.sample = sample;

    const taskRaw = cell(iTask).toLowerCase();
    if (taskRaw) {
      const task = TASK_ALIASES[taskRaw];
      if (task) {
        if (task !== 'unknown') well.task = task;
      } else {
        badTasks.add(cell(iTask));
      }
    }

    const quantity = Number(cell(iQuantity));
    if (cell(iQuantity) && Number.isFinite(quantity)) well.quantity = quantity;
    const replicate = Number(cell(iReplicate));
    if (cell(iReplicate) && Number.isInteger(replicate) && replicate > 0) well.replicate = replicate;

    const name = cell(iTarget);
    if (name) {
      well.targets = [...new Set([...(well.targets ?? []), name])];
      if (!targets[name]) {
        const reporter = cell(iReporter) || 'SYBR';
        targets[name] = {
          ...defaultTarget(name, reporter),
          ...(cell(iQuencher) ? { quencher: cell(iQuencher) } : {}),
          reference: iReference >= 0 ? parseBool(cell(iReference)) : false,
        };
      }
    }
  }

  for (const id of Object.keys(wells)) if (isEmptyWell(wells[id])) delete wells[id];
  if (!Object.keys(wells).length) return { ...empty, error: 'No usable rows: every row was missing a valid well, sample and target.' };

  if (badWells.length) {
    warnings.push(`Skipped ${badWells.length} row(s) with an invalid well: ${badWells.slice(0, 5).join(', ')}.`);
  }
  if (badTasks.size) {
    warnings.push(`Unrecognised task value(s) treated as Sample: ${[...badTasks].join(', ')}.`);
  }
  if (plates.size > 1) {
    warnings.push(`The file holds ${plates.size} plates; rows were merged by well. Import one plate per file to keep them apart.`);
  }
  return { wells, targets, format, warnings };
}

/* -------------------------------------------------------------------------- */
/* QuantStudio plate setup                                                     */
/* -------------------------------------------------------------------------- */

/** Block types of the QuantStudio 6/7 Flex and 12K Flex. */
export const QUANTSTUDIO_BLOCKS = {
  '96': '96-Well Block (0.2mL)',
  '96-fast': 'Fast 96-Well Block (0.1mL)',
  '384': '384-Well Block',
} as const;

export type QuantStudioBlock = keyof typeof QUANTSTUDIO_BLOCKS;

export interface QuantStudioOptions {
  /** Defaults to the standard block for the plate format. */
  block?: QuantStudioBlock;
  /** Passive reference dye; `None` for master mixes without one. */
  passiveReference?: 'ROX' | 'None';
}

const QS_COLUMNS = [
  'Well',
  'Well Position',
  'Sample Name',
  'Sample Color',
  'Biogroup Name',
  'Biogroup Color',
  'Target Name',
  'Target Color',
  'Task',
  'Reporter',
  'Quencher',
  'Quantity',
  'Comments',
];

const QS_TASKS: Record<WellTask, string> = {
  unknown: 'UNKNOWN',
  ntc: 'NTC',
  nrt: 'UNKNOWN',
  standard: 'STANDARD',
};

function qsColor(index: number): string {
  const [r, g, b] = paletteColor(index);
  return `"RGB(${r},${g},${b})"`;
}

/** Strip characters that would break a tab-delimited line. */
function qsText(s: string): string {
  return s.replace(/[\t\r\n]+/g, ' ').trim();
}

/** 1-based, row-major well number (A1 = 1, A2 = 2, …). */
export function quantStudioWellNumber(wellId: string, format: PlateFormat): number {
  const { row, col } = wellCoords(wellId);
  return row * PLATE_CONFIGURATIONS[format].cols + col + 1;
}

/**
 * Write a QuantStudio plate-setup file (tab-delimited text), importable through
 * Actions → Import Plate Setup.
 *
 * One line per target, so a multiplex well repeats its well number. No-RT wells
 * are written as UNKNOWN (QuantStudio has no no-RT task) under the sample name
 * with " -RT" appended, so the software does not pool them into the sample's
 * replicate group.
 */
export function exportQuantStudio(
  wells: Record<string, Well>,
  targets: TargetMap,
  format: PlateFormat,
  options: QuantStudioOptions = {}
): string {
  const block = options.block ?? (format === 384 ? '384' : '96');
  const passive = options.passiveReference ?? 'ROX';
  const sampleOrder = samplesInOrder(wells);
  const targetOrder = targetsInOrder(wells, targets);

  const lines = [
    `* Block Type = ${QUANTSTUDIO_BLOCKS[block]}`,
    `* Passive Reference = ${passive === 'None' ? '' : passive}`,
    '',
    '[Sample Setup]',
    QS_COLUMNS.join('\t'),
  ];

  for (const id of Object.keys(wells).sort(compareWellIds)) {
    const w = wells[id];
    if (isEmptyWell(w) || !w.targets?.length) continue;
    const task = wellTask(w);
    const sampleName = task === 'ntc' ? '' : task === 'nrt' && w.sample ? `${w.sample} -RT` : w.sample ?? '';
    const sampleColor = w.sample ? qsColor(sampleOrder.indexOf(w.sample)) : '';
    for (const name of w.targets) {
      const def = targets[name];
      const reporter = def?.reporter ?? 'SYBR';
      const quencher = def ? def.quencher : isIntercalatingDye(reporter) ? 'None' : 'NFQ-MGB';
      lines.push(
        [
          String(quantStudioWellNumber(id, format)),
          id,
          qsText(sampleName),
          sampleName ? sampleColor : '',
          '',
          '',
          qsText(name),
          qsColor(targetOrder.indexOf(name)),
          QS_TASKS[task],
          qsText(reporter),
          qsText(quencher),
          task === 'standard' && w.quantity !== undefined ? String(w.quantity) : '',
          task === 'nrt' ? 'No-RT control' : '',
        ].join('\t')
      );
    }
  }
  return `${lines.join('\r\n')}\r\n`;
}

/** Trigger a browser download. No-op outside the browser. */
export function downloadText(filename: string, content: string, type = 'text/plain'): void {
  if (typeof document === 'undefined') return;
  const blob = new Blob([content], { type: `${type};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
