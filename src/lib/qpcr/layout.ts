/**
 * Deterministic qPCR plate layout.
 *
 * An experiment is samples × assays × technical replicates, plus no-template
 * (NTC) and no-RT controls. An *assay* is the set of targets amplified together
 * in one well: one target for SYBR or a singleplex probe, several for a probe
 * multiplex.
 *
 * Reactions are grouped by replicate set and packed in fill order, never
 * splitting a replicate set across the end of a row (or column), so
 * triplicates sit side by side. With the default ordering, 4 assays × 3
 * replicates fill exactly one row of a 96-well plate per sample, which is the
 * layout most labs draw by hand.
 *
 * When everything does not fit on one plate the experiment is split using the
 * standard qPCR strategies (Hellemans et al., Genome Biol 2007):
 *  - sample maximization: split by assay, every plate carries every sample, so
 *    a given gene is compared across samples within one run. Reference assays
 *    repeat on every plate so each plate can be normalised on its own.
 *  - gene maximization: split by sample, every plate carries every assay.
 */

import { PLATE_CONFIGURATIONS, type PlateFormat, type TargetDef, type Well, type WellTask } from '../types';
import { isIntercalatingDye, wellIdAt } from './model';

export type MultiPlateStrategy = 'sample-maximization' | 'gene-maximization';
export type LayoutOrdering = 'by-sample' | 'by-target';

export const MULTI_PLATE_STRATEGIES: readonly MultiPlateStrategy[] = ['sample-maximization', 'gene-maximization'];
export const LAYOUT_ORDERINGS: readonly LayoutOrdering[] = ['by-sample', 'by-target'];

/** Everything needed to lay out an experiment. */
export interface ExperimentSpec {
  name: string;
  format: PlateFormat;
  samples: string[];
  targets: TargetDef[];
  /**
   * Targets run together in one well. Empty means every target is its own
   * singleplex assay. A target may appear in several groups (e.g. a reference
   * gene duplexed with each target); targets in no group run as singleplex.
   */
  assays: string[][];
  technicalReplicates: number;
  /** NTC wells per assay per plate. 0 disables NTCs. */
  ntcReplicates: number;
  noRt: {
    enabled: boolean;
    /**
     * Assays containing any of these targets get no-RT wells. Empty means one
     * assay: the first with a reference target, else the first assay.
     */
    targets: string[];
    /** No-RT wells per sample per assay. */
    replicates: number;
  };
  ordering: LayoutOrdering;
  fillDirection: 'row' | 'column';
  /** Wells never used, e.g. the edge ring. */
  excludedWells: string[];
  multiPlate: MultiPlateStrategy;
}

export interface LayoutIssue {
  level: 'error' | 'warning' | 'info';
  message: string;
}

export interface LayoutPlate {
  wells: Record<string, Well>;
  samples: string[];
  assays: string[][];
  usedWells: number;
}

export interface LayoutResult {
  plates: LayoutPlate[];
  issues: LayoutIssue[];
  /** Total reactions across all plates, controls included. */
  reactions: number;
  /** Wells available per plate after exclusions. */
  wellsPerPlate: number;
}

/** A replicate set: `count` adjacent wells with identical contents. */
interface Group {
  sample?: string;
  assay: string[];
  task: WellTask;
  count: number;
}

export function createDefaultSpec(format: PlateFormat = 96): ExperimentSpec {
  return {
    name: '',
    format,
    samples: [],
    targets: [],
    assays: [],
    technicalReplicates: 3,
    ntcReplicates: 3,
    noRt: { enabled: false, targets: [], replicates: 1 },
    ordering: 'by-sample',
    fillDirection: 'row',
    excludedWells: [],
    multiPlate: 'sample-maximization',
  };
}

/**
 * Resolve the assay list: declared multiplex groups (restricted to defined
 * targets, duplicates removed) followed by a singleplex assay for every target
 * no group uses.
 */
export function resolveAssays(spec: ExperimentSpec): string[][] {
  const defined = new Set(spec.targets.map((t) => t.name));
  const used = new Set<string>();
  const seenGroups = new Set<string>();
  const out: string[][] = [];
  for (const group of spec.assays) {
    const members = [...new Set(group)].filter((t) => defined.has(t));
    const key = [...members].sort().join('\u0000');
    if (!members.length || seenGroups.has(key)) continue;
    seenGroups.add(key);
    members.forEach((t) => used.add(t));
    out.push(members);
  }
  for (const t of spec.targets) {
    if (!used.has(t.name)) {
      used.add(t.name);
      out.push([t.name]);
    }
  }
  return out;
}

/** True when the assay contains a reference target. */
function isReferenceAssay(assay: string[], spec: ExperimentSpec): boolean {
  return assay.some((name) => spec.targets.find((t) => t.name === name)?.reference);
}

