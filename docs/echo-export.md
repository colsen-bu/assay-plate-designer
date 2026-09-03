# Echo Cherry Pick export — file formats and assumptions

This document describes the files produced by the **Import compound list** and
**Export Echo files** panels, and every assumption baked into the volume math.
Please check the "Confirm before you run" section against your own Echo software
version and plate library before executing a pick list on an instrument.

Implementation lives in:

- `src/lib/compound-import.ts` — CSV/TSV parsing, column mapping, validation
- `src/lib/echo-units.ts` — instrument constants, unit conversion, droplet rounding
- `src/lib/echo-export.ts` — transfer generation, validation, serialisation
- `src/lib/intermediate-dilution.ts` — automatic intermediate dilution-plate planning
- `src/components/CompoundImportPanel.tsx` — import UI
- `src/components/EchoExportPanel.tsx` — parameters, preview, downloads

---

## 1. Compound list import

### Accepted input

CSV, TSV, or semicolon-delimited text. The delimiter is auto-detected from the
first non-blank line and can be overridden in the UI. The parser follows RFC 4180
quoting and tolerates:

- a UTF-8 byte-order mark (BOM)
- LF, CRLF, and bare-CR line endings
- quoted fields containing the delimiter, embedded newlines, or doubled quotes (`""`)
- blank lines anywhere in the file
- trailing empty header columns from spreadsheet exports
- thousands separators in numbers (`"1,000"` → `1000`)

### Column mapping

Headers are matched case-insensitively after stripping punctuation and spaces, so
`Source Plate Barcode`, `source_plate_barcode`, and `SourcePlateBarcode` are
equivalent. The suggested mapping is always shown for confirmation and can be
changed per field before importing.

| Field | Required | Example header aliases |
| --- | --- | --- |
| Compound ID | yes | `Compound ID`, `Compound`, `Sample ID`, `Batch ID`, `Registration Number` |
| Compound name | no | `Compound Name`, `Chemical Name`, `Description` |
| Source plate barcode | yes | `Source Plate Barcode`, `Barcode`, `Plate ID`, `Container Barcode` |
| Source well | yes | `Source Well`, `Well`, `Well Position`, `Location` |
| Source concentration | yes | `Source Concentration`, `Stock Conc`, `Conc (mM)`, `Molarity` |
| Source concentration units | no | `Units`, `Concentration Units`, `UOM` |
| Stock / available volume | no | `Stock Volume`, `Volume (uL)`, `Survey Volume`, `Residual Volume` |
| Stock volume units | no | `Volume Units` |
| Source plate / fluid type | no | `Source Plate Type`, `Fluid Type`, `Labware Type` |
| Molecular weight | no | `MW`, `Molecular Weight`, `Formula Weight` |
| Notes | no | `Notes`, `Comment`, `Remarks` |

### Units

Units may come from a dedicated units column, be embedded in the value
(`"10 mM"`), or be embedded in the header (`Concentration (mM)`, `Volume_uL`) —
checked in that order. If none is found the importer falls back to the default
chosen in the UI and raises a per-row warning saying so.

Recognised concentration units: `M`, `mM`, `µM` (`uM`, `μM`, `micromolar`), `nM`, `pM`.
Recognised volume units: `L`, `mL`, `µL` (`uL`, `microliter`), `nL`.

### Row handling

**No row is ever dropped silently.** Each row either becomes a compound entry or
appears in the rejected list with a reason. Rejections (errors):

- blank compound ID, blank source plate barcode
- a source well that is not a parseable well label
- a concentration that is not a number, or is zero/negative

Warnings that keep the row:

- source well outside the selected source plate geometry
- unrecognised or assumed units
- an unparseable stock volume (volume checking is then disabled for that well)
- duplicate source plate + well (both rows will draw from the same physical well)
- duplicate compound ID (typically a backup stock well)

### Well normalization

Well labels are parsed from `A1`, `A01`, `a1`, `A-1`, `A_1`, `A 1` and stored
internally in **compact** form (`A1`) to match the designer's plate state. They
are re-formatted to the configured output format when the pick list is written.
Only single-letter rows (A–Z) are supported: 96-well (A–H × 1–12) and 384-well
(A–P × 1–24). **1536-well plates are out of scope.**

---

## 2. Volume math

The core equation, evaluated in SI-normalised units (mol/L and nL):

```
transferVolume_nL = (targetConcentration × destinationWellVolume) / sourceConcentration
```

Worked example: 10 µM final in a 40 µL assay well from a 10 mM DMSO stock
→ `(10e-6 × 40 000 nL) / 10e-3` = **40 nL**.

### Droplet quantisation

Every transfer volume is rounded to the nearest multiple of the droplet quantum
(default **2.5 nL**) before validation and export. The *achieved* concentration
after rounding is computed back and reported in the survey file:

