"use client";

/**
 * ExperimentBuilderPanel — describe a qPCR experiment and lay it out.
 *
 * Samples × targets (singleplex or multiplex) × technical replicates, plus NTC
 * and no-RT controls, laid out deterministically by `@/lib/qpcr/layout` and
 * split over several plates when needed. The same settings load from and save
 * to an experiment file (`@/lib/qpcr/experiment-file`).
 *
 * Owns its form state; the result leaves through `onApply`.
 */

import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ClipboardCopy,
  Download,
  Info,
  Plus,
  Trash2,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import { PLATE_CONFIGURATIONS, type PlateFormat, type TargetDef } from '@/lib/types';
import { layoutExperiment, resolveAssays, type LayoutResult } from '@/lib/qpcr/layout';
import {
  EXPERIMENT_FILENAME,
  createDefaultExperiment,
  experimentToSpec,
  parseExperiment,
  serializeExampleExperiment,
  serializeExperiment,
  type Experiment,
} from '@/lib/qpcr/experiment-file';
import {
  QUENCHERS,
  REPORTERS,
  TASK_COLORS,
  defaultTarget,
  isIntercalatingDye,
  paletteColor,
  rgbCss,
  wellIdAt,
  wellTask,
} from '@/lib/qpcr/model';
import { downloadText } from '@/lib/qpcr/export';
import { runQpcrSelfChecks } from '@/lib/qpcr/self-checks';
import type { DocIssue } from '@/lib/template-reader';

export interface ExperimentBuilderPanelProps {
  /** Plate format selected in the planner; used when no experiment is supplied. */
  format: PlateFormat;
  /** Whether the planner's edge-exclusion toggle is on; used when no experiment is supplied. */
  excludeEdgeWells: boolean;
  /** The experiment last applied, so reopening the panel resumes editing it. */
  initial?: Experiment;
  onApply: (result: LayoutResult, experiment: Experiment) => void;
  onClose: () => void;
}

const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;

/** One name per line; tabs (pasted spreadsheet cells) also separate. */
function parseSamples(text: string): string[] {
  return [...new Set(text.split(/[\n\t]/).map((s) => s.trim()).filter(Boolean))];
}

function IssueRow({ level, children }: { level: DocIssue['level']; children: React.ReactNode }) {
  const Icon = level === 'error' ? XCircle : level === 'warning' ? AlertTriangle : Info;
  const tone =
    level === 'error'
      ? 'text-red-700 bg-red-50 border-red-200'
      : level === 'warning'
        ? 'text-amber-800 bg-amber-50 border-amber-200'
        : 'text-blue-800 bg-blue-50 border-blue-200';
  return (
    <li className={`flex items-start gap-2 border rounded px-2 py-1 text-xs ${tone}`}>
      <Icon className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 break-words">{children}</span>
    </li>
  );
}

function Section({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="border rounded p-3">
      <h4 className="font-semibold text-sm">{title}</h4>
      {hint && <p className="text-[11px] text-gray-500 mt-0.5 mb-2">{hint}</p>}
      <div className={hint ? '' : 'mt-2'}>{children}</div>
    </div>
  );
}

function NumberField({
  label,
  value,
  min,
  max,
  onChange,
  disabled,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (v: number) => void;
  disabled?: boolean;
}) {
  return (
    <label className={`flex items-center justify-between gap-2 text-xs ${disabled ? 'opacity-50' : ''}`}>
      <span className="text-gray-700">{label}</span>
      <input
        type="number"
        min={min}
        max={max}
        value={value}
        disabled={disabled}
        onChange={(e) => {
          const n = parseInt(e.target.value, 10);
          if (Number.isFinite(n)) onChange(Math.min(max, Math.max(min, n)));
        }}
        className="w-16 border rounded px-1.5 py-1 text-right"
      />
    </label>
  );
}

