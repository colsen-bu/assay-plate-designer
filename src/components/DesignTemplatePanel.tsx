"use client";

/**
 * DesignTemplatePanel — download, edit, and upload a run template.
 *
 * A template is one JSON document that carries every setting the designer
 * otherwise collects through drop-downs (see `@/lib/design-template`). This
 * panel is the door to it: download a documented starting point, drop a filled
 * one back in, read the validation report, and apply it to the whole app.
 *
 * Self-contained with respect to app state: everything arrives as props and
 * leaves through `onApply`.
 */

import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ClipboardCopy,
  Download,
  FileJson,
  Info,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import type { CompoundEntry } from '@/lib/compound-import';
import { createDefaultEchoParameters, type EchoRunParameters } from '@/lib/echo-export';
import {
  TEMPLATE_FILENAME,
  createTemplateFromState,
  downloadTemplateFile,
  parseDesignTemplate,
  runDesignTemplateSelfChecks,
  serializeDesignTemplate,
  serializeExampleTemplate,
  serializeStarterTemplate,
  templateToCompoundEntries,
  templateToEchoParameters,
  type DesignTemplate,
  type TemplateIssue,
  type TemplateParseResult,
} from '@/lib/design-template';

/** Props contract. The panel owns no app state. */
export interface DesignTemplatePanelProps {
  /** Plate format currently selected in the designer, used for the starter file. */
  plateType: 96 | 384;
  /**
   * Echo run parameters to capture. Supplied when a template has already been
   * applied; otherwise the application defaults for `plateType` are captured,
   * which is what the export panel would open with anyway.
   */
  currentParams?: EchoRunParameters;
  /** Compound list currently loaded, included when capturing. */
  currentCompounds?: CompoundEntry[];
  /** Called with a validated template when the user applies it. */
  onApply: (template: DesignTemplate) => void;
  onClose?: () => void;
}

const MAX_ISSUES_SHOWN = 80;
/** Refuse anything implausibly large before handing it to `JSON.parse`. */
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

/** Render one validation issue with its dotted path. */
function IssueRow({ issue }: { issue: TemplateIssue }) {
  const Icon = issue.level === 'error' ? XCircle : issue.level === 'warning' ? AlertTriangle : Info;
  const tone =
    issue.level === 'error'
      ? 'text-red-700 bg-red-50 border-red-200'
      : issue.level === 'warning'
        ? 'text-amber-800 bg-amber-50 border-amber-200'
        : 'text-blue-800 bg-blue-50 border-blue-200';
  return (
    <li className={`flex items-start gap-2 border rounded px-2 py-1 text-xs ${tone}`}>
      <Icon className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 break-words">
        {issue.path && <code className="font-mono text-[11px] mr-1 opacity-80">{issue.path}</code>}
        {issue.message}
      </span>
    </li>
  );
}

/** A download button with a one-line explanation of what the file is for. */
function DownloadCard({
  title,
  hint,
  onClick,
}: {
  title: string;
  hint: string;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className="flex flex-col items-start gap-1 text-left border rounded p-2.5 hover:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-300"
    >
      <span className="flex items-center gap-1.5 text-xs font-medium text-gray-800">
        <Download className="w-3.5 h-3.5" aria-hidden="true" />
        {title}
      </span>
      <span className="text-[11px] text-gray-500 leading-snug">{hint}</span>
    </button>
  );
}

/** One line of the "what this template will change" preview. */
function SummaryRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-3 py-0.5 border-b border-gray-100 last:border-0">
      <span className="text-gray-500">{label}</span>
      <span className="text-gray-800 text-right break-words">{value}</span>
    </div>
  );
}

/**
 * Run-template panel.
 *
 * @param props See {@link DesignTemplatePanelProps}.
 */
