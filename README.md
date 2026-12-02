# qPCR Plate Planner

Plan qPCR plates in the browser: list your samples and targets, and the planner
lays out technical replicates, no-template controls (NTC) and no-RT controls on a
96- or 384-well plate, splitting the experiment over several plates when it does
not fit on one. Export the result as a CSV or as a QuantStudio plate-setup file.

## Getting Started

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

## Planning an Experiment

Click **Experiment** and fill in:

- **Samples**: one per line, or paste a spreadsheet column.
- **Targets**: name, reporter dye, quencher, and whether it is a reference
  (housekeeping) gene.
- **Multiplex groups**: targets that share a well. "Duplex every target with
  *reference*" builds the common FAM-target + VIC-reference design in one click.
  Targets in no group run as singleplex.
- **Replicates & controls**: technical replicates, NTC wells per assay, and
  optional no-RT wells, which run by default on one assay per sample, preferring
  the reference gene.
- **Layout**: plate format, ordering, fill direction, and edge-well exclusion.

The preview updates as you type. **Apply to plate** puts plate 1 in the editor.
Further plates go to **Load** under the experiment's name.

### Layout rules

- Replicate sets are placed side by side and never split across the end of a row.
  With the default "keep each sample's assays together", 4 assays in triplicate
  fill exactly one 96-well row per sample.
- NTCs follow each assay's samples. No-RT wells follow the samples.
- When an experiment needs more than one plate:
  - **All samples on every plate** (sample maximization, the default) splits by
    assay, so each gene is compared across samples within a run. Reference
    assays repeat on every plate so each plate can be normalised on its own.
  - **All targets on every plate** (gene maximization) splits by sample.
    Samples on different plates are then compared across runs, so add an
    inter-run calibrator if you compare them.

### Multiplex checks

Targets sharing a well must use different reporter dyes. SYBR-type
(intercalating) dyes cannot be multiplexed at all. The planner refuses to lay out
a design that breaks either rule, and the plate checks flag hand-edited wells
that do.

## Editing by Hand

Drag to select wells, then set Sample, Target(s), and well type (Sample, NTC,
No-RT, Standard with a quantity). Separate multiplex targets with commas. Copy,
cut, paste, Delete, and undo (⌘/Ctrl+Z) work on the selection. The **plate
checks** badge lists problems such as dye clashes, targets with no NTC, a plate
with no reference gene, or uneven replicate counts.

## Export and Import

- **CSV**: one row per well × target, with dyes: `Plate, Well, Sample, Target,
  Task, Reporter, Quencher, Reference, Quantity, Replicate`. **Import** reads it
  back, and also reads the CSV layout from before the qPCR pivot.
- **QuantStudio plate setup** (beta): tab-delimited `.txt` for QuantStudio
  6/7 Flex and 12K Flex (Plate Setup → Import Plate Setup). Multiplex wells get
  one line per target. No-RT wells are written as `UNKNOWN` under
  "*sample* -RT", so the software does not pool them with the sample. Well
  numbering is assumed 1-based and row-major. This has not yet been checked
  against a file exported from the instrument, so check the layout after
  importing.

## Experiment Files

An experiment can be saved and loaded as one JSON file (**Save / Load
experiment file** in the Experiment panel). The annotated template, served at
[`/qpcr-experiment-template.json`](public/qpcr-experiment-template.json),
documents every field in its `_docs` block, so it can be handed to an LLM ("fill
this in for 12 samples and these 6 genes, duplexed with GAPDH"). Loading
validates the file and reports unknown keys, invalid values, and undefined
multiplex targets by dotted path.

The source of truth is `src/lib/qpcr/experiment.example.json`. `npm run build`
copies it to `public/`.

## Sharing

**Share** encodes the plate, target dyes included, in the URL hash and offers a
short link and QR code. Links created before the qPCR pivot still open, with
cell type and compound read as sample and target.

## Code Map

| Path | What |
| --- | --- |
| `src/lib/qpcr/layout.ts` | Deterministic layout engine and multi-plate splitting |
| `src/lib/qpcr/validate.ts` | Plate checks |
| `src/lib/qpcr/export.ts` | CSV export/import, QuantStudio export |
| `src/lib/qpcr/experiment-file.ts` | Experiment file schema and parser |
| `src/lib/qpcr/self-checks.ts` | Engine self-checks ("Show self-checks" in the Experiment panel) |
| `src/lib/plate-notation.ts` | Share-link encoding |
| `src/components/ExperimentBuilderPanel.tsx` | Experiment panel |
| `src/components/AssayPlateDesigner.tsx` | Plate editor |

## Runtime Notes

- Short links use server routes: `/api/shorten` and `/s/[id]`.
- The app runs in server mode by default. For a static export build, set
  `NEXT_STATIC_EXPORT=true` before building.
