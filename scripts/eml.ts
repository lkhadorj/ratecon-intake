/**
 * A raw email (.eml) the way a mail server hands it over: the given headers, a
 * plain-text body and base64 attachments. Used to draw the sample emails and to
 * build emails in tests.
 */
export interface EmlAttachment {
  filename: string;
  type: string;
  bytes: Uint8Array;
}

export function buildEml(headers: string[], body: string, attachments: EmlAttachment[]): string {
  const boundary = '=_ratecon_sample_boundary';
  const lines = [
    ...headers,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    ...body.split('\n'),
  ];
  for (const a of attachments) {
    lines.push(
      `--${boundary}`,
      `Content-Type: ${a.type}; name="${a.filename}"`,
      `Content-Disposition: attachment; filename="${a.filename}"`,
      'Content-Transfer-Encoding: base64',
      '',
      ...(Buffer.from(a.bytes)
        .toString('base64')
        .match(/.{1,76}/g) ?? []),
    );
  }
  lines.push(`--${boundary}--`, '');
  return lines.join('\r\n');
}
