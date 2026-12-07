import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { AnthropicExtractor, type MessagesClient } from '../src/extract/anthropic.ts';
import { ExtractionError } from '../src/extract/extractor.ts';
import { PROMPT } from '../src/extract/prompt.ts';
import { RecordedExtractor } from '../src/extract/recorded.ts';
import { RECORDED_DIR, SAMPLES_DIR } from '../src/main.ts';
import { Extraction } from '../src/schema.ts';
import { extraction, pdfWith } from './helpers/documents.ts';

/** A stand-in for the SDK: records the request and returns the response it was given. No network. */
function fakeClient(response: Record<string, unknown>) {
  const seen: { params?: Record<string, unknown> } = {};
  const parse = async (params: Record<string, unknown>) => {
    seen.params = params;
    return response;
  };
  return { seen, messages: { parse } as unknown as MessagesClient };
}

describe('AnthropicExtractor', () => {
  it('sends the PDF itself and asks for the answer in the schema', async () => {
    const answer = extraction();
    const { seen, messages } = fakeClient({
      stop_reason: 'end_turn',
      model: 'claude-test-1',
      parsed_output: answer,
    });
    const pdf = await pdfWith(['Order number: 1']);
    const result = await new AnthropicExtractor({ model: 'claude-test', messages }).extract(pdf);

    expect(result).toEqual({ extraction: answer, model: 'claude-test-1' });
    expect(seen.params).toMatchObject({
      model: 'claude-test',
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
      output_config: { format: { type: 'json_schema' } },
    });
  });

  it('turns a refusal, a cut-off answer and a malformed answer into named failures', async () => {
    const failure = async (response: Record<string, unknown>) => {
      const { messages } = fakeClient({ model: 'claude-test-1', ...response });
      const error = await new AnthropicExtractor({ model: 'claude-test', messages })
        .extract(new Uint8Array([1]))
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ExtractionError);
      return (error as ExtractionError).failure;
    };
    expect(await failure({ stop_reason: 'refusal', parsed_output: null })).toBe('refused');
    expect(await failure({ stop_reason: 'max_tokens', parsed_output: null })).toBe('truncated');
    expect(await failure({ stop_reason: 'end_turn', parsed_output: null })).toBe('invalid');
  });
});

describe('the schema', () => {
  it('rejects an answer with a missing or mistyped field', () => {
    const { carrierPay: _carrierPay, ...missing } = extraction();
    expect(Extraction.safeParse(missing).success).toBe(false);
    expect(Extraction.safeParse({ ...extraction(), carrierPay: '1,150.00' }).success).toBe(false);
    expect(Extraction.safeParse(extraction()).success).toBe(true);
  });
});

describe('RecordedExtractor', () => {
  const recorded = new RecordedExtractor(RECORDED_DIR);

  it('replays the saved answer for a file it knows, and says which model gave it', async () => {
    const pdf = await readFile(new URL('01-keelhaven-rate-confirmation.pdf', SAMPLES_DIR));
    const { extraction: answer, model } = await recorded.extract(pdf);
    expect(answer.orderId).toBe('KH-40652');
    expect(model).toMatch(/^claude-\S+ \(recorded \d{4}-\d{2}-\d{2}\)$/);
  });

  it('refuses a file it has no saved answer for, instead of guessing', async () => {
    const error = await recorded.extract(await pdfWith(['Not a sample'])).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ExtractionError);
    expect((error as ExtractionError).failure).toBe('no_recording');
  });
});
