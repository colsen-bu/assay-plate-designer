/**
 * Tolerant readers for hand- or LLM-written JSON documents.
 *
 * Forgiving about form (numeric strings, `A01` vs `A1`, comma-separated lists)
 * and strict about meaning: every problem is recorded on the {@link Reader}
 * with the dotted path of the offending value, instead of being dropped.
 */

import { isWellWithinPlate, normalizeWellId } from './wells';

/** Severity of a document observation. */
export type DocIssueLevel = 'error' | 'warning' | 'info';

/** A structured, user-facing problem found while reading a document. */
export interface DocIssue {
  level: DocIssueLevel;
  /** Dotted path of the offending value, e.g. `samples[2]`. */
  path: string;
  message: string;
}

/** Accumulates issues while walking the document. */
export class Reader {
  readonly issues: DocIssue[] = [];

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

export type Bag = Record<string, unknown>;

/** True for a plain object (not null, not an array). */
export function isBag(value: unknown): value is Bag {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Read a nested section, reporting a wrong type. Missing sections give `{}`. */
export function section(r: Reader, parent: Bag, key: string, path: string): Bag {
  const raw = parent[key];
  if (raw === undefined || raw === null) return {};
  if (!isBag(raw)) {
    r.error(path, `Expected an object, got ${describe(raw)}. Section ignored.`);
    return {};
  }
  return raw;
}

/** Short human description of a value's type, for error messages. */
export function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  return `a ${typeof value}`;
}

/**
 * Flag keys the schema does not define, so a typo surfaces instead of turning
 * into a silently-missing setting. Keys starting with `_` are documentation.
 */
export function checkKeys(r: Reader, obj: Bag, known: readonly string[], path: string): void {
  for (const key of Object.keys(obj)) {
    if (key.startsWith('_')) continue;
    if (!known.includes(key)) {
      r.warn(path ? `${path}.${key}` : key, `Unknown field "${key}". It was ignored.`);
    }
  }
}

/** Read a string, trimming. Absent/blank values fall back. */
export function str(r: Reader, obj: Bag, key: string, path: string, fallback: string): string {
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
export function num(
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
export function bool(r: Reader, obj: Bag, key: string, path: string, fallback: boolean): boolean {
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
export function pick<T extends string>(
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
export function strList(r: Reader, obj: Bag, key: string, path: string, fallback: string[]): string[] {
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
export function numList(r: Reader, obj: Bag, key: string, path: string, fallback: number[]): number[] {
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

/** Read an array section, reporting a wrong type. */
export function list(r: Reader, parent: Bag, key: string, path: string): unknown[] {
  const raw = parent[key];
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    r.error(path, `Expected a list, got ${describe(raw)}. Section ignored.`);
    return [];
  }
  return raw;
}

/** Normalize a well label, reporting anything unparseable. */
export function wellId(r: Reader, raw: string, path: string, plateType?: 96 | 384): string | null {
  const id = normalizeWellId(raw);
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
