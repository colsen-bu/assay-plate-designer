"use client";

/**
 * CompoundImportPanel — self-contained CSV/TSV compound-list importer.
 *
 * Designed to be rendered inside a modal by the parent. It holds no app-global
 * state: everything lives in local component state and the parsed result is
 * handed back through the `onImport` callback.
 *
 * Flow: drop/choose a file (or paste text) → confirm the column mapping →
 * review warnings and the preview table → import.
 */

import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardPaste,
  FileSpreadsheet,
  Info,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import {
  COMPOUND_FIELD_DEFS,
  CONCENTRATION_UNITS,
  VOLUME_UNITS,
  buildCompoundList,
  missingRequiredFields,
  parseDelimitedText,
  suggestColumnMapping,
  type ColumnMapping,
  type CompoundEntry,
  type CompoundField,
  type CompoundImportResult,
  type ConcentrationUnit,
  type DelimitedTable,
  type ImportIssue,
  type VolumeUnit,
} from '@/lib/compound-import';
import { ECHO_SOURCE_PLATE_TYPES } from '@/lib/echo-export';

export interface CompoundImportPanelProps {
  /** Called with the validated compound list when the user confirms the import. */
  onImport: (compounds: CompoundEntry[]) => void;
  /** Optional close handler; when supplied a Cancel button is rendered. */
  onClose?: () => void;
}

/** Delimiter choices offered in the UI. `auto` re-runs detection. */
type DelimiterChoice = 'auto' | ',' | '\t' | ';';

const DELIMITER_LABELS: Record<DelimiterChoice, string> = {
  auto: 'Auto-detect',
  ',': 'Comma (CSV)',
  '\t': 'Tab (TSV)',
  ';': 'Semicolon',
};

const MAX_PREVIEW_ROWS = 25;
const MAX_ISSUES_SHOWN = 40;

