export type ChangelogEntry = {
  version: string;
  date?: string;
  changes: string[];
};

export const CHANGELOG: ChangelogEntry[] = [
  {
    version: "0.5.0",
    date: "2026-08-31",
    changes: [
      "Dose series wider than one stock now run: the exporter plans the intermediate dilution plates automatically, picking the fewest dilution tiers that bring every out-of-range dose back inside an executable transfer window, and cascading tier to tier when one step cannot span the fold",
      "A separate 'Intermediate prep' pick list builds those plates before the assay run, with an intermediate map CSV and a µL bench worksheet for plates made off-instrument",
      "Downstream concentrations are computed from the concentration each intermediate well actually reaches after droplet rounding, and preparation draws are charged against the stock well before any assay transfer is committed",
      "The Design panel now models a dose-response curve as one condition per dose point instead of one per compound: switch the treatment source to 'Dose curves' and the list is generated from the compounds and the run's dose series",
      "New cost terms keep a whole curve spread across rows, columns and blocks, and drive the correlation between dose step and plate position to zero, so a plate gradient adds noise to a fitted curve rather than tilting its EC50",
      "Curve placement across plates is explicit: repeat the whole curve on every plate, repeat one replicate per plate, or switch the curve constraint off — incomplete blocking allocates whole curves, never a truncated one",
      "Per-curve diagnostics report dose-vs-position correlation, plate reach, and how each curve was spread over the plate series",
      "Run templates gained an 'intermediate' section and dose-curve generation, so a full dose-response run is expressible in one file",
      "New 'plates per curve' setting: say directly that each curve is repeated on 2 of 4 plates, instead of hand-computing a block size that goes silently wrong when the numbers do not divide",
      "Curves are spread over the plate series by seeded least-loaded assignment, so plate loads differ by at most one curve and the plate pairings vary rather than every curve sharing the same pair",
      "Intermediate dilution now defaults to 10 droplets minimum per transfer (at most 5% rounding error) instead of 2 (up to 25%), and allows up to 8 tiers per compound, so a wide curve is accurate rather than merely executable",
      "Intermediate plates are built from the shallowest source that can reach, minimising the number of preparation passes that need the plate re-seated and mixed",
      "Fixed: a design whose curves are spread over a subset of the plates was rejected on upload, because the well-count check assumed every curve landed on every plate",
      "Fixed: empty filler wells were counted as cross-plate agreement, which made a sparse multi-plate design look confounded when it was not",
      "A backfill target set below the largest compound transfer now reports one actionable warning naming the volume to use, instead of one warning per affected well",
    ],
  },
  {
    version: "0.4.0",
    date: "2026-08-25",
    changes: [
      "New Run Template: configure an entire run — plate, compounds, doses, Echo limits, backfill, pick-list columns, and randomized design — from one JSON file instead of clicking through every panel",
      "Download a documented worked example, a blank starting point, or a capture of the current settings; every field is documented in the file so it can be filled in by an LLM",
      "Uploaded templates are validated before anything is applied, reporting unknown keys, out-of-range values, and invalid options by dotted path",
      "The canonical template is served at /assay-plate-design-template.json so it can be fetched by URL",
      "Echo Export panel gained a 'Run template JSON' download that captures the form as a reusable template",
    ],
  },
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