/** Small read-only rendering of a laid-out plate. */
function PlatePreview({
  format,
  wells,
  assayIndex,
}: {
  format: PlateFormat;
  wells: LayoutResult['plates'][number]['wells'];
  assayIndex: (targets: string[]) => number;
}) {
  const { rows, cols } = PLATE_CONFIGURATIONS[format];
  const size = format === 384 ? 11 : 20;
  return (
    <div
      className="inline-grid gap-px bg-gray-300 border border-gray-300"
      style={{ gridTemplateColumns: `repeat(${cols}, ${size}px)` }}
    >
      {Array.from({ length: rows * cols }, (_, i) => {
        const id = wellIdAt(Math.floor(i / cols), i % cols);
        const w = wells[id];
        const task = wellTask(w);
        const color = !w
          ? 'white'
          : task === 'unknown'
            ? rgbCss(paletteColor(assayIndex(w.targets ?? [])))
            : rgbCss(TASK_COLORS[task]);
        const title = w
          ? [id, w.sample, (w.targets ?? []).join(' + '), task !== 'unknown' ? task.toUpperCase() : '']
              .filter(Boolean)
              .join(' · ')
          : id;
        return (
          <div
            key={id}
            title={title}
            style={{ width: size, height: size, backgroundColor: color }}
            className="flex items-center justify-center text-[8px] leading-none text-gray-600"
          >
            {format === 96 && task === 'ntc' ? 'N' : format === 96 && task === 'nrt' ? 'R' : ''}
          </div>
        );
      })}
    </div>
  );
}

