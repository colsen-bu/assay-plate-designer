"use client";

/**
 * RandomizationPanel — UI for the experimental-design plate randomization
 * engine in `@/lib/plate-randomization`.
 *
 * Self-contained and state-free with respect to the app: it takes props and
 * calls callbacks, so the parent can render it inside a modal without wiring
 * anything else. All computation happens in the pure engine; this file only
 * collects configuration and renders diagnostics.
 */

import React, { useCallback, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ClipboardCopy,
  Loader2,
  Plus,
  RefreshCw,
  Shuffle,
  Trash2,
  X
} from 'lucide-react';
import { PLATE_CONFIGURATIONS, type Well } from '@/lib/types';
import {
  COST_TERM_LABELS,
  DEFAULT_COST_WEIGHTS,
  buildDoseCurveTreatments,
  generateSeed,
  randomizePlates,
  summarizeResult
} from '@/lib/plate-randomization';
import type {
  ControlKind,
  ControlPlacement,
  ControlSpec,
  CostWeights,
  DispenseOrder,
  EdgeMode,
  RandomizationInput,
  GroupPlacement,
  RandomizationResult,
  ReplicateStrategy,
  SeedDesign,
  TreatmentSpec,
  Verdict
} from '@/lib/plate-randomization-types';
import type { TemplateRandomization } from '@/lib/design-template';

/** Props contract. The panel owns no app state. */
export interface RandomizationPanelProps {
  plateType: 96 | 384;
  /** Compounds/treatments already present in the plate, if the parent wants to seed the list. */
  availableCompounds?: string[];
  /**
   * Configuration to open with, supplied when a run template has been applied.
   * Absent, or with `enabled: false`, the panel starts from its own defaults.
   */
  initialConfig?: TemplateRandomization;
  /**
   * The run's dose series, so the curve builder can pre-fill from the same
   * concentrations the Echo export will use. Supplied when a run template has
   * been applied.
   */
  initialDoseSeries?: { units: string; concentrations: number[] };
  /** Called when the user accepts a generated layout. wellsByPlate[i] maps wellId -> Well for plate i. */
  onApply: (wellsByPlate: Record<string, Well>[], meta: { seed: string; config: unknown }) => void;
  onClose?: () => void;
}

// ---------------------------------------------------------------------------
// Local helpers
// ---------------------------------------------------------------------------

const CONTROL_KINDS: ControlKind[] = [
  'positive',
  'negative',
  'vehicle',
  'blank',
  'reference',
  'custom'
];

const CONTROL_COLORS: Record<ControlKind, string> = {
  positive: '#b91c1c',
  negative: '#1d4ed8',
  vehicle: '#7c3aed',
  blank: '#4b5563',
  reference: '#0f766e',
  custom: '#a16207'
};

const COST_TERM_ORDER: (keyof CostWeights)[] = [
  'edgeCorrelation',
  'edgeStratumBalance',
  'rowBalance',
  'columnBalance',
  'blockBalance',
  'dispenseOrder',
  'crossPlateDecorrelation'
];

/** Golden-angle hue walk: adjacent treatments never get similar colors. */
function treatmentColor(index: number): string {
  if (index < 0) return '#f3f4f6';
  return `hsl(${(index * 137.508) % 360}, 58%, 62%)`;
}

/** Continuous blue ramp used by the edge-distance / dispense-order overlays. */
function rampColor(t: number): string {
  const clamped = t < 0 ? 0 : t > 1 ? 1 : t;
  return `hsl(${215 - clamped * 55}, ${45 + clamped * 30}%, ${88 - clamped * 45}%)`;
}

function verdictClasses(v: Verdict): string {
  if (v === 'ok') return 'bg-green-100 text-green-800 border-green-200';
  if (v === 'borderline') return 'bg-amber-100 text-amber-800 border-amber-200';
  return 'bg-red-100 text-red-800 border-red-200';
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'x';
}

/**
 * Parses the treatment textarea. One treatment per line:
 *
 * ```
 * Compound A            plain condition
 * Compound B * 8        pin 8 wells per plate
 * [PEP-001] 10 uM * 4   member of the PEP-001 group, 4 wells per plate
 * ```
 *
 * The optional `[group]` prefix ties several lines together into one dose
 * curve, so the engine blocks and balances them as a unit while still
 * randomizing the individual lines. Dose order follows the order of the lines.
 */
function parseTreatments(text: string): TreatmentSpec[] {
  const orderInGroup = new Map<string, number>();
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line, i) => {
      const grouped = /^\[([^\]]+)\]\s*(.*)$/.exec(line);
      const groupId = grouped ? grouped[1].trim() : '';
      const rest = grouped ? grouped[2].trim() : line;
      const match = /^(.*?)\s*[*x×]\s*(\d+)\s*$/i.exec(rest);
      const label = (match ? match[1] : rest).trim() || `Treatment ${i + 1}`;
      const wellsPerPlate = match ? parseInt(match[2], 10) : undefined;
      let groupOrder: number | undefined;
      if (groupId) {
        groupOrder = orderInGroup.get(groupId) ?? 0;
        orderInGroup.set(groupId, groupOrder + 1);
      }
      return {
        id: `t${i + 1}-${slug(label)}`,
        label,
        compound: groupId || label,
        ...(groupId ? { groupId, groupLabel: groupId, groupOrder } : {}),
        ...(wellsPerPlate !== undefined && wellsPerPlate > 0 ? { wellsPerPlate } : {})
      } satisfies TreatmentSpec;
    });
}

interface ControlDraft {
  key: string;
  label: string;
  kind: ControlKind;
  wellsPerPlate: number;
  compound: string;
}

/**
 * Render a template treatment back into the textarea's `label * N` grammar, so
 * a templated list stays editable in the same box as a hand-typed one.
 */
function formatTreatmentLine(t: { label: string; wellsPerPlate?: number; group?: string }): string {
  const body = t.wellsPerPlate ? `${t.label} * ${t.wellsPerPlate}` : t.label;
  return t.group ? `[${t.group}] ${body}` : body;
}

/** Adapt a template control to the panel's editable draft shape. */
function toControlDraft(
  c: { label: string; kind: ControlKind; wellsPerPlate: number; compound?: string },
  i: number
): ControlDraft {
  return {
    key: `c${i + 1}`,
    label: c.label,
    kind: c.kind,
    wellsPerPlate: c.wellsPerPlate,
    compound: c.compound || c.label
  };
}

