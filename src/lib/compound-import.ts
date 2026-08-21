/**
 * Compound list import for the Assay Plate Designer.
 *
 * Parses user-supplied CSV / TSV compound lists (the kind exported from a
 * compound registry or a plate-management LIMS) into `CompoundEntry` records
 * that can be fed to the Echo Cherry Pick exporter in `./echo-export`.
 *
 * Design goals:
 *  - Never silently drop a row. Every skipped or coerced row produces an
 *    `ImportIssue` the UI can show the user.
 *  - Tolerate real-world files: UTF-8 BOM, CRLF, quoted fields containing the
 *    delimiter or embedded newlines, doubled quotes (`""`), blank lines,
 *    trailing blank columns, and arbitrary header casing/punctuation.
 *  - Column mapping is *suggested* from header aliases but always overridable
 *    by the user (see `suggestColumnMapping` / `ColumnMapping`).
 *
 * Nothing in this module touches the DOM, so it is safe to import from server
 * components; the UI layer lives in `src/components/CompoundImportPanel.tsx`.
 */

import { PLATE_CONFIGURATIONS } from './types';

/* -------------------------------------------------------------------------- */
/* Units                                                                       */
/* -------------------------------------------------------------------------- */

/** Canonical concentration units understood by the importer and exporter. */
export type ConcentrationUnit = 'M' | 'mM' | 'µM' | 'nM' | 'pM';

/** Canonical volume units understood by the importer and exporter. */
export type VolumeUnit = 'L' | 'mL' | 'µL' | 'nL';

/** Ordered list of concentration units, most→least concentrated. */
export const CONCENTRATION_UNITS: readonly ConcentrationUnit[] = ['M', 'mM', 'µM', 'nM', 'pM'];

/** Ordered list of volume units, largest→smallest. */
export const VOLUME_UNITS: readonly VolumeUnit[] = ['L', 'mL', 'µL', 'nL'];

/**
 * Normalize a free-text concentration unit (`uM`, `μM`, `micromolar`, `MICROMOLAR`,
 * `nmol/L`, …) to a canonical `ConcentrationUnit`.
 *
 * @param raw Text as it appeared in the file.
 * @returns The canonical unit, or `null` when the text is not recognisable.
 */
export function parseConcentrationUnit(raw: string | undefined | null): ConcentrationUnit | null {
  if (!raw) return null;
  const s = String(raw)
    .trim()
    .toLowerCase()
    .replace(/[µμ]/g, 'u')
    .replace(/\s+/g, '')
    .replace(/molar$/, 'm')
    .replace(/mol\/l$/, 'm')
    .replace(/moles?\/l$/, 'm');
  switch (s) {
    case 'm':
    case 'molar':
      return 'M';
    case 'mm':
    case 'milli':
    case 'millim':
      return 'mM';
    case 'um':
    case 'micro':
    case 'microm':
      return 'µM';
    case 'nm':
    case 'nano':
    case 'nanom':
      return 'nM';
    case 'pm':
    case 'pico':
    case 'picom':
      return 'pM';
    default:
      return null;
  }
}

/**
 * Normalize a free-text volume unit (`ul`, `uL`, `µl`, `microliter`, `nl`, …)
 * to a canonical `VolumeUnit`.
 *
 * @param raw Text as it appeared in the file.
 * @returns The canonical unit, or `null` when the text is not recognisable.
 */
export function parseVolumeUnit(raw: string | undefined | null): VolumeUnit | null {
  if (!raw) return null;
  const s = String(raw)
    .trim()
    .toLowerCase()
    .replace(/[µμ]/g, 'u')
    .replace(/\s+/g, '')
    .replace(/s$/, '')
    .replace(/(litre|liter)$/, 'l');
  switch (s) {
    case 'l':
      return 'L';
    case 'ml':
    case 'millil':
      return 'mL';
    case 'ul':
    case 'microl':
      return 'µL';
    case 'nl':
    case 'nanol':
      return 'nL';
    default:
      return null;
  }
}

/**
 * Split a combined value+unit string such as `"10 mM"` or `"10mM"` into parts.
 * Used when the file has a single `Concentration` column that embeds the unit.
 *
 * @param raw Text such as `"10 mM"`, `"1e-3 M"`, `"25"`.
 * @returns `{ value, unit }`; `unit` is `null` when no unit text was present.
 */
