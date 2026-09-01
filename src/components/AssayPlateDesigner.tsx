"use client"

import React, { useState, useRef, useEffect, useCallback } from 'react';
import { Save, FileDown, Upload, Trash, Calculator, Shuffle, FileUp, Share2, Copy, Check, X, LayoutGrid, FlaskConical, Droplets, FileJson } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { TitrationCalculator } from '../lib/titration_calculation';
import { createShareUrl, parseShareUrl, getNotationStats } from '../lib/plate-notation';
import { PLATE_CONFIGURATIONS, type Well, type SavedPlate, type SelectionState } from '../lib/types';
import packageJson from '../../package.json';
import { CHANGELOG } from '../lib/changelog';
import RandomizationPanel from './RandomizationPanel';
import CompoundImportPanel from './CompoundImportPanel';
import EchoExportPanel from './EchoExportPanel';
import DesignTemplatePanel from './DesignTemplatePanel';
import type { CompoundEntry } from '../lib/compound-import';
import { expandDoseSeries, type EchoRunParameters } from '../lib/echo-export';
import {
  templateToCompoundEntries,
  templateToEchoParameters,
  type DesignTemplate,
  type TemplateExport,
  type TemplateRandomization,
} from '../lib/design-template';

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

// Largest well we ever draw for a given format (px). These match what the old
// fixed Tailwind classes rendered at desktop widths, so nothing gets bigger than
// before -- but below this the plate scales down to whatever the container can
// actually show, so the full plate always fits without horizontal scrolling.
const getMaxWellPx = (plateType: keyof typeof PLATE_CONFIGURATIONS): number => {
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
  showCellType: boolean;
  showCompound: boolean;
  showConcentration: boolean;
}

/**
 * Derives every pixel dimension of the plate from the measured container width
 * (and, on desktop, the viewport height). Wells stay square because a single
 * `well` value is used for both axes, and the headers stay aligned because they
 * are laid out from the very same numbers.
 */
const computePlateMetrics = (
  plateType: keyof typeof PLATE_CONFIGURATIONS,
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
    showCellType: well >= 60,
    showCompound: well >= 22,
    showConcentration: well >= 40,
  };
};

const getCompoundColor = (compound: string, concentration?: string, allWells?: { [key: string]: Well }): string => {
  if (!compound) return 'transparent';
  
  // Base palette - storing hue and saturation only
  const colorPalette = [
    { h: 0, s: 85 },      // Red
    { h: 210, s: 85 },    // Blue
    { h: 120, s: 70 },    // Green
    { h: 45, s: 90 },     // Yellow
    { h: 280, s: 75 },    // Purple
    { h: 30, s: 85 },     // Orange
    { h: 340, s: 80 },    // Pink
    { h: 180, s: 70 },    // Cyan
    { h: 160, s: 65 },    // Teal
    { h: 270, s: 60 },    // Violet
    { h: 15, s: 80 },     // Coral
    { h: 200, s: 75 },    // Sky Blue
    { h: 80, s: 65 },     // Lime
    { h: 320, s: 70 },    // Magenta
    { h: 190, s: 80 },    // Turquoise
    { h: 50, s: 85 },     // Bright Yellow
    { h: 140, s: 70 },    // Emerald
    { h: 240, s: 70 },    // Indigo
    { h: 20, s: 75 },     // Salmon
    { h: 300, s: 65 },    // Orchid
  ];
  
  // Improved hash function for better distribution
  let hash = 0;
  for (let i = 0; i < compound.length; i++) {
    const char = compound.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash; // Convert to 32-bit integer
  }
  
  // Use hash to select a color from the palette
  const colorIndex = Math.abs(hash) % colorPalette.length;
  const baseColor = colorPalette[colorIndex];
  
  // Default lightness
  let lightness = 60;
  
  // If concentration and allWells are provided, adjust lightness based on concentration
  if (concentration && allWells) {
    const concValue = parseFloat(concentration);
    if (!isNaN(concValue)) {
      // Find all wells with the same compound
      const sameCompoundConcentrations = Object.values(allWells)
        .filter(w => w.compound === compound && w.concentration)
        .map(w => parseFloat(w.concentration || '0'))
        .filter(c => !isNaN(c));
      
      if (sameCompoundConcentrations.length > 0) {
        const minConc = Math.min(...sameCompoundConcentrations);
        const maxConc = Math.max(...sameCompoundConcentrations);
        
        // If there's a range, scale lightness from 75% (lighter, low dose) to 25% (dark, high dose)
        if (maxConc > minConc) {
          const normalized = (concValue - minConc) / (maxConc - minConc);
          lightness = 85 - (normalized * 50); // Maps 0->75%, 1->25%
        }
      }
    }
  }
  
  return `hsla(${baseColor.h}, ${baseColor.s}%, ${lightness}%, 0.85)`;
};

