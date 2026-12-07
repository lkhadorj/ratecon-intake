import { createHash } from 'node:crypto';
import { extractText, getDocumentProxy } from 'unpdf';

/** A file's identity: the same bytes always give the same digest, whatever the file is called. */
export const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** A PDF starts with "%PDF-". The file name and the declared type are not trusted. */
export const isPdf = (bytes: Uint8Array): boolean =>
  bytes.length > 5 && Buffer.from(bytes.subarray(0, 5)).toString('latin1') === '%PDF-';

/**
 * The PDF's own text layer, read without a model. Null when the file cannot be
 * parsed. A scan parses fine and gives little or no text; the grounding check
 * treats that as "could not verify", never as "verified".
 */
export async function pdfText(bytes: Uint8Array): Promise<string | null> {
  try {
    // The parser takes ownership of the buffer it is given, so it gets a copy.
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    const { text } = await extractText(pdf, { mergePages: true });
    return text;
  } catch {
    return null;
  }
}