/** The assays that get no-RT wells. */
function noRtAssays(assays: string[][], spec: ExperimentSpec): string[][] {
  if (!spec.noRt.enabled || spec.noRt.replicates < 1) return [];
  if (spec.noRt.targets.length) {
    const wanted = new Set(spec.noRt.targets);
    return assays.filter((a) => a.some((t) => wanted.has(t)));
  }
  const ref = assays.find((a) => isReferenceAssay(a, spec));
  return ref ? [ref] : assays.slice(0, 1);
}

/** Replicate sets for one plate, in placement order. */
function buildGroups(spec: ExperimentSpec, samples: string[], assays: string[][]): Group[] {
  const reps = Math.max(1, spec.technicalReplicates);
  const rtAssays = noRtAssays(assays, spec);
  const groups: Group[] = [];
  const ntc = (assay: string[]) => {
    if (spec.ntcReplicates > 0) groups.push({ assay, task: 'ntc', count: spec.ntcReplicates });
  };
  const nrt = (sample: string, assay: string[]) => {
    if (rtAssays.includes(assay)) groups.push({ sample, assay, task: 'nrt', count: spec.noRt.replicates });
  };

  if (spec.ordering === 'by-target') {
    for (const assay of assays) {
      for (const sample of samples) groups.push({ sample, assay, task: 'unknown', count: reps });
      for (const sample of samples) nrt(sample, assay);
      ntc(assay);
    }
  } else {
    for (const sample of samples) {
      for (const assay of assays) groups.push({ sample, assay, task: 'unknown', count: reps });
    }
    for (const sample of samples) for (const assay of assays) nrt(sample, assay);
    for (const assay of assays) ntc(assay);
  }
  return groups;
}

/** Usable wells, one array per row (or column) in fill order. */
function buildLines(spec: ExperimentSpec): string[][] {
  const { rows, cols } = PLATE_CONFIGURATIONS[spec.format];
  const excluded = new Set(spec.excludedWells);
  const lines: string[][] = [];
  const outer = spec.fillDirection === 'row' ? rows : cols;
  const inner = spec.fillDirection === 'row' ? cols : rows;
  for (let i = 0; i < outer; i++) {
    const line: string[] = [];
    for (let j = 0; j < inner; j++) {
      const id = spec.fillDirection === 'row' ? wellIdAt(i, j) : wellIdAt(j, i);
      if (!excluded.has(id)) line.push(id);
    }
    if (line.length) lines.push(line);
  }
  return lines;
}

/**
 * Pack replicate sets onto one plate.
 *
 * A set that does not fit in what is left of the current line moves to the
 * next line that can hold it whole. Only a set longer than every line wraps.
 *
 * @returns The well map, or `null` when the groups do not fit.
 */
function pack(groups: Group[], lines: string[][]): Record<string, Well> | null {
  const longest = Math.max(0, ...lines.map((l) => l.length));
  const wells: Record<string, Well> = {};
  let line = 0;
  let pos = 0;

  const take = (): string | null => {
    while (line < lines.length && pos >= lines[line].length) {
      line++;
      pos = 0;
    }
    if (line >= lines.length) return null;
    return lines[line][pos++];
  };

  for (const g of groups) {
    if (g.count <= longest) {
      // Find the first line, from the cursor on, with room for the whole set.
      while (line < lines.length && lines[line].length - pos < g.count) {
        line++;
        pos = 0;
      }
      if (line >= lines.length) return null;
    }
    for (let r = 1; r <= g.count; r++) {
      const id = take();
      if (!id) return null;
      const well: Well = { targets: [...g.assay], task: g.task, replicate: r };
      if (g.sample) well.sample = g.sample;
      if (g.task === 'unknown') delete well.task;
      wells[id] = well;
    }
  }
  return wells;
}

function reactionCount(groups: Group[]): number {
  return groups.reduce((s, g) => s + g.count, 0);
}

/**
 * Lay out an experiment, splitting it over as many plates as it needs.
 */
