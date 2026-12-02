"use client"

import React, { useState, useRef, useEffect, useCallback } from 'react';
import { Save, FileDown, Upload, Trash, FileUp, Share2, Copy, Check, X, FlaskConical, AlertTriangle } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { createShareUrl, parseShareUrl, getNotationStats } from '../lib/plate-notation';
import {
  PLATE_CONFIGURATIONS,
  WELL_TASKS,
  type PlateFormat,
  type SavedPlate,
  type SelectionState,
  type TargetMap,
  type Well,
  type WellTask,
} from '../lib/types';
import packageJson from '../../package.json';
import { CHANGELOG } from '../lib/changelog';
import ExperimentBuilderPanel from './ExperimentBuilderPanel';
import type { Experiment } from '../lib/qpcr/experiment-file';
import type { LayoutResult } from '../lib/qpcr/layout';
import {
  TASK_BADGES,
  TASK_COLORS,
  TASK_LABELS,
  ensureTargetDefs,
  isEmptyWell,
  migrateWells,
  paletteColor,
  parseTargetList,
  rgbCss,
  samplesInOrder,
  targetsInOrder,
  wellTask,
} from '../lib/qpcr/model';
import { validatePlate } from '../lib/qpcr/validate';
import {
  QUANTSTUDIO_BLOCKS,
  downloadText,
  exportPlateCsv,
  exportQuantStudio,
  importPlateCsv,
  type QuantStudioBlock,
} from '../lib/qpcr/export';

/** What well colour encodes. */
type ColorBy = 'target' | 'sample' | 'task';

/** The well editor's form. `targets` is free text; commas separate multiplex targets. */
interface EditForm {
  sample: string;
  targets: string;
  task: WellTask;
  quantity: string;
}

const EMPTY_EDIT: EditForm = { sample: '', targets: '', task: 'unknown', quantity: '' };

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

// Largest well we ever draw for a given format (px). These match what the old
// fixed Tailwind classes rendered at desktop widths, so nothing gets bigger than
// before -- but below this the plate scales down to whatever the container can
// actually show, so the full plate always fits without horizontal scrolling.
const getMaxWellPx = (plateType: PlateFormat): number => {
  switch (plateType) {
    case 384:
      return 56;
    case 96:
      return 80;
    default:
      return 96;
  }
};

interface PlateMetrics {
  /** Edge length of a single (square) well, in px. */
  well: number;
  /** Row-label width / column-label height, in px. */
  header: number;
  headerFont: number;
  wellFont: number;
  wellPad: number;
  /** Show the target line(s). */
  showTargets: boolean;
  /** Show the sample line. */
  showSample: boolean;
}

/**
 * Derives every pixel dimension of the plate from the measured container width
 * (and, on desktop, the viewport height). Wells stay square because a single
 * `well` value is used for both axes, and the headers stay aligned because they
 * are laid out from the very same numbers.
 */
const computePlateMetrics = (
  plateType: PlateFormat,
  containerWidth: number,
  viewportHeight: number
): PlateMetrics => {
  const { rows, cols } = PLATE_CONFIGURATIONS[plateType];
  const maxWell = getMaxWellPx(plateType);

  // Label gutter scales with the plate but stays readable and never hogs space.
  const header = containerWidth > 0
    ? clamp(Math.round((containerWidth / (cols + 1)) * 0.85), 14, 40)
    : 40;

  // Width is the hard constraint: header + cols * well must fit the container.
  // (-1 absorbs sub-pixel rounding so we never overflow by a hair.)
  let well = containerWidth > 0 ? (containerWidth - header - 1) / cols : maxWell;

  // On desktop, also try to keep the whole plate inside the viewport height --
  // but never shrink below a legible floor just to satisfy that (vertical
  // scrolling is acceptable; horizontal scrolling is what we are eliminating).
  if (viewportHeight > 0) {
    well = Math.min(well, Math.max((viewportHeight * 0.75) / rows, 18));
  }

  // Snap to half pixels for stable borders.
  well = Math.floor(clamp(well, 8, maxWell) * 2) / 2;

  return {
    well,
    header,
    headerFont: clamp(Math.round(well * 0.34), 8, 16),
    wellFont: Math.round(clamp(well * 0.2, 6, 14) * 10) / 10,
    wellPad: well >= 40 ? 3 : well >= 24 ? 1 : 0,
    // Progressive disclosure: drop the least important text first, and below
    // ~22px fall back to colour fill + the `title` tooltip on every well.
    showTargets: well >= 22,
    showSample: well >= 34,
  };
};

