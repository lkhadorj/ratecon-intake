import { describe, expect, it } from 'vitest';
import { readEmail } from '../src/email.ts';
import { isPdf, pdfText, sha256 } from '../src/pdf.ts';
import { emlWith, pdfWith } from './helpers/documents.ts';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

describe('readEmail', () => {
  it('returns the PDF attachments, byte for byte, with who sent them', async () => {
    const pdf = await pdfWith(['Order number: E-1']);
    const mail = await readEmail(emlWith([{ filename: 'ratecon.pdf', type: 'application/pdf', bytes: pdf }]));
    expect(mail.from).toBe('dispatch@broker.example');
    expect(mail.subject).toBe('Rate confirmation attached');
    expect(mail.pdfs.map((p) => p.filename)).toEqual(['ratecon.pdf']);
    expect(sha256(mail.pdfs[0]?.bytes ?? new Uint8Array())).toBe(sha256(pdf));
    expect(mail.skipped).toEqual([]);
  });

  it('lists what it did not read, so nothing is dropped silently', async () => {
    const pdf = await pdfWith(['Order number: E-2']);
    const mail = await readEmail(
      emlWith([
        { filename: 'signature.png', type: 'image/png', bytes: PNG },
        { filename: 'ratecon.pdf', type: 'application/pdf', bytes: pdf },
      ]),
    );
    expect(mail.pdfs).toHaveLength(1);
    expect(mail.skipped).toEqual([{ filename: 'signature.png', reason: 'not a PDF' }]);
  });

  it('goes by the bytes, not by the name or the declared type', async () => {
    const pdf = await pdfWith(['Order number: E-3']);
    const mail = await readEmail(
      emlWith([
        { filename: 'scan0001.bin', type: 'application/octet-stream', bytes: pdf },
        { filename: 'invoice.pdf', type: 'application/pdf', bytes: PNG },
      ]),
    );
    expect(mail.pdfs.map((p) => p.filename)).toEqual(['scan0001.bin']);
    expect(mail.skipped.map((s) => s.filename)).toEqual(['invoice.pdf']);
  });

  it('handles a message with no attachments', async () => {
    const mail = await readEmail(emlWith([]));
    expect(mail.pdfs).toEqual([]);
    expect(mail.skipped).toEqual([]);
  });
});

describe('pdf helpers', () => {
  it('recognises a PDF by how it starts', async () => {
    expect(isPdf(await pdfWith(['x']))).toBe(true);
    expect(isPdf(PNG)).toBe(false);
    expect(isPdf(new Uint8Array())).toBe(false);
  });

  it('reads the text layer, and gives null for bytes that are not a PDF', async () => {
    expect(await pdfText(await pdfWith(['Carrier pay: $1,150.00']))).toContain('$1,150.00');
    expect(await pdfText(Buffer.from('%PDF-1.7 but then nothing a parser can use'))).toBeNull();
  });
});