export function splitValueAndUnit(raw: string): { value: number | null; unit: string | null } {
  let s = String(raw ?? '').trim();
  if (!s) return { value: null, unit: null };
  // Collapse thousands separators ("1,000,000" → "1000000") before parsing.
  let prev: string;
  do {
    prev = s;
    s = s.replace(/(\d),(\d{3})(?=\D|$)/g, '$1$2');
  } while (s !== prev);
  const m = s.match(/^([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s*(.*)$/);
  if (!m) return { value: null, unit: null };
  const value = Number(m[1]);
  const unit = m[2].trim() || null;
  return { value: Number.isFinite(value) ? value : null, unit };
}

/* -------------------------------------------------------------------------- */
/* Well ID normalization                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Well label format.
 *  - `compact` → `A1`, `H12`, `P24` (what the designer stores internally)
 *  - `padded`  → `A01`, `H12`, `P24` (what most Echo software versions expect)
 */
export type WellFormat = 'compact' | 'padded';

/** Result of parsing an arbitrary well label. */
export interface ParsedWell {
  /** Zero-based row index (`A` → 0). */
  row: number;
  /** Zero-based column index (`1` → 0). */
  col: number;
}

/**
 * Parse a free-text well label (`A1`, `a01`, `A-01`, `A_1`, `A 1`) into row/col
 * indices. Only single-letter rows A–Z are supported, which covers 96 (A–H) and
 * 384 (A–P). 1536-well plates are intentionally out of scope.
 *
 * @param raw Well label as it appeared in the file.
 * @returns Zero-based row/col, or `null` when unparseable.
 */
export function parseWellLabel(raw: string | undefined | null): ParsedWell | null {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const m = s.match(/^([A-Za-z])\s*[-_ ]?\s*(\d{1,2})$/);
  if (!m) return null;
  const row = m[1].toUpperCase().charCodeAt(0) - 65;
  const col = parseInt(m[2], 10) - 1;
  if (row < 0 || col < 0) return null;
  return { row, col };
}

/**
 * Format zero-based row/col indices as a well label.
 *
 * @param row Zero-based row index.
 * @param col Zero-based column index.
 * @param format `compact` (`A1`) or `padded` (`A01`).
 */
export function formatWellId(row: number, col: number, format: WellFormat = 'compact'): string {
  const letter = String.fromCharCode(65 + row);
  const number = col + 1;
  return format === 'padded' ? `${letter}${String(number).padStart(2, '0')}` : `${letter}${number}`;
}

/**
 * Normalize an arbitrary well label to the requested format.
 *
 * @param raw Well label as it appeared in the file.
 * @param format Target format. Defaults to `compact` (designer-internal form).
 * @returns Normalized label, or `null` when the input is unparseable.
 */
export function normalizeWellId(raw: string | undefined | null, format: WellFormat = 'compact'): string | null {
  const parsed = parseWellLabel(raw);
  if (!parsed) return null;
  return formatWellId(parsed.row, parsed.col, format);
}

/**
 * Check that a well label fits inside a plate of the given format.
 *
 * @param raw Well label.
 * @param plateType 96 or 384.
 */
export function isWellWithinPlate(raw: string, plateType: 96 | 384): boolean {
  const parsed = parseWellLabel(raw);
  if (!parsed) return false;
  const cfg = PLATE_CONFIGURATIONS[plateType];
  return parsed.row < cfg.rows && parsed.col < cfg.cols;
}

/**
 * Enumerate every well of a plate in the requested traversal order.
 *
 * @param plateType 96 or 384.
 * @param direction `row` fills A1,A2,A3… ; `column` fills A1,B1,C1…
 * @param format Label format for the returned IDs.
 */
export function enumerateWells(
  plateType: 96 | 384,
  direction: 'row' | 'column' = 'column',
  format: WellFormat = 'compact'
): string[] {
  const { rows, cols } = PLATE_CONFIGURATIONS[plateType];
  const out: string[] = [];
  if (direction === 'row') {
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) out.push(formatWellId(r, c, format));
  } else {
    for (let c = 0; c < cols; c++) for (let r = 0; r < rows; r++) out.push(formatWellId(r, c, format));
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Delimited-text parsing                                                      */
/* -------------------------------------------------------------------------- */

/** A single physical record from the delimited file. */
export interface RawRow {
  /** 1-based line number where the record began (for error messages). */
  line: number;
  /** Field values, quotes removed, unescaped. */
  cells: string[];
}

/** Result of tokenising a delimited file. */
export interface DelimitedTable {
  /** The delimiter that was used. */
  delimiter: string;
  /** Header cell text, trimmed. */
  header: string[];
  /** 1-based line number of the header record. */
  headerLine: number;
  /** Data records, blank records removed. */
  rows: RawRow[];
  /** Non-fatal observations made while tokenising. */
  issues: ImportIssue[];
}

/**
 * Guess the delimiter of a delimited-text file by counting candidate separators
 * outside of quoted regions on the first non-blank line.
 *
 * @param text Full file text.
 * @returns `,`, `\t`, or `;`.
 */
export function detectDelimiter(text: string): string {
  const stripped = stripBom(text);
  const firstLine = stripped.split(/\r?\n/).find((l) => l.trim().length > 0) ?? '';
  const candidates = [',', '\t', ';'];
  let best = ',';
  let bestCount = -1;
  for (const d of candidates) {
    let count = 0;
    let inQuotes = false;
    for (let i = 0; i < firstLine.length; i++) {
      const ch = firstLine[i];
      if (ch === '"') inQuotes = !inQuotes;
      else if (ch === d && !inQuotes) count++;
    }
    if (count > bestCount) {
      bestCount = count;
      best = d;
    }
  }
  return bestCount > 0 ? best : ',';
}

/** Remove a UTF-8 byte-order mark if present. */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Tokenise delimited text into records using RFC 4180 quoting rules.
 *
 * Handles: BOM, LF / CRLF / CR line endings, quoted fields containing the
 * delimiter or newlines, doubled quotes as an escaped quote, and blank lines.
 *
 * @param text Full file text.
 * @param delimiter Delimiter to split on; auto-detected when omitted.
 * @returns Header, data rows, and any structural warnings.
 */
export function parseDelimitedText(text: string, delimiter?: string): DelimitedTable {
  const issues: ImportIssue[] = [];
  const src = stripBom(text ?? '');
  const delim = delimiter ?? detectDelimiter(src);

  const records: RawRow[] = [];
  let cells: string[] = [];
  let field = '';
  let inQuotes = false;
  let line = 1;
  let recordLine = 1;
  let sawField = false;

  const endField = () => {
    cells.push(field);
    field = '';
    sawField = false;
  };
  const endRecord = () => {
    endField();
    records.push({ line: recordLine, cells });
    cells = [];
    recordLine = line;
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === '\n') line++;
        field += ch;
      }
      continue;
    }
    if (ch === '"' && !sawField && field.trim() === '') {
      inQuotes = true;
      sawField = true;
      field = '';
      continue;
    }
    if (ch === delim) {
      endField();
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      line++;
      endRecord();
      recordLine = line;
      continue;
    }
    if (!/\s/.test(ch)) sawField = true;
    field += ch;
  }
  if (field.length > 0 || cells.length > 0) endRecord();

  if (inQuotes) {
    issues.push({
      level: 'warning',
      code: 'unterminated-quote',
      message: 'File ended inside a quoted field. The last row may be truncated — check the source file.',
    });
  }

  const nonBlank = records.filter((r) => r.cells.some((c) => c.trim().length > 0));
  if (nonBlank.length === 0) {
    return { delimiter: delim, header: [], headerLine: 0, rows: [], issues };
  }

  const headerRecord = nonBlank[0];
  const header = headerRecord.cells.map((c) => c.trim());
  // Drop trailing all-empty header columns (common with spreadsheet exports).
  while (header.length > 0 && header[header.length - 1] === '') header.pop();

  const rows = nonBlank.slice(1);
  const blankCount = records.length - nonBlank.length;
  if (blankCount > 0) {
    issues.push({
      level: 'info',
      code: 'blank-rows-skipped',
      message: `${blankCount} blank line${blankCount === 1 ? '' : 's'} skipped.`,
    });
  }

  for (const row of rows) {
    if (row.cells.length > header.length) {
      const extra = row.cells.slice(header.length).filter((c) => c.trim() !== '');
      if (extra.length > 0) {
        issues.push({
          level: 'warning',
          code: 'extra-columns',
          line: row.line,
          message: `Row ${row.line} has ${row.cells.length} fields but the header has ${header.length}. Extra fields are ignored.`,
        });
      }
    }
  }

  return { delimiter: delim, header, headerLine: headerRecord.line, rows, issues };
}

