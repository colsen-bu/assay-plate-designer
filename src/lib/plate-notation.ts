/**
 * Plate Notation (PN) — a compact, human-readable plate encoding for share URLs
 * and QR codes, in the spirit of FEN for chess positions.
 *
 * Version 2 (qPCR):
 *   PN:v2/<format>/<targets>/<wells>
 *   targets: name-reporter-quencher-ref, separated by `*` (ref is 1 or empty)
 *   wells:   wellId:sample-target+target-task-quantity-replicate, separated by `*`
 *            task is empty (sample), n (NTC), r (no-RT) or s (standard)
 *   Trailing empty fields are dropped.
 *   Example: PN:v2/96/GAPDH-VIC-NFQ~dMGB-1*IL6-FAM/A1:Ctrl 1-IL6+GAPDH---1*H12:-IL6+GAPDH-n
 *
 * Version 1 (pre-qPCR) links, `wellId:cellType-compound-conc-units-replicate`,
 * still decode; cell type and compound become sample and target.
 */

import type { PlateFormat, TargetMap, Well, WellTask } from './types';
import { compareWellIds, ensureTargetDefs, isEmptyWell, migrateWells } from './qpcr/model';

const PN_VERSION = 2;
const PN_PREFIX = 'PN:v';
const FIELD = '-';
const ITEM = '*';
const MULTI = '+';

const ESCAPES: Record<string, string> = { '~': '~~', '-': '~d', '*': '~a', '/': '~s', '+': '~p', ':': '~c' };
const UNESCAPES: Record<string, string> = Object.fromEntries(
  Object.entries(ESCAPES).map(([ch, code]) => [code[1], ch])
);

function escape(value: string): string {
  return value.replace(/[~\-*/+:]/g, (ch) => ESCAPES[ch]);
}

/** Split on an unescaped separator, unescaping each part. */
function split(text: string, sep: string): string[] {
  const parts: string[] = [];
  let cur = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '~' && i + 1 < text.length) {
      cur += UNESCAPES[text[i + 1]] ?? text[i + 1];
      i++;
    } else if (ch === sep) {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  return parts;
}

/** Undo {@link escape}. */
function unescape(text: string): string {
  return text.replace(/~(.)/g, (_m, code: string) => UNESCAPES[code] ?? code);
}

/** Split without unescaping, so nested separators survive for the next level. */
function splitRaw(text: string, sep: string): string[] {
  const parts: string[] = [];
  let cur = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '~' && i + 1 < text.length) {
      cur += ch + text[i + 1];
      i++;
    } else if (ch === sep) {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  return parts;
}

function joinFields(fields: string[]): string {
  const out = [...fields];
  while (out.length && out[out.length - 1] === '') out.pop();
  return out.join(FIELD);
}

const TASK_CODES: Record<WellTask, string> = { unknown: '', ntc: 'n', nrt: 'r', standard: 's' };
const CODE_TASKS: Record<string, WellTask> = { n: 'ntc', r: 'nrt', s: 'standard' };

export interface PlateNotationData {
  version: number;
  plateType: PlateFormat;
  wells: Record<string, Well>;
  targets: TargetMap;
}

/** Encode a plate. Only targets used on the plate are written. */
export function encodePlateNotation(plateType: PlateFormat, wells: Record<string, Well>, targets: TargetMap): string {
  const used = new Set<string>();
  const wellItems: string[] = [];
  for (const id of Object.keys(wells).sort(compareWellIds)) {
    const w = wells[id];
    if (isEmptyWell(w)) continue;
    (w.targets ?? []).forEach((t) => used.add(t));
    wellItems.push(
      `${id}:${joinFields([
        escape(w.sample ?? ''),
        (w.targets ?? []).map(escape).join(MULTI),
        TASK_CODES[w.task ?? 'unknown'],
        w.quantity !== undefined ? String(w.quantity) : '',
        w.replicate !== undefined ? String(w.replicate) : '',
      ])}`
    );
  }
  const targetItems = [...used]
    .filter((n) => targets[n])
    .map((n) => {
      const t = targets[n];
      return joinFields([escape(t.name), escape(t.reporter), escape(t.quencher), t.reference ? '1' : '']);
    });
  return `${PN_PREFIX}${PN_VERSION}/${plateType}/${targetItems.join(ITEM)}/${wellItems.join(ITEM)}`;
}