```
achievedConcentration = sourceConcentration × roundedVolume / destinationWellVolume
```

A warning is raised when rounding moves the concentration more than the
configured tolerance (default 5 %) from the requested target.

### Validation — never silently emitted

A computed transfer is moved to the **rejected** list (shown in the UI, written
to the summary, and *excluded from the pick list CSV*) when:

| Code | Condition |
| --- | --- |
| `below-min-transfer` | Rounded volume is below the minimum (default 2.5 nL = one droplet) *and* automatic intermediate dilution could not reach the dose either (see §2.5). The message reports the lowest dose achievable from the resolved source. |
| `above-max-transfer` | Rounded volume exceeds the configured maximum and transfer splitting is off. |
| `target-exceeds-source` | Required volume is larger than the whole destination well volume — the stock is too dilute for the requested dose. |
| `insufficient-source-volume` | Cumulative draw from that source well exceeds `stockVolume − deadVolume`. Transfers are accumulated in plan order, so the transfers that *do* fit are still emitted and the rest are rejected. |
| `invalid-volume` | Non-finite or non-positive computed volume. |
| `insufficient-backfill-volume` / `backfill-above-max` | Same checks applied to backfill rows. |

Additional warnings that do **not** reject the transfer: `concentration-rounding`,
`high-vehicle-load` (transferred volume above a configurable % of the well
volume), `backfill-below-min`, `backfill-target-too-low`,
`insufficient-destination-wells`, `source-well-overdrawn`.

### Source dead volume

Usable volume is `stockVolume − deadVolume`. Dead volume is taken from a
fluid-type table when the source plate type is recognised, otherwise from the
run parameter:

| Fluid type prefix | Assumed dead volume |
| --- | --- |
| `384PP…` | 15 µL |
| `384LDV…` | 2.5 µL |
| `6RES…` | 250 µL |

If the compound list has no stock volume column, source volume checking is
disabled for those wells and the source-usage report says `UNKNOWN`.

### 2.5 Intermediate dilution plates

The Echo dilutes only by varying the transfer volume, so one source well can
reach exactly one window of final concentrations:

```
[ minTransfer × C_stock / V_assay ,  maxTransfer × C_stock / V_assay ]
```

From a 10 mM stock into 40 µL, with a 2.5 nL droplet and a 1 % DMSO ceiling, that
window is ≈ 0.625 µM → 100 µM: about 160-fold, or seven 2-fold steps. Most
dose-response curves are wider than that. The answer — and what Echo Dose
Response does — is an **intermediate dilution plate**: a few wells of pre-diluted
compound that act as the source for the low end of each curve.

When *Intermediate dilution plates* is enabled (the default),
`planIntermediateDilutions` runs before any transfer is costed and:

1. works out, per compound, which requested doses fall below the stock's window;
2. picks the fewest dilution **tiers** that bring them back inside an executable
   window, placing the highest still-unreachable dose at the *top* of each tier's
   window so every transfer drawn from it is as large — and as precise — as
   possible;
3. **cascades** tier → tier when one dilution step cannot span the required fold
   (a step is limited to `prepVolume / precision floor`, e.g. 200× for 5 µL wells
   at 10 droplets), always building from the *shallowest* source that can reach,
   since every extra preparation pass means re-seating and mixing the plate;
4. lays the tiers out on one or more intermediate plates;
5. emits the **preparation transfers** — compound plus diluent — that build them.

Two properties are worth stating explicitly:

- **Achieved, not nominal.** The preparation volumes are droplet-quantised, so an
  intermediate well rarely lands exactly on its nominal concentration. Every
  downstream assay transfer is computed from the concentration the well
  *actually* reaches, and the fold is re-fitted if rounding would push the top
  dose past the ceiling. Nominal and achieved are both reported.
- **Preparation draws are booked first.** Volume taken out of a stock well to
  build an intermediate counts against that well's usable volume before any assay
  transfer is committed, so `insufficient-source-volume` stays accurate.

Relevant settings:

| Setting | Effect |
| --- | --- |
| `prepMode` | `echo` emits acoustic preparation transfers; `manual` plans the same plate but leaves the preparation to a liquid handler or hand pipetting. |
| `plateType` | Fluid type of the intermediate plate when drawn *from*. Its dead volume is subtracted from `prepVolume` to give the usable volume. |
| `prepVolume` | Total volume per intermediate well, dead volume included. Also sets the deepest single dilution step. |
| `maxTiersPerCompound` | Cap on tiers per compound (default 8). A wide curve legitimately needs several — a 10-point 1:4 series spans 262,000-fold and takes about five. Doses still unreachable at the cap are reported as errors, never silently dropped. |
| `minDropletsPerTransfer` | Smallest droplet count a planned assay *or preparation* transfer may use — the accuracy knob. Nearest-droplet rounding moves a transfer by at most half a droplet, so `N` droplets means at most `50 / N` percent concentration error. The default of 10 holds every dose inside 5 %; 2 would permit 25 %, enough to shift a fitted EC50. Raising it narrows each tier's window and so costs more tiers. |
| `respectVehicleCeiling` | Plan against `maxVehicleFractionPercent` of the well volume as well as the hard maximum. |
| `roundFolds` | Prefer legible folds (10×, 25×, 100×) — but only when they serve the same doses and stay inside `concentrationTolerancePercent`. |