/** Icon + colour treatment for each issue level. */
function IssueRow({ issue }: { issue: ImportIssue }) {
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
 * Compound list import panel.
 *
 * @param props See {@link CompoundImportPanelProps}.
 */
export const CompoundImportPanel: React.FC<CompoundImportPanelProps> = ({ onImport, onClose }) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [fileName, setFileName] = useState<string>('');
  const [rawText, setRawText] = useState<string>('');
  const [pasteMode, setPasteMode] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [readError, setReadError] = useState<string>('');

  const [delimiterChoice, setDelimiterChoice] = useState<DelimiterChoice>('auto');
  const [mapping, setMapping] = useState<ColumnMapping>({});
  const [mappingTouched, setMappingTouched] = useState(false);

  // Coercion defaults used when the file does not carry units of its own.
  const [defaultConcUnits, setDefaultConcUnits] = useState<ConcentrationUnit>('mM');
  const [defaultVolUnits, setDefaultVolUnits] = useState<VolumeUnit>('µL');
  const [defaultSourcePlateType, setDefaultSourcePlateType] = useState<string>('384PP_DMSO');
  const [sourcePlateFormat, setSourcePlateFormat] = useState<96 | 384>(384);

  /** Tokenise the current text with the chosen delimiter. */
  const table: DelimitedTable | null = useMemo(() => {
    if (!rawText.trim()) return null;
    return parseDelimitedText(rawText, delimiterChoice === 'auto' ? undefined : delimiterChoice);
  }, [rawText, delimiterChoice]);

  /** Auto-suggested mapping, used until the user edits it. */
  const effectiveMapping: ColumnMapping = useMemo(() => {
    if (!table) return {};
    return mappingTouched ? mapping : suggestColumnMapping(table.header);
  }, [table, mapping, mappingTouched]);

  const result: CompoundImportResult | null = useMemo(() => {
    if (!table) return null;
    return buildCompoundList(table, effectiveMapping, {
      defaultConcentrationUnits: defaultConcUnits,
      defaultVolumeUnits: defaultVolUnits,
      defaultSourcePlateType,
      sourcePlateType: sourcePlateFormat,
    });
  }, [table, effectiveMapping, defaultConcUnits, defaultVolUnits, defaultSourcePlateType, sourcePlateFormat]);

  const missing = useMemo(() => missingRequiredFields(effectiveMapping), [effectiveMapping]);

  const loadText = useCallback((text: string, name: string) => {
    setRawText(text);
    setFileName(name);
    setMapping({});
    setMappingTouched(false);
    setReadError('');
  }, []);

  const readFile = useCallback(
    (file: File) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        const text = e.target?.result;
        if (typeof text !== 'string' || !text.trim()) {
          setReadError(`"${file.name}" is empty or could not be read as text.`);
          return;
        }
        loadText(text, file.name);
      };
      reader.onerror = () => setReadError(`Could not read "${file.name}".`);
      reader.readAsText(file, 'utf-8');
    },
    [loadText]
  );

  const handleFileInput = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) readFile(file);
    if (event.target) event.target.value = '';
  };

  const handleDrop = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    const file = event.dataTransfer.files?.[0];
    if (file) readFile(file);
  };

  const setFieldColumn = (field: CompoundField, value: string) => {
    setMappingTouched(true);
    setMapping((prev) => {
      const base: ColumnMapping = mappingTouched ? prev : { ...effectiveMapping };
      const next = { ...base } as Record<string, number | undefined>;
      if (value === '') delete next[field];
      else next[field] = Number(value);
      return next as ColumnMapping;
    });
  };

  const errors = result?.issues.filter((i) => i.level === 'error') ?? [];
  const warnings = result?.issues.filter((i) => i.level === 'warning') ?? [];
  const canImport = !!result && result.compounds.length > 0 && missing.length === 0;

  const reset = () => {
    setRawText('');
    setFileName('');
    setMapping({});
    setMappingTouched(false);
    setReadError('');
  };

  return (
    <div className="flex flex-col gap-4 max-h-[80vh] overflow-y-auto p-1">
      {/* ---------------------------------------------------------------- */}
      {/* Source selection                                                  */}
      {/* ---------------------------------------------------------------- */}
      <div>
        <div className="flex items-center justify-between mb-2">
          <h3 className="font-semibold text-base">Import compound list</h3>
          <button
            type="button"
            onClick={() => setPasteMode((p) => !p)}
            className="flex items-center gap-1 text-xs px-2 py-1 rounded border hover:bg-gray-50"
          >
            <ClipboardPaste className="w-3.5 h-3.5" aria-hidden="true" />
            {pasteMode ? 'Use a file' : 'Paste text instead'}
          </button>
        </div>

        {pasteMode ? (
          <textarea
            value={rawText}
            onChange={(e) => loadText(e.target.value, 'pasted text')}
            placeholder={'Compound ID,Source Plate Barcode,Source Well,Source Concentration,Units,Volume (uL)\nCMP-0001,SRC001,A01,10,mM,40'}
            className="w-full h-36 p-2 border rounded font-mono text-xs"
            spellCheck={false}
          />
        ) : (
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragActive(true);
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={handleDrop}
            className={`border-2 border-dashed rounded p-6 text-center transition-colors ${
              dragActive ? 'border-blue-500 bg-blue-50' : 'border-gray-300 bg-gray-50'
            }`}
          >
            <Upload className="w-6 h-6 mx-auto mb-2 text-gray-400" aria-hidden="true" />
            <p className="text-sm text-gray-600 mb-2">Drop a CSV or TSV compound list here</p>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="px-3 py-1.5 text-sm bg-blue-500 text-white rounded hover:bg-blue-600"
            >
              Choose file
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values,text/plain"
              onChange={handleFileInput}
              className="hidden"
            />
          </div>
        )}

        {readError && (
          <p className="mt-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded px-2 py-1">{readError}</p>
        )}

        {fileName && (
          <div className="mt-2 flex items-center gap-2 text-xs text-gray-600">
            <FileSpreadsheet className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="font-medium">{fileName}</span>
            {table && (
              <span>
                — {table.header.length} columns, {table.rows.length} data rows, delimiter{' '}
                {DELIMITER_LABELS[(table.delimiter as DelimiterChoice) ?? ',']?.toLowerCase() ?? table.delimiter}
              </span>
            )}
            <button type="button" onClick={reset} className="ml-auto underline hover:no-underline">
              Clear
            </button>
          </div>
        )}
      </div>

      {table && (
        <>
          {/* -------------------------------------------------------------- */}
          {/* Column mapping                                                  */}
          {/* -------------------------------------------------------------- */}
          <div className="border rounded p-3">
            <div className="flex items-center justify-between mb-2">
              <h4 className="font-semibold text-sm">Confirm column mapping</h4>
              <label className="text-xs flex items-center gap-1">
                Delimiter:
                <select
                  value={delimiterChoice}
                  onChange={(e) => setDelimiterChoice(e.target.value as DelimiterChoice)}
                  className="border rounded px-1 py-0.5 text-xs"
                >
                  {(Object.keys(DELIMITER_LABELS) as DelimiterChoice[]).map((d) => (
                    <option key={d} value={d}>
                      {DELIMITER_LABELS[d]}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {COMPOUND_FIELD_DEFS.map((def) => {
                const value = effectiveMapping[def.key];
                const unmappedRequired = def.required && value === undefined;
                return (
                  <label key={def.key} className="text-xs flex flex-col gap-1">
                    <span className={unmappedRequired ? 'text-red-700 font-medium' : 'text-gray-700'}>
                      {def.label}
                      {def.required && <span className="text-red-600"> *</span>}
                    </span>
                    <select
                      value={value === undefined ? '' : String(value)}
                      onChange={(e) => setFieldColumn(def.key, e.target.value)}
                      className={`border rounded px-1.5 py-1 text-xs ${unmappedRequired ? 'border-red-400' : ''}`}
                    >
                      <option value="">— not mapped —</option>
                      {table.header.map((h, i) => (
                        <option key={`${h}-${i}`} value={i}>
                          {h || `(column ${i + 1})`}
                        </option>
                      ))}
                    </select>
                    {def.hint && <span className="text-[10px] text-gray-500">{def.hint}</span>}
                  </label>
                );
              })}
            </div>
          </div>

          {/* -------------------------------------------------------------- */}
          {/* Fallback assumptions                                            */}
          {/* -------------------------------------------------------------- */}
          <div className="border rounded p-3">
            <h4 className="font-semibold text-sm mb-2">Assumptions for missing data</h4>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
              <label className="flex flex-col gap-1">
                <span className="text-gray-700">Concentration units</span>
                <select
                  value={defaultConcUnits}
                  onChange={(e) => setDefaultConcUnits(e.target.value as ConcentrationUnit)}
                  className="border rounded px-1.5 py-1"
                >
                  {CONCENTRATION_UNITS.map((u) => (
                    <option key={u} value={u}>
                      {u}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-gray-700">Volume units</span>
                <select
                  value={defaultVolUnits}
                  onChange={(e) => setDefaultVolUnits(e.target.value as VolumeUnit)}
                  className="border rounded px-1.5 py-1"
                >
                  {VOLUME_UNITS.map((u) => (
                    <option key={u} value={u}>
                      {u}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-gray-700">Source fluid type</span>
                <select
                  value={defaultSourcePlateType}
                  onChange={(e) => setDefaultSourcePlateType(e.target.value)}
                  className="border rounded px-1.5 py-1"
                >
                  {ECHO_SOURCE_PLATE_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-gray-700">Source plate format</span>
                <select
                  value={sourcePlateFormat}
                  onChange={(e) => setSourcePlateFormat(Number(e.target.value) as 96 | 384)}
                  className="border rounded px-1.5 py-1"
                >
                  <option value={96}>96-well</option>
                  <option value={384}>384-well</option>
                </select>
              </label>
            </div>
          </div>

          {/* -------------------------------------------------------------- */}
          {/* Issues                                                          */}
          {/* -------------------------------------------------------------- */}
          {result && (
            <div className="border rounded p-3">
              <div className="flex flex-wrap items-center gap-3 text-xs mb-2">
                <span className="flex items-center gap-1 font-medium">
                  <CheckCircle2 className="w-4 h-4 text-green-600" aria-hidden="true" />
                  {result.stats.imported} of {result.stats.totalDataRows} rows ready
                </span>
                {result.stats.rejected > 0 && (
                  <span className="text-red-700">{result.stats.rejected} rejected</span>
                )}
                {result.stats.duplicateWells > 0 && (
                  <span className="text-amber-800">{result.stats.duplicateWells} duplicate wells</span>
                )}
                {result.stats.duplicateCompoundIds > 0 && (
                  <span className="text-amber-800">{result.stats.duplicateCompoundIds} duplicate IDs</span>
                )}
                <span className="text-gray-600">{result.stats.distinctSourcePlates} source plate(s)</span>
              </div>

              {(errors.length > 0 || warnings.length > 0) && (
                <ul className="space-y-1 max-h-40 overflow-y-auto">
                  {[...errors, ...warnings].slice(0, MAX_ISSUES_SHOWN).map((issue, i) => (
                    <IssueRow key={`${issue.code}-${issue.line ?? i}-${i}`} issue={issue} />
                  ))}
                  {errors.length + warnings.length > MAX_ISSUES_SHOWN && (
                    <li className="text-xs text-gray-500 px-2">
                      …and {errors.length + warnings.length - MAX_ISSUES_SHOWN} more.
                    </li>
                  )}
                </ul>
              )}
            </div>
          )}

          {/* -------------------------------------------------------------- */}
          {/* Preview                                                         */}
          {/* -------------------------------------------------------------- */}
          {result && result.compounds.length > 0 && (
            <div className="border rounded p-3">
              <h4 className="font-semibold text-sm mb-2">
                Preview ({Math.min(result.compounds.length, MAX_PREVIEW_ROWS)} of {result.compounds.length})
              </h4>
              <div className="overflow-x-auto">
                <table className="min-w-full text-xs border-collapse">
                  <thead>
                    <tr className="bg-gray-100 text-left">
                      <th className="border px-2 py-1">Line</th>
                      <th className="border px-2 py-1">Compound ID</th>
                      <th className="border px-2 py-1">Source plate</th>
                      <th className="border px-2 py-1">Well</th>
                      <th className="border px-2 py-1">Conc.</th>
                      <th className="border px-2 py-1">Stock vol.</th>
                      <th className="border px-2 py-1">Fluid type</th>
                      <th className="border px-2 py-1">Flags</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.compounds.slice(0, MAX_PREVIEW_ROWS).map((c) => (
                      <tr key={c.key} className={c.duplicateWell ? 'bg-amber-50' : ''}>
                        <td className="border px-2 py-1 text-gray-500">{c.sourceLine}</td>
                        <td className="border px-2 py-1 font-medium">{c.compoundId}</td>
                        <td className="border px-2 py-1">{c.sourcePlateBarcode}</td>
                        <td className="border px-2 py-1">
                          {c.sourceWell}
                          {c.sourceWellRaw !== c.sourceWell && (
                            <span className="text-gray-400"> ({c.sourceWellRaw})</span>
                          )}
                        </td>
                        <td className="border px-2 py-1">
                          {c.sourceConcentration} {c.sourceConcentrationUnits}
                        </td>
                        <td className="border px-2 py-1">
                          {c.stockVolume === undefined ? '—' : `${c.stockVolume} ${c.stockVolumeUnits ?? ''}`}
                        </td>
                        <td className="border px-2 py-1">{c.sourcePlateType ?? '—'}</td>
                        <td className="border px-2 py-1 text-amber-800">
                          {[c.duplicateWell ? 'dup well' : '', c.duplicateCompoundId ? 'dup ID' : '']
                            .filter(Boolean)
                            .join(', ') || '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}

      {/* ---------------------------------------------------------------- */}
      {/* Footer                                                            */}
      {/* ---------------------------------------------------------------- */}
      <div className="flex items-center gap-2 pt-1 border-t sticky bottom-0 bg-white">
        <button
          type="button"
          disabled={!canImport}
          onClick={() => result && onImport(result.compounds)}
          className="flex-1 px-3 py-2 rounded bg-blue-500 text-white text-sm hover:bg-blue-600 disabled:bg-gray-300 disabled:cursor-not-allowed"
        >
          {canImport ? `Import ${result?.compounds.length} compound${result?.compounds.length === 1 ? '' : 's'}` : 'Import'}
        </button>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-2 rounded bg-gray-200 text-sm hover:bg-gray-300 flex items-center gap-1"
          >
            <X className="w-4 h-4" aria-hidden="true" />
            Cancel
          </button>
        )}
      </div>
      {missing.length > 0 && table && (
        <p className="text-xs text-red-700 -mt-2">
          Map the required column{missing.length === 1 ? '' : 's'}: {missing.map((m) => m.label).join(', ')}.
        </p>
      )}
    </div>
  );
};

export default CompoundImportPanel;
