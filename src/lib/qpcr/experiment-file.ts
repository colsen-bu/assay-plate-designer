/**
 * The qPCR experiment file: one JSON document describing samples, targets,
 * multiplex groups, replicates, controls and layout, so an experiment can be
 * saved, shared, replayed, or written by an LLM.
 *
 * The annotated example `./experiment.example.json` is the single source of
 * truth for field documentation. Its `_docs` block is re-attached to every file
 * this module writes, and the build copies it to
 * `public/qpcr-experiment-template.json` so it has a stable URL.
 */

import EXAMPLE_JSON from './experiment.example.json';
import type { PlateFormat, TargetDef } from '../types';
import {
  Reader,
  bool,
  checkKeys,
  describe,
  isBag,
  list,
  num,
  pick,
  section,
  str,
  wellId,
  type Bag,
  type DocIssue,
} from '../template-reader';
import { edgeWells } from './model';
import {
  LAYOUT_ORDERINGS,
  MULTI_PLATE_STRATEGIES,
  type ExperimentSpec,
  type LayoutOrdering,
  type MultiPlateStrategy,
} from './layout';

export const EXPERIMENT_KIND = 'qpcr-experiment';
export const EXPERIMENT_VERSION = 1;
export const EXPERIMENT_FILENAME = 'qpcr-experiment.json';

/** An experiment as the builder edits it and the file stores it. */
export interface Experiment {
  meta: { name: string; description: string; author: string; created: string };
  format: PlateFormat;
  excludeEdgeWells: boolean;
  excludedWells: string[];
  samples: string[];
  targets: TargetDef[];
  multiplex: string[][];
  technicalReplicates: number;
  ntcReplicates: number;
  noRt: { enabled: boolean; targets: string[]; replicates: number };
  ordering: LayoutOrdering;
  fillDirection: 'row' | 'column';
  multiPlate: MultiPlateStrategy;
}

export interface ExperimentParseResult {
  ok: boolean;
  experiment: Experiment;
  issues: DocIssue[];
}

export function createDefaultExperiment(format: PlateFormat = 96): Experiment {
  return {
    meta: { name: '', description: '', author: '', created: '' },
    format,
    excludeEdgeWells: false,
    excludedWells: [],
    samples: [],
    targets: [],
    multiplex: [],
    technicalReplicates: 3,
    ntcReplicates: 3,
    noRt: { enabled: false, targets: [], replicates: 1 },
    ordering: 'by-sample',
    fillDirection: 'row',
    multiPlate: 'sample-maximization',
  };
}

/** Convert to the layout engine's input. */
export function experimentToSpec(e: Experiment): ExperimentSpec {
  const excluded = new Set(e.excludedWells);
  if (e.excludeEdgeWells) edgeWells(e.format).forEach((w) => excluded.add(w));
  return {
    name: e.meta.name,
    format: e.format,
    samples: e.samples,
    targets: e.targets,
    assays: e.multiplex,
    technicalReplicates: e.technicalReplicates,
    ntcReplicates: e.ntcReplicates,
    noRt: { ...e.noRt },
    ordering: e.ordering,
    fillDirection: e.fillDirection,
    excludedWells: [...excluded],
    multiPlate: e.multiPlate,
  };
}

/* -------------------------------------------------------------------------- */
/* Schema                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Every field, by dotted section path. The parser rejects keys not listed here,
 * and the self-checks assert this list and the example's `_docs` describe the
 * same set of fields.
 */
export const EXPERIMENT_SECTION_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  '': ['kind', 'version'],
  meta: ['name', 'description', 'author', 'created'],
  plate: ['format', 'excludeEdgeWells', 'excludedWells'],
  'targets[]': ['name', 'reporter', 'quencher', 'reference'],
  replicates: ['technical', 'ntc'],
  noRt: ['enabled', 'targets', 'replicates'],
  layout: ['ordering', 'fillDirection', 'multiPlate'],
});

/** Top-level arrays documented as a whole rather than per key. */
export const SECTION_LEVEL_DOCS: readonly string[] = ['samples', 'targets', 'multiplex'];