A cascade means the intermediate plate is built in more than one pass: the plate
must be re-seated, mixed and spun between passes. The exporter warns with
`dilution-cascade-stages` and reports the pass count per tier.

Diluting cannot fix a stock that is too *weak* for a requested dose — that needs
a more concentrated stock — so those doses stay direct transfers and are reported
by `target-exceeds-source` or a vehicle-load warning.

### Transfer splitting

When *Split transfers above the maximum* is enabled, an oversized volume is
divided into the fewest pieces that all fit under the maximum. Splitting is done
in whole droplets, so every piece is droplet-exact and the pieces sum exactly to
the requested volume (e.g. 40 nL with a 25 nL maximum → 20 nL + 20 nL).

---

## 3. Emitted files

All CSVs use `\r\n` line endings (Echo software is Windows-native) and quote any
field containing a delimiter, quote, or newline.

### 3.1 Pick list — `<prefix>_<date>.csv`

The file Echo Cherry Pick / Echo Plate Reformat consumes. Default column set and
order:

```
Source Plate Barcode,Source Plate Type,Source Well,Destination Plate Barcode,Destination Plate Type,Destination Well,Transfer Volume
```

`Transfer Volume` is in **nanolitres**, unitless in the cell. An option appends
`(nL)` to that header for sites whose template expects it.

Available presets:

| Preset | Columns |
| --- | --- |
| Standard Cherry Pick | the 7 columns above |
| Cherry Pick + Sample ID | the 7 above plus `Sample ID` |
| Minimal | source/destination barcode + well + `Transfer Volume` (no plate types) |
| Annotated | all 16 columns |

Any subset and order can be selected in the *Customise* panel. The full column
vocabulary is: `Source Plate Barcode`, `Source Plate Type`, `Source Well`,
`Destination Plate Barcode`, `Destination Plate Type`, `Destination Well`,
`Transfer Volume`, `Sample ID`, `Sample Name`, `Compound ID`,
`Target Concentration`, `Concentration Units`, `Achieved Concentration`,
`Dilution Step`, `Replicate`, `Transfer Type`. Header text for each column can
be overridden programmatically via `serializePickListCsv(..., { headerOverrides })`
for sites with a customised Echo import template.

### 3.2 Survey / mapping CSV — `<prefix>_<date>_survey.csv`

One row per **destination well**, for the analysis side of the experiment:

```
Destination Plate Barcode, Destination Plate Type, Destination Well,
Compound ID, Compound Name, Source Plate Barcode, Source Well,
Source Concentration, Source Concentration Units,
Target Concentration, Achieved Concentration, Concentration Units,
Concentration Error %, Compound Volume (nL), Backfill Volume (nL),
Total Transferred (nL), Assay Volume (nL), Vehicle %, Dilution Step, Replicate
```

### 3.3 Source usage CSV — `<prefix>_<date>_source_usage.csv`

One row per **source well**, for reconciliation against a plate survey:

```
Source Plate Barcode, Source Plate Type, Source Well, Compound ID,
Transfer Count, Required Volume (nL), Stock Volume (nL), Dead Volume (nL),
Available Volume (nL), Shortfall (nL), Status
```

`Status` is `OK`, `INSUFFICIENT`, or `UNKNOWN` (no stock volume supplied).

### 3.4 Transfer summary — `<prefix>_<date>_summary.txt`

Human-readable. Contains the full run parameters (so a run can be reproduced),
totals, per-destination-plate transfer counts and volumes, the per-source-well
draw table, **every rejected transfer with its reason**, and the complete error
and warning lists.

---

## 4. Destination layout

Two modes:

1. **Generate from the compound list** — every compound × dose × replicate is
   assigned a destination well automatically, filling down columns or across
   rows from a configurable start well, skipping any excluded wells, and
   overflowing onto additional destination plates. Ordering is either
   compound-major or dose-major. If the combinations exceed the available wells,
   an `insufficient-destination-wells` error names the shortfall and nothing is
   silently truncated.
2. **Use the current plate layout** — wells designed in the plate designer keep
   their positions and concentrations; the source well for each is matched by
   compound name against the imported list (case-insensitive, name or ID). Wells
   naming a compound that is not in the list raise a `compound-not-in-list`
   error rather than being dropped.

