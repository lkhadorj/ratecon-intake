import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { AnthropicExtractor } from '../src/extract/anthropic.ts';
import type { Recording } from '../src/extract/recorded.ts';
import { RECORDED_DIR, SAMPLES_DIR } from '../src/main.ts';
import { sha256 } from '../src/pdf.ts';
import { SAMPLES } from './sample-data.ts';

/**
 * Re-capture the offline recordings: send every sample PDF to the live model and
 * save what it returns, one file per PDF, named by the PDF's SHA-256.
 * This calls the API and costs money. Run with: npm run record
 */
const extractor = new AnthropicExtractor({ model: process.env.RATECON_MODEL ?? 'claude-opus-5-5' });
await mkdir(RECORDED_DIR, { recursive: true });
for (const sample of SAMPLES) {
  const pdf = await readFile(new URL(sample.file, SAMPLES_DIR));
  const { extraction, model } = await extractor.extract(pdf);
  const recording: Recording = {
    model,
    capturedAt: new Date().toISOString().slice(0, 10),
    file: sample.file,
    output: extraction,
  };
  await writeFile(new URL(`${sha256(pdf)}.json`, RECORDED_DIR), `${JSON.stringify(recording, null, 2)}\n`);
  console.log(`recorded ${sample.file}`);
}
