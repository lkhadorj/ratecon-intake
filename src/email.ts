import PostalMime from 'postal-mime';
import { isPdf } from './pdf.ts';

export interface EmailParts {
  from: string | null;
  subject: string | null;
  pdfs: { filename: string; bytes: Uint8Array }[];
  /** Attachments that were not read, each with the reason, so nothing is dropped silently. */
  skipped: { filename: string; reason: string }[];
}

/**
 * Rate confirmations arrive as email attachments. This takes a raw message
 * (.eml) and returns its PDF attachments. An attachment is a PDF if its bytes
 * say so; a signature image or a spreadsheet is listed as skipped.
 */
export async function readEmail(raw: Uint8Array): Promise<EmailParts> {
  const mail = await PostalMime.parse(raw, { attachmentEncoding: 'arraybuffer' });
  const parts: EmailParts = {
    from: mail.from?.address ?? null,
    subject: mail.subject ?? null,
    pdfs: [],
    skipped: [],
  };
  for (const [i, attachment] of mail.attachments.entries()) {
    const filename = attachment.filename || `attachment-${i + 1}`;
    const bytes = new Uint8Array(attachment.content as ArrayBuffer);
    if (isPdf(bytes)) parts.pdfs.push({ filename, bytes });
    else parts.skipped.push({ filename, reason: 'not a PDF' });
  }
  return parts;
}