const TOP_KEYS = ['kind', 'version', 'meta', 'plate', 'samples', 'targets', 'multiplex', 'replicates', 'noRt', 'layout'];
const FILL_DIRECTIONS = ['row', 'column'] as const;

interface ExampleDocument {
  _readme: string[];
  _docs: Record<string, string>;
}

const EXAMPLE = EXAMPLE_JSON as unknown as ExampleDocument;

export const EXPERIMENT_FIELD_DOCS: Readonly<Record<string, string>> = Object.freeze({ ...EXAMPLE._docs });
export const EXPERIMENT_README: readonly string[] = Object.freeze([...EXAMPLE._readme]);

/* -------------------------------------------------------------------------- */
/* Parser                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Read a list of names. Accepts an array, or one string with one name per line
 * or comma (names may contain spaces, so spaces do not split).
 */
function nameList(r: Reader, obj: Bag, key: string, path: string): string[] {
  const raw = obj[key];
  if (raw === undefined || raw === null || raw === '') return [];
  const items: unknown[] =
    typeof raw === 'string' ? raw.split(/[\n,]/) : Array.isArray(raw) ? raw : [];
  if (typeof raw !== 'string' && !Array.isArray(raw)) {
    r.error(path ? `${path}.${key}` : key, `Expected a list of names, got ${describe(raw)}.`);
    return [];
  }
  const out: string[] = [];
  items.forEach((v, i) => {
    if (typeof v === 'number') v = String(v);
    if (typeof v !== 'string') {
      r.warn(`${path ? `${path}.` : ''}${key}[${i}]`, `Expected a name, got ${describe(v)}. Entry skipped.`);
      return;
    }
    if (v.trim()) out.push(v.trim());
  });
  return out;
}

/**
 * Parse and validate an experiment file.
 *
 * @returns The resolved experiment (defaults filled in) and every issue found.
 *   `experiment` is always usable for a preview; trust it only when `ok`.
 */