### 3.5 Intermediate prep pick list — `<prefix>_<date>_intermediate_prep.csv`

Present only when intermediate dilutions were planned and `prepMode` is `echo`.
Same column set as the main pick list. **Run this first**, then mix and spin the
intermediate plate, then run the assay pick list. Rows carry `transferType`
`intermediate-prep` (compound) or `intermediate-diluent` (vehicle).

### 3.6 Intermediate map — `<prefix>_<date>_intermediate_map.csv`

One row per prepared intermediate well: plate, well, compound, tier, preparation
pass, fold from stock, fold from parent, parent plate/well, nominal and achieved
concentration, the parent and diluent volumes, prepared/dead/usable volume, the
volume downstream transfers draw, and the doses it serves.

### 3.7 Intermediate prep worksheet — `<prefix>_<date>_intermediate_worksheet.csv`

The same plate expressed as bench instructions in µL: take *x* µL from this
plate/well, add *y* µL diluent, final volume and concentration. Useful as a
record even when the Echo builds the plate, and required when `prepMode` is
`manual`.

### DMSO backfill

When enabled, each destination well that received compound is topped up to a
constant total transferred volume from a reservoir (barcode, fluid type, and one
or more wells used round-robin). Backfill volumes are rounded **down** to the
droplet so the target is never overshot. If the remaining deficit is smaller than
the minimum transfer, the backfill is skipped and a warning states that the well
is not normalised. Wells whose compound volume already exceeds the target also
raise a warning.

---

## 5. Confirm before you run

These are assumptions this tool makes. Verify each against your instrument and
software version:

1. **Droplet size = 2.5 nL.** Correct for Echo 5xx/6xx with standard DMSO and
   aqueous surveys. Some aqueous configurations use a 25 nL quantum. The droplet
   size is a run parameter — change it if yours differs.
2. **Minimum transfer = 2.5 nL (one droplet); maximum = 1000 nL by default.**
   The maximum is a *site policy* number, not a hardware limit — the instrument
   dispenses larger volumes as multiple droplets. Set it to whatever your SOP
   allows, or enable transfer splitting.
3. **Destination plate type names** default to `384_Greiner_781201` and
   `96_Greiner_781201`. These are **placeholders** — plate type strings must
   match an entry in your Echo software's plate library exactly or the import
   will fail. Edit the field to your own plate name.
4. **Source fluid type strings** (`384PP_AQ_BP`, `384LDV_DMSO`, `6RES_AQ_BP2`, …)
   are the common Labcyte/Beckman names, but the exact set depends on your Echo
   software version and any custom fluid types your site has defined.
5. **Well label format defaults to zero-padded (`A01`).** Most Echo software
   versions expect this, but some accept or require compact (`A1`). Switchable in
   the export panel; inbound source wells are normalized to the same format.
6. **Column header text.** The seven default headers match stock Echo Cherry
   Pick. If your site uses a customised import template, select a different
   preset or custom column set and confirm the header spelling matches.
7. **Dead volumes** (15 µL PP, 2.5 µL LDV, 250 µL reservoir) are nominal Labcyte
   figures. Confirm against your own plate/fluid combination and adjust the
   run parameter if the fluid type is not auto-recognised.
8. **Transfer Volume units.** The pick list writes nanolitres. Confirm your Echo
   software is configured to interpret the column as nL.
9. **Intermediate plate names and working volumes.** The preparation pick list
   dispenses *into* the intermediate plate under
   `intermediate.destinationPlateTypeName` and later draws *from* it under
   `intermediate.plateType`. Both must exist in your plate library, and the
   preparation volume must fit the plate's real working volume — the tool checks
   against a nominal table (384PP 65 µL, 384LDV 14 µL, 6RES 2800 µL) that may not
   match your consumables.
10. **Mixing between preparation passes.** An intermediate well is assumed to be
    homogeneous before it is drawn from. Acoustic dispensing does not mix; a
    cascade in particular needs the plate spun and mixed between passes.

---

## 6. Self-checks

There is no test runner configured in this project. Both libraries export
validation functions that assert the parsing and volume math end to end:

```ts
import { runCompoundImportSelfChecks } from '@/lib/compound-import';
import { runEchoExportSelfChecks } from '@/lib/echo-export';

console.log(runCompoundImportSelfChecks().filter((r) => !r.passed)); // → []
console.log(runEchoExportSelfChecks().filter((r) => !r.passed));     // → []
```

They cover BOM/CRLF/quoted-comma/embedded-newline parsing, delimiter detection,
alias mapping, duplicate and rejection accounting, unit conversion, the 2.5 nL
droplet rounding boundaries, dose-series expansion, below-minimum rejection,
source-volume overdraw cut-off, backfill top-up, transfer splitting, and the
exact default CSV header line.
