/**
 * Publish the canonical design template to `public/` so it has a stable URL
 * that a person — or an LLM asked to fill one in — can fetch directly.
 *
 * The source of truth is `src/lib/design-template.example.json`, which the app
 * imports and validates in `runDesignTemplateSelfChecks`. This script only
 * copies it, so the served file can never drift from the one the parser accepts.
 */

import fs from 'fs';
import path from 'path';

const SOURCE = path.join(process.cwd(), 'src', 'lib', 'design-template.example.json');
const TARGET = path.join(process.cwd(), 'public', 'assay-plate-design-template.json');

const text = fs.readFileSync(SOURCE, 'utf8');

// Fail loudly rather than publishing something the app would reject on upload.
JSON.parse(text);

fs.writeFileSync(TARGET, text);
console.log(`Design template written to ${path.relative(process.cwd(), TARGET)}`);
