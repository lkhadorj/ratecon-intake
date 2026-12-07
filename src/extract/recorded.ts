import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { sha256 } from '../pdf.ts';
import { Extraction } from '../schema.ts';
import { type Extracted, ExtractionError, type Extractor } from './extractor.ts';

/** One saved model answer: which model gave it, when, for which file, and the answer itself. */
export const Recording = z.object({
  model: z.string(),
  capturedAt: z.string(),
  file: z.string(),
  output: Extraction,
});
export type Recording = z.infer<typeof Recording>;

/**
 * Offline mode: replays a saved model answer for a file it has seen before, found
 * by the file's SHA-256. The demo, the tests and CI run on this, so none of them
 * needs an API key or spends anything.
 */
export class RecordedExtractor implements Extractor {
  readonly #dir: URL;

  constructor(dir: URL) {
    this.#dir = dir;
  }

  async extract(pdf: Uint8Array): Promise<Extracted> {
    let raw: string;
    try {
      raw = await readFile(new URL(`${sha256(pdf)}.json`, this.#dir), 'utf8');
    } catch {
      throw new ExtractionError(
        'no_recording',
        'Offline mode has no saved reading for this file. Use one of the sample documents, or run with a live model.',
      );
    }
    const recording = Recording.parse(JSON.parse(raw));
    return { extraction: recording.output, model: `${recording.model} (recorded ${recording.capturedAt})` };
  }
}