export const DesignTemplatePanel: React.FC<DesignTemplatePanelProps> = ({
  plateType,
  currentParams,
  currentCompounds,
  onApply,
  onClose,
}) => {
  const [text, setText] = useState('');
  const [fileName, setFileName] = useState('');
  const [readError, setReadError] = useState('');
  const [showChecks, setShowChecks] = useState(false);
  const [copied, setCopied] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const parsed: TemplateParseResult | null = useMemo(() => {
    if (!text.trim()) return null;
    return parseDesignTemplate(text);
  }, [text]);

  const errors = parsed?.issues.filter((i) => i.level === 'error') ?? [];
  const warnings = parsed?.issues.filter((i) => i.level === 'warning') ?? [];
  const selfChecks = useMemo(() => (showChecks ? runDesignTemplateSelfChecks() : []), [showChecks]);

  const readFile = useCallback((file: File) => {
    setReadError('');
    if (file.size > MAX_UPLOAD_BYTES) {
      setReadError(`${file.name} is ${(file.size / 1e6).toFixed(1)} MB, which is too large to be a template.`);
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => setReadError(`Could not read ${file.name}.`);
    reader.onload = () => {
      setFileName(file.name);
      setText(String(reader.result ?? ''));
    };
    reader.readAsText(file);
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      const file = e.dataTransfer.files?.[0];
      if (file) readFile(file);
    },
    [readFile]
  );

  const downloadCurrent = useCallback(() => {
    const template = createTemplateFromState({
      params: currentParams ?? createDefaultEchoParameters(plateType),
      compounds: currentCompounds,
      meta: { name: 'captured_run', description: 'Captured from the current app configuration.' },
    });
    downloadTemplateFile(`current_settings_${TEMPLATE_FILENAME}`, serializeDesignTemplate(template));
  }, [currentParams, currentCompounds, plateType]);

  const copyToClipboard = useCallback(() => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return;
    navigator.clipboard.writeText(serializeExampleTemplate()).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  }, []);

  /** Compact description of what applying this template would change. */
  const summary = useMemo(() => {
    if (!parsed) return null;
    const t = parsed.template;
    const params = templateToEchoParameters(t);
    const doses =
      t.dose.mode === 'fixed'
        ? `${t.dose.fixedConcentrations.filter((c) => c > 0).length} fixed (${t.dose.units})`
        : `${t.dose.steps}-point ${t.dose.dilutionFactor}-fold from ${t.dose.startConcentration} ${t.dose.units}`;
    const rows: { label: string; value: string }[] = [
      { label: 'Plate', value: `${t.plate.format}-well · ${t.plate.destinationPlateTypeName}` },
      {
        label: 'Destination plates',
        value: `${t.plate.numberOfPlates} × ${t.plate.wellVolume} ${t.plate.wellVolumeUnits}/well`,
      },
      { label: 'Compounds', value: t.compounds.length ? `${t.compounds.length} in template` : 'keep current list' },
      { label: 'Dose series', value: doses },
      { label: 'Replicates', value: String(t.echo.replicates) },
      {
        label: 'Transfer limits',
        value: `${params.minTransferVolumeNl}–${params.maxTransferVolumeNl} nL, ${params.dropletVolumeNl} nL droplet`,
      },
      {
        label: 'Intermediate dilution',
        value: t.intermediate.enabled
          ? `${t.intermediate.prepMode === 'echo' ? 'Echo-built' : 'off-instrument'} · ` +
            `${t.intermediate.prepVolume} ${t.intermediate.prepVolumeUnits}/well in ${t.intermediate.plateType} · ` +
            `up to ${t.intermediate.maxTiersPerCompound} tiers/compound`
          : 'off — out-of-range doses are rejected',
      },
      {
        label: 'Backfill',
        value: t.backfill.enabled
          ? `${t.backfill.targetVolume} ${t.backfill.targetVolumeUnits} of ${t.backfill.sampleId}`
          : 'off',
      },
      { label: 'Pick-list columns', value: `${t.export.columnPreset} (${t.export.columns.length})` },
      {
        label: 'Randomized design',
        value: t.randomization.enabled
          ? `${t.randomization.plates} plate(s), ` +
            (t.randomization.doseCurves.enabled
              ? `curves from ${t.randomization.doseCurves.compounds.length || t.compounds.length} compound(s) × dose series`
              : `${t.randomization.treatments.length} treatment(s)`) +
            `, ${t.randomization.controls.length} control set(s)`
          : 'not pre-loaded',
      },
      {
        label: 'Dose curves',
        value: !t.randomization.enabled
          ? 'not pre-loaded'
          : [
              t.randomization.platesPerCurve > 0 && t.randomization.platesPerCurve < t.randomization.plates
                ? `each curve on ${t.randomization.platesPerCurve} of ${t.randomization.plates} plates`
                : `each curve on all ${t.randomization.plates} plate(s)`,
              t.randomization.groupPlacement === 'split-across-plates'
                ? 'one well per dose per plate'
                : t.randomization.groupPlacement === 'keep-together'
                  ? `whole curves per plate${
                      t.randomization.blockMode === 'incomplete'
                        ? `, ${t.randomization.groupsPerPlate} per plate`
                        : ''
                    }`
                  : 'no curve constraint',
            ].join(' · '),
      },
    ];
    return rows;
  }, [parsed]);

  const compoundPreview = useMemo(
    () => (parsed ? templateToCompoundEntries(parsed.template).slice(0, 5) : []),
    [parsed]
  );

  return (
    <div className="flex flex-col gap-4 max-h-[80vh] overflow-y-auto p-4">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="font-semibold text-base">Run template</h3>
          <p className="text-xs text-gray-600 mt-0.5">
            One JSON file that sets the plate, compounds, doses, Echo limits, and randomized design — instead of
            clicking through every panel.
          </p>
        </div>
        {onClose && (
          <button
            onClick={onClose}
            className="p-1 rounded hover:bg-gray-100"
            aria-label="Close template panel"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      {/* ------------------------------------------------------------------ */}
      {/* Get a template                                                      */}
      {/* ------------------------------------------------------------------ */}
      <div className="border rounded p-3">
        <h4 className="font-semibold text-sm mb-2">1 · Get a template</h4>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <DownloadCard
            title="Worked example"
            hint="A complete, valid run: four compounds, 8-point titration, triplicate, DMSO-normalised, randomized. Best starting point."
            onClick={() => downloadTemplateFile(TEMPLATE_FILENAME, serializeExampleTemplate())}
          />
          <DownloadCard
            title={`Blank (${plateType}-well)`}
            hint="Application defaults with an empty compound list, ready to fill in."
            onClick={() => downloadTemplateFile(`blank_${TEMPLATE_FILENAME}`, serializeStarterTemplate(plateType))}
          />
          <DownloadCard
            title="Current settings"
            hint={
              currentCompounds?.length
                ? `The active settings plus the ${currentCompounds.length} imported compound(s), ready to edit and replay.`
                : 'The active settings, ready to edit and replay. Fine-grained Echo options are captured from the Echo Export panel.'
            }
            onClick={downloadCurrent}
          />
        </div>
        <div className="flex flex-wrap items-center gap-3 mt-2.5 text-[11px] text-gray-500">
          <button
            onClick={copyToClipboard}
            className="flex items-center gap-1 text-blue-700 hover:underline"
          >
            {copied ? <Check className="w-3 h-3" /> : <ClipboardCopy className="w-3 h-3" />}
            {copied ? 'Copied' : 'Copy the example to the clipboard'}
          </button>
          <span>
            Every field is documented inside the file, so you can hand it to an LLM and ask for the run you want.
          </span>
        </div>
      </div>

      {/* ------------------------------------------------------------------ */}
      {/* Load a template                                                     */}
      {/* ------------------------------------------------------------------ */}
      <div className="border rounded p-3">
        <h4 className="font-semibold text-sm mb-2">2 · Load a filled-in template</h4>
        <div
          onDrop={handleDrop}
          onDragOver={(e) => e.preventDefault()}
          className="border-2 border-dashed rounded p-4 text-center text-xs text-gray-600 hover:border-blue-300"
        >
          <FileJson className="w-5 h-5 mx-auto mb-1 text-gray-400" aria-hidden="true" />
          <p>Drop a .json template here, or</p>
          <button
            onClick={() => fileInput.current?.click()}
            className="mt-1.5 inline-flex items-center gap-1 px-3 py-1.5 bg-blue-600 text-white rounded hover:bg-blue-700"
          >
            <Upload className="w-3.5 h-3.5" /> Choose file
          </button>
          <input
            ref={fileInput}
            type="file"
            accept=".json,application/json,text/plain"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) readFile(file);
              e.target.value = '';
            }}
          />
          {fileName && <p className="mt-1.5 text-gray-500">Loaded {fileName}</p>}
        </div>

        {readError && (
          <p className="mt-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded px-2 py-1">{readError}</p>
        )}

        <label className="block mt-3 text-xs">
          <span className="text-gray-700">…or paste the template here</span>
          <textarea
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setFileName('');
            }}
            rows={8}
            spellCheck={false}
            placeholder={`{\n  "kind": "assay-plate-design-template",\n  "templateVersion": 1,\n  ...\n}`}
            className="mt-1 w-full font-mono text-[11px] border rounded p-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-300"
          />
        </label>
      </div>

      {/* ------------------------------------------------------------------ */}
      {/* Review and apply                                                    */}
      {/* ------------------------------------------------------------------ */}
      {parsed && (
        <div className="border rounded p-3">
          <div className="flex items-center justify-between mb-2">
            <h4 className="font-semibold text-sm">3 · Review and apply</h4>
            <span
              className={`text-[11px] px-1.5 py-0.5 rounded border ${
                parsed.ok
                  ? 'bg-green-50 text-green-800 border-green-200'
                  : 'bg-red-50 text-red-700 border-red-200'
              }`}
            >
              {parsed.ok
                ? warnings.length
                  ? `valid · ${warnings.length} warning${warnings.length === 1 ? '' : 's'}`
                  : 'valid'
                : `${errors.length} error${errors.length === 1 ? '' : 's'}`}
            </span>
          </div>

          {summary && (
            <div className="text-xs mb-3">
              {summary.map((row) => (
                <SummaryRow key={row.label} label={row.label} value={row.value} />
              ))}
            </div>
          )}

          {compoundPreview.length > 0 && (
            <div className="mb-3 overflow-x-auto">
              <table className="text-[11px] w-full border-collapse">
                <thead>
                  <tr className="text-left text-gray-500">
                    <th className="py-1 pr-2 font-medium">Compound</th>
                    <th className="py-1 pr-2 font-medium">Source</th>
                    <th className="py-1 pr-2 font-medium">Stock</th>
                  </tr>
                </thead>
                <tbody>
                  {compoundPreview.map((c) => (
                    <tr key={c.key} className="border-t border-gray-100">
                      <td className="py-1 pr-2">{c.compoundId}</td>
                      <td className="py-1 pr-2 font-mono">
                        {c.sourcePlateBarcode} {c.sourceWell}
                      </td>
                      <td className="py-1 pr-2">
                        {c.sourceConcentration} {c.sourceConcentrationUnits}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {parsed.template.compounds.length > compoundPreview.length && (
                <p className="text-[11px] text-gray-500 mt-1">
                  …and {parsed.template.compounds.length - compoundPreview.length} more.
                </p>
              )}
            </div>
          )}

          {parsed.issues.length > 0 && (
            <ul className="flex flex-col gap-1 mb-3">
              {parsed.issues.slice(0, MAX_ISSUES_SHOWN).map((issue, i) => (
                <IssueRow key={`${issue.path}-${i}`} issue={issue} />
              ))}
              {parsed.issues.length > MAX_ISSUES_SHOWN && (
                <li className="text-[11px] text-gray-500">
                  …and {parsed.issues.length - MAX_ISSUES_SHOWN} more.
                </li>
              )}
            </ul>
          )}

          <div className="flex flex-wrap gap-2">
            <button
              onClick={() => onApply(parsed.template)}
              disabled={!parsed.ok}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-green-600 text-white rounded hover:bg-green-700 disabled:opacity-40 disabled:cursor-not-allowed"
              title={parsed.ok ? 'Apply every setting in this template' : 'Fix the errors above first'}
            >
              <Check className="w-3.5 h-3.5" /> Apply template
            </button>
            <button
              onClick={() => {
                setText('');
                setFileName('');
              }}
              className="px-3 py-1.5 text-xs border rounded hover:bg-gray-50"
            >
              Clear
            </button>
            {parsed.ok && (
              <button
                onClick={() =>
                  downloadTemplateFile(
                    `normalized_${TEMPLATE_FILENAME}`,
                    serializeDesignTemplate(parsed.template)
                  )
                }
                className="px-3 py-1.5 text-xs border rounded hover:bg-gray-50"
                title="Download this template with defaults filled in and units normalised"
              >
                Download normalised copy
              </button>
            )}
          </div>
        </div>
      )}

      {/* ------------------------------------------------------------------ */}
      {/* Diagnostics                                                         */}
      {/* ------------------------------------------------------------------ */}
      <div className="border rounded p-3">
        <button
          onClick={() => setShowChecks((v) => !v)}
          className="text-xs text-gray-600 hover:text-gray-900"
        >
          {showChecks ? 'Hide' : 'Show'} template self-checks
        </button>
        {showChecks && (
          <ul className="mt-2 flex flex-col gap-1">
            {selfChecks.map((c) => (
              <li
                key={c.name}
                className={`text-[11px] border rounded px-2 py-1 ${
                  c.passed
                    ? 'bg-green-50 border-green-200 text-green-800'
                    : 'bg-red-50 border-red-200 text-red-700'
                }`}
              >
                <span className="font-medium">{c.passed ? 'PASS' : 'FAIL'}</span> · {c.name}
                <span className="text-gray-500"> — {c.detail}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
};

export default DesignTemplatePanel;
