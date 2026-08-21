export type ChangelogEntry = {
  version: string;
  date?: string;
  changes: string[];
};

export const CHANGELOG: ChangelogEntry[] = [
  {
    version: "0.3.0",
    date: "2026-08-21",
    changes: [
      "New Design tool: blocked, row/column-balanced randomized layouts using Latin/Youden squares with simulated-annealing optimization",
      "Edge-effect mitigation as a stratified constraint or a continuous spatial cost term",
      "Positive/negative controls held in fixed interleaved positions to support B-score/Z-score spatial normalization",
      "Distinct re-optimized layout per replicate plate so spatial artifacts do not alias with treatment effects",
      "Layouts are reproducible from a seed, with per-plate confound diagnostics and a heatmap",
      "Import compound lists from CSV/TSV with column mapping and row-level validation",
      "Export Echo Cherry Pick transfer lists with unit-safe, droplet-quantized volumes plus survey and summary files",
      "384-well plates now fit the screen without horizontal scrolling at any viewport width",
    ],
  },
  {
    version: "0.2.1",
    date: "2026-01-26",
    changes: [
      "Add TinyURL integration for shortened share links",
      "Improved QR code generation using short URLs for easier scanning",
      "Updated share modal with collapsible full URL section",
    ],
  },
  {
    version: "0.2.0",
    date: "2026-01-21",
    changes: [
      "Add Plate Notation (PN) for quick unencrypted sharing",
      "Add QR code generation for shareable URLs",
      "Share plates via compact encoded URLs",
    ],
  },
  {
    version: "0.1.0",
    date: "2026-01-21",
    changes: [
      "Initial release",
      "Support for 6, 12, 24, 48, 96, and 384-well plates",
      "CSV import/export",
      "Titration series setup",
      "Edge effect exclusion",
      "Compound color legend",
    ],
  },
];
