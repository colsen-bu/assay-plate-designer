/**
 * Publish the annotated qPCR experiment template to `public/` so it has a
 * stable URL that a person — or an LLM asked to fill one in — can fetch.
 *
 * The source of truth is `src/lib/qpcr/experiment.example.json`, which the app
 * imports and checks in `runQpcrSelfChecks`. This script only copies it, so the
 * served file can never drift from the one the parser accepts.
 */

import fs from 'fs';
import path from 'path';

const SOURCE = path.join(process.cwd(), 'src', 'lib', 'qpcr', 'experiment.example.json');
const TARGET = path.join(process.cwd(), 'public', 'qpcr-experiment-template.json');

const text = fs.readFileSync(SOURCE, 'utf8');

// Fail loudly rather than publishing something the app would reject on upload.
JSON.parse(text);

fs.writeFileSync(TARGET, text);
console.log(`Experiment template written to ${path.relative(process.cwd(), TARGET)}`);