/* -------------------------------------------------------------------------- */
/* Column mapping                                                              */
/* -------------------------------------------------------------------------- */

/** Canonical compound-list fields the importer knows how to consume. */
export type CompoundField =
  | 'compoundId'
  | 'compoundName'
  | 'sourcePlateBarcode'
  | 'sourceWell'
  | 'sourceConcentration'
  | 'sourceConcentrationUnits'
  | 'stockVolume'
  | 'stockVolumeUnits'
  | 'sourcePlateType'
  | 'molecularWeight'
  | 'notes';

/** Metadata describing one canonical field and the header aliases it matches. */
export interface CompoundFieldDef {
  key: CompoundField;
  label: string;
  required: boolean;
  /** Lower-cased, punctuation-stripped header aliases. */
  aliases: string[];
  hint?: string;
}

/** Reduce a header cell to a comparable key: lower-case, alphanumerics only. */
function headerKey(h: string): string {
  return String(h ?? '')
    .toLowerCase()
    .replace(/[µμ]/g, 'u')
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Canonical field definitions, in the order the mapping UI should present them.
 * Aliases are matched case-insensitively after punctuation/space removal, so
 * `Source Plate Barcode`, `source_plate_barcode`, and `SourcePlateBarcode` all
 * resolve to the same field.
 */
export const COMPOUND_FIELD_DEFS: readonly CompoundFieldDef[] = [
  {
    key: 'compoundId',
    label: 'Compound ID',
    required: true,
    aliases: [
      'compoundid', 'compound', 'compoundname', 'cmpdid', 'cmpd', 'id', 'sampleid', 'samplename',
      'moleculeid', 'molecule', 'batchid', 'batch', 'registrationnumber', 'regno', 'catalognumber',
      'catalogid', 'chemicalname', 'name', 'analyte', 'substanceid',
    ],
    hint: 'Unique identifier written to the Sample ID column of the pick list.',
  },
  {
    key: 'compoundName',
    label: 'Compound name (optional)',
    required: false,
    aliases: ['compoundname', 'name', 'chemicalname', 'commonname', 'description', 'samplename', 'label'],
  },
  {
    key: 'sourcePlateBarcode',
    label: 'Source plate barcode',
    required: true,
    aliases: [
      'sourceplatebarcode', 'sourcebarcode', 'srcplatebarcode', 'sourceplate', 'sourceplateid',
      'platebarcode', 'barcode', 'plateid', 'plate', 'srcplate', 'containerbarcode', 'container',
      'sourceplatename', 'labwarebarcode',
    ],
  },
  {
    key: 'sourceWell',
    label: 'Source well',
    required: true,
    aliases: [
      'sourcewell', 'srcwell', 'sourcewellid', 'sourcewellposition', 'wellposition', 'wellid',
      'well', 'position', 'sourceposition', 'srcposition', 'sourcelocation', 'location', 'wellname',
    ],
    hint: 'Accepts A1 or A01; normalized on import.',
  },
  {
    key: 'sourceConcentration',
    label: 'Source concentration',
    required: true,
    aliases: [
      'sourceconcentration', 'sourceconc', 'srcconc', 'stockconcentration', 'stockconc',
      'concentration', 'conc', 'concentrationmm', 'concmm', 'concentrationum', 'concum',
      'sourceconcentrationmm', 'molarity', 'stockmm', 'stockum',
    ],
    hint: 'If the unit is embedded (e.g. "10 mM") it is detected automatically.',
  },
  {
    key: 'sourceConcentrationUnits',
    label: 'Source concentration units',
    required: false,
    aliases: [
      'sourceconcentrationunits', 'sourceconcunits', 'concentrationunits', 'concunits', 'units',
      'unit', 'concentrationunit', 'stockunits', 'molarityunits', 'uom',
    ],
    hint: 'Omit if the units are embedded in the concentration column.',
  },
  {
    key: 'stockVolume',
    label: 'Stock / available volume',
    required: false,
    aliases: [
      'stockvolume', 'sourcevolume', 'volume', 'vol', 'availablevolume', 'currentvolume',
      'wellvolume', 'volumeul', 'volul', 'volumenl', 'residualvolume', 'surveyvolume',
      'sourcevolumeul', 'fluidvolume',
    ],
    hint: 'Used to flag wells where the required draw exceeds what is in the well.',
  },
  {
    key: 'stockVolumeUnits',
    label: 'Stock volume units',
    required: false,
    aliases: ['stockvolumeunits', 'volumeunits', 'volunits', 'volumeunit', 'sourcevolumeunits'],
  },
  {
    key: 'sourcePlateType',
    label: 'Source plate / fluid type',
    required: false,
    aliases: [
      'sourceplatetype', 'platetype', 'labwaretype', 'fluidtype', 'sourcefluidtype', 'labware',
      'plateformat', 'sourceplateformat', 'echoplatetype',
    ],
    hint: 'e.g. 384PP_AQ_BP or 384LDV_DMSO. Falls back to the run default.',
  },
  {
    key: 'molecularWeight',
    label: 'Molecular weight (optional)',
    required: false,
    aliases: ['molecularweight', 'mw', 'mwt', 'molweight', 'formulaweight', 'fw', 'mwgmol'],
  },
  {
    key: 'notes',
    label: 'Notes (optional)',
    required: false,
    aliases: ['notes', 'note', 'comment', 'comments', 'remarks', 'annotation'],
  },
];

/** Mapping from canonical field → zero-based column index in the file. */
export type ColumnMapping = Partial<Record<CompoundField, number>>;

/**
 * Suggest a column mapping by matching header cells against known aliases.
 * Exact alias matches win; a substring match is used as a fallback. A column is
 * never assigned to two fields (except that `compoundName` may reuse nothing —
 * each column is claimed once, in field-definition order).
 *
 * @param header Header cells from `parseDelimitedText`.
 * @returns Best-guess mapping; fields with no confident match are omitted.
 */
export function suggestColumnMapping(header: string[]): ColumnMapping {
  const keys = header.map(headerKey);
  const taken = new Set<number>();
  const mapping: ColumnMapping = {};

  // Pass 1: exact alias hits.
  for (const def of COMPOUND_FIELD_DEFS) {
    for (let i = 0; i < keys.length; i++) {
      if (taken.has(i) || !keys[i]) continue;
      if (def.aliases.includes(keys[i])) {
        mapping[def.key] = i;
        taken.add(i);
        break;
      }
    }
  }
  // Pass 2: substring hits for still-unmapped fields.
  for (const def of COMPOUND_FIELD_DEFS) {
    if (mapping[def.key] !== undefined) continue;
    for (let i = 0; i < keys.length; i++) {
      if (taken.has(i) || !keys[i]) continue;
      if (def.aliases.some((a) => a.length >= 4 && (keys[i].includes(a) || a.includes(keys[i])))) {
        mapping[def.key] = i;
        taken.add(i);
        break;
      }
    }
  }
  return mapping;
}

/** Canonical fields that must be mapped before an import can proceed. */
export const REQUIRED_COMPOUND_FIELDS: readonly CompoundField[] = COMPOUND_FIELD_DEFS.filter(
  (d) => d.required
).map((d) => d.key);

/**
 * List required fields that are still unmapped.
 *
 * @param mapping Current mapping.
 * @returns Field defs the user still has to assign.
 */
export function missingRequiredFields(mapping: ColumnMapping): CompoundFieldDef[] {
  return COMPOUND_FIELD_DEFS.filter((d) => d.required && mapping[d.key] === undefined);
}

/* -------------------------------------------------------------------------- */
/* Compound entries + issues                                                   */
/* -------------------------------------------------------------------------- */

/** Severity of an import observation. */
export type IssueLevel = 'error' | 'warning' | 'info';

/** A structured, user-facing observation produced while importing. */
export interface ImportIssue {
  level: IssueLevel;
  /** Stable machine-readable code, useful for filtering/testing. */
  code: string;
  /** Human-readable text shown in the UI. */
  message: string;
  /** 1-based source line, when the issue is row-scoped. */
  line?: number;
  /** Header text of the offending column, when known. */
  column?: string;
  /** Compound ID of the offending row, when known. */
  compoundId?: string;
}

/** One parsed, validated compound stock well. */
export interface CompoundEntry {
  /** Stable synthetic key: `${sourcePlateBarcode}:${sourceWell}:${index}`. */
  key: string;
  /** Compound identifier (required). */
  compoundId: string;
  /** Optional human-friendly name. */
  compoundName?: string;
  /** Source plate barcode as written in the file (trimmed). */
  sourcePlateBarcode: string;
  /** Source well normalized to `compact` form (`A1`). */
  sourceWell: string;
  /** Source well exactly as it appeared in the file. */
  sourceWellRaw: string;
  /** Numeric source concentration in `sourceConcentrationUnits`. */
  sourceConcentration: number;
  sourceConcentrationUnits: ConcentrationUnit;
  /** Available stock volume in `stockVolumeUnits`, when supplied. */
  stockVolume?: number;
  stockVolumeUnits?: VolumeUnit;
  /** Echo source plate / fluid type override for this well, when supplied. */
  sourcePlateType?: string;
  /** Molecular weight in g/mol, when supplied. */
  molecularWeight?: number;
  notes?: string;
  /** 1-based line number this entry came from. */
  sourceLine: number;
  /** True when another entry already claimed this plate+well. */
  duplicateWell?: boolean;
  /** True when another entry already used this compound ID. */
  duplicateCompoundId?: boolean;
}

/** Everything the UI needs after an import attempt. */
export interface CompoundImportResult {
  compounds: CompoundEntry[];
  issues: ImportIssue[];
  /** Rows that could not be turned into a `CompoundEntry`, with reasons. */
  rejectedRows: { line: number; cells: string[]; reason: string }[];
  stats: {
    totalDataRows: number;
    imported: number;
    rejected: number;
    duplicateWells: number;
    duplicateCompoundIds: number;
    distinctSourcePlates: number;
  };
}

/** Options controlling how rows are coerced into `CompoundEntry` values. */
export interface BuildCompoundListOptions {
  /** Unit assumed when a row has a concentration but no unit anywhere. */
  defaultConcentrationUnits?: ConcentrationUnit;
  /** Unit assumed when a row has a stock volume but no unit anywhere. */
  defaultVolumeUnits?: VolumeUnit;
  /** Default Echo source plate / fluid type when the file does not supply one. */
  defaultSourcePlateType?: string;
  /** Plate geometry used to range-check source wells. Defaults to 384. */
  sourcePlateType?: 96 | 384;
  /** When true (default) duplicate plate+well rows are kept but flagged. */
  keepDuplicates?: boolean;
}

/**
 * Turn tokenised rows plus a column mapping into validated `CompoundEntry`
 * records. Rows that cannot be salvaged are collected in `rejectedRows` with a
 * reason instead of being silently dropped.
 *
 * @param table Output of `parseDelimitedText`.
 * @param mapping Field → column index mapping (see `suggestColumnMapping`).
 * @param options Coercion defaults.
 */
export function buildCompoundList(
  table: DelimitedTable,
  mapping: ColumnMapping,
  options: BuildCompoundListOptions = {}
): CompoundImportResult {
  const {
    defaultConcentrationUnits = 'mM',
    defaultVolumeUnits = 'µL',
    defaultSourcePlateType,
    sourcePlateType = 384,
    keepDuplicates = true,
  } = options;

  const issues: ImportIssue[] = [...table.issues];
  const compounds: CompoundEntry[] = [];
  const rejectedRows: CompoundImportResult['rejectedRows'] = [];

  const missing = missingRequiredFields(mapping);
  if (missing.length > 0) {
    issues.push({
      level: 'error',
      code: 'missing-required-columns',
      message: `Map these required columns before importing: ${missing.map((m) => m.label).join(', ')}.`,
    });
    return {
      compounds,
      issues,
      rejectedRows,
      stats: {
        totalDataRows: table.rows.length,
        imported: 0,
        rejected: table.rows.length,
        duplicateWells: 0,
        duplicateCompoundIds: 0,
        distinctSourcePlates: 0,
      },
    };
  }

  const col = (row: RawRow, field: CompoundField): string => {
    const idx = mapping[field];
    if (idx === undefined) return '';
    return (row.cells[idx] ?? '').trim();
  };
  const headerOf = (field: CompoundField): string | undefined => {
    const idx = mapping[field];
    return idx === undefined ? undefined : table.header[idx];
  };

  const seenWells = new Map<string, number>();
  const seenCompoundIds = new Map<string, number>();
  let duplicateWells = 0;
  let duplicateCompoundIds = 0;

  table.rows.forEach((row, index) => {
    const compoundId = col(row, 'compoundId');
    const barcode = col(row, 'sourcePlateBarcode');
    const wellRaw = col(row, 'sourceWell');
    const concRaw = col(row, 'sourceConcentration');

    if (!compoundId && !barcode && !wellRaw && !concRaw) {
      // Fully blank data row — already excluded upstream, but be defensive.
      return;
    }
    if (!compoundId) {
      rejectedRows.push({ line: row.line, cells: row.cells, reason: 'Missing compound ID' });
      issues.push({
        level: 'error',
        code: 'missing-compound-id',
        line: row.line,
        column: headerOf('compoundId'),
        message: `Row ${row.line}: compound ID is blank — row not imported.`,
      });
      return;
    }
    if (!barcode) {
      rejectedRows.push({ line: row.line, cells: row.cells, reason: 'Missing source plate barcode' });
      issues.push({
        level: 'error',
        code: 'missing-source-barcode',
        line: row.line,
        compoundId,
        column: headerOf('sourcePlateBarcode'),
        message: `Row ${row.line} (${compoundId}): source plate barcode is blank — row not imported.`,
      });
      return;
    }

    const well = normalizeWellId(wellRaw, 'compact');
    if (!well) {
      rejectedRows.push({ line: row.line, cells: row.cells, reason: `Unparseable source well "${wellRaw}"` });
      issues.push({
        level: 'error',
        code: 'bad-source-well',
        line: row.line,
        compoundId,
        column: headerOf('sourceWell'),
        message: `Row ${row.line} (${compoundId}): "${wellRaw}" is not a well label like A1 or A01 — row not imported.`,
      });
      return;
    }
    if (!isWellWithinPlate(well, sourcePlateType)) {
      issues.push({
        level: 'warning',
        code: 'source-well-out-of-range',
        line: row.line,
        compoundId,
        column: headerOf('sourceWell'),
        message: `Row ${row.line} (${compoundId}): well ${well} is outside a ${sourcePlateType}-well plate. Imported anyway — confirm the source plate format.`,
      });
    }

    // Concentration: value may carry its own unit, or come from a units column.
    const { value: concValue, unit: embeddedUnit } = splitValueAndUnit(concRaw);
    if (concValue === null) {
      rejectedRows.push({ line: row.line, cells: row.cells, reason: `Unparseable concentration "${concRaw}"` });
      issues.push({
        level: 'error',
        code: 'bad-concentration',
        line: row.line,
        compoundId,
        column: headerOf('sourceConcentration'),
        message: `Row ${row.line} (${compoundId}): concentration "${concRaw}" is not a number — row not imported.`,
      });
      return;
    }
    if (concValue <= 0) {
      rejectedRows.push({ line: row.line, cells: row.cells, reason: `Non-positive concentration ${concValue}` });
      issues.push({
        level: 'error',
        code: 'non-positive-concentration',
        line: row.line,
        compoundId,
        message: `Row ${row.line} (${compoundId}): concentration must be greater than zero (got ${concValue}) — row not imported.`,
      });
      return;
    }

    const unitsColumnRaw = col(row, 'sourceConcentrationUnits');
    let concUnits =
      parseConcentrationUnit(unitsColumnRaw) ??
      parseConcentrationUnit(embeddedUnit) ??
      parseConcentrationUnit(inferUnitFromHeader(headerOf('sourceConcentration')));
    if (!concUnits) {
      concUnits = defaultConcentrationUnits;
      issues.push({
        level: 'warning',
        code: 'assumed-concentration-units',
        line: row.line,
        compoundId,
        message: `Row ${row.line} (${compoundId}): no concentration units found — assuming ${defaultConcentrationUnits}.`,
      });
    } else if (unitsColumnRaw && !parseConcentrationUnit(unitsColumnRaw)) {
      issues.push({
        level: 'warning',
        code: 'unrecognized-concentration-units',
        line: row.line,
        compoundId,
        column: headerOf('sourceConcentrationUnits'),
        message: `Row ${row.line} (${compoundId}): units "${unitsColumnRaw}" not recognised — using ${concUnits}.`,
      });
    }

    // Stock volume (optional).
    let stockVolume: number | undefined;
    let stockVolumeUnits: VolumeUnit | undefined;
    const volRaw = col(row, 'stockVolume');
    if (volRaw) {
      const { value: volValue, unit: volEmbedded } = splitValueAndUnit(volRaw);
      if (volValue === null) {
        issues.push({
          level: 'warning',
          code: 'bad-stock-volume',
          line: row.line,
          compoundId,
          column: headerOf('stockVolume'),
          message: `Row ${row.line} (${compoundId}): stock volume "${volRaw}" is not a number — volume checks disabled for this well.`,
        });
      } else {
        stockVolume = volValue;
        stockVolumeUnits =
          parseVolumeUnit(col(row, 'stockVolumeUnits')) ??
          parseVolumeUnit(volEmbedded) ??
          parseVolumeUnit(inferUnitFromHeader(headerOf('stockVolume'))) ??
          undefined;
        if (!stockVolumeUnits) {
          stockVolumeUnits = defaultVolumeUnits;
          issues.push({
            level: 'warning',
            code: 'assumed-volume-units',
            line: row.line,
            compoundId,
            message: `Row ${row.line} (${compoundId}): no stock volume units found — assuming ${defaultVolumeUnits}.`,
          });
        }
        if (stockVolume < 0) {
          issues.push({
            level: 'warning',
            code: 'negative-stock-volume',
            line: row.line,
            compoundId,
            message: `Row ${row.line} (${compoundId}): negative stock volume ${stockVolume} ${stockVolumeUnits}.`,
          });
        }
      }
    }

    // Molecular weight (optional).
    let molecularWeight: number | undefined;
    const mwRaw = col(row, 'molecularWeight');
    if (mwRaw) {
      const mw = Number(mwRaw);
      if (Number.isFinite(mw) && mw > 0) {
        molecularWeight = mw;
      } else {
        issues.push({
          level: 'warning',
          code: 'bad-molecular-weight',
          line: row.line,
          compoundId,
          column: headerOf('molecularWeight'),
          message: `Row ${row.line} (${compoundId}): molecular weight "${mwRaw}" ignored (not a positive number).`,
        });
      }
    }

    const entry: CompoundEntry = {
      key: `${barcode}:${well}:${index}`,
      compoundId,
      compoundName: col(row, 'compoundName') || undefined,
      sourcePlateBarcode: barcode,
      sourceWell: well,
      sourceWellRaw: wellRaw,
      sourceConcentration: concValue,
      sourceConcentrationUnits: concUnits,
      stockVolume,
      stockVolumeUnits,
      sourcePlateType: col(row, 'sourcePlateType') || defaultSourcePlateType,
      molecularWeight,
      notes: col(row, 'notes') || undefined,
      sourceLine: row.line,
    };

    const wellKey = `${barcode.toUpperCase()}|${well}`;
    const priorWellLine = seenWells.get(wellKey);
    if (priorWellLine !== undefined) {
      entry.duplicateWell = true;
      duplicateWells++;
      issues.push({
        level: 'warning',
        code: 'duplicate-source-well',
        line: row.line,
        compoundId,
        message: `Row ${row.line}: source well ${barcode} ${well} already used on line ${priorWellLine}. Both rows will draw from the same physical well.`,
      });
      if (!keepDuplicates) {
        rejectedRows.push({ line: row.line, cells: row.cells, reason: 'Duplicate source plate + well' });
        return;
      }
    } else {
      seenWells.set(wellKey, row.line);
    }

    const idKey = compoundId.toUpperCase();
    const priorIdLine = seenCompoundIds.get(idKey);
    if (priorIdLine !== undefined) {
      entry.duplicateCompoundId = true;
      duplicateCompoundIds++;
      issues.push({
        level: 'warning',
        code: 'duplicate-compound-id',
        line: row.line,
        compoundId,
        message: `Row ${row.line}: compound "${compoundId}" also appears on line ${priorIdLine} (replicate stock well?).`,
      });
    } else {
      seenCompoundIds.set(idKey, row.line);
    }

    compounds.push(entry);
  });

  const distinctSourcePlates = new Set(compounds.map((c) => c.sourcePlateBarcode.toUpperCase())).size;

  return {
    compounds,
    issues,
    rejectedRows,
    stats: {
      totalDataRows: table.rows.length,
      imported: compounds.length,
      rejected: rejectedRows.length,
      duplicateWells,
      duplicateCompoundIds,
      distinctSourcePlates,
    },
  };
}

/**
 * Pull a unit out of a header like `Concentration (mM)` or `Volume_uL`.
 *
 * @param header Header text.
 * @returns The unit text found inside parentheses/underscore suffix, or null.
 */
function inferUnitFromHeader(header: string | undefined): string | null {
  if (!header) return null;
  const paren = header.match(/\(([^)]+)\)/);
  if (paren) return paren[1];
  const suffix = header.match(/[_\s]([a-zA-Zµμ]+)$/);
  if (suffix) return suffix[1];
  return null;
}

