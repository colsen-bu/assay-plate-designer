"use client";

/**
 * EchoExportPanel — self-contained Echo Cherry Pick export UI.
 *
 * Collects destination-plate parameters, builds the pick list live, surfaces
 * every validation error/warning, previews the transfers, and downloads the
 * Echo CSV plus its companion survey and summary files.
 *
 * Designed to be rendered inside a modal by the parent. Holds no app-global
 * state — plate type, the current plate layout, and the compound list all
 * arrive as props.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Download,
  FileJson,
  FileText,
  Info,
  Settings2,
  Table2,
  X,
  XCircle,
} from 'lucide-react';
import type { Well } from '@/lib/types';
import {
  CONCENTRATION_UNITS,
  VOLUME_UNITS,
  type CompoundEntry,
  type ConcentrationUnit,
  type VolumeUnit,
  type WellFormat,
} from '@/lib/compound-import';
import {
  DEFAULT_DESTINATION_PLATE_TYPES,
  DESTINATION_PLATE_TYPE_SUGGESTIONS,
  ECHO_COLUMN_DEFS,
  ECHO_COLUMN_KEYS,
  ECHO_COLUMN_PRESETS,
  ECHO_SOURCE_PLATE_TYPES,
  buildPickList,
  buildPickListFromPlateLayout,
  createDefaultEchoParameters,
  downloadTextFile,
  expandDoseSeries,
  formatVolumeNl,
  serializePickListCsv,
  serializeSourceUsageCsv,
  serializeSurveyCsv,
  serializeTransferSummary,
  type EchoColumnKey,
  type EchoIssue,
  type EchoRunParameters,
} from '@/lib/echo-export';
import {
  serializeIntermediateMapCsv,
  serializeIntermediatePrepWorksheet,
} from '@/lib/intermediate-dilution';
import {
  TEMPLATE_FILENAME,
  createTemplateFromState,
  downloadTemplateFile,
  serializeDesignTemplate,
  type TemplateExport,
} from '@/lib/design-template';

export interface EchoExportPanelProps {
  /** Destination plate format currently selected in the designer. */
  plateType: 96 | 384;
  /**
   * Current plate layout from the designer, keyed by compact well ID (`A1`).
   * Optional: the user may build the pick list purely from the compound list.
   */
  wells?: Record<string, Well>;
  /** Compound list imported through `CompoundImportPanel`. */
  compounds?: CompoundEntry[];
  /**
   * Run parameters to open with, supplied when a run template has been applied.
   * Absent, the panel starts from `createDefaultEchoParameters(plateType)`.
   */
  initialParams?: EchoRunParameters;
  /** File-level export choices to open with, from the same template. */
  initialExport?: TemplateExport;
  /** Optional close handler; when supplied a Close button is rendered. */
  onClose?: () => void;
}

/** Where destination wells and concentrations come from. */
type SourceMode = 'compounds' | 'layout';

const MAX_PREVIEW_ROWS = 60;
const MAX_ISSUES_SHOWN = 60;

/** Clamp a number into a range. Local to this file by design. */
function clampNum(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/** Small labelled field wrapper used throughout the parameter form. */
function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="text-xs flex flex-col gap-1">
      <span className="text-gray-700">{label}</span>
      {children}
      {hint && <span className="text-[10px] text-gray-500">{hint}</span>}
    </label>
  );
}

/** Render one validation issue. */
function IssueRow({ issue }: { issue: EchoIssue }) {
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
      <span className="min-w-0 break-words">{issue.message}</span>
    </li>
  );
}

/**
 * Echo Cherry Pick export panel.
 *
 * @param props See {@link EchoExportPanelProps}.
 */
