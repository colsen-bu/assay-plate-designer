/**
 * Well-label parsing and normalization.
 *
 * Only single-letter rows A–Z are supported, which covers 96 (A–H) and 384
 * (A–P). 1536-well plates are intentionally out of scope.
 */

import { PLATE_CONFIGURATIONS } from './types';

/** Zero-based row/column of a parsed well label. */
export interface ParsedWell {
  row: number;
  col: number;
}

/**
 * Parse a free-text well label (`A1`, `a01`, `A-01`, `A_1`, `A 1`).
 *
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
 * Normalize an arbitrary well label to the designer's compact form (`A1`).
 *
 * @returns Normalized label, or `null` when the input is unparseable.
 */
export function normalizeWellId(raw: string | undefined | null): string | null {
  const parsed = parseWellLabel(raw);
  if (!parsed) return null;
  return `${String.fromCharCode(65 + parsed.row)}${parsed.col + 1}`;
}

/** Check that a well label fits inside a plate of the given format. */
export function isWellWithinPlate(raw: string, plateType: 96 | 384): boolean {
  const parsed = parseWellLabel(raw);
  if (!parsed) return false;
  const cfg = PLATE_CONFIGURATIONS[plateType];
  return parsed.row < cfg.rows && parsed.col < cfg.cols;
}
