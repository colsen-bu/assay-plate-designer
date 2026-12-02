/**
 * Checks on a finished plate, whether it came from the layout builder or was
 * edited by hand.
 */

import type { TargetMap, Well } from '../types';
import { compareWellIds, isIntercalatingDye, wellTask } from './model';

export interface PlateIssue {
  level: 'error' | 'warning' | 'info';
  message: string;
  /** Wells the issue is about, when it is about specific wells. */
  wells?: string[];
}

/** Reporters the QuantStudio software ships with; anything else must exist in its dye library. */
const QUANTSTUDIO_REPORTERS = new Set(['SYBR', 'FAM', 'VIC', 'HEX', 'ABY', 'JUN', 'TAMRA', 'CY5', 'NED', 'TET', 'ROX', 'MUSTANG PURPLE']);

function listWells(ids: string[], max = 6): string {
  const sorted = [...ids].sort(compareWellIds);
  return sorted.length > max ? `${sorted.slice(0, max).join(', ')} and ${sorted.length - max} more` : sorted.join(', ');
}

/**
 * Validate a plate.
 *
 * @returns Issues, errors first. An empty plate has none.
 */
export function validatePlate(wells: Record<string, Well>, targets: TargetMap): PlateIssue[] {
  const issues: PlateIssue[] = [];
  const ids = Object.keys(wells).filter((id) => {
    const w = wells[id];
    return w.sample || w.targets?.length || w.task;
  });
  if (!ids.length) return issues;

  // --- per-well checks ----------------------------------------------------
  const undefinedTargets = new Map<string, string[]>();
  const dyeClash: string[] = [];
  const intercalatorMultiplex: string[] = [];
  const noTarget: string[] = [];
  const noSample: string[] = [];

  for (const id of ids) {
    const w = wells[id];
    const task = wellTask(w);
    const names = w.targets ?? [];
    if (!names.length) noTarget.push(id);
    if (task !== 'ntc' && !w.sample) noSample.push(id);
    for (const n of names) {
      if (!targets[n]) undefinedTargets.set(n, [...(undefinedTargets.get(n) ?? []), id]);
    }
    if (names.length > 1) {
      const reporters = names.map((n) => targets[n]?.reporter.trim().toUpperCase()).filter(Boolean) as string[];
      if (new Set(reporters).size < reporters.length) dyeClash.push(id);
      if (names.some((n) => targets[n] && isIntercalatingDye(targets[n].reporter))) intercalatorMultiplex.push(id);
    }
  }

  if (dyeClash.length) {
    issues.push({
      level: 'error',
      message: `Two targets in the same well share a reporter dye, so the instrument cannot separate them: ${listWells(dyeClash)}.`,
      wells: dyeClash,
    });
  }
  if (intercalatorMultiplex.length) {
    issues.push({
      level: 'error',
      message: `SYBR-type dyes bind any double-stranded DNA and cannot be multiplexed: ${listWells(intercalatorMultiplex)}.`,
      wells: intercalatorMultiplex,
    });
  }
  for (const [name, at] of undefinedTargets) {
    issues.push({
      level: 'warning',
      message: `Target "${name}" has no dye definition (used in ${listWells(at)}). Define it in the Experiment panel.`,
      wells: at,
    });
  }
  if (noTarget.length) {
    issues.push({ level: 'warning', message: `Wells with no target: ${listWells(noTarget)}.`, wells: noTarget });
  }
  if (noSample.length) {
    issues.push({
      level: 'warning',
      message: `Wells with targets but no sample (mark them NTC if that is intended): ${listWells(noSample)}.`,
      wells: noSample,
    });
  }

  // --- per-target checks --------------------------------------------------
  const used = new Set<string>();
  const withNtc = new Set<string>();
  for (const id of ids) {
    for (const n of wells[id].targets ?? []) {
      used.add(n);
      if (wellTask(wells[id]) === 'ntc') withNtc.add(n);
    }
  }
  const missingNtc = [...used].filter((n) => !withNtc.has(n));
  if (missingNtc.length) {
    issues.push({
      level: 'warning',
      message: `No NTC on this plate for: ${missingNtc.join(', ')}. Without one, primer-dimer or contamination signal can't be ruled out.`,
    });
  }

  const references = Object.values(targets).filter((t) => t.reference).map((t) => t.name);
  if (references.length && !references.some((r) => used.has(r)) && used.size) {
    issues.push({
      level: 'warning',
      message: `This plate has no reference gene (${references.join(', ')}), so it cannot be normalised on its own.`,
    });
  }

  // --- replicate balance --------------------------------------------------
  // Counted per sample × assay (the well's whole target set), not per target:
  // in a duplex design the reference gene rides along in every well, so it
  // legitimately appears more often than any one target.
  const counts = new Map<string, number>();
  for (const id of ids) {
    const w = wells[id];
    if (wellTask(w) !== 'unknown' || !w.sample || !w.targets?.length) continue;
    const key = `${w.sample}\u0000${[...w.targets].sort().join(' + ')}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const distinct = new Set(counts.values());
  if (distinct.size > 1) {
    const low = Math.min(...distinct);
    const short = [...counts.entries()].filter(([, c]) => c === low).map(([k]) => k.replace('\u0000', ' / '));
    issues.push({
      level: 'info',
      message: `Replicate counts differ between sample/target pairs (${[...distinct].sort().join(', ')}). Fewest: ${short
        .slice(0, 4)
        .join('; ')}${short.length > 4 ? ` and ${short.length - 4} more` : ''}.`,
    });
  }

  // --- export compatibility ----------------------------------------------
  const unknownDyes = [...used]
    .map((n) => targets[n])
    .filter((t) => t && !QUANTSTUDIO_REPORTERS.has(t.reporter.trim().toUpperCase()));
  if (unknownDyes.length) {
    issues.push({
      level: 'info',
      message: `Reporter${unknownDyes.length > 1 ? 's' : ''} ${[...new Set(unknownDyes.map((t) => t.reporter))].join(
        ', '
      )} must exist in the QuantStudio dye library before the plate-setup file will import.`,
    });
  }

  const order = { error: 0, warning: 1, info: 2 };
  return issues.sort((a, b) => order[a.level] - order[b.level]);
}