function decodeV2(targetPart: string, wellPart: string): { wells: Record<string, Well>; targets: TargetMap } {
  const targets: TargetMap = {};
  if (targetPart) {
    for (const item of splitRaw(targetPart, ITEM)) {
      const [name, reporter, quencher, ref] = split(item, FIELD);
      if (!name) continue;
      targets[name] = { name, reporter: reporter || 'SYBR', quencher: quencher || 'None', reference: ref === '1' };
    }
  }
  const wells: Record<string, Well> = {};
  if (wellPart) {
    for (const item of splitRaw(wellPart, ITEM)) {
      const colon = item.indexOf(':');
      if (colon < 1) continue;
      const id = item.slice(0, colon);
      const [sampleRaw = '', targetsRaw = '', task = '', quantity = '', replicate = ''] = splitRaw(item.slice(colon + 1), FIELD);
      const well: Well = {};
      const sample = unescape(sampleRaw);
      if (sample) well.sample = sample;
      const names = targetsRaw ? splitRaw(targetsRaw, MULTI).map(unescape).filter(Boolean) : [];
      if (names.length) well.targets = names;
      if (CODE_TASKS[task]) well.task = CODE_TASKS[task];
      if (quantity && Number.isFinite(Number(quantity))) well.quantity = Number(quantity);
      if (replicate && Number.isInteger(Number(replicate))) well.replicate = Number(replicate);
      if (!isEmptyWell(well)) wells[id] = well;
    }
  }
  return { wells, targets };
}

function decodeV1(wellPart: string): Record<string, Well> {
  const raw: Record<string, Record<string, unknown>> = {};
  if (!wellPart) return {};
  for (const item of splitRaw(wellPart, ITEM)) {
    const colon = item.indexOf(':');
    if (colon < 1) continue;
    const [cellType, compound, , , replicate] = split(item.slice(colon + 1), FIELD);
    raw[item.slice(0, colon)] = {
      cellType,
      compound,
      ...(replicate ? { replicate: parseInt(replicate, 10) } : {}),
    };
  }
  return migrateWells(raw);
}

/** Decode a notation string, or `null` when it is not a supported plate. */
export function decodePlateNotation(notation: string): PlateNotationData | null {
  if (!notation.startsWith(PN_PREFIX)) return null;
  try {
    const parts = splitRaw(notation.slice(PN_PREFIX.length), '/');
    const version = parseInt(parts[0], 10);
    const plateType = parseInt(parts[1], 10);
    if (!Number.isInteger(version) || version < 1 || version > PN_VERSION) return null;
    if (plateType !== 96 && plateType !== 384) return null;

    if (version === 1) {
      const wells = decodeV1(parts[2] ?? '');
      return { version, plateType, wells, targets: ensureTargetDefs(wells, {}) };
    }
    const { wells, targets } = decodeV2(parts[2] ?? '', parts[3] ?? '');
    return { version, plateType, wells, targets: ensureTargetDefs(wells, targets) };
  } catch (error) {
    console.error('Failed to decode plate notation:', error);
    return null;
  }
}

/** Create a shareable URL with the plate in the hash. */
export function createShareUrl(
  plateType: PlateFormat,
  wells: Record<string, Well>,
  targets: TargetMap,
  baseUrl?: string
): string {
  const notation = encodePlateNotation(plateType, wells, targets);
  const base = baseUrl || (typeof window !== 'undefined' ? window.location.origin + window.location.pathname : '');
  return `${base}#pn=${encodeURIComponent(notation)}`;
}

/** Parse plate notation from a URL hash. */
export function parseShareUrl(url?: string): PlateNotationData | null {
  const hash = url || (typeof window !== 'undefined' ? window.location.hash : '');
  if (!hash || !hash.includes('pn=')) return null;
  try {
    const param = hash.split('pn=')[1];
    if (!param) return null;
    return decodePlateNotation(decodeURIComponent(param.split('&')[0]));
  } catch (error) {
    console.error('Failed to parse share URL:', error);
    return null;
  }
}

/** Size statistics, used to warn when a QR code would be unreadably dense. */
export function getNotationStats(notation: string): {
  charCount: number;
  wellCount: number;
  estimatedQrVersion: number;
} {
  const charCount = notation.length;
  const parts = splitRaw(notation.slice(PN_PREFIX.length), '/');
  const wellData = (parts[0] === '1' ? parts[2] : parts[3]) || '';
  const wellCount = wellData ? splitRaw(wellData, ITEM).length : 0;

  let estimatedQrVersion: number;
  if (charCount <= 25) estimatedQrVersion = 1;
  else if (charCount <= 47) estimatedQrVersion = 2;
  else if (charCount <= 77) estimatedQrVersion = 3;
  else if (charCount <= 114) estimatedQrVersion = 4;
  else if (charCount <= 154) estimatedQrVersion = 5;
  else if (charCount <= 195) estimatedQrVersion = 6;
  else if (charCount <= 367) estimatedQrVersion = 8;
  else if (charCount <= 652) estimatedQrVersion = 11;
  else if (charCount <= 1273) estimatedQrVersion = 17;
  else estimatedQrVersion = 25;

  return { charCount, wellCount, estimatedQrVersion };
}