export const EchoExportPanel: React.FC<EchoExportPanelProps> = ({
  plateType,
  wells,
  compounds,
  initialParams,
  initialExport,
  onClose,
}) => {
  const compoundList = useMemo(() => compounds ?? [], [compounds]);
  const hasLayout = useMemo(
    () => Object.values(wells ?? {}).some((w) => w && w.compound && String(w.compound).trim()),
    [wells]
  );

  // A template may ask for 'layout', but that mode is unusable until the plate
  // actually holds compounds, so fall back rather than starting in a dead mode.
  const [sourceMode, setSourceMode] = useState<SourceMode>(() =>
    initialExport?.sourceMode === 'layout' && hasLayout ? 'layout' : 'compounds'
  );
  const [params, setParams] = useState<EchoRunParameters>(() => {
    const defaults = createDefaultEchoParameters(plateType);
    // Merge rather than trust: a template written against an older schema can
    // arrive without a section this form dereferences while rendering.
    const base: EchoRunParameters = initialParams
      ? {
          ...defaults,
          ...initialParams,
          dose: { ...defaults.dose, ...initialParams.dose },
          backfill: { ...defaults.backfill, ...initialParams.backfill },
          intermediateDilution: {
            ...defaults.intermediateDilution,
            ...initialParams.intermediateDilution,
            diluent: {
              ...defaults.intermediateDilution.diluent,
              ...initialParams.intermediateDilution?.diluent,
            },
          },
        }
      : defaults;
    // A template applied before the designer's plate format was changed would
    // otherwise build a pick list for the wrong format while the read-only
    // field above shows the new one. The designer's format wins.
    if (base.destinationPlateType === plateType) return base;
    return {
      ...base,
      destinationPlateType: plateType,
      destinationPlateTypeName: DEFAULT_DESTINATION_PLATE_TYPES[plateType],
      destinationWellVolume: plateType === 384 ? 40 : 200,
    };
  });
  const [barcodeText, setBarcodeText] = useState(() => (initialParams?.destinationPlateBarcodes ?? []).join(', '));
  const [excludedText, setExcludedText] = useState(() => (initialParams?.excludedWells ?? []).join(', '));
  const [presetKey, setPresetKey] = useState<string>(() => initialExport?.columnPreset ?? 'standard');
  const [customColumns, setCustomColumns] = useState<EchoColumnKey[]>(
    () => initialExport?.columns ?? ECHO_COLUMN_PRESETS.standard.columns
  );
  const [filePrefix, setFilePrefix] = useState(() => initialExport?.filePrefix ?? 'echo_cherry_pick');
  const [showColumnConfig, setShowColumnConfig] = useState(false);
  const [volumeHeaderUnit, setVolumeHeaderUnit] = useState(() => initialExport?.volumeHeaderIncludesUnit ?? false);

  // Keep destination plate format in sync with the designer's plate type, but
  // only when it actually changes: on mount the parameters already agree, and
  // resetting them here would overwrite the values a run template supplied.
  const lastPlateType = useRef(plateType);
  useEffect(() => {
    if (lastPlateType.current === plateType) return;
    lastPlateType.current = plateType;
    setParams((p) => ({
      ...p,
      destinationPlateType: plateType,
      destinationPlateTypeName: DEFAULT_DESTINATION_PLATE_TYPES[plateType],
      destinationWellVolume: plateType === 384 ? 40 : 200,
    }));
  }, [plateType]);

  /** Patch a subset of the run parameters. */
  const update = <K extends keyof EchoRunParameters>(key: K, value: EchoRunParameters[K]) =>
    setParams((p) => ({ ...p, [key]: value }));

  /** Patch a subset of the dose spec. */
  const updateDose = <K extends keyof EchoRunParameters['dose']>(key: K, value: EchoRunParameters['dose'][K]) =>
    setParams((p) => ({ ...p, dose: { ...p.dose, [key]: value } }));

  /** Patch a subset of the backfill config. */
  const updateBackfill = <K extends keyof EchoRunParameters['backfill']>(
    key: K,
    value: EchoRunParameters['backfill'][K]
  ) => setParams((p) => ({ ...p, backfill: { ...p.backfill, [key]: value } }));

  /** Patch a subset of the intermediate-dilution config. */
  const updateIntermediate = <K extends keyof EchoRunParameters['intermediateDilution']>(
    key: K,
    value: EchoRunParameters['intermediateDilution'][K]
  ) =>
    setParams((p) => ({
      ...p,
      intermediateDilution: { ...p.intermediateDilution, [key]: value },
    }));

  /** Patch a subset of the intermediate diluent source. */
  const updateDiluent = <K extends keyof EchoRunParameters['intermediateDilution']['diluent']>(
    key: K,
    value: EchoRunParameters['intermediateDilution']['diluent'][K]
  ) =>
    setParams((p) => ({
      ...p,
      intermediateDilution: {
        ...p.intermediateDilution,
        diluent: { ...p.intermediateDilution.diluent, [key]: value },
      },
    }));

  /** Parameters with the free-text barcode/exclusion fields folded in. */
  const effectiveParams: EchoRunParameters = useMemo(
    () => ({
      ...params,
      destinationPlateBarcodes: barcodeText
        .split(/[,\n]/)
        .map((s) => s.trim())
        .filter(Boolean),
      excludedWells: excludedText
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    }),
    [params, barcodeText, excludedText]
  );

  const result = useMemo(() => {
    if (sourceMode === 'layout') {
      return buildPickListFromPlateLayout(wells ?? {}, compoundList, effectiveParams);
    }
    return buildPickList(compoundList, effectiveParams);
  }, [sourceMode, wells, compoundList, effectiveParams]);

  const columns = presetKey === 'custom' ? customColumns : ECHO_COLUMN_PRESETS[presetKey].columns;
  const dosePoints = useMemo(() => expandDoseSeries(effectiveParams.dose), [effectiveParams.dose]);

  const errors = result.issues.filter((i) => i.level === 'error');
  const warnings = result.issues.filter((i) => i.level === 'warning');
  const canExport = result.transfers.length > 0;

  const download = (
    kind: 'picklist' | 'survey' | 'usage' | 'summary' | 'prep' | 'intermediate-map' | 'prep-worksheet'
  ) => {
    const stamp = new Date().toISOString().slice(0, 10);
    const base = `${filePrefix || 'echo_cherry_pick'}_${stamp}`;
    if (kind === 'prep') {
      downloadTextFile(
        `${base}_intermediate_prep.csv`,
        serializePickListCsv(result.preparationTransfers, {
          columns,
          volumeHeaderIncludesUnit: volumeHeaderUnit,
        })
      );
    } else if (kind === 'intermediate-map') {
      downloadTextFile(`${base}_intermediate_map.csv`, serializeIntermediateMapCsv(result.dilutionPlan));
    } else if (kind === 'prep-worksheet') {
      downloadTextFile(
        `${base}_intermediate_worksheet.csv`,
        serializeIntermediatePrepWorksheet(
          result.dilutionPlan,
          effectiveParams.intermediateDilution.diluent.sampleId
        )
      );
    } else if (kind === 'picklist') {
      downloadTextFile(
        `${base}.csv`,
        serializePickListCsv(result.transfers, { columns, volumeHeaderIncludesUnit: volumeHeaderUnit })
      );
    } else if (kind === 'survey') {
      downloadTextFile(`${base}_survey.csv`, serializeSurveyCsv(result, effectiveParams));
    } else if (kind === 'usage') {
      downloadTextFile(`${base}_source_usage.csv`, serializeSourceUsageCsv(result));
    } else {
      downloadTextFile(`${base}_summary.txt`, serializeTransferSummary(result, effectiveParams), 'text/plain;charset=utf-8');
    }
  };

  /**
   * Capture the form as it stands into a run template, so a configuration that
   * was arrived at by clicking can be saved, edited, and replayed.
   */
  const downloadAsTemplate = () => {
    const template = createTemplateFromState({
      params: effectiveParams,
      compounds: compoundList,
      export: { sourceMode, columnPreset: presetKey, columns, filePrefix, volumeHeaderIncludesUnit: volumeHeaderUnit },
      meta: { name: filePrefix, description: 'Captured from the Echo export panel.' },
    });
    downloadTemplateFile(`${filePrefix || 'echo_cherry_pick'}_${TEMPLATE_FILENAME}`, serializeDesignTemplate(template));
  };

  const toggleColumn = (key: EchoColumnKey) => {
    setPresetKey('custom');
    setCustomColumns((prev) => {
      const base = presetKey === 'custom' ? prev : ECHO_COLUMN_PRESETS[presetKey].columns;
      return base.includes(key) ? base.filter((k) => k !== key) : [...base, key];
    });
  };

  return (
    <div className="flex flex-col gap-4 max-h-[80vh] overflow-y-auto p-1">
      <div className="flex items-center justify-between">
        <h3 className="font-semibold text-base">Export Echo Cherry Pick files</h3>
        <span className="text-xs text-gray-600">
          {compoundList.length} compound{compoundList.length === 1 ? '' : 's'} loaded
        </span>
      </div>

      {compoundList.length === 0 && (
        <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded px-2 py-1">
          No compound list imported yet. Import one first so source plate barcodes, wells, and stock concentrations are
          known.
        </p>
      )}

      {/* ------------------------------------------------------------------ */}
      {/* Layout source                                                       */}
      {/* ------------------------------------------------------------------ */}
      <div className="border rounded p-3">
        <h4 className="font-semibold text-sm mb-2">Destination layout source</h4>
        <div className="flex flex-col sm:flex-row gap-3 text-xs">
          <label className="flex items-start gap-2">
            <input
              type="radio"
              checked={sourceMode === 'compounds'}
              onChange={() => setSourceMode('compounds')}
              className="mt-0.5"
            />
            <span>
              <span className="font-medium">Generate from the compound list</span>
              <br />
              <span className="text-gray-500">Every compound × dose × replicate is laid out automatically.</span>
            </span>
          </label>
          <label className="flex items-start gap-2">
            <input
              type="radio"
              checked={sourceMode === 'layout'}
              onChange={() => setSourceMode('layout')}
              disabled={!hasLayout}
              className="mt-0.5"
            />
            <span>
              <span className={`font-medium ${hasLayout ? '' : 'text-gray-400'}`}>Use the current plate layout</span>
              <br />
              <span className="text-gray-500">
                {hasLayout
                  ? 'Wells keep their designed positions and concentrations; sources are matched by compound name.'
                  : 'No compounds placed on the plate yet.'}
              </span>
            </span>
          </label>
        </div>
      </div>

      {/* ------------------------------------------------------------------ */}
      {/* Destination plate parameters                                        */}
      {/* ------------------------------------------------------------------ */}
      <div className="border rounded p-3">
        <h4 className="font-semibold text-sm mb-2">Destination plate</h4>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <Field label="Plate format" hint="Follows the designer's plate type.">
            <input value={`${plateType}-well`} readOnly className="border rounded px-1.5 py-1 bg-gray-50 text-gray-600" />
          </Field>
          <Field label="Echo plate type" hint="Must match your Echo plate library.">
            <input
              list="echo-dest-plate-types"
              value={params.destinationPlateTypeName}
              onChange={(e) => update('destinationPlateTypeName', e.target.value)}
              className="border rounded px-1.5 py-1"
            />
            <datalist id="echo-dest-plate-types">
              {DESTINATION_PLATE_TYPE_SUGGESTIONS[plateType].map((t) => (
                <option key={t} value={t} />
              ))}
            </datalist>
          </Field>
          <Field label="Number of plates">
            <input
              type="number"
              min={1}
              max={200}
              value={params.numberOfDestinationPlates}
              onChange={(e) => update('numberOfDestinationPlates', clampNum(Number(e.target.value), 1, 200))}
              className="border rounded px-1.5 py-1"
            />
          </Field>
          <Field label="Assay volume / well">
            <div className="flex gap-1">
              <input
                type="number"
                min={0}
                step="any"
                value={params.destinationWellVolume}
                onChange={(e) => update('destinationWellVolume', Number(e.target.value))}
                className="border rounded px-1.5 py-1 w-full min-w-0"
              />
              <select
                value={params.destinationWellVolumeUnits}
                onChange={(e) => update('destinationWellVolumeUnits', e.target.value as VolumeUnit)}
                className="border rounded px-1 py-1"
              >
                {VOLUME_UNITS.map((u) => (
                  <option key={u} value={u}>
                    {u}
                  </option>
                ))}
              </select>
            </div>
          </Field>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-2">
          <Field label="Destination barcodes" hint="Comma or newline separated; missing ones are auto-numbered.">
            <input
              value={barcodeText}
              onChange={(e) => setBarcodeText(e.target.value)}
              placeholder="ASSAY001, ASSAY002"
              className="border rounded px-1.5 py-1"
            />
          </Field>
          <Field label="Barcode prefix" hint="Used to generate any barcodes you did not type.">
            <input
              value={params.barcodePrefix}
              onChange={(e) => update('barcodePrefix', e.target.value)}
              className="border rounded px-1.5 py-1"
            />
          </Field>
        </div>

        {sourceMode === 'compounds' && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mt-2">
            <Field label="Fill direction">
              <select
                value={params.fillDirection}
                onChange={(e) => update('fillDirection', e.target.value as 'row' | 'column')}
                className="border rounded px-1.5 py-1"
              >
                <option value="column">Down columns (A1, B1, C1…)</option>
                <option value="row">Across rows (A1, A2, A3…)</option>
              </select>
            </Field>
            <Field label="Start well">
              <input
                value={params.startWell}
                onChange={(e) => update('startWell', e.target.value)}
                className="border rounded px-1.5 py-1"
              />
            </Field>
            <Field label="Replicates">
              <input
                type="number"
                min={1}
                max={96}
                value={params.replicates}
                onChange={(e) => update('replicates', clampNum(Number(e.target.value), 1, 96))}
                className="border rounded px-1.5 py-1"
              />
            </Field>
            <Field label="Group by">
              <select
                value={params.groupBy}
                onChange={(e) => update('groupBy', e.target.value as 'compound' | 'dose')}
                className="border rounded px-1.5 py-1"
              >
                <option value="compound">Compound, then dose</option>
                <option value="dose">Dose, then compound</option>
              </select>
            </Field>
            <Field label="Excluded wells" hint="Reserved control wells, comma separated.">
              <input
                value={excludedText}
                onChange={(e) => setExcludedText(e.target.value)}
                placeholder="A1, A2, P23, P24"
                className="border rounded px-1.5 py-1"
              />
            </Field>
          </div>
        )}
      </div>

      {/* ------------------------------------------------------------------ */}
      {/* Dose series                                                         */}
      {/* ------------------------------------------------------------------ */}
      {sourceMode === 'compounds' && (
        <div className="border rounded p-3">
          <h4 className="font-semibold text-sm mb-2">Final concentrations</h4>
          <div className="flex gap-3 text-xs mb-2">
            <label className="flex items-center gap-1">
              <input
                type="radio"
                checked={params.dose.mode === 'titration'}
                onChange={() => updateDose('mode', 'titration')}
              />
              Titration series
            </label>
            <label className="flex items-center gap-1">
              <input type="radio" checked={params.dose.mode === 'fixed'} onChange={() => updateDose('mode', 'fixed')} />
              Fixed concentration(s)
            </label>
          </div>

          {params.dose.mode === 'titration' ? (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <Field label="Start (top) concentration">
                <input
                  type="number"
                  min={0}
                  step="any"
                  value={params.dose.startConcentration}
                  onChange={(e) => updateDose('startConcentration', Number(e.target.value))}
                  className="border rounded px-1.5 py-1"
                />
              </Field>
              <Field label="Units">
                <select
                  value={params.dose.units}
                  onChange={(e) => updateDose('units', e.target.value as ConcentrationUnit)}
                  className="border rounded px-1.5 py-1"
                >
                  {CONCENTRATION_UNITS.map((u) => (
                    <option key={u} value={u}>
                      {u}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Dilution factor">
                <input
                  type="number"
                  min={1.01}
                  step="any"
                  value={params.dose.dilutionFactor}
                  onChange={(e) => updateDose('dilutionFactor', Number(e.target.value))}
                  className="border rounded px-1.5 py-1"
                />
              </Field>
              <Field label="Number of points">
                <input
                  type="number"
                  min={1}
                  max={48}
                  value={params.dose.steps}
                  onChange={(e) => updateDose('steps', clampNum(Number(e.target.value), 1, 48))}
                  className="border rounded px-1.5 py-1"
                />
              </Field>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <Field label="Concentrations" hint="Comma separated.">
                <input
                  value={params.dose.fixedConcentrations.join(', ')}
                  onChange={(e) =>
                    updateDose(
                      'fixedConcentrations',
                      e.target.value
                        .split(',')
                        .map((s) => Number(s.trim()))
                        .filter((n) => Number.isFinite(n))
                    )
                  }
                  className="border rounded px-1.5 py-1"
                />
              </Field>
              <Field label="Units">
                <select
                  value={params.dose.units}
                  onChange={(e) => updateDose('units', e.target.value as ConcentrationUnit)}
                  className="border rounded px-1.5 py-1"
                >
                  {CONCENTRATION_UNITS.map((u) => (
                    <option key={u} value={u}>
                      {u}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
          )}

          <p className="text-[11px] text-gray-600 mt-2">
            Dose points: {dosePoints.map((d) => Number(d.concentration.toPrecision(4))).join(', ')}{' '}
            {params.dose.units}
          </p>
        </div>
      )}

      {/* ------------------------------------------------------------------ */}
      {/* Instrument limits                                                   */}
      {/* ------------------------------------------------------------------ */}
      <div className="border rounded p-3">
        <h4 className="font-semibold text-sm mb-2">Transfer limits &amp; source fluid</h4>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <Field label="Droplet volume (nL)" hint="Echo quantum; all volumes are rounded to it.">
            <input
              type="number"
              min={0.1}
              step="any"
              value={params.dropletVolumeNl}
              onChange={(e) => update('dropletVolumeNl', Number(e.target.value))}
              className="border rounded px-1.5 py-1"
            />
          </Field>
          <Field label="Min transfer (nL)">
            <input
              type="number"
              min={0}
              step="any"
              value={params.minTransferVolumeNl}
              onChange={(e) => update('minTransferVolumeNl', Number(e.target.value))}
              className="border rounded px-1.5 py-1"
            />
          </Field>
          <Field label="Max transfer (nL)">
            <input
              type="number"
              min={0}
              step="any"
              value={params.maxTransferVolumeNl}
              onChange={(e) => update('maxTransferVolumeNl', Number(e.target.value))}
              className="border rounded px-1.5 py-1"
            />
          </Field>
          <Field label="Default source fluid type">
            <select
              value={params.defaultSourcePlateType}
              onChange={(e) => update('defaultSourcePlateType', e.target.value)}
              className="border rounded px-1.5 py-1"
            >
              {ECHO_SOURCE_PLATE_TYPES.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Source dead volume" hint="Used when the fluid type is not recognised.">
            <div className="flex gap-1">
              <input
                type="number"
                min={0}
                step="any"
                value={params.sourceDeadVolume}
                onChange={(e) => update('sourceDeadVolume', Number(e.target.value))}
                className="border rounded px-1.5 py-1 w-full min-w-0"
              />
              <select
                value={params.sourceDeadVolumeUnits}
                onChange={(e) => update('sourceDeadVolumeUnits', e.target.value as VolumeUnit)}
                className="border rounded px-1 py-1"
              >
                {VOLUME_UNITS.map((u) => (
                  <option key={u} value={u}>
                    {u}
                  </option>
                ))}
              </select>
            </div>
          </Field>
          <Field label="Well label format" hint="Most Echo software expects A01.">
            <select
              value={params.wellFormat}
              onChange={(e) => update('wellFormat', e.target.value as WellFormat)}
              className="border rounded px-1.5 py-1"
            >
              <option value="padded">Zero-padded (A01)</option>
              <option value="compact">Compact (A1)</option>
            </select>
          </Field>
          <Field label="Vehicle warning (%)" hint="Warn above this % of well volume.">
            <input
              type="number"
              min={0}
              step="any"
              value={params.maxVehicleFractionPercent}
              onChange={(e) => update('maxVehicleFractionPercent', Number(e.target.value))}
              className="border rounded px-1.5 py-1"
            />
          </Field>
          <label className="text-xs flex items-center gap-2 mt-5">
            <input
              type="checkbox"
              checked={params.splitLargeTransfers}
              onChange={(e) => update('splitLargeTransfers', e.target.checked)}
            />
            Split transfers above the maximum
          </label>
        </div>
      </div>

      {/* ------------------------------------------------------------------ */}
      {/* Intermediate dilution                                               */}
      {/* ------------------------------------------------------------------ */}
      <div className="border rounded p-3">
        <label className="font-semibold text-sm flex items-center gap-2 mb-2">
          <input
            type="checkbox"
            checked={params.intermediateDilution.enabled}
            onChange={(e) => updateIntermediate('enabled', e.target.checked)}
          />
          Intermediate dilution plates (reach doses below the minimum transfer)
        </label>
        <p className="text-[11px] text-gray-500 mb-2">
          The Echo dilutes by varying transfer volume, so one stock only spans{' '}
          {formatVolumeNl(effectiveParams.maxTransferVolumeNl)} ÷{' '}
          {formatVolumeNl(effectiveParams.minTransferVolumeNl)} ={' '}
          {Math.round(effectiveParams.maxTransferVolumeNl / Math.max(effectiveParams.minTransferVolumeNl, 0.0001))}
          -fold of dose range. Anything below that window is routed through pre-diluted wells,
          planned here and built by a separate pick list that runs first.
        </p>
        {params.intermediateDilution.enabled && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <Field label="Preparation">
              <select
                value={params.intermediateDilution.prepMode}
                onChange={(e) => updateIntermediate('prepMode', e.target.value as 'echo' | 'manual')}
                className="border rounded px-1.5 py-1 w-full"
              >
                <option value="echo">Built by the Echo</option>
                <option value="manual">Made off-instrument</option>
              </select>
            </Field>
            <Field label="Intermediate plate type" hint="Its dead volume is subtracted from the volume per well.">
              <select
                value={params.intermediateDilution.plateType}
                onChange={(e) => updateIntermediate('plateType', e.target.value)}
                className="border rounded px-1.5 py-1 w-full"
              >
                {ECHO_SOURCE_PLATE_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Volume per well (incl. dead)">
              <div className="flex gap-1">
                <input
                  type="number"
                  min={0}
                  step="any"
                  value={params.intermediateDilution.prepVolume}
                  onChange={(e) => updateIntermediate('prepVolume', Number(e.target.value))}
                  className="border rounded px-1.5 py-1 w-full min-w-0"
                />
                <select
                  value={params.intermediateDilution.prepVolumeUnits}
                  onChange={(e) => updateIntermediate('prepVolumeUnits', e.target.value as VolumeUnit)}
                  className="border rounded px-1 py-1"
                >
                  {VOLUME_UNITS.map((u) => (
                    <option key={u} value={u}>
                      {u}
                    </option>
                  ))}
                </select>
              </div>
            </Field>
            <Field label="Barcode prefix">
              <input
                value={params.intermediateDilution.barcodePrefix}
                onChange={(e) => updateIntermediate('barcodePrefix', e.target.value)}
                className="border rounded px-1.5 py-1 w-full"
              />
            </Field>
            <Field label="Max tiers / compound">
              <input
                type="number"
                min={1}
                max={12}
                value={params.intermediateDilution.maxTiersPerCompound}
                onChange={(e) =>
                  updateIntermediate('maxTiersPerCompound', Math.max(1, Number(e.target.value) || 1))
                }
                className="border rounded px-1.5 py-1 w-full"
              />
            </Field>
            <Field label="Min droplets / transfer">
              <input
                type="number"
                min={1}
                max={100}
                value={params.intermediateDilution.minDropletsPerTransfer}
                onChange={(e) =>
                  updateIntermediate('minDropletsPerTransfer', Math.max(1, Number(e.target.value) || 1))
                }
                className="border rounded px-1.5 py-1 w-full"
              />
            </Field>
            <Field label="Diluent plate barcode">
              <input
                value={params.intermediateDilution.diluent.sourcePlateBarcode}
                onChange={(e) => updateDiluent('sourcePlateBarcode', e.target.value)}
                className="border rounded px-1.5 py-1 w-full"
              />
            </Field>
            <Field label="Diluent wells (comma separated)">
              <input
                value={params.intermediateDilution.diluent.sourceWells.join(', ')}
                onChange={(e) =>
                  updateDiluent(
                    'sourceWells',
                    e.target.value
                      .split(/[,\s]+/)
                      .map((w) => w.trim())
                      .filter(Boolean)
                  )
                }
                className="border rounded px-1.5 py-1 w-full"
              />
            </Field>
            <div className="col-span-2 sm:col-span-4 flex flex-wrap gap-4">
              <label className="flex items-center gap-1.5 text-xs">
                <input
                  type="checkbox"
                  checked={params.intermediateDilution.respectVehicleCeiling}
                  onChange={(e) => updateIntermediate('respectVehicleCeiling', e.target.checked)}
                />
                Keep planned transfers under the {params.maxVehicleFractionPercent}% vehicle ceiling
              </label>
              <label className="flex items-center gap-1.5 text-xs">
                <input
                  type="checkbox"
                  checked={params.intermediateDilution.roundFolds}
                  onChange={(e) => updateIntermediate('roundFolds', e.target.checked)}
                />
                Prefer legible fold dilutions (10×, 25×, 100×) when accuracy allows
              </label>
            </div>
          </div>
        )}
        {result.dilutionPlan.active && (
          <div className="mt-2 border-t pt-2">
            <table className="w-full text-[11px]">
              <thead>
                <tr className="text-gray-500 text-left">
                  <th className="font-medium py-1">Compound</th>
                  <th className="font-medium py-1 text-right">fold</th>
                  <th className="font-medium py-1">well(s)</th>
                  <th className="font-medium py-1 text-right">achieved</th>
                  <th className="font-medium py-1 text-right">from parent</th>
                  <th className="font-medium py-1 text-right">+ diluent</th>
                  <th className="font-medium py-1">serves</th>
                </tr>
              </thead>
              <tbody>
                {result.dilutionPlan.tiers.map((t) => (
                  <tr key={t.id} className="border-t">
                    <td className="py-1 pr-2">{t.compoundId}</td>
                    <td className="py-1 text-right font-mono">{t.foldFromStock}×</td>
                    <td className="py-1 pr-2 font-mono">
                      {t.plateBarcode} {t.wells.join('/')}
                    </td>
                    <td className="py-1 text-right font-mono">
                      {t.achievedConcentration} {t.units}
                    </td>
                    <td className="py-1 text-right font-mono">
                      {formatVolumeNl(t.parentVolumeNl)} nL from {t.parentWell}
                    </td>
                    <td className="py-1 text-right font-mono">{formatVolumeNl(t.diluentVolumeNl)} nL</td>
                    <td className="py-1 pl-2 text-gray-500">
                      {t.servesConcentrations.length > 0
                        ? `${t.servesConcentrations.join(', ')} ${t.units}`
                        : 'cascade step only'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="text-[10px] text-gray-400 mt-1.5">
              {result.summary.preparationTransfers} preparation transfer(s) into{' '}
              {result.summary.intermediateWells} well(s) across{' '}
              {result.dilutionPlan.plateBarcodes.join(', ')}
              {result.dilutionPlan.stages > 1
                ? ` — built in ${result.dilutionPlan.stages} passes; mix and spin between them.`
                : '.'}{' '}
              Downstream concentrations are computed from the achieved values above, not the nominal
              ones.
            </p>
          </div>
        )}
      </div>

      {/* ------------------------------------------------------------------ */}
      {/* Backfill                                                            */}
      {/* ------------------------------------------------------------------ */}
      <div className="border rounded p-3">
        <label className="font-semibold text-sm flex items-center gap-2 mb-2">
          <input
            type="checkbox"
            checked={params.backfill.enabled}
            onChange={(e) => updateBackfill('enabled', e.target.checked)}
          />
          DMSO backfill (normalise every well to a constant transferred volume)
        </label>
        {params.backfill.enabled && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <Field label="Target volume / well">
              <div className="flex gap-1">
                <input
                  type="number"
                  min={0}
                  step="any"
                  value={params.backfill.targetVolume}
                  onChange={(e) => updateBackfill('targetVolume', Number(e.target.value))}
                  className="border rounded px-1.5 py-1 w-full min-w-0"
                />
                <select
                  value={params.backfill.targetVolumeUnits}
                  onChange={(e) => updateBackfill('targetVolumeUnits', e.target.value as VolumeUnit)}
                  className="border rounded px-1 py-1"
                >
                  {VOLUME_UNITS.map((u) => (
                    <option key={u} value={u}>
                      {u}
                    </option>
                  ))}
                </select>
              </div>
            </Field>
            <Field label="Reservoir barcode">
              <input
                value={params.backfill.sourcePlateBarcode}
                onChange={(e) => updateBackfill('sourcePlateBarcode', e.target.value)}
                className="border rounded px-1.5 py-1"
              />
            </Field>
            <Field label="Reservoir fluid type">
              <select
                value={params.backfill.sourcePlateType}
                onChange={(e) => updateBackfill('sourcePlateType', e.target.value)}
                className="border rounded px-1.5 py-1"
              >
                {ECHO_SOURCE_PLATE_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Reservoir wells" hint="Comma separated; used round-robin.">
              <input
                value={params.backfill.sourceWells.join(', ')}
                onChange={(e) =>
                  updateBackfill(
                    'sourceWells',
                    e.target.value
                      .split(',')
                      .map((s) => s.trim())
                      .filter(Boolean)
                  )
                }
                className="border rounded px-1.5 py-1"
              />
            </Field>
            <Field label="Sample ID for backfill rows">
              <input
                value={params.backfill.sampleId}
                onChange={(e) => updateBackfill('sampleId', e.target.value)}
                className="border rounded px-1.5 py-1"
              />
            </Field>
            <Field label="Reservoir volume" hint="0 = do not track.">
              <div className="flex gap-1">
                <input
                  type="number"
                  min={0}
                  step="any"
                  value={params.backfill.wellVolume}
                  onChange={(e) => updateBackfill('wellVolume', Number(e.target.value))}
                  className="border rounded px-1.5 py-1 w-full min-w-0"
                />
                <select
                  value={params.backfill.wellVolumeUnits}
                  onChange={(e) => updateBackfill('wellVolumeUnits', e.target.value as VolumeUnit)}
                  className="border rounded px-1 py-1"
                >
                  {VOLUME_UNITS.map((u) => (
                    <option key={u} value={u}>
                      {u}
                    </option>
                  ))}
                </select>
              </div>
            </Field>
          </div>
        )}
      </div>

      {/* ------------------------------------------------------------------ */}
      {/* Column configuration                                                */}
      {/* ------------------------------------------------------------------ */}
      <div className="border rounded p-3">
        <div className="flex items-center justify-between mb-2">
          <h4 className="font-semibold text-sm">Pick list columns</h4>
          <button
            type="button"
            onClick={() => setShowColumnConfig((s) => !s)}
            className="flex items-center gap-1 text-xs px-2 py-1 rounded border hover:bg-gray-50"
          >
            <Settings2 className="w-3.5 h-3.5" aria-hidden="true" />
            {showColumnConfig ? 'Hide' : 'Customise'}
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <select
            value={presetKey}
            onChange={(e) => setPresetKey(e.target.value)}
            className="border rounded px-1.5 py-1"
          >
            {Object.entries(ECHO_COLUMN_PRESETS).map(([key, preset]) => (
              <option key={key} value={key}>
                {preset.label}
              </option>
            ))}
            <option value="custom">Custom</option>
          </select>
          <label className="flex items-center gap-1">
            <input
              type="checkbox"
              checked={volumeHeaderUnit}
              onChange={(e) => setVolumeHeaderUnit(e.target.checked)}
            />
            Header reads &ldquo;Transfer Volume (nL)&rdquo;
          </label>
        </div>
        {showColumnConfig && (
          <div className="mt-2 grid grid-cols-2 sm:grid-cols-3 gap-1 text-xs">
            {ECHO_COLUMN_KEYS.map((key) => (
              <label key={key} className="flex items-center gap-1">
                <input type="checkbox" checked={columns.includes(key)} onChange={() => toggleColumn(key)} />
                {ECHO_COLUMN_DEFS[key].header}
              </label>
            ))}
          </div>
        )}
        <p className="text-[11px] text-gray-500 mt-2 break-words">Emitted header: {columns.map((c) => ECHO_COLUMN_DEFS[c].header).join(', ')}</p>
      </div>

      {/* ------------------------------------------------------------------ */}
      {/* Validation                                                          */}
      {/* ------------------------------------------------------------------ */}
      <div className="border rounded p-3">
        <div className="flex flex-wrap items-center gap-3 text-xs mb-2">
          <span className="font-medium">{result.summary.totalTransfers} transfers</span>
          <span className="text-gray-600">
            {result.summary.compoundTransfers} compound / {result.summary.backfillTransfers} backfill
          </span>
          <span className="text-gray-600">
            {result.summary.destinationPlates.length} plate(s), {formatVolumeNl(result.summary.totalVolumeNl)} nL total
          </span>
          {result.rejected.length > 0 && (
            <span className="text-red-700 font-medium">{result.rejected.length} rejected — not exported</span>
          )}
        </div>

        {(errors.length > 0 || warnings.length > 0) && (
          <ul className="space-y-1 max-h-48 overflow-y-auto">
            {[...errors, ...warnings].slice(0, MAX_ISSUES_SHOWN).map((issue, i) => (
              <IssueRow key={`${issue.code}-${i}`} issue={issue} />
            ))}
            {errors.length + warnings.length > MAX_ISSUES_SHOWN && (
              <li className="text-xs text-gray-500 px-2">
                …and {errors.length + warnings.length - MAX_ISSUES_SHOWN} more. Download the summary for the full list.
              </li>
            )}
          </ul>
        )}

        {result.summary.overdrawnSourceWells.length > 0 && (
          <div className="mt-2 text-xs">
            <p className="font-medium text-red-700 mb-1">Source wells without enough volume</p>
            <div className="overflow-x-auto">
              <table className="min-w-full border-collapse">
                <thead>
                  <tr className="bg-gray-100 text-left">
                    <th className="border px-2 py-1">Plate</th>
                    <th className="border px-2 py-1">Well</th>
                    <th className="border px-2 py-1">Compound</th>
                    <th className="border px-2 py-1">Required</th>
                    <th className="border px-2 py-1">Available</th>
                    <th className="border px-2 py-1">Short by</th>
                  </tr>
                </thead>
                <tbody>
                  {result.summary.overdrawnSourceWells.map((u) => (
                    <tr key={`${u.sourcePlateBarcode}-${u.sourceWell}`} className="bg-red-50">
                      <td className="border px-2 py-1">{u.sourcePlateBarcode}</td>
                      <td className="border px-2 py-1">{u.sourceWell}</td>
                      <td className="border px-2 py-1">{u.compoundId ?? '—'}</td>
                      <td className="border px-2 py-1">{formatVolumeNl(u.totalVolumeNl)} nL</td>
                      <td className="border px-2 py-1">
                        {u.availableVolumeNl === undefined ? '—' : `${formatVolumeNl(u.availableVolumeNl)} nL`}
                      </td>
                      <td className="border px-2 py-1">{formatVolumeNl(u.shortfallNl ?? 0)} nL</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* ------------------------------------------------------------------ */}
      {/* Preview                                                             */}
      {/* ------------------------------------------------------------------ */}
      {result.transfers.length > 0 && (
        <div className="border rounded p-3">
          <h4 className="font-semibold text-sm mb-2 flex items-center gap-1">
            <Table2 className="w-4 h-4" aria-hidden="true" />
            Pick list preview ({Math.min(result.transfers.length, MAX_PREVIEW_ROWS)} of {result.transfers.length})
          </h4>
          <div className="overflow-x-auto max-h-72 overflow-y-auto">
            <table className="min-w-full text-xs border-collapse">
              <thead className="sticky top-0">
                <tr className="bg-gray-100 text-left">
                  {columns.map((c) => (
                    <th key={c} className="border px-2 py-1 whitespace-nowrap">
                      {ECHO_COLUMN_DEFS[c].header}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {result.transfers.slice(0, MAX_PREVIEW_ROWS).map((t, i) => (
                  <tr key={`${t.destinationPlateBarcode}-${t.destinationWell}-${i}`} className={t.kind === 'backfill' ? 'bg-blue-50' : ''}>
                    {columns.map((c) => (
                      <td key={c} className="border px-2 py-1 whitespace-nowrap">
                        {ECHO_COLUMN_DEFS[c].get(t)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ------------------------------------------------------------------ */}
      {/* Rejected transfers                                                  */}
      {/* ------------------------------------------------------------------ */}
      {result.rejected.length > 0 && (
        <div className="border border-red-200 rounded p-3">
          <h4 className="font-semibold text-sm mb-2 text-red-700">
            Rejected transfers ({result.rejected.length}) — excluded from the pick list
          </h4>
          <div className="overflow-x-auto max-h-56 overflow-y-auto">
            <table className="min-w-full text-xs border-collapse">
              <thead className="sticky top-0">
                <tr className="bg-gray-100 text-left">
                  <th className="border px-2 py-1">Compound</th>
                  <th className="border px-2 py-1">Source</th>
                  <th className="border px-2 py-1">Destination</th>
                  <th className="border px-2 py-1">Needed</th>
                  <th className="border px-2 py-1">Reason</th>
                </tr>
              </thead>
              <tbody>
                {result.rejected.slice(0, MAX_PREVIEW_ROWS).map((r, i) => (
                  <tr key={`${r.destinationPlateBarcode}-${r.destinationWell}-${i}`}>
                    <td className="border px-2 py-1">{r.compoundId}</td>
                    <td className="border px-2 py-1">
                      {r.sourcePlateBarcode} {r.sourceWell}
                    </td>
                    <td className="border px-2 py-1">
                      {r.destinationPlateBarcode} {r.destinationWell}
                    </td>
                    <td className="border px-2 py-1">{formatVolumeNl(r.requestedVolumeNl)} nL</td>
                    <td className="border px-2 py-1 text-red-700">{r.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ------------------------------------------------------------------ */}
      {/* Downloads                                                           */}
      {/* ------------------------------------------------------------------ */}
      <div className="border rounded p-3">
        <h4 className="font-semibold text-sm mb-2">Download</h4>
        <div className="flex flex-col sm:flex-row gap-2 items-stretch sm:items-end">
          <Field label="File name prefix">
            <input
              value={filePrefix}
              onChange={(e) => setFilePrefix(e.target.value)}
              className="border rounded px-1.5 py-1"
            />
          </Field>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={!canExport}
              onClick={() => download('picklist')}
              className="flex items-center gap-1 px-3 py-2 rounded bg-blue-500 text-white text-sm hover:bg-blue-600 disabled:bg-gray-300 disabled:cursor-not-allowed"
            >
              <Download className="w-4 h-4" aria-hidden="true" />
              Pick list CSV
            </button>
            {result.dilutionPlan.active && result.preparationTransfers.length > 0 && (
              <button
                type="button"
                onClick={() => download('prep')}
                className="flex items-center gap-1 px-3 py-2 rounded bg-amber-500 text-white text-sm hover:bg-amber-600"
                title="Run this pick list first: it builds the intermediate dilution plate the assay transfers draw from"
              >
                <Download className="w-4 h-4" aria-hidden="true" />
                Intermediate prep CSV (run first)
              </button>
            )}
            {result.dilutionPlan.active && (
              <>
                <button
                  type="button"
                  onClick={() => download('intermediate-map')}
                  className="flex items-center gap-1 px-3 py-2 rounded bg-gray-200 text-sm hover:bg-gray-300"
                >
                  <Download className="w-4 h-4" aria-hidden="true" />
                  Intermediate map CSV
                </button>
                <button
                  type="button"
                  onClick={() => download('prep-worksheet')}
                  className="flex items-center gap-1 px-3 py-2 rounded bg-gray-200 text-sm hover:bg-gray-300"
                  title="Per-well compound and diluent volumes in µL, for a liquid handler or hand pipetting"
                >
                  <FileText className="w-4 h-4" aria-hidden="true" />
                  Prep worksheet CSV
                </button>
              </>
            )}
            <button
              type="button"
              disabled={!canExport}
              onClick={() => download('survey')}
              className="flex items-center gap-1 px-3 py-2 rounded bg-gray-200 text-sm hover:bg-gray-300 disabled:bg-gray-100 disabled:text-gray-400 disabled:cursor-not-allowed"
            >
              <Download className="w-4 h-4" aria-hidden="true" />
              Survey CSV
            </button>
            <button
              type="button"
              disabled={!canExport}
              onClick={() => download('usage')}
              className="flex items-center gap-1 px-3 py-2 rounded bg-gray-200 text-sm hover:bg-gray-300 disabled:bg-gray-100 disabled:text-gray-400 disabled:cursor-not-allowed"
            >
              <Download className="w-4 h-4" aria-hidden="true" />
              Source usage CSV
            </button>
            <button
              type="button"
              onClick={() => download('summary')}
              className="flex items-center gap-1 px-3 py-2 rounded bg-gray-200 text-sm hover:bg-gray-300"
            >
              <FileText className="w-4 h-4" aria-hidden="true" />
              Summary TXT
            </button>
            <button
              type="button"
              onClick={downloadAsTemplate}
              className="flex items-center gap-1 px-3 py-2 rounded bg-gray-200 text-sm hover:bg-gray-300"
              title="Save every setting on this form as a reusable run template"
            >
              <FileJson className="w-4 h-4" aria-hidden="true" />
              Run template JSON
            </button>
          </div>
        </div>
        {!canExport && (
          <p className="text-xs text-red-700 mt-2">
            Nothing to export yet — resolve the errors above so at least one valid transfer is produced.
          </p>
        )}
      </div>

      {onClose && (
        <div className="flex pt-1 border-t sticky bottom-0 bg-white">
          <button
            type="button"
            onClick={onClose}
            className="ml-auto px-3 py-2 rounded bg-gray-200 text-sm hover:bg-gray-300 flex items-center gap-1"
          >
            <X className="w-4 h-4" aria-hidden="true" />
            Close
          </button>
        </div>
      )}
    </div>
  );
};

export default EchoExportPanel;