const AssayPlateDesigner = () => {
  const [plateType, setPlateType] = useState<PlateFormat>(96);
  const [wells, setWells] = useState<{ [key: string]: Well }>({});
  /** Dye definitions for every target on the plate. */
  const [targets, setTargets] = useState<TargetMap>({});
  const [colorBy, setColorBy] = useState<ColorBy>('target');
  const [isSelecting, setIsSelecting] = useState(false);
  const [selection, setSelection] = useState<SelectionState | null>(null);
  const [editData, setEditData] = useState(EMPTY_EDIT);

  const [edgeEffectEnabled, setEdgeEffectEnabled] = useState(false);
  const [unusableWells, setUnusableWells] = useState<Set<string>>(new Set());

  // Legend dragging state
  const [legendPosition, setLegendPosition] = useState({ x: 8, y: 100 });
  const [isDraggingLegend, setIsDraggingLegend] = useState(false);
  const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });
  const [isLegendVisible, setIsLegendVisible] = useState(true);

  const getSelectedWells = useCallback(() => {
    if (!selection) return [];
    
    const startRow = Math.min(selection.fixed.row, selection.moving.row);
    const endRow = Math.max(selection.fixed.row, selection.moving.row);
    const startCol = Math.min(selection.fixed.col, selection.moving.col);
    const endCol = Math.max(selection.fixed.col, selection.moving.col);
    
    const selectedWells = [];
    for (let row = startRow; row <= endRow; row++) {
      for (let col = startCol; col <= endCol; col++) {
        const wellId = `${getRowLabel(row)}${col + 1}`;
        if (!unusableWells.has(wellId)) {
          selectedWells.push(wellId);
        }
      }
    }
    return selectedWells;
  }, [selection, unusableWells]);
  
  const plateRef = useRef(null);

  // Measured plate area -> fluid well sizing (see computePlateMetrics).
  const plateAreaRef = useRef<HTMLDivElement | null>(null);
  const [plateArea, setPlateArea] = useState<{ width: number; height: number }>({ width: 0, height: 0 });

  useEffect(() => {
    const el = plateAreaRef.current;
    if (!el) return;

    const measure = () => {
      const width = el.clientWidth;
      // Ignore viewport height on phones: the collapsing URL bar changes
      // innerHeight while scrolling and would make wells jitter.
      const height = window.innerWidth >= 768 ? window.innerHeight : 0;
      setPlateArea(prev => (prev.width === width && prev.height === height ? prev : { width, height }));
    };

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);

  const metrics = React.useMemo(
    () => computePlateMetrics(plateType, plateArea.width, plateArea.height),
    [plateType, plateArea.width, plateArea.height]
  );

  const [savedPlates, setSavedPlates] = useState<{ [key: string]: SavedPlate }>({});
  const [showLoadModal, setShowLoadModal] = useState(false);
  const [showSaveModal, setShowSaveModal] = useState(false);
  const [newPlateName, setNewPlateName] = useState('');

  const [, setActiveEdge] = useState<'horizontal' | 'vertical' | null>(null);

  const [showClearConfirm, setShowClearConfirm] = useState(false);

  // Quick Share state
  const [showShareModal, setShowShareModal] = useState(false);
  const [shareUrl, setShareUrl] = useState('');
  const [shortUrl, setShortUrl] = useState('');
  const [isShortening, setIsShortening] = useState(false);
  const [shortenError, setShortenError] = useState('');
  const [shareStats, setShareStats] = useState<{ charCount: number; wellCount: number; estimatedQrVersion: number } | null>(null);
  const [copied, setCopied] = useState(false);

  // Version/changelog state
  const [isChangelogOpen, setIsChangelogOpen] = useState(false);

  // Experiment builder. The last applied experiment is kept so reopening the
  // panel resumes editing it.
  const [showExperimentModal, setShowExperimentModal] = useState(false);
  const [experiment, setExperiment] = useState<Experiment | null>(null);

  // Export dialog (CSV / QuantStudio).
  const [showExportModal, setShowExportModal] = useState(false);
  const [qsBlock, setQsBlock] = useState<QuantStudioBlock>('96');
  const [qsPassiveRef, setQsPassiveRef] = useState<'ROX' | 'None'>('ROX');
  const [exportName, setExportName] = useState('');

  const changelogRef = useRef<HTMLDivElement | null>(null);
  const appVersion = packageJson.version as string;

  const [wellsHistory, setWellsHistory] = useState<Array<{ [key: string]: Well }>>([{}]);
  const [historyIndex, setHistoryIndex] = useState(0);

  const isUndoingRef = useRef(false);

  const saveToHistory = useCallback((newWells: { [key: string]: Well }) => {
    if (isUndoingRef.current) return;
    
    const newHistory = wellsHistory.slice(0, historyIndex + 1);
    newHistory.push({ ...newWells });
    setWellsHistory(newHistory);
    setHistoryIndex(newHistory.length - 1);
  }, [wellsHistory, historyIndex]);

  // Add this ref at the top of your component to track the previous edge effect state
  const prevEdgeEffectStateRef = useRef<boolean | undefined>(undefined);
  const prevPlateTypeRef = useRef<PlateFormat | undefined>(undefined);

  const fileInputRef = useRef<HTMLInputElement>(null); // Ref for the hidden file input

  // Function to trigger the hidden file input
  const triggerFileInput = () => {
    fileInputRef.current?.click();
  };

  /** Import a plate CSV (the format Export writes, or the pre-qPCR layout). */
  const handleFileUpload = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const input = event.target;
    const reader = new FileReader();
    reader.onload = (e) => {
      const result = importPlateCsv(String(e.target?.result ?? ''));
      input.value = '';
      if (result.error) {
        alert(`Could not import ${file.name}: ${result.error}`);
        return;
      }
      saveToHistory(wells);
      setPlateType(result.format);
      setWells(result.wells);
      setTargets((prev) => ensureTargetDefs(result.wells, { ...prev, ...result.targets }));
      saveToHistory(result.wells);
      setSelection(null);
      if (result.warnings.length) alert(`Imported with notes:\n\n${result.warnings.join('\n')}`);
    };
    reader.onerror = () => {
      input.value = '';
      alert(`Could not read ${file.name}.`);
    };
    reader.readAsText(file);
  };

  // Check for shared plate in URL hash on initial load
  useEffect(() => {
    if (typeof window !== 'undefined') {
      const sharedPlate = parseShareUrl();
      if (sharedPlate) {
        setPlateType(sharedPlate.plateType);
        setWells(sharedPlate.wells);
        setTargets(sharedPlate.targets);
        // Clear the hash after loading
        window.history.replaceState(null, '', window.location.pathname);
      }
    }
  }, []);

  // Create short URL using internal API
  const shortenUrl = useCallback(async (longUrl: string) => {
    setIsShortening(true);
    setShortenError('');
    setShortUrl('');
    
    try {
      const response = await fetch('/api/shorten', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ url: longUrl }),
      });

      if (!response.ok) {
        throw new Error('Failed to create short URL');
      }

      const data = await response.json();
      if (!data?.shortUrl || typeof data.shortUrl !== 'string') {
        throw new Error('Invalid short URL response');
      }

      setShortUrl(data.shortUrl);
    } catch (err) {
      console.error('Short URL generation failed:', err);
      setShortenError('Could not generate short URL. You can still use the full link.');
    } finally {
      setIsShortening(false);
    }
  }, []);

  // Handle Quick Share
  const handleQuickShare = useCallback(() => {
    const url = createShareUrl(plateType, wells, targets);
    setShareUrl(url);
    setShortUrl('');
    setShortenError('');
    
    // Get the notation part for stats
    const notation = url.split('#pn=')[1];
    if (notation) {
      const decoded = decodeURIComponent(notation);
      setShareStats(getNotationStats(decoded));
    }
    
    setShowShareModal(true);
    setCopied(false);
    
    // Automatically generate a short URL
    shortenUrl(url);
  }, [plateType, wells, targets, shortenUrl]);

  // Copy share URL to clipboard (prefers short URL if available)
  const copyShareUrl = useCallback(async (useShort: boolean = true) => {
    try {
      const urlToCopy = useShort && shortUrl ? shortUrl : shareUrl;
      await navigator.clipboard.writeText(urlToCopy);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error('Failed to copy:', err);
    }
  }, [shareUrl, shortUrl]);

  useEffect(() => {
    // Only run this effect if edgeEffectEnabled or plateType has changed
    // This prevents the infinite loop
    if (prevEdgeEffectStateRef.current === edgeEffectEnabled && 
        prevPlateTypeRef.current === plateType) {
      return;
    }
    
    // Update our refs with current values
    prevEdgeEffectStateRef.current = edgeEffectEnabled;
    prevPlateTypeRef.current = plateType;
    
    const { rows, cols } = PLATE_CONFIGURATIONS[plateType];
    const newUnusableWells = new Set<string>();
    const wellsToUpdate = { ...wells };
    let changed = false;

    if (edgeEffectEnabled) {
      for (let r = 0; r < rows; r++) {
        newUnusableWells.add(`${getRowLabel(r)}${1}`);
        newUnusableWells.add(`${getRowLabel(r)}${cols}`);
      }
      for (let c = 0; c < cols; c++) {
        newUnusableWells.add(`${getRowLabel(0)}${c + 1}`);
        newUnusableWells.add(`${getRowLabel(rows - 1)}${c + 1}`);
      }

      newUnusableWells.forEach(wellId => {
        if (wellsToUpdate[wellId] && Object.values(wellsToUpdate[wellId]).some(val => val)) {
          wellsToUpdate[wellId] = {};
          changed = true;
        }
      });
      
      setUnusableWells(newUnusableWells);
      if (changed) {
        saveToHistory(wells);
        setWells(wellsToUpdate);
        saveToHistory(wellsToUpdate);
      }
      
      if (selection) {
        const currentSelectionIncludesUnusable = getSelectedWells().some(id => newUnusableWells.has(id));
        if (currentSelectionIncludesUnusable) {
          setSelection(null);
        }
      }

    } else {
      setUnusableWells(new Set());
    }
  // Remove wells from dependency array to prevent the infinite loop
  // Keep only edgeEffectEnabled and plateType as dependencies
  }, [edgeEffectEnabled, plateType, getSelectedWells, saveToHistory]);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      const handleKeyDown = (e: KeyboardEvent) => {   
        if ((e.metaKey || e.ctrlKey) && e.key === 'z') {
          e.preventDefault();
          
          if (historyIndex > 0) {
            isUndoingRef.current = true;
            const newIndex = historyIndex - 1;
            setHistoryIndex(newIndex);
            
            setWells({ ...wellsHistory[newIndex] });
            
            setTimeout(() => {
              isUndoingRef.current = false;
            }, 0);
          }
          return;
        }

        if (!selection) return;

        if ((e.metaKey || e.ctrlKey) && e.key === 'r') {
          return;
        }

        if ((e.metaKey || e.ctrlKey)) {
          if (e.key === 'c') {
            e.preventDefault();
            const selectedWellIds = getSelectedWells();
            const wellData = selectedWellIds.map(wellId => wells[wellId] || {});
            navigator.clipboard.writeText(JSON.stringify(wellData));
            return;
          }

          if (e.key === 'x') {
            e.preventDefault();
            const selectedWellIds = getSelectedWells();
            const wellData = selectedWellIds.map(wellId => wells[wellId] || {});
            navigator.clipboard.writeText(JSON.stringify(wellData));
            
            saveToHistory(wells);

            const newWells = { ...wells };
            selectedWellIds.forEach(wellId => {
              delete newWells[wellId];
            });
            saveToHistory(newWells);
            setWells(newWells);
            return;
          }

          if (e.key === 'v') {
            navigator.clipboard.readText()
              .then(text => {
                try {
                  const pastedData = JSON.parse(text);
                  if (!Array.isArray(pastedData)) return;

                  const selectedWellIds = getSelectedWells();
                  const pasted = migrateWells(Object.fromEntries(pastedData.map((w, i) => [String(i), w])));
                  const newWells = { ...wells };

                  selectedWellIds.forEach((wellId, index) => {
                    if (index >= pastedData.length) return;
                    if (pasted[String(index)]) newWells[wellId] = pasted[String(index)];
                    else delete newWells[wellId];
                  });

                  saveToHistory(wells);
                  setWells(newWells);
                  setTargets((prev) => ensureTargetDefs(newWells, prev));
                } catch (err) {
                  console.error('Failed to paste well data:', err);
                }
              });
            return;
          }
        }
        
        if (document.activeElement?.tagName === 'INPUT') return;
    
        const { rows, cols } = PLATE_CONFIGURATIONS[plateType];

        if (e.key === 'Delete'|| e.key === 'Backspace') {
          e.preventDefault();
          const selectedWellIds = getSelectedWells();
          const newWells = { ...wells };
          
          saveToHistory(wells);

          selectedWellIds.forEach(wellId => {
            delete newWells[wellId];
          });
          
          saveToHistory(newWells);
          setWells(newWells);
        }
    
        if (e.shiftKey) {
          e.preventDefault();
          const newSelection = { ...selection };
          
          newSelection.lastMoving = { ...newSelection.moving };
          
          switch (e.key) {
            case 'ArrowLeft':
              if (newSelection.moving.col > 0) {
                if (newSelection.lastMoving && newSelection.lastMoving.col > newSelection.moving.col) {
                  newSelection.moving.col = Math.max(0, newSelection.moving.col - 1);
                } else {
                  newSelection.moving.col = Math.max(0, newSelection.moving.col - 1);
                }
                setActiveEdge('horizontal');
              }
              break;
              
            case 'ArrowRight':
              if (newSelection.moving.col < cols - 1) {
                if (newSelection.lastMoving && newSelection.lastMoving.col < newSelection.moving.col) {
                  newSelection.moving.col = Math.min(cols - 1, newSelection.moving.col + 1);
                } else {
                  newSelection.moving.col = Math.min(cols - 1, newSelection.moving.col + 1);
                }
                setActiveEdge('horizontal');
              }
              break;
              
            case 'ArrowUp':
              if (newSelection.moving.row > 0) {
                if (newSelection.lastMoving && newSelection.lastMoving.row > newSelection.moving.row) {
                  newSelection.moving.row = Math.max(0, newSelection.moving.row - 1);
                } else {
                  newSelection.moving.row = Math.max(0, newSelection.moving.row - 1);
                }
                setActiveEdge('vertical');
              }
              break;
              
            case 'ArrowDown':
              if (newSelection.moving.row < rows - 1) {
                if (newSelection.lastMoving && newSelection.lastMoving.row < newSelection.moving.row) {
                  newSelection.moving.row = Math.min(rows - 1, newSelection.moving.row + 1);
                } else {
                  newSelection.moving.row = Math.min(rows - 1, newSelection.moving.row + 1);
                }
                setActiveEdge('vertical');
              }
              break;
          }
          
          setSelection(newSelection);
        }
        else {
          e.preventDefault();
          const newSelection = { ...selection };
          
          switch (e.key) {
            case 'ArrowLeft':
              if (selection.fixed.col > 0 && selection.moving.col > 0) {
                newSelection.fixed.col--;
                newSelection.moving.col--;
              }
              break;
              
            case 'ArrowRight':
              if (selection.fixed.col < cols - 1 && selection.moving.col < cols - 1) {
                newSelection.fixed.col++;
                newSelection.moving.col++;
              }
              break;
              
            case 'ArrowUp':
              if (selection.fixed.row > 0 && selection.moving.row > 0) {
                newSelection.fixed.row--;
                newSelection.moving.row--;
              }
              break;
              
            case 'ArrowDown':
              if (selection.fixed.row < rows - 1 && selection.moving.row < rows - 1) {
                newSelection.fixed.row++;
                newSelection.moving.row++;
              }
              break;
          }
          
          setSelection(newSelection);
        }
        
      };
  
      window.addEventListener('keydown', handleKeyDown);
      return () => window.removeEventListener('keydown', handleKeyDown);
    }
  }, [selection, plateType, wells, wellsHistory, historyIndex, getSelectedWells, saveToHistory]);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('savedPlates');
      if (saved) {
        try {
          const parsed = JSON.parse(saved) as Record<string, SavedPlate & { plateType: number }>;
          const plates: Record<string, SavedPlate> = {};
          for (const [name, p] of Object.entries(parsed)) {
            // Plates saved before the qPCR pivot may be 6-48 well; those are dropped.
            if (p.plateType !== 96 && p.plateType !== 384) continue;
            const migrated = migrateWells(p.wells);
            plates[name] = { plateType: p.plateType, wells: migrated, targets: ensureTargetDefs(migrated, p.targets ?? {}) };
          }
          setSavedPlates(plates);
        } catch {
          console.error('Saved plates in local storage could not be read.');
        }
      }
    }
  }, []);

  useEffect(() => {
    const first = selection ? wells[getSelectedWells()[0]] : undefined;
    setEditData(
      first
        ? {
            sample: first.sample ?? '',
            targets: (first.targets ?? []).join(', '),
            task: wellTask(first),
            quantity: first.quantity !== undefined ? String(first.quantity) : '',
          }
        : EMPTY_EDIT
    );
  }, [selection, wells, getSelectedWells]);

  const getRowLabel = (index: number): string => {
    return String.fromCharCode(65 + index);
  };

  const handleMouseDown = (row: number, col: number, e: React.MouseEvent) => {
    const wellId = `${getRowLabel(row)}${col + 1}`;
    
    if (unusableWells.has(wellId)) return;

    if (getSelectedWells().includes(wellId)) {
      setSelection(null); 
      return;
    }
    
    setIsSelecting(true);
    if (e.shiftKey && selection) {
      const fixedWellId = `${getRowLabel(selection.fixed.row)}${selection.fixed.col + 1}`;
      if (unusableWells.has(fixedWellId)) return; 

      setSelection({
        ...selection,
        moving: { row, col },
        lastMoving: selection.moving
      });
    } else {
      setSelection({
        fixed: { row, col },
        moving: { row, col }
      });
    }
  };

  const handleMouseMove = (row: number, col: number) => {
    if (isSelecting && selection) {
       const movingWellId = `${getRowLabel(row)}${col + 1}`;
       if (unusableWells.has(movingWellId)) return;

      setSelection(prev => ({
        ...prev!,
        moving: { row, col }
      }));
    }
  };

  const handleMouseUp = () => {
    setIsSelecting(false);
  };

  const handleWellUpdate = () => {
    const selectedWells = getSelectedWells();
    if (selectedWells.length === 0) return;

    const sample = editData.sample.trim();
    const names = parseTargetList(editData.targets);
    const quantity = Number(editData.quantity);
    const newWells = { ...wells };

    selectedWells.forEach(wellId => {
      if (unusableWells.has(wellId)) return;
      const well: Well = { ...(wells[wellId] || {}) };
      // Blank fields leave the existing value alone, so one field can be set
      // across a mixed selection.
      if (sample) well.sample = sample;
      if (names.length) well.targets = names;
      if (editData.task === 'unknown') delete well.task;
      else well.task = editData.task;
      if (editData.task === 'standard' && editData.quantity.trim() && Number.isFinite(quantity)) {
        well.quantity = quantity;
      } else if (editData.task !== 'standard') {
        delete well.quantity;
      }
      newWells[wellId] = well;
    });

    saveToHistory(wells);
    setWells(newWells);
    setTargets((prev) => ensureTargetDefs(newWells, prev));
    saveToHistory(newWells);
    setSelection(null);
    setEditData(EMPTY_EDIT);
  };

  /** Empty the selected wells. */
  const handleClearWells = () => {
    const selectedWells = getSelectedWells();
    if (!selectedWells.length) return;
    const newWells = { ...wells };
    selectedWells.forEach((id) => delete newWells[id]);
    saveToHistory(wells);
    setWells(newWells);
    saveToHistory(newWells);
    setSelection(null);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && selection && getSelectedWells().length > 0) {
      e.preventDefault();
      handleWellUpdate();
    } else if (e.key === 'Escape') {
      setEditData(EMPTY_EDIT);
    }
  };

  const handleLegendMouseDown = (e: React.MouseEvent) => {
    setIsDraggingLegend(true);
    setDragOffset({
      x: e.clientX - legendPosition.x,
      y: e.clientY - legendPosition.y
    });
  };

  const handleLegendMouseMove = useCallback((e: MouseEvent) => {
    if (isDraggingLegend) {
      setLegendPosition({
        x: e.clientX - dragOffset.x,
        y: e.clientY - dragOffset.y
      });
    }
  }, [isDraggingLegend, dragOffset]);

  const handleLegendMouseUp = useCallback(() => {
    setIsDraggingLegend(false);
  }, []);

  useEffect(() => {
    if (isDraggingLegend) {
      window.addEventListener('mousemove', handleLegendMouseMove);
      window.addEventListener('mouseup', handleLegendMouseUp);
      return () => {
        window.removeEventListener('mousemove', handleLegendMouseMove);
        window.removeEventListener('mouseup', handleLegendMouseUp);
      };
    }
  }, [isDraggingLegend, handleLegendMouseMove, handleLegendMouseUp]);

  // Click outside handler for changelog dropdown
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (isChangelogOpen && changelogRef.current && !changelogRef.current.contains(e.target as Node)) {
        setIsChangelogOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsChangelogOpen(false);
      }
    };
    window.addEventListener('mousedown', handleClickOutside);
    window.addEventListener('keydown', handleEsc);
    return () => {
      window.removeEventListener('mousedown', handleClickOutside);
      window.removeEventListener('keydown', handleEsc);
    };
  }, [isChangelogOpen]);

  const handleRowSelect = (rowIndex: number) => {
    const { rows, cols } = PLATE_CONFIGURATIONS[plateType];
    if (edgeEffectEnabled && (rowIndex === 0 || rowIndex === rows - 1)) return;

    let startCol = 0;
    let endCol = cols - 1;
    if (edgeEffectEnabled) {
      startCol = 1;
      endCol = cols - 2;
    }
    if (startCol > endCol) return;

    setSelection({
      fixed: { row: rowIndex, col: startCol },
      moving: { row: rowIndex, col: endCol }
    });
  };

  const handleColumnSelect = (colIndex: number) => {
    const { rows, cols } = PLATE_CONFIGURATIONS[plateType];
    if (edgeEffectEnabled && (colIndex === 0 || colIndex === cols - 1)) return;

    let startRow = 0;
    let endRow = rows - 1;
     if (edgeEffectEnabled) {
      startRow = 1;
      endRow = rows - 2;
    }
    if (startRow > endRow) return;

    setSelection({
      fixed: { row: startRow, col: colIndex },
      moving: { row: endRow, col: colIndex }
    });
  };

  /**
   * Apply a laid-out experiment. Plate 1 replaces the current layout; further
   * plates are stored as saved plates so they are not lost, since the planner
   * holds one plate at a time.
   */
  const applyLayout = (result: LayoutResult, exp: Experiment) => {
    if (!result.plates.length) return;
    const defs: TargetMap = Object.fromEntries(exp.targets.map((t) => [t.name, t]));
    const first = result.plates[0].wells;

    saveToHistory(wells);
    setPlateType(exp.format);
    setEdgeEffectEnabled(exp.excludeEdgeWells);
    setWells(first);
    setTargets(defs);
    saveToHistory(first);
    setSelection(null);
    setExperiment(exp);
    setExportName(exp.meta.name);

    if (result.plates.length > 1) {
      const base = exp.meta.name || 'Experiment';
      const extras = { ...savedPlates };
      result.plates.forEach((p, i) => {
        extras[`${base} P${i + 1} of ${result.plates.length}`] = { plateType: exp.format, wells: p.wells, targets: defs };
      });
      setSavedPlates(extras);
      if (typeof window !== 'undefined') {
        localStorage.setItem('savedPlates', JSON.stringify(extras));
      }
    }
    setShowExperimentModal(false);
  };

  const exportBase = (exportName.trim() || 'qpcr_plate').replace(/[^\w.-]+/g, '_');

  const downloadCsv = () => {
    downloadText(`${exportBase}.csv`, exportPlateCsv(wells, targets, exportName.trim() || 'Plate 1'), 'text/csv');
  };

  const downloadQuantStudio = () => {
    downloadText(
      `${exportBase}_quantstudio_setup.txt`,
      exportQuantStudio(wells, targets, plateType, { block: plateType === 384 ? '384' : qsBlock, passiveReference: qsPassiveRef })
    );
  };

  const saveConfiguration = () => {
    if (!newPlateName) {
      setShowSaveModal(true);
    } else {
      const updatedSavedPlates = {
        ...savedPlates,
        [newPlateName]: { plateType, wells, targets },
      };
      setSavedPlates(updatedSavedPlates);
      if (typeof window !== 'undefined') {
        localStorage.setItem('savedPlates', JSON.stringify(updatedSavedPlates));
      }
      setShowSaveModal(false);
      setNewPlateName('');
    }
  };

  const loadConfiguration = (plateName: string) => {
    const config = savedPlates[plateName];
    if (config) {
      saveToHistory(wells);
      setPlateType(config.plateType);
      setWells(config.wells);
      setTargets(config.targets ?? ensureTargetDefs(config.wells, {}));
      saveToHistory(config.wells);
      setSelection(null);
      setShowLoadModal(false);
    }
  };

  // --- derived display state ---------------------------------------------------
  const sampleKeys = samplesInOrder(wells);
  const targetKeys = targetsInOrder(wells, targets).filter((t) => Object.values(wells).some((w) => w.targets?.includes(t)));
  const plateIssues = validatePlate(wells, targets);
  const issueWells = new Set(plateIssues.filter((i) => i.level === 'error').flatMap((i) => i.wells ?? []));
  const hasContent = Object.values(wells).some((w) => !isEmptyWell(w));

  /** Fill colours for a well: one per target when colouring by target, so multiplex wells show stripes. */
  const wellFills = (well: Well): string[] => {
    if (isEmptyWell(well)) return [];
    const task = wellTask(well);
    if (colorBy === 'task' || (task !== 'unknown' && task !== 'standard' && colorBy !== 'target')) {
      return [rgbCss(TASK_COLORS[task])];
    }
    if (colorBy === 'sample') {
      return well.sample ? [rgbCss(paletteColor(sampleKeys.indexOf(well.sample)))] : [rgbCss(TASK_COLORS[task])];
    }
    const names = well.targets ?? [];
    return names.length ? names.map((n) => rgbCss(paletteColor(targetKeys.indexOf(n)))) : ['rgb(243, 244, 246)'];
  };

  const legendItems: { key: string; color: string; note?: string }[] =
    colorBy === 'task'
      ? WELL_TASKS.filter((t) => Object.values(wells).some((w) => !isEmptyWell(w) && wellTask(w) === t)).map((t) => ({
          key: TASK_LABELS[t],
          color: rgbCss(TASK_COLORS[t]),
        }))
      : colorBy === 'sample'
        ? sampleKeys.map((s, i) => ({ key: s, color: rgbCss(paletteColor(i)) }))
        : targetKeys.map((t, i) => ({
            key: t,
            color: rgbCss(paletteColor(i)),
            note: targets[t] ? `${targets[t].reporter}${targets[t].reference ? ' · ref' : ''}` : 'no dye set',
          }));

  return (
    <div className={`p-2 md:p-6 mx-auto select-none ${plateType === 384 ? 'max-w-full md:max-w-[92rem]' : 'max-w-full md:max-w-6xl'}`}>
      {/* Version badge + changelog dropdown */}
      <div className="fixed right-2 bottom-3 md:bottom-auto md:top-2 z-40" ref={changelogRef}>
        <button
          onClick={() => setIsChangelogOpen((o) => !o)}
          className="px-3 py-2 rounded-md bg-gray-800 text-white text-sm shadow hover:bg-gray-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-gray-300 active:scale-[0.98]"
          aria-haspopup="true"
          aria-expanded={isChangelogOpen}
          aria-label="Open changelog"
        >
          v{appVersion}
        </button>
        {isChangelogOpen && (
          <div className="absolute right-0 mt-2 w-[calc(100vw-1rem)] sm:w-80 max-h-[70vh] sm:max-h-96 overflow-y-auto rounded-md border bg-white shadow-lg p-3 text-sm">
            <div className="flex items-center justify-between mb-2">
              <div className="font-semibold">Changelog</div>
              <button
                onClick={() => setIsChangelogOpen(false)}
                className="p-1 rounded hover:bg-gray-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-gray-300"
                aria-label="Close changelog"
              >
                ✕
              </button>
            </div>
            <div className="space-y-3">
              {CHANGELOG.map((entry) => (
                <div key={entry.version} className="border-b last:border-b-0 pb-2">
                  <div className="flex items-center justify-between">
                    <span className="font-medium">v{entry.version}</span>
                    {entry.date && <span className="text-xs text-gray-500">{entry.date}</span>}
                  </div>
                  <ul className="list-disc list-inside mt-1 text-gray-700">
                    {entry.changes.map((c, i) => (
                      <li key={i}>{c}</li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {legendItems.length > 0 && (
        <>
          {/* Toggle button for mobile */}
          <button
            onClick={() => setIsLegendVisible(!isLegendVisible)}
            className="fixed top-2 right-2 md:hidden z-30 bg-blue-500 text-white p-2 rounded-full shadow-lg"
            aria-label="Toggle legend"
          >
            {isLegendVisible ? '✕' : '☰'}
          </button>
          
          {isLegendVisible && (
            <div 
              className="fixed w-32 md:w-40 p-2 md:p-3 border rounded bg-white shadow-md z-20 max-h-64 md:max-h-96 overflow-y-auto cursor-move text-xs md:text-sm"
              style={{ 
                left: `${legendPosition.x}px`, 
                top: `${legendPosition.y}px` 
              }}
              onMouseDown={handleLegendMouseDown}
            >
              <div className="flex justify-between items-center mb-1 md:mb-2">
                <h3 className="font-bold text-xs md:text-sm">{colorBy === 'target' ? 'Targets' : colorBy === 'sample' ? 'Samples' : 'Well types'}</h3>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    setIsLegendVisible(false);
                  }}
                  className="md:hidden text-gray-500 hover:text-gray-700 text-lg leading-none"
                  aria-label="Close legend"
                >
                  ✕
                </button>
              </div>
              <div className="flex flex-col space-y-1 md:space-y-2">
                {legendItems.map((item) => (
                  <div
                    key={item.key}
                    className="flex items-center justify-between gap-1 p-0.5 md:p-1 rounded text-xs"
                    style={{ backgroundColor: item.color }}
                    title={item.note ? `${item.key} (${item.note})` : item.key}
                  >
                    <span className="truncate text-xs">{item.key}</span>
                    {item.note && <span className="shrink-0 text-[10px] text-gray-700">{item.note}</span>}
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}

      <div className="mb-4 md:mb-6 space-y-2 md:space-y-4">
        <h1 className="text-lg md:text-2xl font-bold">qPCR Plate Planner</h1>
        <div className="flex flex-wrap items-center gap-2 md:gap-4">
          <select
            value={plateType.toString()}
            onChange={(e) => {
              setPlateType(Number(e.target.value) as PlateFormat);
              setSelection(null);
            }}
            className="p-2 border rounded"
          >
            {Object.entries(PLATE_CONFIGURATIONS).map(([type]) => (
              <option key={type} value={type}>
                {type}-well plate
              </option>
            ))}
          </select>
          
          <button
            onClick={() => setShowSaveModal(true)}
            className="flex items-center px-4 py-2 bg-blue-500 text-white rounded hover:bg-blue-600 text-sm"
          >
            <Save className="w-4 h-4 mr-1" /> Save
          </button>

          <button
            onClick={() => setShowLoadModal(true)}
            className="flex items-center px-4 py-2 bg-green-500 text-white rounded hover:bg-green-600 text-sm"
          >
            <Upload className="w-4 h-4 mr-1" /> Load
          </button>

          <button
            onClick={() => setShowClearConfirm(true)}
            className="flex items-center px-4 py-2 bg-red-500 text-white rounded hover:bg-red-600 text-sm"
          >
            <Trash className="w-4 h-4 mr-1" /> Clear
          </button>
          
          <button
            onClick={() => setShowExperimentModal(true)}
            className="flex items-center px-4 py-2 bg-indigo-600 text-white rounded hover:bg-indigo-700 text-sm"
            title="Lay out samples × targets × replicates with NTC and no-RT controls"
          >
            <FlaskConical className="w-4 h-4 mr-1" /> Experiment
          </button>

          <button
            onClick={triggerFileInput}
            className="flex items-center px-4 py-2 bg-teal-500 text-white rounded hover:bg-teal-600 text-sm"
            title="Import a plate CSV"
          >
            <FileUp className="w-4 h-4 mr-1" /> Import
          </button>

          <button
            onClick={() => {
              setQsBlock(plateType === 384 ? '384' : qsBlock === '384' ? '96' : qsBlock);
              setShowExportModal(true);
            }}
            disabled={!hasContent}
            className="flex items-center px-4 py-2 bg-purple-500 text-white rounded hover:bg-purple-600 text-sm disabled:opacity-40 disabled:cursor-not-allowed"
            title="Export a CSV or a QuantStudio plate-setup file"
          >
            <FileDown className="w-4 h-4 mr-1" /> Export
          </button>

          <button
            onClick={handleQuickShare}
            disabled={Object.keys(wells).length === 0}
            className={`flex items-center px-4 py-2 text-white rounded text-sm ${
              Object.keys(wells).length > 0
                ? 'bg-orange-500 hover:bg-orange-600'
                : 'bg-gray-400 cursor-not-allowed'
            }`}
            title="Create a shareable URL for this plate"
          >
            <Share2 className="w-4 h-4 mr-1" /> Share
          </button>

          <label className="flex items-center space-x-1 cursor-pointer text-sm">
            <input
              type="checkbox"
              checked={edgeEffectEnabled}
              onChange={(e) => setEdgeEffectEnabled(e.target.checked)}
              className="form-checkbox h-4 w-4 text-blue-600"
            />
            <span>Leave edge wells empty</span>
          </label>

          <label className="flex items-center gap-1 text-sm">
            <span>Colour by</span>
            <select value={colorBy} onChange={(e) => setColorBy(e.target.value as ColorBy)} className="p-1 border rounded">
              <option value="target">target</option>
              <option value="sample">sample</option>
              <option value="task">well type</option>
            </select>
          </label>

          {plateIssues.length > 0 && (
            <span
              className={`flex items-center gap-1 text-xs px-2 py-1 rounded border ${
                plateIssues.some((i) => i.level === 'error')
                  ? 'bg-red-50 text-red-700 border-red-200'
                  : 'bg-amber-50 text-amber-800 border-amber-200'
              }`}
              title={plateIssues.map((i) => i.message).join('\n')}
            >
              <AlertTriangle className="w-3.5 h-3.5" />
              {plateIssues.length} plate check{plateIssues.length > 1 ? 's' : ''}
            </span>
          )}
        </div>

        {/* Hidden File Input */}
        <input 
          type="file"
          ref={fileInputRef}
          onChange={handleFileUpload}
          accept=".csv"
          style={{ display: 'none' }}
        />

        <datalist id="planner-targets">
          {targetsInOrder(wells, targets).map((t) => (
            <option key={t} value={t} />
          ))}
        </datalist>
        <div className="space-y-1.5 md:space-y-2">
          <div className="flex flex-col md:flex-row gap-1.5 md:gap-2">
            <input
              type="text"
              placeholder="Sample"
              value={editData.sample}
              onChange={(e) => setEditData(prev => ({ ...prev, sample: e.target.value }))}
              onKeyDown={handleKeyDown}
              className={`p-1.5 md:p-2 border rounded w-full text-sm md:text-base ${!selection || getSelectedWells().length === 0 ? 'opacity-50' : ''}`}
              disabled={!selection || getSelectedWells().length === 0}
            />
            <input
              type="text"
              list="planner-targets"
              placeholder="Target(s) — separate multiplex targets with commas"
              value={editData.targets}
              onChange={(e) => setEditData(prev => ({ ...prev, targets: e.target.value }))}
              onKeyDown={handleKeyDown}
              className={`p-1.5 md:p-2 border rounded w-full text-sm md:text-base ${!selection || getSelectedWells().length === 0 ? 'opacity-50' : ''}`}
              disabled={!selection || getSelectedWells().length === 0}
            />
          </div>
          <div className="flex space-x-1.5 md:space-x-2">
            <select
              value={editData.task}
              onChange={(e) => setEditData(prev => ({ ...prev, task: e.target.value as WellTask }))}
              onKeyDown={handleKeyDown}
              className={`p-1.5 md:p-2 border rounded w-full text-sm md:text-base ${!selection || getSelectedWells().length === 0 ? 'opacity-50' : ''}`}
              disabled={!selection || getSelectedWells().length === 0}
              aria-label="Well type"
            >
              {WELL_TASKS.map((t) => (
                <option key={t} value={t}>{TASK_LABELS[t]}</option>
              ))}
            </select>
            {editData.task === 'standard' && (
              <input
                type="text"
                inputMode="decimal"
                placeholder="Quantity (e.g. copies)"
                value={editData.quantity}
                onChange={(e) => setEditData(prev => ({ ...prev, quantity: e.target.value }))}
                onKeyDown={handleKeyDown}
                className="p-1.5 md:p-2 border rounded w-full text-sm md:text-base"
                disabled={!selection || getSelectedWells().length === 0}
              />
            )}
          </div>
          <div className="flex space-x-2">
            <button
              onClick={handleWellUpdate}
              disabled={!selection || getSelectedWells().length === 0}
              className={`flex-1 px-4 py-2 text-white rounded ${
                selection && getSelectedWells().length > 0
                ? 'bg-blue-500 hover:bg-blue-600'
                : 'bg-gray-400 cursor-not-allowed'
              }`}
            >
              {selection && getSelectedWells().length > 0 ? 'Update Selected Wells' : 'Select Wells to Update'}
            </button>
            <button
              onClick={handleClearWells}
              disabled={!selection || getSelectedWells().length === 0}
              className={`flex items-center justify-center px-4 py-2 rounded border ${
                selection && getSelectedWells().length > 0 ? 'hover:bg-gray-50' : 'opacity-40 cursor-not-allowed'
              }`}
              title="Empty the selected wells (Delete key)"
            >
              <Trash className="w-4 h-4 mr-1" /> Clear wells
            </button>
          </div>
        </div>
      </div>

      {/* Plate. The wrapper is the measured element: it is always exactly as
          wide as the page container allows, and the grid inside is sized to fit
          it, so there is never horizontal scrolling. */}
      <div ref={plateAreaRef} className="relative w-full">
        <div
          ref={plateRef}
          className="inline-block"
          onMouseLeave={handleMouseUp}
        >
          <div className="flex">
            <div
              className="flex-none bg-gray-200 hover:bg-gray-300 flex items-center justify-center cursor-pointer leading-none"
              style={{ width: metrics.header, height: metrics.header, fontSize: metrics.headerFont }}
              title="Select or clear the whole plate"
              onClick={() => {
                const { rows, cols } = PLATE_CONFIGURATIONS[plateType];
                if (selection && getSelectedWells().length > 0) {
                  setSelection(null);
                } else {
                  let startRow = 0, endRow = rows - 1, startCol = 0, endCol = cols - 1;
                  if (edgeEffectEnabled) {
                    startRow = 1; endRow = rows - 2;
                    startCol = 1; endCol = cols - 2;
                  }
                  if (startRow <= endRow && startCol <= endCol) {
                    setSelection({
                      fixed: { row: startRow, col: startCol },
                      moving: { row: endRow, col: endCol }
                    });
                  } else {
                    setSelection(null);
                  }
                }
              }}
            >
              &#9744;
            </div>
            {Array.from({length: PLATE_CONFIGURATIONS[plateType].cols}).map((_, colIndex) => (
              <div
                key={colIndex}
                className={`flex-none flex items-center justify-center font-semibold leading-none ${
                  edgeEffectEnabled && (colIndex === 0 || colIndex === PLATE_CONFIGURATIONS[plateType].cols - 1)
                  ? 'bg-gray-200 cursor-not-allowed'
                  : 'cursor-pointer hover:bg-gray-100'
                }`}
                style={{ width: metrics.well, height: metrics.header, fontSize: metrics.headerFont }}
                onClick={() => handleColumnSelect(colIndex)}
              >
                {colIndex + 1}
              </div>
            ))}
          </div>

          {Array.from({length: PLATE_CONFIGURATIONS[plateType].rows}).map((_, rowIndex) => (
            <div key={rowIndex} className="flex">
              <div
                className={`flex-none flex items-center justify-center font-semibold leading-none ${
                  edgeEffectEnabled && (rowIndex === 0 || rowIndex === PLATE_CONFIGURATIONS[plateType].rows - 1)
                  ? 'bg-gray-200 cursor-not-allowed'
                  : 'cursor-pointer hover:bg-gray-100'
                }`}
                style={{ width: metrics.header, height: metrics.well, fontSize: metrics.headerFont }}
                onClick={() => handleRowSelect(rowIndex)}
              >
                {String.fromCharCode(65 + rowIndex)}
              </div>
              {Array.from({length: PLATE_CONFIGURATIONS[plateType].cols}).map((_, colIndex) => {
                const wellId = `${String.fromCharCode(65 + rowIndex)}${colIndex + 1}`;
                const well: Well = wells[wellId] || {};
                const isUnusable = unusableWells.has(wellId);
                const isSelected = !isUnusable && getSelectedWells().includes(wellId);
                const fills = isUnusable ? [] : wellFills(well);
                const task = wellTask(well);
                const flagged = issueWells.has(wellId);
                // Always available on hover -- this is the graceful degradation
                // when the well is too small to render its text.
                const wellTitle = [
                  wellId,
                  isUnusable ? 'excluded (edge)' : '',
                  well.sample,
                  (well.targets ?? [])
                    .map((t) => (targets[t] ? `${t} (${targets[t].reporter})` : t))
                    .join(' + '),
                  task !== 'unknown' ? TASK_LABELS[task] : '',
                  task === 'standard' && well.quantity !== undefined ? `qty ${well.quantity}` : '',
                  well.replicate ? `rep ${well.replicate}` : '',
                ].filter(Boolean).join(' \u00b7 ');
                return (
                  <div
                    key={`${rowIndex}-${colIndex}`}
                    className={`flex-none border border-gray-300 relative overflow-hidden ${
                      isUnusable ? 'cursor-not-allowed' : 'cursor-pointer'
                    }`}
                    style={{
                      width: metrics.well,
                      height: metrics.well,
                      backgroundColor: isUnusable ? 'rgb(229 231 235)' : fills.length ? fills[0] : 'white',
                      backgroundImage:
                        fills.length > 1
                          ? `linear-gradient(to right, ${fills
                              .map((c, i) => `${c} ${(i * 100) / fills.length}%, ${c} ${((i + 1) * 100) / fills.length}%`)
                              .join(', ')})`
                          : undefined,
                      boxShadow: flagged ? 'inset 0 0 0 2px rgb(220 38 38)' : undefined,
                    }}
                    title={wellTitle}
                    onMouseDown={(e) => handleMouseDown(rowIndex, colIndex, e)}
                    onMouseMove={() => handleMouseMove(rowIndex, colIndex)}
                    onMouseUp={handleMouseUp}
                  >
                    {isSelected && (
                      <div className="absolute inset-0 bg-blue-500 opacity-30 pointer-events-none" />
                    )}
                    {isUnusable && (
                       <div
                         className="absolute inset-0 flex items-center justify-center text-gray-500 leading-none pointer-events-none"
                         style={{ fontSize: Math.max(8, Math.round(metrics.well * 0.5)) }}
                       >
                         X
                       </div>
                    )}
                    {!isUnusable && metrics.showTargets && !isEmptyWell(well) && (
                      <div
                        className="absolute inset-0 overflow-hidden pointer-events-none leading-tight"
                        style={{ padding: metrics.wellPad, fontSize: metrics.wellFont }}
                      >
                        {metrics.showSample && well.sample && <span className="block truncate font-medium">{well.sample}</span>}
                        {well.targets?.length ? (
                          <span className="block truncate font-semibold">{well.targets.join('+')}</span>
                        ) : null}
                        {TASK_BADGES[task] && (
                          <span className="block truncate text-gray-700">
                            {TASK_BADGES[task]}
                            {task === 'standard' && well.quantity !== undefined && metrics.showSample ? ` ${well.quantity}` : ''}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      </div>
      {showSaveModal && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-white p-6 rounded-lg max-w-md w-full">
            <h2 className="text-xl font-bold mb-4">Save Plate Configuration</h2>
            <input
              type="text"
              placeholder="Plate Name"
              value={newPlateName}
              onChange={(e) => setNewPlateName(e.target.value)}
              className="p-2 border rounded w-full"
            />
            <button
              onClick={saveConfiguration}
              className="mt-4 w-full p-2 bg-blue-500 text-white rounded hover:bg-blue-600"
            >
              Save
            </button>
            <button
              onClick={() => setShowSaveModal(false)}
              className="mt-2 w-full p-2 bg-gray-200 rounded"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {showLoadModal && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-white p-6 rounded-lg max-w-md w-full">
            <h2 className="text-xl font-bold mb-4">Load Plate Configuration</h2>
            {Object.keys(savedPlates).length > 0 ? (
              <ul className="max-h-60 overflow-y-auto mb-4 border rounded">
                {Object.keys(savedPlates).map((plateName) => (
                  <li
                    key={plateName}
                    onClick={() => loadConfiguration(plateName)}
                    className="p-2 hover:bg-gray-100 cursor-pointer border-b last:border-b-0"
                  >
                    {plateName} ({savedPlates[plateName].plateType}-well)
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-gray-500 mb-4">No saved plates found.</p>
            )}
            <button
              onClick={() => setShowLoadModal(false)}
              className="mt-2 w-full p-2 bg-gray-200 rounded"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {showClearConfirm && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-white p-6 rounded-lg max-w-md w-full">
            <h2 className="text-xl font-bold mb-4">Clear Saved Plates?</h2>
            <p className="mb-4">Are you sure you want to clear all saved plate configurations? This cannot be undone.</p>
            <div className="flex space-x-2">
              <button
                onClick={() => {
                  localStorage.removeItem('savedPlates');
                  setSavedPlates({});
                  setShowClearConfirm(false);
                }}
                className="flex-1 p-2 bg-red-500 text-white rounded hover:bg-red-600"
              >
                Clear
              </button>
              <button
                onClick={() => setShowClearConfirm(false)}
                className="flex-1 p-2 bg-gray-200 rounded"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Quick Share Modal */}
      {showShareModal && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-white p-6 rounded-lg max-w-lg w-full mx-4">
            <div className="flex justify-between items-center mb-4">
              <h2 className="text-xl font-bold">Quick Share</h2>
              <button
                onClick={() => setShowShareModal(false)}
                className="text-gray-500 hover:text-gray-700"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            
            <p className="text-sm text-gray-600 mb-4">
              Share this link to let others view your plate configuration. 
              <span className="text-orange-600 font-medium"> Note: This link is not encrypted.</span>
            </p>

            {/* Short URL section */}
            <div className="mb-4">
              <label className="text-xs font-medium text-gray-500 uppercase tracking-wide">Short URL</label>
              <div className="flex items-center gap-2 mt-1">
                <input
                  type="text"
                  readOnly
                  value={isShortening ? 'Generating...' : (shortUrl || shortenError || 'Generating short URL...')}
                  className={`flex-1 p-2 border rounded text-sm font-mono truncate ${
                    shortenError ? 'bg-red-50 text-red-600' : shortUrl ? 'bg-green-50' : 'bg-gray-50'
                  }`}
                />
                <button
                  onClick={() => copyShareUrl(true)}
                  disabled={!shortUrl || isShortening}
                  className={`flex items-center px-3 py-2 rounded transition-colors ${
                    copied 
                      ? 'bg-green-500 text-white' 
                      : shortUrl 
                        ? 'bg-blue-500 text-white hover:bg-blue-600'
                        : 'bg-gray-300 text-gray-500 cursor-not-allowed'
                  }`}
                >
                  {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                </button>
              </div>
            </div>

            {/* Full URL section (collapsible) */}
            <details className="mb-4">
              <summary className="text-xs font-medium text-gray-500 uppercase tracking-wide cursor-pointer hover:text-gray-700">
                Full URL ({shareUrl.length} chars)
              </summary>
              <div className="flex items-center gap-2 mt-1">
                <input
                  type="text"
                  readOnly
                  value={shareUrl}
                  className="flex-1 p-2 border rounded bg-gray-50 text-sm font-mono truncate"
                />
                <button
                  onClick={() => copyShareUrl(false)}
                  className="flex items-center px-3 py-2 rounded bg-gray-200 text-gray-700 hover:bg-gray-300 transition-colors"
                >
                  <Copy className="w-4 h-4" />
                </button>
              </div>
            </details>

            {shareStats && (
              <div className="mb-4">
                {shortUrl ? (
                  <>
                    <div className="flex justify-center mb-3 p-4 bg-white border rounded">
                      <QRCodeSVG 
                        value={shortUrl} 
                        size={180}
                        level="M"
                        includeMargin={true}
                      />
                    </div>
                    <div className="text-xs text-green-600 p-2 bg-green-50 rounded text-center">
                      <p>✅ {shareStats.wellCount} wells • Using short URL for easy scanning</p>
                    </div>
                  </>
                ) : isShortening ? (
                  <div className="flex justify-center mb-3 p-4 bg-gray-50 border rounded">
                    <div className="animate-pulse text-gray-400">Generating QR code...</div>
                  </div>
                ) : shareUrl.length <= 2331 ? (
                  <>
                    <div className="flex justify-center mb-3 p-4 bg-white border rounded">
                      <QRCodeSVG 
                        value={shareUrl} 
                        size={180}
                        level="L"
                        includeMargin={true}
                      />
                    </div>
                    <div className="text-xs text-gray-500 p-2 bg-gray-50 rounded text-center">
                      <p>{shareStats.wellCount} wells • {shareUrl.length} chars • 
                        {shareUrl.length <= 500 ? '✅ Easy to scan' : 
                         shareUrl.length <= 1500 ? '⚠️ Medium density' : '⚠️ High density'}
                      </p>
                    </div>
                  </>
                ) : (
                  <div className="text-sm text-orange-600 p-3 bg-orange-50 border border-orange-200 rounded text-center">
                    <p className="font-medium mb-1">⚠️ QR Code too large</p>
                    <p className="text-xs text-gray-600">
                      {shareStats.wellCount} wells ({shareUrl.length} chars) exceeds QR code capacity.
                      Use the copy button above to share the URL directly.
                    </p>
                  </div>
                )}
              </div>
            )}

            <div className="flex gap-2">
              <button
                onClick={() => {
                  // Open in new window to test (use short URL if available)
                  window.open(shortUrl || shareUrl, '_blank');
                }}
                className="flex-1 p-2 bg-gray-100 rounded hover:bg-gray-200"
              >
                Test Link
              </button>
              <button
                onClick={() => setShowShareModal(false)}
                className="flex-1 p-2 bg-blue-500 text-white rounded hover:bg-blue-600"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      {showExperimentModal && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-start justify-center z-50 p-4 overflow-y-auto">
          <div className="bg-white rounded-lg w-full max-w-5xl my-4">
            <ExperimentBuilderPanel
              format={plateType}
              excludeEdgeWells={edgeEffectEnabled}
              initial={experiment ?? undefined}
              onApply={applyLayout}
              onClose={() => setShowExperimentModal(false)}
            />
          </div>
        </div>
      )}

      {showExportModal && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white p-5 rounded-lg max-w-lg w-full max-h-[90vh] overflow-y-auto">
            <div className="flex justify-between items-center mb-3">
              <h2 className="text-xl font-bold">Export plate</h2>
              <button onClick={() => setShowExportModal(false)} className="text-gray-500 hover:text-gray-700" aria-label="Close">
                <X className="w-5 h-5" />
              </button>
            </div>

            <label className="flex items-center gap-2 text-sm mb-3">
              <span className="shrink-0">Name</span>
              <input
                value={exportName}
                onChange={(e) => setExportName(e.target.value)}
                placeholder="qpcr_plate"
                className="p-1.5 border rounded w-full"
              />
            </label>

            {plateIssues.length > 0 && (
              <ul className="mb-3 flex flex-col gap-1 text-xs">
                {plateIssues.map((i, k) => (
                  <li
                    key={k}
                    className={`border rounded px-2 py-1 ${
                      i.level === 'error'
                        ? 'bg-red-50 border-red-200 text-red-700'
                        : i.level === 'warning'
                          ? 'bg-amber-50 border-amber-200 text-amber-800'
                          : 'bg-blue-50 border-blue-200 text-blue-800'
                    }`}
                  >
                    {i.message}
                  </li>
                ))}
              </ul>
            )}

            <div className="border rounded p-3 mb-3">
              <h3 className="font-semibold text-sm">CSV</h3>
              <p className="text-xs text-gray-600 mt-0.5 mb-2">
                One row per well and target, with dyes. Re-imports here, and opens in any spreadsheet.
              </p>
              <button onClick={downloadCsv} className="flex items-center gap-1 px-3 py-1.5 text-sm bg-purple-500 text-white rounded hover:bg-purple-600">
                <FileDown className="w-4 h-4" /> Download CSV
              </button>
            </div>

            <div className="border rounded p-3">
              <h3 className="font-semibold text-sm flex items-center gap-2">
                QuantStudio plate setup
                <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-amber-100 text-amber-800">beta</span>
              </h3>
              <p className="text-xs text-gray-600 mt-0.5 mb-2">
                Tab-delimited .txt for QuantStudio 6/7 Flex and 12K Flex: in the software, Plate Setup →
                Import Plate Setup. Not yet checked against a file from the instrument, so check the layout
                after importing.
              </p>
              <div className="flex flex-wrap gap-3 text-sm mb-2">
                <label className="flex items-center gap-1">
                  <span>Block</span>
                  <select
                    value={plateType === 384 ? '384' : qsBlock}
                    onChange={(e) => setQsBlock(e.target.value as QuantStudioBlock)}
                    disabled={plateType === 384}
                    className="p-1 border rounded"
                  >
                    {(plateType === 384 ? (['384'] as const) : (['96', '96-fast'] as const)).map((b) => (
                      <option key={b} value={b}>{QUANTSTUDIO_BLOCKS[b]}</option>
                    ))}
                  </select>
                </label>
                <label className="flex items-center gap-1">
                  <span>Passive reference</span>
                  <select value={qsPassiveRef} onChange={(e) => setQsPassiveRef(e.target.value as 'ROX' | 'None')} className="p-1 border rounded">
                    <option value="ROX">ROX</option>
                    <option value="None">None</option>
                  </select>
                </label>
              </div>
              <button
                onClick={downloadQuantStudio}
                disabled={plateIssues.some((i) => i.level === 'error')}
                className="flex items-center gap-1 px-3 py-1.5 text-sm bg-gray-800 text-white rounded hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed"
                title={plateIssues.some((i) => i.level === 'error') ? 'Fix the errors above first' : undefined}
              >
                <FileDown className="w-4 h-4" /> Download QuantStudio .txt
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default AssayPlateDesigner;