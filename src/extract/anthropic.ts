import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { Extraction } from '../schema.ts';
import { type Extracted, ExtractionError, type Extractor } from './extractor.ts';
import { PROMPT } from './prompt.ts';

/** The part of the SDK client this module uses, so a test can stand in for it. */
export type MessagesClient = Pick<Anthropic['messages'], 'parse'>;

/**
 * Reads a PDF with Claude. The PDF goes in as a native document block (text and
 * page images together, so a scan works too), and the answer is constrained to
 * the Extraction schema by the API's structured outputs.
 */
export class AnthropicExtractor implements Extractor {
  readonly #model: string;
  readonly #messages: MessagesClient;

  constructor(opts: { model: string; messages?: MessagesClient }) {
    this.#model = opts.model;
    // With no client given, the SDK reads its credentials from the environment.
    this.#messages = opts.messages ?? new Anthropic().messages;
  }

  async extract(pdf: Uint8Array): Promise<Extracted> {
    const response = await this.#messages.parse({
      model: this.#model,
      max_tokens: 16000,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'document',
              source: { type: 'base64', media_type: 'application/pdf', data: Buffer.from(pdf).toString('base64') },
            },
            { type: 'text', text: PROMPT },
          ],
        },
      ],
      output_config: { format: zodOutputFormat(Extraction) },
    });
    if (response.stop_reason === 'refusal') {
      throw new ExtractionError('refused', 'The model declined to read this document.');
    }
    if (response.stop_reason === 'max_tokens') {
      throw new ExtractionError('truncated', "The model's answer was cut off before it finished.");
    }
    if (!response.parsed_output) {
      throw new ExtractionError('invalid', "The model's answer did not match the expected fields.");
    }
    return { extraction: response.parsed_output, model: response.model };
  }
}