/**
 * One-call convenience wrapper: tokenise text, auto-suggest a mapping, and
 * build the compound list. The UI uses the individual steps so the user can
 * confirm the mapping; this helper is for scripts and self-checks.
 *
 * @param text Raw file contents.
 * @param options Coercion defaults, plus an optional delimiter override.
 */
export function parseCompoundFile(
  text: string,
  options: BuildCompoundListOptions & { delimiter?: string; mapping?: ColumnMapping } = {}
): CompoundImportResult & { table: DelimitedTable; mapping: ColumnMapping } {
  const table = parseDelimitedText(text, options.delimiter);
  const mapping = options.mapping ?? suggestColumnMapping(table.header);
  const result = buildCompoundList(table, mapping, options);
  return { ...result, table, mapping };
}

/* -------------------------------------------------------------------------- */
/* Self-checks (no test runner is configured in this project)                   */
/* -------------------------------------------------------------------------- */

/** Result of a single self-check assertion. */
export interface SelfCheckResult {
  name: string;
  passed: boolean;
  detail?: string;
}

function check(name: string, condition: boolean, detail?: string): SelfCheckResult {
  return { name, passed: condition, detail: condition ? undefined : detail };
}

/**
 * Run built-in validation of the parser. Call from a browser console or a
 * scratch script: `runCompoundImportSelfChecks().filter(r => !r.passed)`.
 *
 * @returns One result per assertion.
 */