export function parseExperiment(input: string | unknown): ExperimentParseResult {
  const r = new Reader();
  const fail = () => ({ ok: false, experiment: createDefaultExperiment(), issues: r.issues });

  let doc: unknown = input;
  if (typeof input === 'string') {
    const text = input.replace(/^﻿/, '').trim();
    if (!text) {
      r.error('', 'The file is empty.');
      return fail();
    }
    try {
      doc = JSON.parse(text);
    } catch (e) {
      r.error('', `Not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
      return fail();
    }
  }
  if (!isBag(doc)) {
    r.error('', `Expected a JSON object at the top level, got ${describe(doc)}.`);
    return fail();
  }
  const root: Bag = doc;

  const kind = str(r, root, 'kind', '', '');
  if (kind === 'assay-plate-design-template') {
    r.error(
      'kind',
      'This is an Assay Plate Designer design template. That format was retired when the app became a qPCR planner; describe the experiment with the qPCR experiment template instead.'
    );
    return fail();
  }
  if (kind && kind !== EXPERIMENT_KIND) {
    r.error('kind', `Expected "${EXPERIMENT_KIND}", got "${kind}". This does not look like a qPCR experiment file.`);
  } else if (!kind) {
    r.warn('kind', `Missing. An experiment file should declare "kind": "${EXPERIMENT_KIND}".`);
  }
  checkKeys(r, root, TOP_KEYS, '');

  const version = num(r, root, 'version', '', EXPERIMENT_VERSION, { min: 1, integer: true });
  if (version > EXPERIMENT_VERSION) {
    r.warn('version', `Version ${version} is newer than this app understands (${EXPERIMENT_VERSION}). Unknown settings will be ignored.`);
  }

  // --- meta ----------------------------------------------------------------
  const metaBag = section(r, root, 'meta', 'meta');
  checkKeys(r, metaBag, EXPERIMENT_SECTION_KEYS.meta, 'meta');
  const meta = {
    name: str(r, metaBag, 'name', 'meta', ''),
    description: str(r, metaBag, 'description', 'meta', ''),
    author: str(r, metaBag, 'author', 'meta', ''),
    created: str(r, metaBag, 'created', 'meta', ''),
  };

  // --- plate ---------------------------------------------------------------
  const plateBag = section(r, root, 'plate', 'plate');
  checkKeys(r, plateBag, EXPERIMENT_SECTION_KEYS.plate, 'plate');
  const formatRaw = num(r, plateBag, 'format', 'plate', 96, { integer: true });
  let format: PlateFormat = 96;
  if (formatRaw === 96 || formatRaw === 384) format = formatRaw;
  else r.error('plate.format', `${formatRaw} is not supported. Use 96 or 384.`);
  const base = createDefaultExperiment(format);
  const excludeEdgeWells = bool(r, plateBag, 'excludeEdgeWells', 'plate', base.excludeEdgeWells);
  const excludedWells = nameList(r, plateBag, 'excludedWells', 'plate')
    .map((w, i) => wellId(r, w, `plate.excludedWells[${i}]`, format))
    .filter((w): w is string => w !== null);

  // --- samples -------------------------------------------------------------
  const rawSamples = nameList(r, root, 'samples', '');
  const samples = [...new Set(rawSamples)];
  if (samples.length < rawSamples.length) {
    r.warn('samples', `${rawSamples.length - samples.length} duplicate sample name(s) were merged.`);
  }

  // --- targets -------------------------------------------------------------
  const targets: TargetDef[] = [];
  list(r, root, 'targets', 'targets').forEach((row, i) => {
    const p = `targets[${i}]`;
    if (typeof row === 'string' && row.trim()) {
      targets.push({ name: row.trim(), reporter: 'SYBR', quencher: 'None', reference: false });
      return;
    }
    if (!isBag(row)) {
      r.error(p, `Expected an object or a target name, got ${describe(row)}. Entry skipped.`);
      return;
    }
    checkKeys(r, row, EXPERIMENT_SECTION_KEYS['targets[]'], p);
    const name = str(r, row, 'name', p, '');
    if (!name) {
      r.error(`${p}.name`, 'Required. Entry skipped.');
      return;
    }
    if (targets.some((t) => t.name === name)) {
      r.error(`${p}.name`, `"${name}" is defined twice. Entry skipped.`);
      return;
    }
    const reporter = str(r, row, 'reporter', p, 'SYBR');
    if (row.reporter === undefined || row.reporter === '') {
      r.info(`${p}.reporter`, `Not given for ${name}; assuming SYBR.`);
    }
    const quencher = str(r, row, 'quencher', p, /^sybr|eva ?green/i.test(reporter) ? 'None' : 'NFQ-MGB');
    targets.push({ name, reporter, quencher, reference: bool(r, row, 'reference', p, false) });
  });
  const targetNames = new Set(targets.map((t) => t.name));

  // --- multiplex -----------------------------------------------------------
  const multiplex: string[][] = [];
  const seenGroups = new Set<string>();
  list(r, root, 'multiplex', 'multiplex').forEach((group, i) => {
    const p = `multiplex[${i}]`;
    const members =
      typeof group === 'string'
        ? group.split(/[+,]/).map((s) => s.trim()).filter(Boolean)
        : Array.isArray(group)
          ? group.filter((g): g is string => typeof g === 'string').map((s) => s.trim()).filter(Boolean)
          : null;
    if (!members) {
      r.error(p, `Expected a list of target names, got ${describe(group)}. Group skipped.`);
      return;
    }
    const unknown = members.filter((m) => !targetNames.has(m));
    if (unknown.length) {
      r.error(p, `Not defined in "targets": ${unknown.join(', ')}. Group skipped.`);
      return;
    }
    const unique = [...new Set(members)];
    if (unique.length < 2) {
      r.warn(p, 'A multiplex group needs at least two targets; this one runs as a singleplex.');
    }
    const key = [...unique].sort().join('\u0000');
    if (seenGroups.has(key)) {
      r.warn(p, 'Same targets as an earlier group. Group skipped.');
      return;
    }
    seenGroups.add(key);
    multiplex.push(unique);
  });

  // --- replicates ----------------------------------------------------------
  const repBag = section(r, root, 'replicates', 'replicates');
  checkKeys(r, repBag, EXPERIMENT_SECTION_KEYS.replicates, 'replicates');
  const technicalReplicates = num(r, repBag, 'technical', 'replicates', base.technicalReplicates, {
    min: 1,
    max: 12,
    integer: true,
  });
  const ntcReplicates = num(r, repBag, 'ntc', 'replicates', base.ntcReplicates, { min: 0, max: 12, integer: true });

  // --- no-RT ---------------------------------------------------------------
  const nrtBag = section(r, root, 'noRt', 'noRt');
  checkKeys(r, nrtBag, EXPERIMENT_SECTION_KEYS.noRt, 'noRt');
  const nrtTargets = nameList(r, nrtBag, 'targets', 'noRt');
  const nrtUnknown = nrtTargets.filter((t) => !targetNames.has(t));
  if (nrtUnknown.length) r.error('noRt.targets', `Not defined in "targets": ${nrtUnknown.join(', ')}.`);
  const noRt = {
    enabled: bool(r, nrtBag, 'enabled', 'noRt', base.noRt.enabled),
    targets: nrtTargets.filter((t) => targetNames.has(t)),
    replicates: num(r, nrtBag, 'replicates', 'noRt', base.noRt.replicates, { min: 1, max: 12, integer: true }),
  };

  // --- layout --------------------------------------------------------------
  const layoutBag = section(r, root, 'layout', 'layout');
  checkKeys(r, layoutBag, EXPERIMENT_SECTION_KEYS.layout, 'layout');
  const ordering = pick(r, layoutBag, 'ordering', 'layout', LAYOUT_ORDERINGS, base.ordering);
  const fillDirection = pick(r, layoutBag, 'fillDirection', 'layout', FILL_DIRECTIONS, base.fillDirection);
  const multiPlate = pick(r, layoutBag, 'multiPlate', 'layout', MULTI_PLATE_STRATEGIES, base.multiPlate);

  if (!samples.length) r.warn('samples', 'No samples listed. Add them here or in the Experiment panel.');
  if (!targets.length) r.warn('targets', 'No targets listed. Add them here or in the Experiment panel.');

  const experiment: Experiment = {
    meta,
    format,
    excludeEdgeWells,
    excludedWells,
    samples,
    targets,
    multiplex,
    technicalReplicates,
    ntcReplicates,
    noRt,
    ordering,
    fillDirection,
    multiPlate,
  };
  return { ok: !r.issues.some((i) => i.level === 'error'), experiment, issues: r.issues };
}

/* -------------------------------------------------------------------------- */
/* Serialization                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Render an experiment as JSON text.
 *
 * @param annotated Attach the `_readme` and `_docs` blocks (default true).
 */
export function serializeExperiment(e: Experiment, annotated = true): string {
  const doc: Record<string, unknown> = { kind: EXPERIMENT_KIND, version: EXPERIMENT_VERSION };
  if (annotated) {
    doc._readme = EXPERIMENT_README;
    doc._docs = EXPERIMENT_FIELD_DOCS;
  }
  doc.meta = e.meta;
  doc.plate = { format: e.format, excludeEdgeWells: e.excludeEdgeWells, excludedWells: e.excludedWells };
  doc.samples = e.samples;
  doc.targets = e.targets;
  doc.multiplex = e.multiplex;
  doc.replicates = { technical: e.technicalReplicates, ntc: e.ntcReplicates };
  doc.noRt = e.noRt;
  doc.layout = { ordering: e.ordering, fillDirection: e.fillDirection, multiPlate: e.multiPlate };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** The bundled example, verbatim. */
export function serializeExampleExperiment(): string {
  return `${JSON.stringify(EXAMPLE_JSON, null, 2)}\n`;
}

export function getExampleExperiment(): Experiment {
  return parseExperiment(EXAMPLE_JSON).experiment;
}