export function layoutExperiment(spec: ExperimentSpec): LayoutResult {
  const issues: LayoutIssue[] = [];
  const lines = buildLines(spec);
  const wellsPerPlate = lines.reduce((s, l) => s + l.length, 0);
  const assays = resolveAssays(spec);
  const samples = [...new Set(spec.samples.map((s) => s.trim()).filter(Boolean))];

  const result = (plates: LayoutPlate[]): LayoutResult => ({
    plates,
    issues,
    reactions: plates.reduce((s, p) => s + p.usedWells, 0),
    wellsPerPlate,
  });

  if (!samples.length) issues.push({ level: 'error', message: 'Add at least one sample.' });
  if (!assays.length) issues.push({ level: 'error', message: 'Add at least one target.' });
  const names = spec.targets.map((t) => t.name.trim());
  if (names.some((n) => !n)) issues.push({ level: 'error', message: 'Every target needs a name.' });
  const dupes = [...new Set(names.filter((n, i) => n && names.indexOf(n) !== i))];
  if (dupes.length) issues.push({ level: 'error', message: `Target names must be unique: ${dupes.join(', ')}.` });
  if (issues.length) return result([]);

  for (const assay of assays) {
    if (assay.length < 2) continue;
    const defs = assay.map((n) => spec.targets.find((t) => t.name === n)!);
    const dyes = new Map<string, string>();
    for (const d of defs) {
      if (isIntercalatingDye(d.reporter)) {
        issues.push({
          level: 'error',
          message: `${d.name} uses ${d.reporter}, which binds any double-stranded DNA and cannot share a well with ${assay
            .filter((n) => n !== d.name)
            .join(', ')}. Run it as a singleplex.`,
        });
      }
      const key = d.reporter.trim().toUpperCase();
      const clash = dyes.get(key);
      if (clash) {
        issues.push({
          level: 'error',
          message: `${clash} and ${d.name} are multiplexed but both use ${d.reporter}; the instrument cannot tell them apart. Give one a different reporter dye.`,
        });
      }
      dyes.set(key, d.name);
    }
  }
  if (issues.some((i) => i.level === 'error')) return result([]);

  const plateFor = (s: string[], a: string[][]): LayoutPlate | null => {
    const groups = buildGroups(spec, s, a);
    const wells = pack(groups, lines);
    return wells ? { wells, samples: s, assays: a, usedWells: reactionCount(groups) } : null;
  };

  const single = plateFor(samples, assays);
  if (single) return result([single]);

  const references = assays.filter((a) => isReferenceAssay(a, spec));
  const others = assays.filter((a) => !isReferenceAssay(a, spec));

  /** Split by assay: every plate gets every sample, plus the reference assays. */
  const sampleMax = (): LayoutPlate[] | null => {
    const plates: LayoutPlate[] = [];
    let chunk: string[][] = [];
    let last: LayoutPlate | null = null;
    const pool = others.length ? others : references;
    const base = others.length ? references : [];
    for (const assay of pool) {
      const attempt = plateFor(samples, [...base, ...chunk, assay]);
      if (attempt) {
        chunk.push(assay);
        last = attempt;
        continue;
      }
      if (!chunk.length) return null; // one assay with every sample does not fit
      plates.push(last!);
      chunk = [assay];
      last = plateFor(samples, [...base, assay]);
      if (!last) return null;
    }
    if (last) plates.push(last);
    return plates;
  };

  /** Split by sample: every plate gets every assay. */
  const geneMax = (): LayoutPlate[] | null => {
    const plates: LayoutPlate[] = [];
    let chunk: string[] = [];
    let last: LayoutPlate | null = null;
    for (const sample of samples) {
      const attempt = plateFor([...chunk, sample], assays);
      if (attempt) {
        chunk.push(sample);
        last = attempt;
        continue;
      }
      if (!chunk.length) return null; // one sample with every assay does not fit
      plates.push(last!);
      chunk = [sample];
      last = plateFor(chunk, assays);
      if (!last) return null;
    }
    if (last) plates.push(last);
    return plates;
  };

  let plates = spec.multiPlate === 'sample-maximization' ? sampleMax() : geneMax();
  if (!plates && spec.multiPlate === 'sample-maximization') {
    plates = geneMax();
    if (plates) {
      issues.push({
        level: 'warning',
        message: `${samples.length} samples × one assay do not fit on one ${spec.format}-well plate, so sample maximization is impossible. Split by sample instead (gene maximization).`,
      });
    }
  }
  if (!plates) {
    issues.push({
      level: 'error',
      message: `One sample with every assay needs more than the ${wellsPerPlate} usable wells on a ${spec.format}-well plate. Reduce replicates or controls, use a 384-well plate, or turn off edge exclusion.`,
    });
    return result([]);
  }

  if (plates.length > 1) {
    if (spec.multiPlate === 'sample-maximization' && references.length && others.length) {
      issues.push({
        level: 'info',
        message: `Split over ${plates.length} plates by assay. Every plate carries every sample and the reference assay${
          references.length > 1 ? 's' : ''
        }, so each plate can be normalised on its own.`,
      });
    } else if (plates.every((p) => p.samples.length === samples.length)) {
      issues.push({ level: 'info', message: `Split over ${plates.length} plates by assay; every plate carries every sample.` });
    } else {
      issues.push({
        level: 'warning',
        message: `Split over ${plates.length} plates by sample. Samples on different plates are compared across runs; include an inter-run calibrator sample on every plate if you compare them.`,
      });
    }
  }
  return result(plates);
}
