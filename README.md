This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

## Run Templates

Instead of clicking through every drop-down, a whole run can be specified in one
JSON file: plate format, compound list, dose series, Echo transfer limits,
intermediate dilution plates, DMSO backfill, pick-list columns, and the
randomized-design parameters.

- Click **Template** in the toolbar to download a documented example, a blank
  starting point, or a capture of the current settings — then upload a filled-in
  file to configure the app in one step.
- The canonical template is served at
  [`/assay-plate-design-template.json`](public/assay-plate-design-template.json),
  so it can be fetched by URL and handed to an LLM. Every field is documented
  inside the file, in the `_docs` block, including its allowed values.
- Uploads are validated before anything is applied: unknown keys, out-of-range
  values, and invalid enum members are reported by dotted path rather than
  silently dropped.

The source of truth is `src/lib/design-template.example.json`; `npm run build`
copies it to `public/`, and `runDesignTemplateSelfChecks()` (exposed under
"Show template self-checks" in the panel) asserts that it stays in agreement
with the parser and the application defaults.

## Dose Series Wider Than One Stock

The Echo dilutes by varying the transfer volume, so a single source well only
reaches concentrations between one droplet and the vehicle ceiling — from a
10 mM stock into 40 µL that is roughly 160-fold, or seven 2-fold steps. A
10-point 3-fold curve does not fit.

The exporter now plans the **intermediate dilution plates** that make it fit. It
works out which doses fall below the stock's window, picks the fewest dilution
tiers that bring them back inside it (cascading tier → tier when one step cannot
span the fold), lays them out on an intermediate plate, and emits a **separate
preparation pick list that runs first**. Downstream concentrations are computed
from the concentration each intermediate well *actually* reaches after droplet
rounding, not its nominal value, and preparation draws are charged against the
stock well before any assay transfer is committed.

Accuracy is one knob: `minDropletsPerTransfer`. Nearest-droplet rounding moves a
transfer by at most half a droplet, so an *N*-droplet transfer is at most `50/N`
percent off target. The default of 10 holds every dose inside 5 %; it is what
stops a tier from packing doses down to where rounding shifts a fitted EC50. A
wide curve legitimately costs several tiers — a 10-point 1:4 series spans
262,000-fold and takes about five — so `maxTiersPerCompound` defaults to 8.

Alongside the assay pick list you get `_intermediate_prep.csv` (build the plate),
`_intermediate_map.csv` (what ended up in every intermediate well), and
`_intermediate_worksheet.csv` (the same plate as µL bench instructions, for when
the plate is made off-instrument). See
[`docs/echo-export.md`](docs/echo-export.md) §2.5.

## Dose Curves Are Not One Condition

A dose–response curve is one condition *per dose point*. Treating a compound as a
single randomized treatment balances the compound across the plate but leaves the
doses inside it free to line up with a row, a column, or the dispense order —
exactly the artifact randomization is supposed to remove.

The design engine models a curve as a **treatment group**: every dose point is its
own level, tagged with its curve and dose step. Two cost terms come with it —
`groupBalance` spreads the whole curve over rows, columns, blocks and the edge
ring, and `doseGradient` drives the correlation between dose step and position to
zero, so a plate gradient adds noise to the fitted curve instead of tilting its
EC50. Per-curve diagnostics report both.

How a curve is spread over the plate series is explicit. `platesPerCurve` says
how many of the plates each curve lands on, and `groupPlacement` says how it sits
on the plates it gets:

- `platesPerCurve: 2` with `plates: 4` — **each curve is repeated on two separate
  plates**. Curves are spread by seeded least-loaded assignment, so plate loads
  differ by at most one curve and the plate *pairings* vary rather than every
  curve sharing the same pair. Leave it 0 and every curve goes on every plate.
- **Repeat on another plate** (`split-across-plates`) — each plate carrying the
  curve gets one well per dose, so the plate series *is* the replication.
- **Repeat the whole curve on every plate** (`keep-together`) — with incomplete
  blocking a plate carries whole curves, never a truncated one.
- **No curve constraint** (`free`) — the pre-curve behaviour.

So "47 compounds, 10 doses, each curve in duplicate on separate plates, 4 plates"
is `plates: 4`, `platesPerCurve: 2`, `groupPlacement: split-across-plates`,
`doseCurves.wellsPerDose: 1` — no hand-computed block sizes.

In the Design panel, switch the treatment source to **Dose curves** and the list
is generated from your compounds and the run's dose series. In a run template, set
`randomization.doseCurves.enabled`. Ad-hoc conditions can be grouped by hand with
a `[group]` prefix in the condition list.

## Runtime Notes

- Internal short links use server routes: `/api/shorten` and `/s/[id]`.
- The app now runs in server mode by default.
- If you need a static export build, set `NEXT_STATIC_EXPORT=true` before build.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.
