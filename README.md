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
JSON file: plate format, compound list, dose series, Echo transfer limits, DMSO
backfill, pick-list columns, and the randomized-design parameters.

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
