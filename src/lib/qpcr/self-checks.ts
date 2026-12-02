/**
 * Assertions over the qPCR engine: layout, validation, exports, and the
 * experiment file. Shown under "Show self-checks" in the Experiment panel and
 * runnable from Node during development.
 */

import type { TargetMap } from '../types';
import { createDefaultSpec, layoutExperiment, type ExperimentSpec } from './layout';
import { validatePlate } from './validate';
import { exportPlateCsv, exportQuantStudio, importPlateCsv, quantStudioWellNumber } from './export';
import { defaultTarget, migrateWells } from './model';
import {
  EXPERIMENT_FIELD_DOCS,
  EXPERIMENT_SECTION_KEYS,
  SECTION_LEVEL_DOCS,
  experimentToSpec,
  getExampleExperiment,
  parseExperiment,
  serializeExperiment,
} from './experiment-file';
import EXAMPLE_JSON from './experiment.example.json';
import { decodePlateNotation, encodePlateNotation } from '../plate-notation';

export interface SelfCheck {
  name: string;
  passed: boolean;
  detail: string;
}

const probe = (name: string, reporter: string, reference = false) => ({
  name,
  reporter,
  quencher: 'NFQ-MGB',
  reference,
});

/** JSON with object keys sorted, so key order does not count as a difference. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, (v as Record<string, unknown>)[k]]))
      : v
  );
}

function spec(overrides: Partial<ExperimentSpec>): ExperimentSpec {
  return { ...createDefaultSpec(96), ...overrides };
}

export function runQpcrSelfChecks(): SelfCheck[] {
  const checks: SelfCheck[] = [];
  const add = (name: string, passed: boolean, detail = '') => checks.push({ name, passed, detail });
  const guard = (name: string, fn: () => [boolean, string]) => {
    try {
      const [ok, detail] = fn();
      add(name, ok, detail);
    } catch (e) {
      add(name, false, `threw: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // --- layout --------------------------------------------------------------
  guard('4 samples × 4 SYBR targets × 3 reps: one row per sample', () => {
    const res = layoutExperiment(
      spec({
        samples: ['S1', 'S2', 'S3', 'S4'],
        targets: ['A', 'B', 'C', 'D'].map((n) => defaultTarget(n)),
        ntcReplicates: 3,
      })
    );
    const w = res.plates[0]?.wells ?? {};
    const rowA = Array.from({ length: 12 }, (_, i) => w[`A${i + 1}`]);
    const ok =
      res.plates.length === 1 &&
      rowA.every((x) => x?.sample === 'S1') &&
      w.A1.targets?.[0] === 'A' &&
      w.A4.targets?.[0] === 'B' &&
      w.A3.replicate === 3 &&
      w.D12?.sample === 'S4' &&
      w.E1?.task === 'ntc' &&
      res.reactions === 4 * 12 + 4 * 3;
    return [ok, `${res.plates.length} plate(s), ${res.reactions} reactions`];
  });

  guard('replicate sets never wrap across a row end', () => {
    const res = layoutExperiment(
      spec({ samples: ['S1', 'S2', 'S3'], targets: [defaultTarget('A')], technicalReplicates: 5, ntcReplicates: 0 })
    );
    const w = res.plates[0].wells;
    // 5 + 5 fit in row A (10 of 12); the third set must start at B1.
    return [w.A10?.sample === 'S2' && !w.A11 && w.B1?.sample === 'S3', Object.keys(w).sort().join(' ')];
  });

  guard('edge exclusion is respected', () => {
    const res = layoutExperiment(
      spec({
        samples: ['S1', 'S2'],
        targets: [defaultTarget('A'), defaultTarget('B')],
        excludedWells: ['A1', 'A2', 'A3', 'B1', 'H12'],
      })
    );
    const w = res.plates[0].wells;
    return [!w.A1 && !w.B1 && !!w.A4, Object.keys(w).slice(0, 4).join(' ')];
  });

  guard('FAM + VIC + ABY triplex lays out cleanly', () => {
    const res = layoutExperiment(
      spec({
        samples: ['S1'],
        targets: [probe('T1', 'FAM'), probe('T2', 'VIC'), probe('T3', 'ABY')],
        assays: [['T1', 'T2', 'T3']],
      })
    );
    return [
      res.plates.length === 1 && res.plates[0].wells.A1.targets?.length === 3 && !res.issues.length,
      res.issues.map((i) => i.message).join('; ') || 'clean',
    ];
  });

  guard('two FAM targets in one well are rejected', () => {
    const res = layoutExperiment(
      spec({ samples: ['S1'], targets: [probe('T1', 'FAM'), probe('T2', 'FAM')], assays: [['T1', 'T2']] })
    );
    return [res.plates.length === 0 && res.issues.some((i) => i.level === 'error'), res.issues[0]?.message ?? ''];
  });

  guard('SYBR in a multiplex is rejected', () => {
    const res = layoutExperiment(
      spec({ samples: ['S1'], targets: [defaultTarget('T1'), probe('T2', 'VIC')], assays: [['T1', 'T2']] })
    );
    return [res.issues.some((i) => i.level === 'error' && /SYBR/.test(i.message)), res.issues[0]?.message ?? ''];
  });

  guard('overflow, sample maximization: reference assay on every plate', () => {
    const targets = [probe('REF', 'VIC', true), ...Array.from({ length: 8 }, (_, i) => probe(`G${i + 1}`, 'FAM'))];
    const res = layoutExperiment(
      spec({ samples: Array.from({ length: 8 }, (_, i) => `S${i + 1}`), targets, multiPlate: 'sample-maximization' })
    );
    const ok =
      res.plates.length > 1 &&
      res.plates.every((p) => p.samples.length === 8 && p.assays.some((a) => a.includes('REF')));
    return [ok, `${res.plates.length} plates; assays per plate: ${res.plates.map((p) => p.assays.length).join(', ')}`];
  });

  guard('overflow, gene maximization: every assay on every plate', () => {
    const targets = Array.from({ length: 6 }, (_, i) => defaultTarget(`G${i + 1}`));
    const res = layoutExperiment(
      spec({ samples: Array.from({ length: 20 }, (_, i) => `S${i + 1}`), targets, multiPlate: 'gene-maximization' })
    );
    const ok =
      res.plates.length > 1 &&
      res.plates.every((p) => p.assays.length === 6) &&
      res.plates.reduce((s, p) => s + p.samples.length, 0) === 20 &&
      res.issues.some((i) => /inter-run calibrator/.test(i.message));
    return [ok, `${res.plates.length} plates; samples per plate: ${res.plates.map((p) => p.samples.length).join(', ')}`];
  });

  guard('no-RT defaults to one reference assay per sample', () => {
    const res = layoutExperiment(
      spec({
        samples: ['S1', 'S2'],
        targets: [probe('G1', 'FAM'), probe('REF', 'VIC', true), probe('G2', 'FAM')],
        assays: [['G1', 'REF'], ['G2', 'REF']],
        noRt: { enabled: true, targets: [], replicates: 1 },
      })
    );
    const nrt = Object.values(res.plates[0].wells).filter((w) => w.task === 'nrt');
    return [nrt.length === 2 && nrt.every((w) => w.targets?.join() === 'G1,REF'), `${nrt.length} no-RT wells`];
  });

  // --- validation ----------------------------------------------------------
  guard('validator: duplexed builder plate has no issues at all', () => {
    // The reference rides along in every well, so it appears more often than
    // any one target; that must not read as uneven replicates.
    const targets = [probe('REF', 'VIC', true), probe('G1', 'FAM'), probe('G2', 'FAM')];
    const res = layoutExperiment(spec({ samples: ['S1', 'S2'], targets, assays: [['G1', 'REF'], ['G2', 'REF']] }));
    const map: TargetMap = Object.fromEntries(targets.map((t) => [t.name, t]));
    const issues = validatePlate(res.plates[0].wells, map);
    return [issues.length === 0, issues.map((i) => i.message).join('; ') || 'clean'];
  });

  guard('validator: hand-made dye clash and missing NTC are reported', () => {
    const map: TargetMap = { A: probe('A', 'FAM'), B: probe('B', 'FAM') };
    const issues = validatePlate({ A1: { sample: 'S', targets: ['A', 'B'] } }, map);
    return [
      issues.some((i) => i.level === 'error' && i.wells?.includes('A1')) && issues.some((i) => /No NTC/.test(i.message)),
      issues.map((i) => i.message).join('; '),
    ];
  });

  // --- exports -------------------------------------------------------------
  guard('CSV export → import round-trips, multiplex included', () => {
    const targets: TargetMap = { REF: probe('REF', 'VIC', true), 'G,1': probe('G,1', 'FAM') };
    const wells = {
      A1: { sample: 'Liver "cDNA"', targets: ['G,1', 'REF'], replicate: 1 },
      A2: { targets: ['G,1', 'REF'], task: 'ntc' as const, replicate: 1 },
      B3: { sample: 'Std', targets: ['REF'], task: 'standard' as const, quantity: 1000 },
    };
    const back = importPlateCsv(exportPlateCsv(wells, targets));
    const ok =
      !back.error &&
      canonical(back.wells) === canonical(wells) &&
      back.targets.REF.reference &&
      back.targets.REF.reporter === 'VIC' &&
      back.targets['G,1'].reporter === 'FAM';
    return [ok, back.error ?? JSON.stringify(back.wells)];
  });

  guard('CSV import reads the pre-qPCR column layout', () => {
    const back = importPlateCsv('Well,Cell Type,Compound,Concentration\r\nA1,HeLa,GAPDH,10\r\n');
    return [back.wells.A1?.sample === 'HeLa' && back.wells.A1?.targets?.[0] === 'GAPDH', JSON.stringify(back.wells)];
  });

  guard('QuantStudio export: header, one line per target, no-RT renamed', () => {
    const targets: TargetMap = { REF: probe('REF', 'VIC', true), G1: probe('G1', 'FAM') };
    const text = exportQuantStudio(
      {
        A1: { sample: 'S1', targets: ['G1', 'REF'], replicate: 1 },
        B2: { sample: 'S1', targets: ['REF'], task: 'nrt' },
        H12: { targets: ['G1', 'REF'], task: 'ntc' },
      },
      targets,
      96
    );
    const lines = text.split('\r\n');
    const body = lines.slice(lines.indexOf('[Sample Setup]') + 2).filter(Boolean);
    const cols = body.map((l) => l.split('\t'));
    const ok =
      lines[0] === '* Block Type = 96-Well Block (0.2mL)' &&
      lines[1] === '* Passive Reference = ROX' &&
      body.length === 5 &&
      cols[0][0] === '1' &&
      cols[0][1] === 'A1' &&
      cols[0][6] === 'G1' &&
      cols[0][9] === 'FAM' &&
      cols[1][0] === '1' &&
      cols[1][9] === 'VIC' &&
      cols[2][0] === '14' &&
      cols[2][2] === 'S1 -RT' &&
      cols[3][0] === '96' &&
      cols[3][8] === 'NTC' &&
      cols[3][2] === '' &&
      cols.every((c) => c.length === 13);
    return [ok, body.join(' | ')];
  });

  guard('QuantStudio 384 well numbering is row-major', () => {
    const n = [quantStudioWellNumber('A1', 384), quantStudioWellNumber('A24', 384), quantStudioWellNumber('B1', 384), quantStudioWellNumber('P24', 384)];
    return [n.join() === '1,24,25,384', n.join()];
  });

  guard('legacy saved wells migrate to sample / target', () => {
    const w = migrateWells({ A1: { cellType: 'HeLa', compound: 'Drug', concentration: '10' }, A2: {} });
    return [JSON.stringify(w) === '{"A1":{"sample":"HeLa","targets":["Drug"]}}', JSON.stringify(w)];
  });

  guard('share notation round-trips awkward names and multiplex wells', () => {
    const targets: TargetMap = {
      'IL-6/x': probe('IL-6/x', 'FAM'),
      'GAPDH+1': { name: 'GAPDH+1', reporter: 'VIC', quencher: 'NFQ-MGB', reference: true },
    };
    const wells = {
      A1: { sample: 'Ctrl: day-1 ~*', targets: ['IL-6/x', 'GAPDH+1'], replicate: 2 },
      H12: { targets: ['IL-6/x', 'GAPDH+1'], task: 'ntc' as const },
      B4: { sample: 'Std 1', targets: ['GAPDH+1'], task: 'standard' as const, quantity: 0.5 },
    };
    const back = decodePlateNotation(encodePlateNotation(384, wells, targets));
    return [
      !!back && back.plateType === 384 && canonical(back.wells) === canonical(wells) && canonical(back.targets) === canonical(targets),
      back ? canonical(back) : 'null',
    ];
  });

  guard('version 1 share links still decode', () => {
    const back = decodePlateNotation('PN:v1/96/A1:HeLa-Drug~dX-10-uM-1*A2:HeLa');
    return [
      !!back &&
        back.wells.A1?.sample === 'HeLa' &&
        back.wells.A1?.targets?.[0] === 'Drug-X' &&
        back.wells.A1?.replicate === 1 &&
        !!back.targets['Drug-X'],
      back ? canonical(back.wells) : 'null',
    ];
  });

  // --- experiment file ---------------------------------------------------
  guard('bundled example loads with no errors or warnings', () => {
    const parsed = parseExperiment(EXAMPLE_JSON);
    const bad = parsed.issues.filter((i) => i.level !== 'info');
    return [parsed.ok && !bad.length, bad.map((i) => `${i.path}: ${i.message}`).join('; ') || 'clean'];
  });

  guard('bundled example fits one 96-well plate, one sample per row', () => {
    const res = layoutExperiment(experimentToSpec(getExampleExperiment()));
    const w = res.plates[0]?.wells ?? {};
    const ok =
      res.plates.length === 1 &&
      !res.issues.length &&
      w.A1?.sample === 'Control 1' &&
      w.A12?.sample === 'Control 1' &&
      w.F12?.sample === 'Treated 3' &&
      res.reactions === 90;
    return [ok, `${res.plates.length} plate(s), ${res.reactions} reactions; ${res.issues.map((i) => i.message).join('; ')}`];
  });

  guard('every schema field is documented, and every doc is a real field', () => {
    const schema = new Set<string>();
    for (const [sec, keys] of Object.entries(EXPERIMENT_SECTION_KEYS)) {
      for (const k of keys) schema.add(sec ? `${sec}.${k}` : k);
    }
    SECTION_LEVEL_DOCS.forEach((s) => schema.add(s));
    const docs = new Set(Object.keys(EXPERIMENT_FIELD_DOCS));
    const undocumented = [...schema].filter((p) => !docs.has(p));
    const orphaned = [...docs].filter((p) => !schema.has(p));
    return [
      !undocumented.length && !orphaned.length,
      `undocumented: ${undocumented.join(', ') || 'none'}; orphaned: ${orphaned.join(', ') || 'none'}`,
    ];
  });

  guard('serialize → parse round-trips', () => {
    const e = getExampleExperiment();
    const back = parseExperiment(serializeExperiment(e));
    return [back.ok && canonical(back.experiment) === canonical(e), back.issues.map((i) => i.message).join('; ') || 'identical'];
  });

  guard('typos, bad enums and undefined multiplex targets are reported', () => {
    const p = parseExperiment({
      kind: 'qpcr-experiment',
      version: 1,
      layout: { orderng: 'by-sample', multiPlate: 'nonsense' },
      targets: ['A'],
      multiplex: [['A', 'B']],
    });
    const paths = p.issues.map((i) => i.path);
    return [
      paths.includes('layout.orderng') && paths.includes('layout.multiPlate') && paths.includes('multiplex[0]') && !p.ok,
      paths.join(', '),
    ];
  });

  guard('retired assay design templates are rejected with an explanation', () => {
    const p = parseExperiment({ kind: 'assay-plate-design-template', templateVersion: 2 });
    return [!p.ok && /retired/.test(p.issues[0]?.message ?? ''), p.issues[0]?.message ?? ''];
  });

  return checks;
}