const AssayPlateDesigner = () => {
  const [plateType, setPlateType] = useState<keyof typeof PLATE_CONFIGURATIONS>(96);
  const [wells, setWells] = useState<{ [key: string]: Well }>({});
  const [isSelecting, setIsSelecting] = useState(false);
  const [selection, setSelection] = useState<SelectionState | null>(null);
  const [editData, setEditData] = useState({
    cellType: '',
    compound: '',
    concentration: '',
    concentrationUnits: ''
  });
  const [uniqueCompounds, setUniqueCompounds] = useState<Set<string>>(new Set());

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
  const [showTitrationModal, setShowTitrationModal] = useState(false);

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

  // Design / compound-list / Echo export panels. All three require a 96- or
  // 384-well plate, which is what the randomizer and Echo exporter support.
  const [showDesignModal, setShowDesignModal] = useState(false);
  const [showCompoundImport, setShowCompoundImport] = useState(false);
  const [showEchoExport, setShowEchoExport] = useState(false);
  const [importedCompounds, setImportedCompounds] = useState<CompoundEntry[]>([]);

  // Run template. Applying one pre-loads the Design and Echo Export panels,
  // which read these on mount, so the panels stay the single place that owns
  // their own form state.
  const [showTemplateModal, setShowTemplateModal] = useState(false);
  const [templateName, setTemplateName] = useState('');
  const [templateParams, setTemplateParams] = useState<EchoRunParameters | null>(null);
  const [templateExport, setTemplateExport] = useState<TemplateExport | null>(null);
  const [templateRandomization, setTemplateRandomization] = useState<TemplateRandomization | null>(null);
  /**
   * The applied template's expanded dose series, so the Design panel's curve
   * builder offers exactly the concentrations the Echo export will produce.
   */
  const [templateDoseSeries, setTemplateDoseSeries] = useState<
    { units: string; concentrations: number[] } | null
  >(null);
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
  const prevPlateTypeRef = useRef<keyof typeof PLATE_CONFIGURATIONS | undefined>(undefined);

  const fileInputRef = useRef<HTMLInputElement>(null); // Ref for the hidden file input

  // Function to trigger the hidden file input
  const triggerFileInput = () => {
    fileInputRef.current?.click();
  };

  // Function to parse CSV row, handling quotes
  const parseCsvRow = (row: string): string[] => {
    const result: string[] = [];
    let currentField = '';
    let inQuotes = false;
    for (let i = 0; i < row.length; i++) {
      const char = row[i];
      if (char === '"' && (i === 0 || row[i - 1] !== '\\')) { // Handle escaped quotes later if needed
        inQuotes = !inQuotes;
      } else if (char === ',' && !inQuotes) {
        result.push(currentField.trim());
        currentField = '';
      } else {
        currentField += char;
      }
    }
    result.push(currentField.trim()); // Add the last field
    return result.map(field => field.startsWith('"') && field.endsWith('"') ? field.slice(1, -1) : field);
  };

  // Updated file upload handler
  const handleFileUpload = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();

    reader.onload = (e) => {
      const text = e.target?.result as string;
      if (!text) {
        alert('Error reading file content.');
        return;
      }

      try {
        const lines = text.trim().split(/\r?\n/); // Split lines, handle Windows/Unix endings
        if (lines.length < 2) {
          alert('CSV file must contain at least a header and one data row.');
          return;
        }

        const header = parseCsvRow(lines[0]);
        
        // Find indices of required and optional columns
        const wellIndex = header.findIndex(h => h.toLowerCase() === 'well');
        const cellTypeIndex = header.findIndex(h => h.toLowerCase() === 'cell type');
        const compoundIndex = header.findIndex(h => h.toLowerCase() === 'compound');
        const concentrationIndex = header.findIndex(h => h.toLowerCase() === 'concentration');
        const unitsIndex = header.findIndex(h => h.toLowerCase() === 'concentration units');
        const titrationIdIndex = header.findIndex(h => h.toLowerCase() === 'titration id');
        const dilutionStepIndex = header.findIndex(h => h.toLowerCase() === 'dilution step');
        const replicateIndex = header.findIndex(h => h.toLowerCase() === 'replicate');

        // Validate required columns
        if (wellIndex === -1 || cellTypeIndex === -1 || compoundIndex === -1) {
          alert('CSV file is missing required columns: "Well", "Cell Type", or "Compound".');
          return;
        }

        const newWells: { [key: string]: Well } = {};
        for (let i = 1; i < lines.length; i++) {
          if (!lines[i].trim()) continue; // Skip empty lines
          const rowData = parseCsvRow(lines[i]);
          const wellId = rowData[wellIndex]; 

          if (!wellId) continue; // Skip rows without a Well ID

          // Basic validation for wellId format (e.g., A1, B12)
          if (!/^[A-Z]+\d+$/.test(wellId)) {
             console.warn(`Skipping row ${i + 1}: Invalid Well ID format "${wellId}"`);
             continue;
          }

          newWells[wellId] = {
            cellType: rowData[cellTypeIndex] ?? '',
            compound: rowData[compoundIndex] ?? '',
            concentration: concentrationIndex !== -1 ? rowData[concentrationIndex] ?? '' : '',
            concentrationUnits: unitsIndex !== -1 ? rowData[unitsIndex] ?? '' : '',
            titrationId: titrationIdIndex !== -1 ? rowData[titrationIdIndex] ?? '' : '',
            // Handle potential numeric conversion for dilutionStep and replicate
            dilutionStep: dilutionStepIndex !== -1 && rowData[dilutionStepIndex] ? Number(rowData[dilutionStepIndex]) : undefined,
            replicate: replicateIndex !== -1 && rowData[replicateIndex] ? Number(rowData[replicateIndex]) : undefined,
          };
        }

        saveToHistory(wells); // Save current state before overwriting
        setWells(newWells);
        saveToHistory(newWells); // Save new state
        setSelection(null); // Clear selection after import
        alert('Plate data imported successfully!');

      } catch (error) {
        console.error("Error parsing CSV:", error);
        alert('Failed to parse CSV file. Please ensure it is correctly formatted.');
      }

      // Reset file input value to allow uploading the same file again
      if (event.target) {
        event.target.value = '';
      }
    };

    reader.onerror = () => {
      alert('Error reading file.');
      // Reset file input value
      if (event.target) {
        event.target.value = '';
      }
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
    const url = createShareUrl(plateType, wells);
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
  }, [plateType, wells, shortenUrl]);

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
            const wellData = selectedWellIds.map(wellId => {
              const well = wells[wellId] || {};
              return {
                cellType: well.cellType || '',
                compound: well.compound || '',
                concentration: well.concentration || '',
                concentrationUnits: well.concentrationUnits || '',
                dilutionStep: well.dilutionStep,
                replicate: well.replicate,
                titrationId: well.titrationId
              };
            });
            navigator.clipboard.writeText(JSON.stringify(wellData));
            return;
          }

          if (e.key === 'x') {
            e.preventDefault();
            const selectedWellIds = getSelectedWells();
            const wellData = selectedWellIds.map(wellId => {
              const well = wells[wellId] || {};
              return {
                cellType: well.cellType || '',
                compound: well.compound || '',
                concentration: well.concentration || '',
                concentrationUnits: well.concentrationUnits || '',
                dilutionStep: well.dilutionStep,
                replicate: well.replicate,
                titrationId: well.titrationId
              };
            });
            navigator.clipboard.writeText(JSON.stringify(wellData));
            
            saveToHistory(wells);

            const newWells = { ...wells };
            selectedWellIds.forEach(wellId => {
              newWells[wellId] = {
                cellType: '',
                compound: '',
                concentration: '',
                concentrationUnits: '',
                dilutionStep: undefined,
                replicate: undefined,
                titrationId: undefined
              };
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
                  const newWells = { ...wells };
                  
                  selectedWellIds.forEach((wellId, index) => {
                    if (index < pastedData.length) {
                      newWells[wellId] = {
                        ...wells[wellId],
                        ...pastedData[index]
                      };
                    }
                  });
                  
                  saveToHistory(wells);
                  setWells(newWells);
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
            newWells[wellId] = {
              cellType: '',
              compound: '',
              concentration: '',
              concentrationUnits: '',
              dilutionStep: undefined,
              replicate: undefined,
              titrationId: undefined
            };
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
    const compounds = new Set<string>();
    Object.values(wells).forEach(well => {
      const typedWell = well as Well;
      if (typedWell.compound) {
        if (typedWell.compound) {
          compounds.add(typedWell.compound);
        }
      }
    });
    setUniqueCompounds(compounds);
  }, [wells]);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('savedPlates');
      if (saved) {
        setSavedPlates(JSON.parse(saved));
      }
    }
  }, []);

  useEffect(() => {
    if (selection) {
      const selectedWellIds = getSelectedWells();
      if (selectedWellIds.length > 0) {
        const firstWell = wells[selectedWellIds[0]] || {
          cellType: '',
          compound: '',
          concentration: '',
          concentrationUnits: ''
        };
          
          setEditData({
            cellType: firstWell.cellType || '',
            compound: firstWell.compound || '',
            concentration: firstWell.concentration || '',
            concentrationUnits: firstWell.concentrationUnits || ''
          });
        }
    } else {
      setEditData({
        cellType: '',
        compound: '',
        concentration: '',
        concentrationUnits: ''
      });
    }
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

    const newWells = { ...wells };
    
    selectedWells.forEach(wellId => {
      if (!unusableWells.has(wellId)) { 
        const existingWell = wells[wellId] || {};
        newWells[wellId] = {
          ...existingWell,
          // Only update fields that have values in editData (trim to check for empty strings)
          ...(editData.cellType.trim() && { cellType: editData.cellType }),
          ...(editData.compound.trim() && { compound: editData.compound }),
          ...(editData.concentration.trim() && { concentration: editData.concentration }),
          ...(editData.concentrationUnits.trim() && { concentrationUnits: editData.concentrationUnits })
        };
      }
    });
    
    saveToHistory(wells);
    setWells(newWells);
    saveToHistory(newWells);
    setSelection(null);
    // Clear the form after applying
    setEditData({
      cellType: '',
      compound: '',
      concentration: '',
      concentrationUnits: ''
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && selection && getSelectedWells().length > 0) {
      e.preventDefault();
      handleWellUpdate();
    } else if (e.key === 'Escape') {
      setEditData({
        cellType: '',
        compound: '',
        concentration: '',
        concentrationUnits: ''
      });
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

  const handleRandomize = () => {
    const selectedWellIds = getSelectedWells();
    if (selectedWellIds.length <= 1) return;

    const selectedWellData = selectedWellIds.map(id => wells[id] || {});

    for (let i = selectedWellData.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [selectedWellData[i], selectedWellData[j]] = [selectedWellData[j], selectedWellData[i]];
    }

    const newWells = { ...wells };
    selectedWellIds.forEach((wellId, index) => {
      newWells[wellId] = selectedWellData[index];
    });

    saveToHistory(wells);
    setWells(newWells);
    saveToHistory(newWells);
    setSelection(null);
  };

  const exportToCSV = () => {
    const { rows, cols } = PLATE_CONFIGURATIONS[plateType];
    // Add headers with potential titration/replicate info
    let csv = 'Well,Cell Type,Compound,Concentration,Concentration Units,Titration ID,Dilution Step,Replicate\n';
    
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const wellId = `${getRowLabel(row)}${col + 1}`;
        const well = wells[wellId] || {}; // Get well data or empty object
        
        // Ensure undefined values become empty strings for CSV
        const cellType = well.cellType ?? '';
        const compound = well.compound ?? '';
        const concentration = well.concentration ?? '';
        const concentrationUnits = well.concentrationUnits ?? '';
        const titrationId = well.titrationId ?? '';
        const dilutionStep = well.dilutionStep ?? '';
        const replicate = well.replicate ?? '';

        // Append row data, escaping commas within fields if necessary (basic example)
        csv += `${wellId},"${cellType}","${compound}","${concentration}","${concentrationUnits}","${titrationId}","${dilutionStep}","${replicate}"\n`;
      }
    }
    
    if (typeof window !== 'undefined') {
      const blob = new Blob([csv], { type: 'text/csv' });
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'plate_config.csv';
      a.click();
      window.URL.revokeObjectURL(url);
    }
  };

  /** The randomizer and Echo exporter only support 96- and 384-well formats. */
  const isEchoFormat = plateType === 96 || plateType === 384;

  /**
   * Apply a generated design. Plate 1 replaces the current layout; any further
   * replicate plates are stored as saved configurations so they are not lost,
   * since the designer only holds one plate at a time.
   */
  const applyGeneratedDesign = (
    wellsByPlate: Record<string, Well>[],
    meta: { seed: string; config: unknown }
  ) => {
    if (!wellsByPlate.length) return;

    saveToHistory(wells);
    setWells(wellsByPlate[0]);
    saveToHistory(wellsByPlate[0]);
    setSelection(null);

    if (wellsByPlate.length > 1) {
      const extras = { ...savedPlates };
      wellsByPlate.slice(1).forEach((plateWells, i) => {
        extras[`${meta.seed} P${i + 2}`] = { plateType, wells: plateWells };
      });
      setSavedPlates(extras);
      if (typeof window !== 'undefined') {
        localStorage.setItem('savedPlates', JSON.stringify(extras));
      }
    }

    setShowDesignModal(false);
  };

  /**
   * Adopt every setting in a validated run template.
   *
   * The template is the single source for the plate format, the compound list,
   * and the parameters the Design and Echo Export panels open with; those two
   * panels are only mounted while their modal is open, so they pick the new
   * values up the next time they are opened.
   */
  const applyDesignTemplate = (template: DesignTemplate) => {
    setPlateType(template.plate.format);
    setTemplateParams(templateToEchoParameters(template));
    setTemplateExport(template.export);
    setTemplateRandomization(template.randomization);
    setTemplateDoseSeries({
      units: template.dose.units,
      concentrations: expandDoseSeries(templateToEchoParameters(template).dose).map(
        (d) => d.concentration
      )
    });
    setTemplateName(template.meta.name || 'untitled template');

    // An empty compound list means "keep what is loaded", so a template can
    // carry only instrument settings without wiping an imported CSV.
    if (template.compounds.length > 0) {
      setImportedCompounds(templateToCompoundEntries(template));
    }

    setShowTemplateModal(false);
  };

  const saveConfiguration = () => {
    if (!newPlateName) {
      setShowSaveModal(true);
    } else {
      const updatedSavedPlates = {
        ...savedPlates,
        [newPlateName]: { plateType, wells },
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
      setPlateType(config.plateType);
      setWells(config.wells);
      setShowLoadModal(false);
    }
  };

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

      {uniqueCompounds.size > 0 && (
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
                <h3 className="font-bold text-xs md:text-sm">Compound Legend</h3>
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
                {[...uniqueCompounds].map((compound: string) => (
                  <div
                    key={compound}
                    className="flex items-center p-0.5 md:p-1 rounded text-xs"
                    style={{ backgroundColor: getCompoundColor(compound) }}
                  >
                    <span className="truncate text-xs">{compound}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}

      <div className="mb-4 md:mb-6 space-y-2 md:space-y-4">
        <div className="flex flex-wrap items-center gap-2 md:gap-4">
          <select
            value={plateType.toString()}
            onChange={(e) => {
              setPlateType(Number(e.target.value) as keyof typeof PLATE_CONFIGURATIONS);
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
            onClick={triggerFileInput}
            className="flex items-center px-4 py-2 bg-teal-500 text-white rounded hover:bg-teal-600 text-sm"
          >
            <FileUp className="w-4 h-4 mr-1" /> Import
          </button>
          
          <button
            onClick={exportToCSV}
            className="flex items-center px-4 py-2 bg-purple-500 text-white rounded hover:bg-purple-600 text-sm"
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

          <button
            onClick={() => setShowTitrationModal(true)}
            className="flex items-center px-4 py-2 bg-yellow-500 text-white rounded hover:bg-yellow-600 text-sm"
          >
            <Calculator className="w-4 h-4 mr-1" /> Titration
          </button>

          <button
            onClick={() => setShowTemplateModal(true)}
            className="flex items-center px-4 py-2 bg-slate-600 text-white rounded hover:bg-slate-700 text-sm"
            title="Configure the whole run from a single JSON template file"
          >
            <FileJson className="w-4 h-4 mr-1" />
            Template{templateName ? ' ✓' : ''}
          </button>

          <button
            onClick={() => setShowDesignModal(true)}
            disabled={!isEchoFormat}
            className="flex items-center px-4 py-2 bg-indigo-600 text-white rounded hover:bg-indigo-700 text-sm disabled:opacity-40 disabled:cursor-not-allowed"
            title={isEchoFormat
              ? 'Generate a blocked, row/column-balanced, edge-aware randomized design'
              : 'Randomized design requires a 96- or 384-well plate'}
          >
            <LayoutGrid className="w-4 h-4 mr-1" /> Design
          </button>

          <button
            onClick={() => setShowCompoundImport(true)}
            className="flex items-center px-4 py-2 bg-teal-600 text-white rounded hover:bg-teal-700 text-sm"
            title="Import a compound list (CSV/TSV) for Echo cherry picking"
          >
            <FlaskConical className="w-4 h-4 mr-1" />
            Compounds{importedCompounds.length > 0 ? ` (${importedCompounds.length})` : ''}
          </button>

          <button
            onClick={() => setShowEchoExport(true)}
            disabled={!isEchoFormat}
            className="flex items-center px-4 py-2 bg-purple-600 text-white rounded hover:bg-purple-700 text-sm disabled:opacity-40 disabled:cursor-not-allowed"
            title={isEchoFormat
              ? 'Build and export an Echo Cherry Pick transfer list'
              : 'Echo export requires a 96- or 384-well plate'}
          >
            <Droplets className="w-4 h-4 mr-1" /> Echo Export
          </button>

          <label className="flex items-center space-x-1 cursor-pointer text-sm">
            <input
              type="checkbox"
              checked={edgeEffectEnabled}
              onChange={(e) => setEdgeEffectEnabled(e.target.checked)}
              className="form-checkbox h-4 w-4 text-blue-600"
            />
            <span>Edge Effect Exclusion</span>
          </label>
        </div>

        {/* Hidden File Input */}
        <input 
          type="file"
          ref={fileInputRef}
          onChange={handleFileUpload}
          accept=".csv"
          style={{ display: 'none' }}
        />

        <div className="space-y-1.5 md:space-y-2">
          <input
            type="text"
            placeholder="Cell Type"
            value={editData.cellType}
            onChange={(e) => setEditData(prev => ({ ...prev, cellType: e.target.value }))}
            onKeyDown={handleKeyDown}
            className={`p-1.5 md:p-2 border rounded w-full text-sm md:text-base ${!selection || getSelectedWells().length === 0 ? 'opacity-50' : ''}`}
            disabled={!selection || getSelectedWells().length === 0}
          />
          <input
            type="text"
            placeholder="Compound"
            value={editData.compound}
            onChange={(e) => setEditData(prev => ({ ...prev, compound: e.target.value }))}
            onKeyDown={handleKeyDown}
            className={`p-1.5 md:p-2 border rounded w-full text-sm md:text-base ${!selection || getSelectedWells().length === 0 ? 'opacity-50' : ''}`}
            disabled={!selection || getSelectedWells().length === 0}
          />
          <div className="flex space-x-1.5 md:space-x-2">
            <input
              type="text"
              placeholder="Concentration"
              value={editData.concentration}
              onChange={(e) => setEditData(prev => ({ ...prev, concentration: e.target.value }))}
              onKeyDown={handleKeyDown}
              className={`p-1.5 md:p-2 border rounded w-full text-sm md:text-base ${!selection || getSelectedWells().length === 0 ? 'opacity-50' : ''}`}
              disabled={!selection || getSelectedWells().length === 0}
            />
            <input
              type="text"
              placeholder="Units"
              value={editData.concentrationUnits}
              onChange={(e) => setEditData(prev => ({ ...prev, concentrationUnits: e.target.value }))}
              onKeyDown={handleKeyDown}
              className={`p-1.5 md:p-2 border rounded w-full text-sm md:text-base ${!selection || getSelectedWells().length === 0 ? 'opacity-50' : ''}`}
              disabled={!selection || getSelectedWells().length === 0}
            />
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
              onClick={handleRandomize}
              disabled={!selection || getSelectedWells().length <= 1}
              className={`flex items-center justify-center px-4 py-2 text-white rounded ${
                selection && getSelectedWells().length > 1
                ? 'bg-indigo-500 hover:bg-indigo-600'
                : 'bg-gray-400 cursor-not-allowed'
              }`}
              title="Randomize data within selected wells"
            >
              <Shuffle className="w-4 h-4 mr-2" /> Randomize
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
                const baseBgColor = well.compound ? getCompoundColor(well.compound, well.concentration, wells) : 'white';
                const finalBgColor = isUnusable ? 'rgb(229 231 235)' : baseBgColor;
                // Always available on hover -- this is the graceful degradation
                // when the well is too small to render its text.
                const wellTitle = [
                  wellId,
                  isUnusable ? 'excluded (edge effect)' : '',
                  well.cellType,
                  well.compound,
                  well.concentration ? `${well.concentration} ${well.concentrationUnits || ''}`.trim() : ''
                ].filter(Boolean).join(' \u00b7 ');

                return (
                  <div
                    key={`${rowIndex}-${colIndex}`}
                    className={`flex-none border border-gray-300 relative overflow-hidden ${
                      isUnusable ? 'cursor-not-allowed' : 'cursor-pointer'
                    }`}
                    style={{ width: metrics.well, height: metrics.well, backgroundColor: finalBgColor }}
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
                    {!isUnusable && metrics.showCompound && (
                      <div
                        className="absolute inset-0 overflow-hidden pointer-events-none leading-tight"
                        style={{ padding: metrics.wellPad, fontSize: metrics.wellFont }}
                      >
                        {metrics.showCellType && well.cellType && <span className="block truncate font-medium">{well.cellType}</span>}
                        {well.compound && <span className="block truncate font-semibold">{well.compound}</span>}
                        {metrics.showConcentration && well.concentration && (
                          <span className="block truncate">
                            {well.concentration} {well.concentrationUnits}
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

      {showTitrationModal && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-white p-6 rounded-lg max-w-md w-full">
            <h2 className="text-xl font-bold mb-4">Setup Titration</h2>
            <TitrationCalculator 
              onCalculate={(results) => {
                const newWells = { ...wells };
                let updated = false;
                results.forEach(result => {
                  if (!unusableWells.has(result.wellId)) {
                    newWells[result.wellId] = {
                      ...wells[result.wellId],
                      compound: result.compound,
                      concentration: result.concentration.toString(),
                      concentrationUnits: result.units,
                      dilutionStep: result.dilutionStep,
                      replicate: result.replicate,
                      titrationId: result.titrationId
                    };
                    updated = true;
                  }
                });
                if (updated) {
                  saveToHistory(wells);
                  setWells(newWells);
                  saveToHistory(newWells);
                }
                setShowTitrationModal(false);
              }}
              onCancel={() => setShowTitrationModal(false)}
            />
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

      {showDesignModal && isEchoFormat && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-start justify-center z-50 p-4 overflow-y-auto">
          <div className="bg-white rounded-lg w-full max-w-5xl my-4">
            <RandomizationPanel
              plateType={plateType}
              availableCompounds={Array.from(uniqueCompounds)}
              initialConfig={templateRandomization ?? undefined}
              initialDoseSeries={templateDoseSeries ?? undefined}
              onApply={applyGeneratedDesign}
              onClose={() => setShowDesignModal(false)}
            />
          </div>
        </div>
      )}

      {showCompoundImport && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-start justify-center z-50 p-4 overflow-y-auto">
          <div className="bg-white rounded-lg w-full max-w-5xl my-4">
            <CompoundImportPanel
              onImport={(compounds) => {
                setImportedCompounds(compounds);
                setShowCompoundImport(false);
              }}
              onClose={() => setShowCompoundImport(false)}
            />
          </div>
        </div>
      )}

      {showEchoExport && isEchoFormat && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-start justify-center z-50 p-4 overflow-y-auto">
          <div className="bg-white rounded-lg w-full max-w-5xl my-4">
            <EchoExportPanel
              plateType={plateType}
              wells={wells}
              compounds={importedCompounds}
              initialParams={templateParams ?? undefined}
              initialExport={templateExport ?? undefined}
              onClose={() => setShowEchoExport(false)}
            />
          </div>
        </div>
      )}

      {showTemplateModal && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-start justify-center z-50 p-4 overflow-y-auto">
          <div className="bg-white rounded-lg w-full max-w-4xl my-4">
            <DesignTemplatePanel
              plateType={isEchoFormat ? plateType : 384}
              currentParams={templateParams ?? undefined}
              currentCompounds={importedCompounds}
              onApply={applyDesignTemplate}
              onClose={() => setShowTemplateModal(false)}
            />
          </div>
        </div>
      )}
    </div>
  );
};

export default AssayPlateDesigner;