export function runCompoundImportSelfChecks(): SelfCheckResult[] {
  const out: SelfCheckResult[] = [];

  // Quoted fields with embedded commas + CRLF + BOM.
  const csv =
    '﻿Compound ID,Source Plate Barcode,Source Well,"Conc, mM",Volume (uL)\r\n' +
    'CMP-1,SRC001,A1,10,50\r\n' +
    '\r\n' +
    '"CMP,2",SRC001,B02,"5",40\r\n' +
    'CMP-3,SRC001,C1,10 mM,"1,000"\r\n';
  const table = parseDelimitedText(csv);
  out.push(check('detects comma delimiter', table.delimiter === ',', `got ${JSON.stringify(table.delimiter)}`));
  out.push(check('strips BOM from first header', table.header[0] === 'Compound ID', `got ${table.header[0]}`));
  out.push(check('skips blank lines', table.rows.length === 3, `got ${table.rows.length} rows`));
  out.push(check('quoted comma preserved', table.rows[1].cells[0] === 'CMP,2', `got ${table.rows[1].cells[0]}`));

  const mapping = suggestColumnMapping(table.header);
  out.push(check('maps compound ID', mapping.compoundId === 0, JSON.stringify(mapping)));
  out.push(check('maps source barcode', mapping.sourcePlateBarcode === 1, JSON.stringify(mapping)));
  out.push(check('maps source well', mapping.sourceWell === 2, JSON.stringify(mapping)));
  out.push(check('maps concentration', mapping.sourceConcentration === 3, JSON.stringify(mapping)));
  out.push(check('maps stock volume', mapping.stockVolume === 4, JSON.stringify(mapping)));

  const built = buildCompoundList(table, mapping, { defaultConcentrationUnits: 'mM' });
  out.push(check('imports 3 compounds', built.compounds.length === 3, `got ${built.compounds.length}`));
  out.push(check('normalizes B02 → B2', built.compounds[1]?.sourceWell === 'B2', built.compounds[1]?.sourceWell));
  out.push(
    check(
      'reads units from header "Conc, mM"',
      built.compounds[0]?.sourceConcentrationUnits === 'mM',
      built.compounds[0]?.sourceConcentrationUnits
    )
  );
  out.push(
    check(
      'reads units from header "Volume (uL)"',
      built.compounds[0]?.stockVolumeUnits === 'µL',
      String(built.compounds[0]?.stockVolumeUnits)
    )
  );
  out.push(check('parses "1,000" as 1000', built.compounds[2]?.stockVolume === 1000, String(built.compounds[2]?.stockVolume)));

  // Duplicate + error rows.
  const dup = parseCompoundFile(
    'Compound,Barcode,Well,Conc (mM)\nA,P1,A1,10\nA,P1,A1,10\nB,P1,ZZZ,10\nC,P1,A2,notanumber\n,P1,A3,10\n'
  );
  out.push(check('flags duplicate well', dup.stats.duplicateWells === 1, JSON.stringify(dup.stats)));
  out.push(check('flags duplicate compound id', dup.stats.duplicateCompoundIds === 1, JSON.stringify(dup.stats)));
  out.push(check('rejects 3 bad rows', dup.stats.rejected === 3, JSON.stringify(dup.stats)));
  out.push(check('rejected rows carry reasons', dup.rejectedRows.every((r) => !!r.reason)));

  // TSV.
  const tsv = 'Compound ID\tSource Plate\tSource Well\tStock Conc\tUnits\nX\tPLT\tA1\t10\tmM\n';
  const tsvResult = parseCompoundFile(tsv);
  out.push(check('detects tab delimiter', tsvResult.table.delimiter === '\t', JSON.stringify(tsvResult.table.delimiter)));
  out.push(check('TSV imports one compound', tsvResult.compounds.length === 1, `got ${tsvResult.compounds.length}`));
  out.push(
    check('TSV units column honoured', tsvResult.compounds[0]?.sourceConcentrationUnits === 'mM', String(tsvResult.compounds[0]?.sourceConcentrationUnits))
  );

  // Embedded newline in a quoted field.
  const multiline = 'Compound ID,Barcode,Well,Conc,Notes\nX,P,A1,10 mM,"line one\nline two"\n';
  const ml = parseCompoundFile(multiline);
  out.push(check('quoted newline kept in one row', ml.compounds.length === 1, `got ${ml.compounds.length}`));
  out.push(check('notes retain newline', (ml.compounds[0]?.notes ?? '').includes('\n'), ml.compounds[0]?.notes));

  // Unit normalization.
  out.push(check('parses µM variants', parseConcentrationUnit('uM') === 'µM' && parseConcentrationUnit('μM') === 'µM'));
  out.push(check('parses volume variants', parseVolumeUnit('uL') === 'µL' && parseVolumeUnit('microliters') === 'µL'));
  out.push(check('well padding', formatWellId(0, 0, 'padded') === 'A01' && formatWellId(15, 23, 'padded') === 'P24'));

  return out;
}
