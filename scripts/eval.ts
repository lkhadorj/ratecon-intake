import { readdir, readFile } from 'node:fs/promises';
import { ExtractionError, type Extractor } from '../src/extract/extractor.ts';
import { extractorFromEnv, SAMPLES_DIR } from '../src/main.ts';
import { Extraction } from '../src/schema.ts';

/**
 * Score an extractor against the sample documents.
 *
 * Every sample PDF was generated from known values (samples/expected), so each
 * field of each answer is either exactly right or it is not. There is no judge
 * model and no partial credit.
 *
 *   npm run eval                          the bundled recordings (free, offline)
 *   RATECON_EXTRACTOR=live npm run eval   the live model (calls the API)
 */

const EXPECTED_DIR = new URL('expected/', SAMPLES_DIR);

/** Every leaf of an answer as "path -> value", so two answers can be compared field by field. */
export function leaves(value: unknown, path = ''): Map<string, unknown> {
  if (value === null || typeof value !== 'object') return new Map([[path, value]]);
  const out = new Map<string, unknown>();
  for (const [key, child] of Object.entries(value)) {
    for (const [p, v] of leaves(child, path ? `${path}.${key}` : key)) out.set(p, v);
  }
  return out;
}

export interface Score {
  file: string;
  fields: number;
  /** One line per field that differs: what the document says, and what the extractor returned. */
  wrong: string[];
}

export function score(file: string, expected: Extraction, actual: Extraction): Score {
  const want = leaves(expected);
  const got = leaves(actual);
  const wrong: string[] = [];
  for (const path of new Set([...want.keys(), ...got.keys()])) {
    if (want.get(path) !== got.get(path)) {
      wrong.push(`${path}: expected ${JSON.stringify(want.get(path))}, got ${JSON.stringify(got.get(path))}`);
    }
  }
  return { file, fields: want.size, wrong };
}

export async function evaluate(extractor: Extractor): Promise<Score[]> {
  const scores: Score[] = [];
  for (const name of (await readdir(EXPECTED_DIR)).filter((f) => f.endsWith('.json')).sort()) {
    const file = name.replace(/\.json$/, '.pdf');
    const expected = Extraction.parse(JSON.parse(await readFile(new URL(name, EXPECTED_DIR), 'utf8')));
    try {
      const { extraction } = await extractor.extract(await readFile(new URL(file, SAMPLES_DIR)));
      scores.push(score(file, expected, extraction));
    } catch (error) {
      if (!(error instanceof ExtractionError)) throw error;
      scores.push({ file, fields: leaves(expected).size, wrong: [`no answer: ${error.message}`] });
    }
  }
  return scores;
}

if (import.meta.main) {
  const scores = await evaluate(extractorFromEnv());
  for (const s of scores) {
    console.log(`${s.wrong.length === 0 ? 'ok  ' : 'FAIL'} ${s.file}  (${s.fields} fields)`);
    for (const line of s.wrong) console.log(`       ${line}`);
  }
  const exact = scores.filter((s) => s.wrong.length === 0).length;
  const fields = scores.reduce((n, s) => n + s.fields, 0);
  const wrong = scores.reduce((n, s) => n + s.wrong.length, 0);
  console.log(`\n${exact} of ${scores.length} documents exact; ${fields - wrong} of ${fields} fields right.`);
  if (wrong > 0) process.exitCode = 1;
}