export const ExperimentBuilderPanel: React.FC<ExperimentBuilderPanelProps> = ({
  format,
  excludeEdgeWells,
  initial,
  onApply,
  onClose,
}) => {
  const [exp, setExp] = useState<Experiment>(() => initial ?? { ...createDefaultExperiment(format), excludeEdgeWells });
  const [samplesText, setSamplesText] = useState(() => exp.samples.join('\n'));
  const [fileIssues, setFileIssues] = useState<DocIssue[]>([]);
  const [fileName, setFileName] = useState('');
  const [copied, setCopied] = useState(false);
  const [previewPlate, setPreviewPlate] = useState(0);
  const [showChecks, setShowChecks] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const update = useCallback((patch: Partial<Experiment>) => setExp((e) => ({ ...e, ...patch })), []);

  const layout = useMemo(() => layoutExperiment(experimentToSpec(exp)), [exp]);
  const assays = useMemo(() => resolveAssays(experimentToSpec(exp)), [exp]);
  const assayIndex = useCallback(
    (targets: string[]) => {
      const key = [...targets].sort().join('\u0000');
      return Math.max(0, assays.findIndex((a) => [...a].sort().join('\u0000') === key));
    },
    [assays]
  );
  const selfChecks = useMemo(() => (showChecks ? runQpcrSelfChecks() : []), [showChecks]);

  const probeTargets = exp.targets.filter((t) => !isIntercalatingDye(t.reporter));
  const references = exp.targets.filter((t) => t.reference);
  const plate = layout.plates[Math.min(previewPlate, Math.max(0, layout.plates.length - 1))];
  const errors = layout.issues.filter((i) => i.level === 'error');

  // --- targets ---------------------------------------------------------------
  const setTarget = (index: number, patch: Partial<TargetDef>) => {
    setExp((e) => {
      const old = e.targets[index];
      const next = { ...old, ...patch };
      if (patch.reporter !== undefined && patch.quencher === undefined) {
        if (isIntercalatingDye(next.reporter)) next.quencher = 'None';
        else if (old.quencher === 'None' && isIntercalatingDye(old.reporter)) next.quencher = 'NFQ-MGB';
      }
      const targets = e.targets.map((t, i) => (i === index ? next : t));
      if (patch.name === undefined || patch.name === old.name) return { ...e, targets };
      const rename = (n: string) => (n === old.name ? next.name : n);
      return {
        ...e,
        targets,
        multiplex: e.multiplex.map((g) => g.map(rename)),
        noRt: { ...e.noRt, targets: e.noRt.targets.map(rename) },
      };
    });
  };

  const addTarget = () => {
    setExp((e) => {
      let n = e.targets.length + 1;
      while (e.targets.some((t) => t.name === `Target ${n}`)) n++;
      const reporter = e.targets.length && !isIntercalatingDye(e.targets[0].reporter) ? 'FAM' : 'SYBR';
      return { ...e, targets: [...e.targets, defaultTarget(`Target ${n}`, reporter)] };
    });
  };

  const removeTarget = (index: number) => {
    setExp((e) => {
      const name = e.targets[index].name;
      return {
        ...e,
        targets: e.targets.filter((_, i) => i !== index),
        multiplex: e.multiplex.map((g) => g.filter((t) => t !== name)).filter((g) => g.length > 0),
        noRt: { ...e.noRt, targets: e.noRt.targets.filter((t) => t !== name) },
      };
    });
  };

  const duplexWithReference = () => {
    const ref = references.find((t) => !isIntercalatingDye(t.reporter));
    if (!ref) return;
    const partners = probeTargets.filter(
      (t) => t.name !== ref.name && t.reporter.trim().toUpperCase() !== ref.reporter.trim().toUpperCase()
    );
    update({ multiplex: partners.map((t) => [t.name, ref.name]) });
  };

  const toggleInGroup = (groupIndex: number, name: string) => {
    setExp((e) => ({
      ...e,
      multiplex: e.multiplex.map((g, i) =>
        i !== groupIndex ? g : g.includes(name) ? g.filter((t) => t !== name) : [...g, name]
      ),
    }));
  };

  // --- files -----------------------------------------------------------------
  const loadText = (text: string, name: string) => {
    const parsed = parseExperiment(text);
    setFileName(name);
    setFileIssues(parsed.issues);
    if (parsed.ok) {
      setExp(parsed.experiment);
      setSamplesText(parsed.experiment.samples.join('\n'));
      setPreviewPlate(0);
    }
  };

  const readFile = (file: File) => {
    if (file.size > MAX_UPLOAD_BYTES) {
      setFileName(file.name);
      setFileIssues([{ level: 'error', path: '', message: `${file.name} is too large to be an experiment file.` }]);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => loadText(String(reader.result ?? ''), file.name);
    reader.onerror = () =>
      setFileIssues([{ level: 'error', path: '', message: `Could not read ${file.name}.` }]);
    reader.readAsText(file);
  };

  const fileBase = (exp.meta.name || 'qpcr_experiment').replace(/[^\w.-]+/g, '_');

  const copyExample = () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return;
    navigator.clipboard.writeText(serializeExampleExperiment()).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  };

  const inputCls = 'border rounded px-1.5 py-1 text-xs w-full';

  return (
    <div className="flex flex-col gap-3 max-h-[85vh] overflow-y-auto p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="font-semibold text-base">Experiment</h3>
          <p className="text-xs text-gray-600 mt-0.5">
            Samples × targets × replicates, with NTC and no-RT controls. The plate is laid out for you, split over
            several plates if needed.
          </p>
        </div>
        <button onClick={onClose} className="p-1 rounded hover:bg-gray-100" aria-label="Close experiment panel">
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Files */}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <button
          onClick={() => fileInput.current?.click()}
          className="flex items-center gap-1 px-2.5 py-1.5 border rounded hover:bg-gray-50"
        >
          <Upload className="w-3.5 h-3.5" /> Load experiment file
        </button>
        <input
          ref={fileInput}
          type="file"
          accept=".json,application/json,text/plain"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) readFile(f);
            e.target.value = '';
          }}
        />
        <button
          onClick={() =>
            downloadText(
              `${fileBase}_${EXPERIMENT_FILENAME}`,
              serializeExperiment({ ...exp, meta: { ...exp.meta, created: exp.meta.created || new Date().toISOString().slice(0, 10) } }),
              'application/json'
            )
          }
          className="flex items-center gap-1 px-2.5 py-1.5 border rounded hover:bg-gray-50"
        >
          <Download className="w-3.5 h-3.5" /> Save experiment file
        </button>
        <button
          onClick={() => loadText(serializeExampleExperiment(), 'worked example')}
          className="px-2.5 py-1.5 border rounded hover:bg-gray-50"
          title="Fill the form with the documented worked example"
        >
          Load worked example
        </button>
        <button onClick={copyExample} className="flex items-center gap-1 text-blue-700 hover:underline">
          {copied ? <Check className="w-3 h-3" /> : <ClipboardCopy className="w-3 h-3" />}
          {copied ? 'Copied' : 'Copy annotated example (for an LLM)'}
        </button>
      </div>
      {fileName && fileIssues.length > 0 && (
        <ul className="flex flex-col gap-1">
          <li className="text-[11px] text-gray-500">{fileName}:</li>
          {fileIssues.map((i, k) => (
            <IssueRow key={k} level={i.level}>
              {i.path && <code className="font-mono text-[11px] mr-1 opacity-80">{i.path}</code>}
              {i.message}
            </IssueRow>
          ))}
        </ul>
      )}

      <label className="flex items-center gap-2 text-xs">
        <span className="text-gray-700 shrink-0">Experiment name</span>
        <input
          value={exp.meta.name}
          onChange={(e) => update({ meta: { ...exp.meta, name: e.target.value } })}
          placeholder="e.g. inflammation_panel"
          className={inputCls}
        />
      </label>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <Section title={`Samples (${exp.samples.length})`} hint="One per line, or paste a column from a spreadsheet. Controls are added automatically.">
          <textarea
            value={samplesText}
            onChange={(e) => {
              setSamplesText(e.target.value);
              update({ samples: parseSamples(e.target.value) });
            }}
            rows={7}
            placeholder={'Control 1\nControl 2\nTreated 1\nTreated 2'}
            className="w-full border rounded p-2 text-xs font-mono"
          />
        </Section>

        <Section title={`Targets (${exp.targets.length})`} hint="Genes measured. Mark housekeeping genes as reference.">
          <datalist id="qpcr-reporters">
            {REPORTERS.map((r) => (
              <option key={r} value={r} />
            ))}
          </datalist>
          <datalist id="qpcr-quenchers">
            {QUENCHERS.map((q) => (
              <option key={q} value={q} />
            ))}
          </datalist>
          {exp.targets.length > 0 && (
            <table className="w-full text-xs mb-2">
              <thead>
                <tr className="text-left text-gray-500">
                  <th className="font-medium pb-1">Name</th>
                  <th className="font-medium pb-1">Reporter</th>
                  <th className="font-medium pb-1">Quencher</th>
                  <th className="font-medium pb-1" title="Reference (housekeeping) gene">Ref</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {exp.targets.map((t, i) => {
                  const dupe = exp.targets.findIndex((o) => o.name === t.name) !== i;
                  return (
                    <tr key={i}>
                      <td className="pr-1 py-0.5">
                        <input
                          value={t.name}
                          onChange={(e) => setTarget(i, { name: e.target.value })}
                          className={`${inputCls} ${dupe || !t.name.trim() ? 'border-red-400' : ''}`}
                          aria-label="Target name"
                        />
                      </td>
                      <td className="pr-1 py-0.5">
                        <input
                          list="qpcr-reporters"
                          value={t.reporter}
                          onChange={(e) => setTarget(i, { reporter: e.target.value })}
                          className={inputCls}
                          aria-label="Reporter dye"
                        />
                      </td>
                      <td className="pr-1 py-0.5">
                        <input
                          list="qpcr-quenchers"
                          value={t.quencher}
                          onChange={(e) => setTarget(i, { quencher: e.target.value })}
                          className={inputCls}
                          aria-label="Quencher"
                        />
                      </td>
                      <td className="py-0.5 text-center">
                        <input
                          type="checkbox"
                          checked={t.reference}
                          onChange={(e) => setTarget(i, { reference: e.target.checked })}
                          aria-label="Reference gene"
                        />
                      </td>
                      <td className="py-0.5 pl-1">
                        <button onClick={() => removeTarget(i)} className="p-1 text-gray-400 hover:text-red-600" aria-label={`Remove ${t.name}`}>
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          <button onClick={addTarget} className="flex items-center gap-1 text-xs text-blue-700 hover:underline">
            <Plus className="w-3.5 h-3.5" /> Add target
          </button>
        </Section>
      </div>

      {probeTargets.length >= 2 && (
        <Section
          title="Multiplex groups"
          hint="Targets that share a well. They need different reporter dyes; SYBR targets always run alone. Targets in no group run as singleplex."
        >
          <div className="flex flex-col gap-1.5">
            {exp.multiplex.map((group, gi) => (
              <div key={gi} className="flex flex-wrap items-center gap-2 text-xs border rounded px-2 py-1">
                <span className="text-gray-500 w-14">Well {gi + 1}</span>
                {probeTargets.map((t) => (
                  <label key={t.name} className="flex items-center gap-1">
                    <input type="checkbox" checked={group.includes(t.name)} onChange={() => toggleInGroup(gi, t.name)} />
                    {t.name} <span className="text-gray-400">({t.reporter})</span>
                  </label>
                ))}
                <button
                  onClick={() => update({ multiplex: exp.multiplex.filter((_, i) => i !== gi) })}
                  className="ml-auto p-1 text-gray-400 hover:text-red-600"
                  aria-label="Remove group"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
          <div className="flex flex-wrap gap-3 mt-2 text-xs">
            <button onClick={() => update({ multiplex: [...exp.multiplex, []] })} className="flex items-center gap-1 text-blue-700 hover:underline">
              <Plus className="w-3.5 h-3.5" /> Add group
            </button>
            {references.some((t) => !isIntercalatingDye(t.reporter)) && (
              <button onClick={duplexWithReference} className="text-blue-700 hover:underline" title="One group per target, each paired with the reference gene">
                Duplex every target with {references.find((t) => !isIntercalatingDye(t.reporter))?.name}
              </button>
            )}
            {exp.multiplex.length > 0 && (
              <button onClick={() => update({ multiplex: [] })} className="text-gray-600 hover:underline">
                All singleplex
              </button>
            )}
          </div>
        </Section>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <Section title="Replicates & controls">
          <div className="flex flex-col gap-1.5">
            <NumberField label="Technical replicates" value={exp.technicalReplicates} min={1} max={12} onChange={(v) => update({ technicalReplicates: v })} />
            <NumberField label="NTC wells per assay (0 = none)" value={exp.ntcReplicates} min={0} max={12} onChange={(v) => update({ ntcReplicates: v })} />
            <label className="flex items-center gap-2 text-xs mt-1">
              <input type="checkbox" checked={exp.noRt.enabled} onChange={(e) => update({ noRt: { ...exp.noRt, enabled: e.target.checked } })} />
              <span className="text-gray-700">No-RT controls (detect genomic DNA)</span>
            </label>
            {exp.noRt.enabled && (
              <div className="pl-5 flex flex-col gap-1.5">
                <NumberField label="No-RT wells per sample" value={exp.noRt.replicates} min={1} max={12} onChange={(v) => update({ noRt: { ...exp.noRt, replicates: v } })} />
                <div className="text-xs">
                  <span className="text-gray-700">Run with</span>
                  <div className="flex flex-wrap gap-x-3 gap-y-1 mt-1">
                    {exp.targets.map((t) => (
                      <label key={t.name} className="flex items-center gap-1">
                        <input
                          type="checkbox"
                          checked={exp.noRt.targets.includes(t.name)}
                          onChange={(e) =>
                            update({
                              noRt: {
                                ...exp.noRt,
                                targets: e.target.checked
                                  ? [...exp.noRt.targets, t.name]
                                  : exp.noRt.targets.filter((n) => n !== t.name),
                              },
                            })
                          }
                        />
                        {t.name}
                      </label>
                    ))}
                  </div>
                  {exp.noRt.targets.length === 0 && (
                    <p className="text-[11px] text-gray-500 mt-1">None ticked: one assay, preferring the reference gene.</p>
                  )}
                </div>
              </div>
            )}
          </div>
        </Section>

        <Section title="Layout">
          <div className="flex flex-col gap-2 text-xs">
            <label className="flex items-center justify-between gap-2">
              <span className="text-gray-700">Plate</span>
              <select value={exp.format} onChange={(e) => update({ format: Number(e.target.value) as PlateFormat })} className="border rounded px-1.5 py-1">
                <option value={96}>96-well</option>
                <option value={384}>384-well</option>
              </select>
            </label>
            <label className="flex items-center justify-between gap-2">
              <span className="text-gray-700">Keep together</span>
              <select value={exp.ordering} onChange={(e) => update({ ordering: e.target.value as Experiment['ordering'] })} className="border rounded px-1.5 py-1">
                <option value="by-sample">each sample&rsquo;s assays</option>
                <option value="by-target">each assay&rsquo;s samples</option>
              </select>
            </label>
            <label className="flex items-center justify-between gap-2">
              <span className="text-gray-700">Fill direction</span>
              <select value={exp.fillDirection} onChange={(e) => update({ fillDirection: e.target.value as Experiment['fillDirection'] })} className="border rounded px-1.5 py-1">
                <option value="row">across rows (A1, A2…)</option>
                <option value="column">down columns (A1, B1…)</option>
              </select>
            </label>
            <label className="flex items-center justify-between gap-2">
              <span className="text-gray-700" title="Used only when the experiment needs more than one plate">If it needs several plates</span>
              <select value={exp.multiPlate} onChange={(e) => update({ multiPlate: e.target.value as Experiment['multiPlate'] })} className="border rounded px-1.5 py-1">
                <option value="sample-maximization">all samples on every plate</option>
                <option value="gene-maximization">all targets on every plate</option>
              </select>
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={exp.excludeEdgeWells} onChange={(e) => update({ excludeEdgeWells: e.target.checked })} />
              <span className="text-gray-700">Leave edge wells empty</span>
            </label>
          </div>
        </Section>
      </div>

      {/* Preview */}
      <div className="border rounded p-3">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
          <h4 className="font-semibold text-sm">Preview</h4>
          {layout.plates.length > 0 && (
            <span className="text-xs text-gray-600">
              {layout.reactions} reactions on {layout.plates.length} plate{layout.plates.length > 1 ? 's' : ''} ·{' '}
              {layout.wellsPerPlate} usable wells per plate
            </span>
          )}
        </div>
        {layout.plates.length > 1 && (
          <div className="flex flex-wrap gap-1 mb-2">
            {layout.plates.map((p, i) => (
              <button
                key={i}
                onClick={() => setPreviewPlate(i)}
                className={`px-2 py-0.5 text-xs rounded border ${i === previewPlate ? 'bg-gray-800 text-white' : 'hover:bg-gray-50'}`}
                title={`${p.samples.length} samples · ${p.assays.map((a) => a.join('+')).join(', ')}`}
              >
                Plate {i + 1} ({p.usedWells})
              </button>
            ))}
          </div>
        )}
        {plate && (
          <div className="overflow-x-auto">
            <PlatePreview format={exp.format} wells={plate.wells} assayIndex={assayIndex} />
            <div className="flex flex-wrap gap-x-3 gap-y-1 mt-2 text-[11px] text-gray-600">
              {assays.map((a, i) => (
                <span key={i} className="flex items-center gap-1">
                  <span className="inline-block w-3 h-3 border" style={{ backgroundColor: rgbCss(paletteColor(i)) }} />
                  {a.join(' + ')}
                </span>
              ))}
              <span className="flex items-center gap-1">
                <span className="inline-block w-3 h-3 border" style={{ backgroundColor: rgbCss(TASK_COLORS.ntc) }} /> NTC
              </span>
              {exp.noRt.enabled && (
                <span className="flex items-center gap-1">
                  <span className="inline-block w-3 h-3 border" style={{ backgroundColor: rgbCss(TASK_COLORS.nrt) }} /> No-RT
                </span>
              )}
            </div>
          </div>
        )}
        {layout.issues.length > 0 && (
          <ul className="flex flex-col gap-1 mt-2">
            {layout.issues.map((i, k) => (
              <IssueRow key={k} level={i.level}>
                {i.message}
              </IssueRow>
            ))}
          </ul>
        )}

        <div className="flex flex-wrap items-center gap-2 mt-3">
          <button
            onClick={() => onApply(layout, exp)}
            disabled={!layout.plates.length || errors.length > 0}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-green-600 text-white rounded hover:bg-green-700 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <Check className="w-3.5 h-3.5" /> Apply to plate
          </button>
          <span className="text-[11px] text-gray-500">
            Replaces the current plate
            {layout.plates.length > 1 ? `; plates 2–${layout.plates.length} are added to Saved plates` : ''}. Undo with ⌘/Ctrl+Z.
          </span>
        </div>
      </div>

      <div className="border rounded p-3">
        <button onClick={() => setShowChecks((v) => !v)} className="text-xs text-gray-600 hover:text-gray-900">
          {showChecks ? 'Hide' : 'Show'} self-checks
        </button>
        {showChecks && (
          <ul className="mt-2 flex flex-col gap-1">
            {selfChecks.map((c) => (
              <li
                key={c.name}
                className={`text-[11px] border rounded px-2 py-1 ${c.passed ? 'bg-green-50 border-green-200 text-green-800' : 'bg-red-50 border-red-200 text-red-700'}`}
              >
                <span className="font-medium">{c.passed ? 'PASS' : 'FAIL'}</span> · {c.name}
                {!c.passed && <span className="text-gray-500"> — {c.detail}</span>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
};

export default ExperimentBuilderPanel;