function defaultControls(): ControlDraft[] {
  return [
    { key: 'c1', label: 'Positive control', kind: 'positive', wellsPerPlate: 8, compound: 'POS' },
    { key: 'c2', label: 'Negative control', kind: 'negative', wellsPerPlate: 8, compound: 'NEG' }
  ];
}

// ---------------------------------------------------------------------------
// Small presentational primitives
// ---------------------------------------------------------------------------

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="border rounded-md p-3 bg-white">
      <h3 className="font-semibold text-sm mb-2 text-gray-800">{title}</h3>
      <div className="space-y-2">{children}</div>
    </div>
  );
}

function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <label className="block text-xs">
      <span className="block text-gray-600 mb-0.5">{label}</span>
      {children}
      {hint && <span className="block text-[10px] text-gray-400 mt-0.5">{hint}</span>}
    </label>
  );
}

const inputClass =
  'w-full p-1.5 border rounded text-xs focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-300';

function VerdictBadge({ verdict }: { verdict: Verdict }) {
  return (
    <span className={`px-1.5 py-0.5 rounded border text-[10px] font-medium ${verdictClasses(verdict)}`}>
      {verdict}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

/**
 * Randomization configuration + diagnostics panel.
 *
 * @param props see {@link RandomizationPanelProps}
 */
export function RandomizationPanel({
  plateType,
  availableCompounds,
  initialConfig,
  initialDoseSeries,
  onApply,
  onClose
}: RandomizationPanelProps) {
  const dims = PLATE_CONFIGURATIONS[plateType];

  /** Template settings, honoured only when the template asked for them. */
  const preset = initialConfig?.enabled ? initialConfig : undefined;

  // --- Configuration state ------------------------------------------------
  const [treatmentText, setTreatmentText] = useState<string>(() =>
    preset?.treatments.length
      ? preset.treatments.map(formatTreatmentLine).join('\n')
      : (availableCompounds ?? []).filter(Boolean).join('\n')
  );
  const [plates, setPlates] = useState(preset?.plates ?? 1);
  const [replicateStrategy, setReplicateStrategy] = useState<ReplicateStrategy>(
    preset?.replicateStrategy ?? 'reoptimized'
  );
  const [blockModeIncomplete, setBlockModeIncomplete] = useState(preset?.blockMode === 'incomplete');
  const [treatmentsPerPlate, setTreatmentsPerPlate] = useState(preset?.treatmentsPerPlate ?? 4);

  // --- Dose-curve mode ----------------------------------------------------
  // A dose response is not one condition per compound: it is one condition per
  // compound x dose. In curve mode the treatment list is generated from the
  // compound list and the dose series, so every dose point is randomized on its
  // own while the curve stays a unit for blocking and balance.
  const [curveMode, setCurveMode] = useState(preset?.doseCurves.enabled ?? false);
  const [curveCompoundText, setCurveCompoundText] = useState<string>(() =>
    (preset?.doseCurves.compounds.length
      ? preset.doseCurves.compounds
      : (availableCompounds ?? []).filter(Boolean)
    ).join('\n')
  );
  const [curveTopConcentration, setCurveTopConcentration] = useState<number>(
    () => initialDoseSeries?.concentrations[0] ?? 10
  );
  const [curveFold, setCurveFold] = useState(3);
  const [curveSteps, setCurveSteps] = useState(() => initialDoseSeries?.concentrations.length ?? 8);
  const [curveUnits, setCurveUnits] = useState(() => initialDoseSeries?.units ?? 'µM');
  const [curveWellsPerDose, setCurveWellsPerDose] = useState(preset?.doseCurves.wellsPerDose ?? 0);
  const [curveCellType, setCurveCellType] = useState(preset?.doseCurves.cellType ?? '');
  /** Explicit dose list from the applied template; edited values override it. */
  const [curveUseTemplateDoses, setCurveUseTemplateDoses] = useState(
    () => (initialDoseSeries?.concentrations.length ?? 0) > 0
  );

  const [groupPlacement, setGroupPlacement] = useState<GroupPlacement>(
    preset?.groupPlacement ?? 'keep-together'
  );
  const [groupsPerPlate, setGroupsPerPlate] = useState(preset?.groupsPerPlate ?? 4);
  const [platesPerCurve, setPlatesPerCurve] = useState(preset?.platesPerCurve ?? 0);

  const [controls, setControls] = useState<ControlDraft[]>(() =>
    preset?.controls.length ? preset.controls.map(toControlDraft) : defaultControls()
  );
  const [controlPlacement, setControlPlacement] = useState<ControlPlacement>(
    preset?.controlPlacement ?? 'interleaved'
  );
  const [controlsAvoidEdge, setControlsAvoidEdge] = useState(preset?.controlsAvoidEdge ?? false);
  const [varyControlPositions, setVaryControlPositions] = useState(preset?.varyControlPositions ?? false);

  const [edgeMode, setEdgeMode] = useState<EdgeMode>(preset?.edgeMode ?? 'both');
  const [edgeRingDepth, setEdgeRingDepth] = useState(preset?.edgeRingDepth ?? 1);
  const [dispenseOrder, setDispenseOrder] = useState<DispenseOrder>(preset?.dispenseOrder ?? 'column-major');
  const [seedDesign, setSeedDesign] = useState<SeedDesign>(preset?.seedDesign ?? 'cyclic-latin');

  const [iterations, setIterations] = useState<number | ''>(() =>
    typeof preset?.annealing.iterations === 'number' ? preset.annealing.iterations : ''
  );
  const [restarts, setRestarts] = useState(preset?.annealing.restarts ?? 3);
  const [weights, setWeights] = useState<CostWeights>(() => ({ ...(preset?.weights ?? DEFAULT_COST_WEIGHTS) }));
  const [showWeights, setShowWeights] = useState(false);

  const [seed, setSeed] = useState<string>(() => preset?.seed || generateSeed());

  // --- Result state -------------------------------------------------------
  const [result, setResult] = useState<RandomizationResult | null>(null);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activePlate, setActivePlate] = useState(0);
  const [heatmapMode, setHeatmapMode] = useState<'treatment' | 'edge' | 'dispense'>('treatment');
  const [copied, setCopied] = useState(false);

  /** Concentrations of the generated curve, highest first. */
  const curveConcentrations = useMemo(() => {
    if (curveUseTemplateDoses && initialDoseSeries?.concentrations.length) {
      return initialDoseSeries.concentrations;
    }
    const steps = Math.max(1, Math.floor(curveSteps));
    const factor = curveFold > 0 ? curveFold : 1;
    return Array.from({ length: steps }, (_, i) =>
      Number((curveTopConcentration * Math.pow(1 / factor, i)).toPrecision(12))
    );
  }, [curveUseTemplateDoses, initialDoseSeries, curveSteps, curveFold, curveTopConcentration]);

  const curveCompounds = useMemo(
    () =>
      curveCompoundText
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean),
    [curveCompoundText]
  );

  const listTreatments = useMemo(() => parseTreatments(treatmentText), [treatmentText]);
  const curveTreatments = useMemo(
    () =>
      buildDoseCurveTreatments(
        curveCompounds.map((compoundId) => ({
          compoundId,
          concentrations: curveConcentrations,
          concentrationUnits: curveUnits,
          ...(curveCellType ? { cellType: curveCellType } : {}),
          ...(curveWellsPerDose > 0 ? { wellsPerDose: curveWellsPerDose } : {})
        }))
      ),
    [curveCompounds, curveConcentrations, curveUnits, curveCellType, curveWellsPerDose]
  );

  const treatments = curveMode ? curveTreatments : listTreatments;
  const curveCount = useMemo(
    () => new Set(treatments.map((t) => t.groupId).filter(Boolean)).size,
    [treatments]
  );

  const controlSpecs: ControlSpec[] = useMemo(
    () =>
      controls
        .filter((c) => c.wellsPerPlate > 0)
        .map((c, i) => ({
          id: `c${i + 1}-${slug(c.label)}`,
          label: c.label || `Control ${i + 1}`,
          kind: c.kind,
          wellsPerPlate: c.wellsPerPlate,
          compound: c.compound || c.label
        })),
    [controls]
  );

  const buildConfig = useCallback((): RandomizationInput => {
    return {
      plateType,
      dimensions: { rows: dims.rows, cols: dims.cols },
      plates,
      treatments,
      controls: controlSpecs,
      controlPlacement,
      controlsAvoidEdge,
      varyControlPositions,
      edgeMode,
      edgeRingDepth,
      dispenseOrder,
      seedDesign,
      blockMode: blockModeIncomplete ? 'incomplete' : 'complete',
      treatmentsPerPlate,
      groupPlacement,
      groupsPerPlate,
      platesPerCurve,
      replicateStrategy,
      // No UI control for these two; a run template is the only way to set them.
      excludedWells: preset?.excludedWells ?? [],
      fillEmptyWells: preset?.fillEmptyWells ?? false,
      weights,
      annealing: {
        iterations: iterations === '' ? 'auto' : iterations,
        restarts,
        initialTemperature: 'auto',
        finalTemperature: 'auto'
      }
    };
  }, [
    plateType,
    dims.rows,
    dims.cols,
    plates,
    treatments,
    controlSpecs,
    controlPlacement,
    controlsAvoidEdge,
    varyControlPositions,
    edgeMode,
    edgeRingDepth,
    dispenseOrder,
    seedDesign,
    blockModeIncomplete,
    treatmentsPerPlate,
    groupPlacement,
    groupsPerPlate,
    platesPerCurve,
    replicateStrategy,
    preset,
    weights,
    iterations,
    restarts
  ]);

  const handleGenerate = useCallback(() => {
    if (treatments.length === 0 && controlSpecs.length === 0) {
      setError('Add at least one treatment or control before generating a layout.');
      return;
    }
    setError(null);
    setGenerating(true);
    // Yield a frame so the spinner paints before the annealer blocks the thread.
    setTimeout(() => {
      try {
        const generated = randomizePlates(buildConfig(), seed);
        setResult(generated);
        setActivePlate(0);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        setResult(null);
      } finally {
        setGenerating(false);
      }
    }, 16);
  }, [buildConfig, seed, treatments.length, controlSpecs.length]);

  const handleApply = useCallback(() => {
    if (!result) return;
    onApply(
      result.plates.map((p) => p.wells),
      { seed: result.seed, config: result.config }
    );
  }, [result, onApply]);

  const handleCopySummary = useCallback(() => {
    if (!result) return;
    const text = summarizeResult(result);
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      navigator.clipboard.writeText(text).then(
        () => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        },
        () => setError('Could not copy to the clipboard.')
      );
    }
  }, [result]);

  const updateControl = (key: string, patch: Partial<ControlDraft>) => {
    setControls((prev) => prev.map((c) => (c.key === key ? { ...c, ...patch } : c)));
  };

  const plate = result?.plates[Math.min(activePlate, result.plates.length - 1)];

  const maxEdgeDistance = Math.max(1, Math.floor(Math.min(dims.rows, dims.cols) / 2) - 1);
  const maxDispenseRank = Math.max(1, dims.rows * dims.cols - 1);
  const cellSize = plateType === 384 ? 'w-3.5 h-3.5' : 'w-6 h-6';
  const headerSize = plateType === 384 ? 'w-3.5 text-[8px]' : 'w-6 text-[9px]';

  return (
    <div className="bg-gray-50 rounded-lg w-full max-w-5xl max-h-[90vh] overflow-y-auto p-4 text-sm">
      {/* Header ---------------------------------------------------------- */}
      <div className="flex items-start justify-between mb-3">
        <div>
          <h2 className="text-lg font-bold flex items-center">
            <Shuffle className="w-5 h-5 mr-2" />
            Experimental Randomization
          </h2>
          <p className="text-xs text-gray-500 mt-0.5">
            Plate-blocked, row-column balanced, edge-aware layouts with fixed controls and a
            reproducible seed. {dims.rows} x {dims.cols} = {dims.rows * dims.cols} wells.
          </p>
        </div>
        {onClose && (
          <button
            onClick={onClose}
            aria-label="Close randomization panel"
            className="p-1 rounded hover:bg-gray-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-gray-300"
          >
            <X className="w-5 h-5" />
          </button>
        )}
      </div>

      {/* Configuration --------------------------------------------------- */}
      <div className="grid md:grid-cols-2 gap-3">
        <div className="space-y-3">
          <Section title="Treatments">
            <div className="flex gap-1 mb-1" role="tablist" aria-label="Treatment source">
              <button
                role="tab"
                aria-selected={!curveMode}
                onClick={() => setCurveMode(false)}
                className={`text-xs px-2 py-1 rounded border ${
                  curveMode ? 'bg-white hover:bg-gray-100' : 'bg-blue-600 text-white border-blue-600'
                }`}
              >
                Condition list
              </button>
              <button
                role="tab"
                aria-selected={curveMode}
                onClick={() => setCurveMode(true)}
                className={`text-xs px-2 py-1 rounded border ${
                  curveMode ? 'bg-blue-600 text-white border-blue-600' : 'bg-white hover:bg-gray-100'
                }`}
              >
                Dose curves
              </button>
            </div>

            {curveMode ? (
              <>
                <p className="text-[11px] text-gray-500">
                  Every compound below is expanded into one condition per dose point. The doses are
                  randomized independently, while the curve stays a unit for blocking and balance —
                  so a plate gradient adds noise to the fitted curve instead of tilting it.
                </p>
                <Field
                  label="Compounds, one per line"
                  hint={`${curveCompounds.length} curve(s) x ${curveConcentrations.length} dose(s) = ${treatments.length} condition(s).`}
                >
                  <textarea
                    value={curveCompoundText}
                    onChange={(e) => setCurveCompoundText(e.target.value)}
                    rows={5}
                    placeholder={'PEP-001\nPEP-002\nPEP-003'}
                    className={`${inputClass} font-mono`}
                  />
                </Field>
                {availableCompounds && availableCompounds.length > 0 && (
                  <button
                    onClick={() => setCurveCompoundText(availableCompounds.filter(Boolean).join('\n'))}
                    className="text-xs px-2 py-1 border rounded bg-white hover:bg-gray-100"
                  >
                    Load {availableCompounds.length} compound(s) from plate
                  </button>
                )}
                {initialDoseSeries && initialDoseSeries.concentrations.length > 0 && (
                  <label className="flex items-center text-xs gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={curveUseTemplateDoses}
                      onChange={(e) => setCurveUseTemplateDoses(e.target.checked)}
                      className="h-3.5 w-3.5"
                    />
                    Use the run&rsquo;s dose series ({initialDoseSeries.concentrations.length} points,{' '}
                    {initialDoseSeries.units})
                  </label>
                )}
                {!curveUseTemplateDoses && (
                  <div className="grid grid-cols-4 gap-2">
                    <Field label="Top dose">
                      <input
                        type="number"
                        step="any"
                        min={0}
                        value={curveTopConcentration}
                        onChange={(e) => setCurveTopConcentration(Number(e.target.value) || 0)}
                        className={inputClass}
                      />
                    </Field>
                    <Field label="Units">
                      <select
                        value={curveUnits}
                        onChange={(e) => setCurveUnits(e.target.value)}
                        className={inputClass}
                      >
                        {['M', 'mM', 'µM', 'nM', 'pM'].map((u) => (
                          <option key={u} value={u}>
                            {u}
                          </option>
                        ))}
                      </select>
                    </Field>
                    <Field label="Fold">
                      <input
                        type="number"
                        step="any"
                        min={1}
                        value={curveFold}
                        onChange={(e) => setCurveFold(Number(e.target.value) || 1)}
                        className={inputClass}
                      />
                    </Field>
                    <Field label="Points">
                      <input
                        type="number"
                        min={1}
                        max={32}
                        value={curveSteps}
                        onChange={(e) => setCurveSteps(Math.max(1, Number(e.target.value) || 1))}
                        className={inputClass}
                      />
                    </Field>
                  </div>
                )}
                <div className="grid grid-cols-2 gap-2">
                  <Field
                    label="Wells per dose"
                    hint="0 splits the plate evenly across every dose point."
                  >
                    <input
                      type="number"
                      min={0}
                      value={curveWellsPerDose}
                      onChange={(e) => setCurveWellsPerDose(Math.max(0, Number(e.target.value) || 0))}
                      className={inputClass}
                    />
                  </Field>
                  <Field label="Cell type (optional)">
                    <input
                      value={curveCellType}
                      onChange={(e) => setCurveCellType(e.target.value)}
                      className={inputClass}
                    />
                  </Field>
                </div>
                <p className="text-[11px] text-gray-500 font-mono break-words">
                  {curveConcentrations
                    .map((c) => Number(c.toPrecision(4)))
                    .join(', ')}{' '}
                  {curveUnits}
                </p>
              </>
            ) : (
              <>
                <Field
                  label={'One per line. Add “* 8” to pin wells per plate, “[group]” to tie lines into one curve.'}
                  hint={`${treatments.length} treatment(s) parsed${curveCount > 0 ? `, ${curveCount} curve(s)` : ''}.`}
                >
                  <textarea
                    value={treatmentText}
                    onChange={(e) => setTreatmentText(e.target.value)}
                    rows={6}
                    placeholder={'Compound A\nCompound B * 8\n[PEP-001] 10 uM\n[PEP-001] 1 uM'}
                    className={`${inputClass} font-mono`}
                  />
                </Field>
                {availableCompounds && availableCompounds.length > 0 && (
                  <button
                    onClick={() => setTreatmentText(availableCompounds.filter(Boolean).join('\n'))}
                    className="text-xs px-2 py-1 border rounded bg-white hover:bg-gray-100"
                  >
                    Load {availableCompounds.length} compound(s) from plate
                  </button>
                )}
              </>
            )}
          </Section>

          <Section title="Fixed controls">
            <p className="text-[11px] text-gray-500">
              Control wells are placed first and never swapped, so their positions are known a
              priori for B-score / Z-score spatial correction.
            </p>
            {controls.map((c) => (
              <div key={c.key} className="flex items-center gap-1.5">
                <input
                  value={c.label}
                  onChange={(e) => updateControl(c.key, { label: e.target.value })}
                  className={`${inputClass} flex-1`}
                  aria-label="Control label"
                />
                <select
                  value={c.kind}
                  onChange={(e) => updateControl(c.key, { kind: e.target.value as ControlKind })}
                  className={`${inputClass} w-24`}
                  aria-label="Control kind"
                >
                  {CONTROL_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {k}
                    </option>
                  ))}
                </select>
                <input
                  type="number"
                  min={0}
                  value={c.wellsPerPlate}
                  onChange={(e) =>
                    updateControl(c.key, { wellsPerPlate: Math.max(0, Number(e.target.value) || 0) })
                  }
                  className={`${inputClass} w-16`}
                  aria-label="Control wells per plate"
                />
                <button
                  onClick={() => setControls((prev) => prev.filter((x) => x.key !== c.key))}
                  aria-label={`Remove ${c.label}`}
                  className="p-1 rounded text-gray-400 hover:text-red-600 hover:bg-red-50"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
            <button
              onClick={() =>
                setControls((prev) => [
                  ...prev,
                  {
                    key: `c${Date.now()}`,
                    label: `Control ${prev.length + 1}`,
                    kind: 'custom',
                    wellsPerPlate: 4,
                    compound: ''
                  }
                ])
              }
              className="flex items-center text-xs px-2 py-1 border rounded bg-white hover:bg-gray-100"
            >
              <Plus className="w-3.5 h-3.5 mr-1" /> Add control
            </button>
            <div className="grid grid-cols-2 gap-2 pt-1">
              <Field label="Placement">
                <select
                  value={controlPlacement}
                  onChange={(e) => setControlPlacement(e.target.value as ControlPlacement)}
                  className={inputClass}
                >
                  <option value="interleaved">Interleaved (maximin)</option>
                  <option value="checkerboard">Checkerboard lattice</option>
                  <option value="perimeter-columns">Perimeter columns</option>
                </select>
              </Field>
              <div className="flex flex-col justify-end gap-1 pb-0.5">
                <label className="flex items-center text-xs gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={controlsAvoidEdge}
                    onChange={(e) => setControlsAvoidEdge(e.target.checked)}
                    className="h-3.5 w-3.5"
                  />
                  Keep controls off the edge ring
                </label>
                <label className="flex items-center text-xs gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={varyControlPositions}
                    onChange={(e) => setVaryControlPositions(e.target.checked)}
                    className="h-3.5 w-3.5"
                  />
                  Vary control positions per plate
                </label>
              </div>
            </div>
          </Section>
        </div>

        <div className="space-y-3">
          <Section title="Blocking and replicates">
            <div className="grid grid-cols-2 gap-2">
              <Field label="Plates (blocks)">
                <input
                  type="number"
                  min={1}
                  max={64}
                  value={plates}
                  onChange={(e) => setPlates(Math.max(1, Number(e.target.value) || 1))}
                  className={inputClass}
                />
              </Field>
              <Field label="Replicate strategy">
                <select
                  value={replicateStrategy}
                  onChange={(e) => setReplicateStrategy(e.target.value as ReplicateStrategy)}
                  className={inputClass}
                >
                  <option value="reoptimized">Re-optimized + decorrelated</option>
                  <option value="rotated">Rotated / mirrored</option>
                  <option value="independent">Independent</option>
                </select>
              </Field>
            </div>
            <label className="flex items-center text-xs gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={blockModeIncomplete}
                onChange={(e) => setBlockModeIncomplete(e.target.checked)}
                className="h-3.5 w-3.5"
              />
              Incomplete blocks (not every treatment on every plate)
            </label>
            {blockModeIncomplete && (
              <Field
                label={
                  curveCount > 0 && groupPlacement !== 'free' ? 'Curves per plate' : 'Treatments per plate'
                }
              >
                <input
                  type="number"
                  min={1}
                  value={curveCount > 0 && groupPlacement !== 'free' ? groupsPerPlate : treatmentsPerPlate}
                  onChange={(e) => {
                    const v = Math.max(1, Number(e.target.value) || 1);
                    if (curveCount > 0 && groupPlacement !== 'free') setGroupsPerPlate(v);
                    else setTreatmentsPerPlate(v);
                  }}
                  className={inputClass}
                />
              </Field>
            )}
            {curveCount > 0 && plates > 1 && (
              <Field
                label="Plates per curve"
                hint={
                  platesPerCurve > 0 && platesPerCurve < plates
                    ? `Each curve is repeated on ${platesPerCurve} of the ${plates} plates — ` +
                      `${curveCount} curve(s) × ${platesPerCurve} = ${curveCount * platesPerCurve} placements, ` +
                      `about ${Math.ceil((curveCount * platesPerCurve) / plates)} curve(s) per plate.`
                    : `Every curve goes on all ${plates} plates.`
                }
              >
                <input
                  type="number"
                  min={0}
                  max={plates}
                  value={platesPerCurve}
                  onChange={(e) =>
                    setPlatesPerCurve(Math.max(0, Math.min(plates, Number(e.target.value) || 0)))
                  }
                  className={inputClass}
                />
              </Field>
            )}
            {curveCount > 0 && (
              <Field
                label="Dose curves across plates"
                hint={
                  groupPlacement === 'split-across-plates'
                    ? 'Each plate carries one well per dose; the plate series is the replication.'
                    : groupPlacement === 'keep-together'
                      ? 'A plate carries whole curves — never a truncated one.'
                      : 'Curves are ignored; each dose level is allocated on its own.'
                }
              >
                <select
                  value={groupPlacement}
                  onChange={(e) => setGroupPlacement(e.target.value as GroupPlacement)}
                  className={inputClass}
                >
                  <option value="keep-together">Repeat the whole curve on every plate</option>
                  <option value="split-across-plates">Repeat on another plate (one per plate)</option>
                  <option value="free">No curve constraint</option>
                </select>
              </Field>
            )}
            <Field
              label="Starting design"
              hint="Cyclic squares stay balanced even when the treatment count does not divide the plate."
            >
              <select
                value={seedDesign}
                onChange={(e) => setSeedDesign(e.target.value as SeedDesign)}
                className={inputClass}
              >
                <option value="cyclic-latin">Latin square (cyclic, replicated)</option>
                <option value="youden">Youden rectangle (coprime step)</option>
                <option value="random">Unstructured random</option>
              </select>
            </Field>
          </Section>

          <Section title="Edge effects and dispensing">
            <div className="grid grid-cols-2 gap-2">
              <Field label="Edge mitigation">
                <select
                  value={edgeMode}
                  onChange={(e) => setEdgeMode(e.target.value as EdgeMode)}
                  className={inputClass}
                >
                  <option value="both">Stratified + continuous</option>
                  <option value="stratified">Stratified ring balance</option>
                  <option value="continuous">Continuous spatial cost</option>
                  <option value="none">None</option>
                </select>
              </Field>
              <Field label="Ring depth (wells)">
                <input
                  type="number"
                  min={1}
                  max={Math.max(1, Math.floor(Math.min(dims.rows, dims.cols) / 2))}
                  value={edgeRingDepth}
                  onChange={(e) => setEdgeRingDepth(Math.max(1, Number(e.target.value) || 1))}
                  className={inputClass}
                />
              </Field>
            </div>
            <Field label="Liquid handler dispense order">
              <select
                value={dispenseOrder}
                onChange={(e) => setDispenseOrder(e.target.value as DispenseOrder)}
                className={inputClass}
              >
                <option value="column-major">Column-major (A1, B1, C1 …)</option>
                <option value="row-major">Row-major (A1, A2, A3 …)</option>
                <option value="column-serpentine">Column serpentine (boustrophedon)</option>
                <option value="row-serpentine">Row serpentine (boustrophedon)</option>
                <option value="none">Not modelled</option>
              </select>
            </Field>
          </Section>

          <Section title="Annealing">
            <div className="grid grid-cols-2 gap-2">
              <Field label="Iterations" hint="Blank = auto (scales with well count).">
                <input
                  type="number"
                  min={0}
                  step={1000}
                  value={iterations}
                  placeholder="auto"
                  onChange={(e) =>
                    setIterations(e.target.value === '' ? '' : Math.max(0, Number(e.target.value) || 0))
                  }
                  className={inputClass}
                />
              </Field>
              <Field label="Restarts">
                <input
                  type="number"
                  min={1}
                  max={20}
                  value={restarts}
                  onChange={(e) => setRestarts(Math.max(1, Number(e.target.value) || 1))}
                  className={inputClass}
                />
              </Field>
            </div>
            <button
              onClick={() => setShowWeights((v) => !v)}
              className="text-xs text-blue-600 hover:underline"
            >
              {showWeights ? 'Hide' : 'Show'} cost-function weights
            </button>
            {showWeights && (
              <div className="space-y-1.5 pt-1">
                {COST_TERM_ORDER.map((k) => (
                  <div key={k} className="flex items-center gap-2">
                    <span className="flex-1 text-[11px] text-gray-600">{COST_TERM_LABELS[k]}</span>
                    <input
                      type="number"
                      min={0}
                      step={0.25}
                      value={weights[k]}
                      onChange={(e) =>
                        setWeights((prev) => ({
                          ...prev,
                          [k]: Math.max(0, Number(e.target.value) || 0)
                        }))
                      }
                      className={`${inputClass} w-20`}
                      aria-label={COST_TERM_LABELS[k]}
                    />
                  </div>
                ))}
                <button
                  onClick={() => setWeights({ ...DEFAULT_COST_WEIGHTS })}
                  className="text-xs px-2 py-1 border rounded bg-white hover:bg-gray-100"
                >
                  Reset to defaults
                </button>
              </div>
            )}
          </Section>
        </div>
      </div>

      {/* Seed + generate -------------------------------------------------- */}
      <div className="mt-3 border rounded-md p-3 bg-white">
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex-1 min-w-[200px]">
            <Field
              label="Seed"
              hint="Seed + config fully determine the layout. Save both to regenerate it exactly."
            >
              <input
                value={seed}
                onChange={(e) => setSeed(e.target.value)}
                className={`${inputClass} font-mono`}
                spellCheck={false}
              />
            </Field>
          </div>
          <button
            onClick={() => setSeed(generateSeed())}
            className="flex items-center px-3 py-2 border rounded bg-white hover:bg-gray-100 text-xs"
          >
            <RefreshCw className="w-3.5 h-3.5 mr-1" /> New seed
          </button>
          <button
            onClick={handleGenerate}
            disabled={generating}
            className="flex items-center px-4 py-2 bg-blue-500 text-white rounded hover:bg-blue-600 disabled:opacity-60 text-sm"
          >
            {generating ? (
              <Loader2 className="w-4 h-4 mr-1 animate-spin" />
            ) : (
              <Shuffle className="w-4 h-4 mr-1" />
            )}
            {generating ? 'Generating…' : 'Generate layout'}
          </button>
        </div>
        {error && (
          <div className="mt-2 flex items-start gap-1.5 text-xs text-red-700 bg-red-50 border border-red-200 rounded p-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}
      </div>

      {/* Results ----------------------------------------------------------- */}
      {result && plate && (
        <div className="mt-3 space-y-3">
          {result.warnings.length > 0 && (
            <div className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded p-2 space-y-1">
              {result.warnings.map((w, i) => (
                <div key={i} className="flex items-start gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <span>{w}</span>
                </div>
              ))}
            </div>
          )}

          {/* Plate tabs + heatmap mode */}
          <div className="flex flex-wrap items-center gap-2">
            {result.plates.length > 1 && (
              <div className="flex flex-wrap gap-1">
                {result.plates.map((p, i) => (
                  <button
                    key={p.plateIndex}
                    onClick={() => setActivePlate(i)}
                    className={`px-2 py-1 rounded text-xs border ${
                      i === activePlate
                        ? 'bg-blue-500 text-white border-blue-500'
                        : 'bg-white hover:bg-gray-100'
                    }`}
                  >
                    {p.plateLabel}
                  </button>
                ))}
              </div>
            )}
            <div className="flex gap-1 ml-auto">
              {(['treatment', 'edge', 'dispense'] as const).map((m) => (
                <button
                  key={m}
                  onClick={() => setHeatmapMode(m)}
                  className={`px-2 py-1 rounded text-xs border ${
                    heatmapMode === m ? 'bg-gray-800 text-white border-gray-800' : 'bg-white hover:bg-gray-100'
                  }`}
                >
                  {m === 'treatment' ? 'Treatment' : m === 'edge' ? 'Edge distance' : 'Dispense order'}
                </button>
              ))}
            </div>
          </div>

          {/* Heatmap */}
          <div className="border rounded-md p-3 bg-white">
            <div className="flex items-center justify-between mb-2">
              <div className="text-xs font-semibold text-gray-800">
                {plate.plateLabel}{' '}
                <VerdictBadge verdict={plate.diagnostics.verdict} />
              </div>
              <div className="text-[10px] text-gray-500 font-mono">seed {plate.plateSeed}</div>
            </div>
            <p className="text-[11px] text-gray-500 mb-2">{plate.diagnostics.designNote}</p>
            <div className="overflow-x-auto">
              <div className="inline-block">
                <div className="flex">
                  <div className={headerSize} />
                  {plate.heatmap[0]?.map((cell) => (
                    <div
                      key={`h${cell.col}`}
                      className={`${headerSize} text-center text-gray-500 leading-none`}
                    >
                      {cell.col + 1}
                    </div>
                  ))}
                </div>
                {plate.heatmap.map((row, r) => (
                  <div key={`r${r}`} className="flex">
                    <div
                      className={`${headerSize} flex items-center justify-center text-gray-500 leading-none ${
                        plateType === 384 ? 'h-3.5' : 'h-6'
                      }`}
                    >
                      {row[0]?.wellId.replace(/\d+$/, '')}
                    </div>
                    {row.map((cell) => {
                      let background = '#f3f4f6';
                      if (cell.excluded) background = '#111827';
                      else if (heatmapMode === 'edge') {
                        background = rampColor(1 - cell.edgeDistance / maxEdgeDistance);
                      } else if (heatmapMode === 'dispense') {
                        background = rampColor(cell.dispenseRank / maxDispenseRank);
                      } else if (cell.isControl && cell.controlKind) {
                        background = CONTROL_COLORS[cell.controlKind];
                      } else if (!cell.empty) {
                        background = treatmentColor(cell.colorIndex);
                      }
                      return (
                        <div
                          key={cell.wellId}
                          title={`${cell.wellId} — ${cell.label || 'empty'}${
                            cell.isControl ? ' (fixed control)' : ''
                          }\nedge distance ${cell.edgeDistance}, dispense #${cell.dispenseRank + 1}`}
                          className={`${cellSize} border border-white ${
                            cell.isControl ? 'ring-1 ring-inset ring-black/40' : ''
                          }`}
                          style={{ backgroundColor: background }}
                        />
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>

            {/* Legend */}
            <div className="flex flex-wrap gap-x-3 gap-y-1 mt-2">
              {result.legend.map((entry) => (
                <div key={entry.id} className="flex items-center text-[11px] text-gray-700">
                  <span
                    className={`inline-block w-3 h-3 mr-1 rounded-sm ${
                      entry.isControl ? 'ring-1 ring-inset ring-black/40' : ''
                    }`}
                    style={{
                      backgroundColor:
                        entry.isControl && entry.kind
                          ? CONTROL_COLORS[entry.kind]
                          : treatmentColor(entry.colorIndex)
                    }}
                  />
                  {entry.label}
                  <span className="text-gray-400 ml-1">×{entry.wellsPerPlate.toFixed(0)}</span>
                </div>
              ))}
            </div>
          </div>

          {/* Diagnostics */}
          <div className="grid md:grid-cols-2 gap-3">
            <div className="border rounded-md p-3 bg-white">
              <h3 className="font-semibold text-sm mb-2">Treatment-position confounding</h3>
              <table className="w-full text-[11px]">
                <thead>
                  <tr className="text-gray-500 text-left">
                    <th className="font-medium py-1">Covariate</th>
                    <th className="font-medium py-1 text-right">η²</th>
                    <th className="font-medium py-1 text-right">F</th>
                    <th className="font-medium py-1 text-right">p</th>
                    <th className="font-medium py-1" />
                  </tr>
                </thead>
                <tbody>
                  {plate.diagnostics.associations.map((a) => (
                    <tr key={a.covariate} className="border-t">
                      <td className="py-1 pr-2">{a.label}</td>
                      <td className="py-1 text-right font-mono">{a.eta2.toFixed(4)}</td>
                      <td className="py-1 text-right font-mono">{a.f.toFixed(2)}</td>
                      <td className="py-1 text-right font-mono">{a.pValue.toFixed(3)}</td>
                      <td className="py-1 pl-2">
                        <VerdictBadge verdict={a.verdict} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="text-[10px] text-gray-400 mt-1.5">
                η² near 0 means the treatment tells you nothing about where the well sits. A large
                p-value is the desired outcome here.
              </p>
            </div>

            <div className="border rounded-md p-3 bg-white">
              <h3 className="font-semibold text-sm mb-2">Balance (χ² imbalance)</h3>
              <table className="w-full text-[11px]">
                <thead>
                  <tr className="text-gray-500 text-left">
                    <th className="font-medium py-1">Partition</th>
                    <th className="font-medium py-1 text-right">χ²</th>
                    <th className="font-medium py-1 text-right">χ²/df</th>
                    <th className="font-medium py-1 text-right">max dev</th>
                    <th className="font-medium py-1" />
                  </tr>
                </thead>
                <tbody>
                  {[
                    plate.diagnostics.rowBalance,
                    plate.diagnostics.columnBalance,
                    plate.diagnostics.blockBalance,
                    plate.diagnostics.edgeBalance
                  ].map((s) => (
                    <tr key={s.label} className="border-t">
                      <td className="py-1 pr-2">{s.label}</td>
                      <td className="py-1 text-right font-mono">{s.chiSquare.toFixed(2)}</td>
                      <td className="py-1 text-right font-mono">{s.normalized.toFixed(3)}</td>
                      <td className="py-1 text-right font-mono">{s.maxCellDeviation.toFixed(2)}</td>
                      <td className="py-1 pl-2">
                        <VerdictBadge verdict={s.verdict} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="text-[10px] text-gray-400 mt-1.5">
                Rows hold {plate.diagnostics.rowSpread[0]?.min}–
                {Math.max(...plate.diagnostics.rowSpread.map((s) => s.max))} wells of each
                treatment; columns hold{' '}
                {Math.min(...plate.diagnostics.columnSpread.map((s) => s.min))}–
                {Math.max(...plate.diagnostics.columnSpread.map((s) => s.max))}.
              </p>
            </div>

            {plate.diagnostics.groups.length > 0 && (
              <div className="border rounded-md p-3 bg-white md:col-span-2">
                <h3 className="font-semibold text-sm mb-2">Dose curves</h3>
                <table className="w-full text-[11px]">
                  <thead>
                    <tr className="text-gray-500 text-left">
                      <th className="font-medium py-1">Curve</th>
                      <th className="font-medium py-1 text-right">wells</th>
                      <th className="font-medium py-1 text-right">doses</th>
                      <th className="font-medium py-1 text-right">worst |r| (dose vs position)</th>
                      <th className="font-medium py-1">covariate</th>
                      <th className="font-medium py-1 text-right">p</th>
                      <th className="font-medium py-1 text-right">row/col reach</th>
                      <th className="font-medium py-1" />
                    </tr>
                  </thead>
                  <tbody>
                    {plate.diagnostics.groups.map((g) => {
                      const worst = g.doseGradients.reduce<(typeof g.doseGradients)[number] | null>(
                        (m, x) => (m === null || Math.abs(x.r) > Math.abs(m.r) ? x : m),
                        null
                      );
                      return (
                        <tr key={g.groupId} className="border-t">
                          <td className="py-1 pr-2">{g.label}</td>
                          <td className="py-1 text-right font-mono">{g.wellCount}</td>
                          <td className="py-1 text-right font-mono">{g.levelCount}</td>
                          <td className="py-1 text-right font-mono">
                            {worst ? Math.abs(worst.r).toFixed(3) : '—'}
                          </td>
                          <td className="py-1 pl-2 text-gray-500">{worst?.covariate ?? '—'}</td>
                          <td className="py-1 text-right font-mono">
                            {worst ? worst.pValue.toFixed(3) : '—'}
                          </td>
                          <td className="py-1 text-right font-mono">
                            {(g.rowCoverage * 100).toFixed(0)}% / {(g.columnCoverage * 100).toFixed(0)}%
                          </td>
                          <td className="py-1 pl-2">
                            <VerdictBadge verdict={g.verdict} />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                <p className="text-[10px] text-gray-400 mt-1.5">
                  |r| near 0 means the dose ordering carries no positional information, so a plate
                  gradient adds noise to the fitted curve rather than shifting its EC50. A large
                  p-value is the desired outcome here.
                </p>
              </div>
            )}

            <div className="border rounded-md p-3 bg-white">
              <h3 className="font-semibold text-sm mb-2">Control spacing</h3>
              {plate.diagnostics.controlSpacing.length === 0 ? (
                <p className="text-[11px] text-gray-500">No controls configured.</p>
              ) : (
                <table className="w-full text-[11px]">
                  <thead>
                    <tr className="text-gray-500 text-left">
                      <th className="font-medium py-1">Control</th>
                      <th className="font-medium py-1 text-right">n</th>
                      <th className="font-medium py-1 text-right">min gap</th>
                      <th className="font-medium py-1 text-right">rows</th>
                      <th className="font-medium py-1 text-right">cols</th>
                    </tr>
                  </thead>
                  <tbody>
                    {plate.diagnostics.controlSpacing.map((s) => (
                      <tr key={s.controlId} className="border-t">
                        <td className="py-1 pr-2">{s.label}</td>
                        <td className="py-1 text-right font-mono">{s.count}</td>
                        <td className="py-1 text-right font-mono">{s.minPairDistance.toFixed(2)}</td>
                        <td className="py-1 text-right font-mono">
                          {(s.rowCoverage * 100).toFixed(0)}%
                        </td>
                        <td className="py-1 text-right font-mono">
                          {(s.columnCoverage * 100).toFixed(0)}%
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>

            <div className="border rounded-md p-3 bg-white">
              <h3 className="font-semibold text-sm mb-2">Cross-plate decorrelation</h3>
              {result.plates.length < 2 ? (
                <p className="text-[11px] text-gray-500">
                  Single plate — nothing to decorrelate. Increase the plate count to generate
                  distinct replicate layouts.
                </p>
              ) : (
                <>
                  <table className="w-full text-[11px]">
                    <thead>
                      <tr className="text-gray-500 text-left">
                        <th className="font-medium py-1">Pair</th>
                        <th className="font-medium py-1 text-right">agreement</th>
                        <th className="font-medium py-1 text-right">chance</th>
                        <th className="font-medium py-1 text-right">κ</th>
                        <th className="font-medium py-1" />
                      </tr>
                    </thead>
                    <tbody>
                      {result.crossPlate.pairs.map((p) => (
                        <tr key={`${p.plateA}-${p.plateB}`} className="border-t">
                          <td className="py-1 pr-2">
                            {result.config.plateLabels[p.plateA]} ↔{' '}
                            {result.config.plateLabels[p.plateB]}
                          </td>
                          <td className="py-1 text-right font-mono">
                            {(p.agreement * 100).toFixed(1)}%
                          </td>
                          <td className="py-1 text-right font-mono">
                            {(p.expected * 100).toFixed(1)}%
                          </td>
                          <td className="py-1 text-right font-mono">{p.kappa.toFixed(3)}</td>
                          <td className="py-1 pl-2">
                            <VerdictBadge verdict={p.verdict} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <p className="text-[10px] text-gray-400 mt-1.5">
                    κ near 0 means replicate plates agree no more than chance, so a spatial artifact
                    cannot alias identically with a treatment effect across replicates.
                  </p>
                </>
              )}
            </div>
          </div>

          {/* Cost breakdown */}
          <div className="border rounded-md p-3 bg-white">
            <h3 className="font-semibold text-sm mb-2">
              Cost breakdown — total {plate.diagnostics.cost.total.toFixed(5)}
              <span className="font-normal text-gray-400 text-xs ml-2">
                optimized in {result.elapsedMs.toFixed(0)} ms
              </span>
            </h3>
            <div className="grid sm:grid-cols-2 gap-x-4 gap-y-1">
              {COST_TERM_ORDER.map((k) => (
                <div key={k} className="flex items-center justify-between text-[11px]">
                  <span className="text-gray-600">{COST_TERM_LABELS[k]}</span>
                  <span className="font-mono text-gray-800">
                    {plate.diagnostics.cost.terms[k].toFixed(4)}
                    <span className="text-gray-400"> × {weights[k]}</span>
                  </span>
                </div>
              ))}
            </div>
          </div>

          {/* Actions */}
          <div className="flex flex-wrap items-center gap-2 pb-1">
            <button
              onClick={handleApply}
              className="flex items-center px-4 py-2 bg-green-600 text-white rounded hover:bg-green-700 text-sm"
            >
              <Check className="w-4 h-4 mr-1" />
              Apply {result.plates.length > 1 ? `${result.plates.length} plates` : 'layout'}
            </button>
            <button
              onClick={handleCopySummary}
              className="flex items-center px-3 py-2 border rounded bg-white hover:bg-gray-100 text-xs"
            >
              <ClipboardCopy className="w-3.5 h-3.5 mr-1" />
              {copied ? 'Copied' : 'Copy audit summary'}
            </button>
            {onClose && (
              <button
                onClick={onClose}
                className="px-3 py-2 border rounded bg-white hover:bg-gray-100 text-xs ml-auto"
              >
                Cancel
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default RandomizationPanel;
