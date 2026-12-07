import type { Extraction } from '../schema.ts';

export interface Extracted {
  extraction: Extraction;
  /** What produced it. Stored with every intake, so a reading can always be traced back. */
  model: string;
}

/**
 * The one seam around the model. Everything after it (checks, plan, commit) is
 * ordinary deterministic code and is tested without a model.
 */
export interface Extractor {
  extract(pdf: Uint8Array): Promise<Extracted>;
}

export type ExtractionFailure =
  /** The model declined to read the document. */
  | 'refused'
  /** The answer was cut off before it was complete. */
  | 'truncated'
  /** The answer did not match the schema. */
  | 'invalid'
  /** Offline mode has no recording for this file. */
  | 'no_recording';

export class ExtractionError extends Error {
  readonly failure: ExtractionFailure;
  constructor(failure: ExtractionFailure, message: string) {
    super(message);
    this.name = 'ExtractionError';
    this.failure = failure;
  }
}
