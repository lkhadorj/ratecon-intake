import { mkdir, readFile, writeFile } from 'node:fs/promises';
import PDFDocument from 'pdfkit';
import { dollars } from '../src/reading.ts';
import { buildEml, type EmlAttachment } from './eml.ts';
import { CARRIER, EMAILS, SAMPLES, type SampleDoc } from './sample-data.ts';

/**
 * Draws the sample documents from scripts/sample-data.ts and writes, for each:
 *   samples/<name>.pdf            the document
 *   samples/expected/<name>.json  the right answer for it
 * plus the sample emails and samples/index.json (what each sample shows).
 *
 * Output is byte-for-byte repeatable, because the offline recordings are found
 * by each PDF's SHA-256. Run with: npm run samples
 */

const OUT = new URL('../samples/', import.meta.url);
const FOOTER = 'Sample document for software testing. Every name, number and amount on it is made up.';
const FIXED_DATE = new Date('2026-12-07T15:00:00Z');

/** The carrier pay as it is printed, from the dollars in the expected answer. */
const money = (amount: number | null): string => dollars(Math.round((amount ?? 0) * 100));

type Stop = SampleDoc['expected']['pickup'];
const cityLine = (s: Stop): string => `${s.city}, ${s.state} ${s.zip}`;

function finish(doc: PDFKit.PDFDocument): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  doc.on('data', (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<Uint8Array>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));
  doc.page.margins.bottom = 0; // the footer sits in the margin; without this it would start a second page
  doc.fontSize(8).font('Helvetica').fillColor('#666').text(FOOTER, 54, 740, { width: 504, align: 'center' });
  doc.end();
  return done;
}

function start(sample: SampleDoc): PDFKit.PDFDocument {
  return new PDFDocument({
    size: 'LETTER',
    margin: 54,
    info: { Title: `${sample.title} ${sample.expected.orderId}`, Author: 'Sample generator', CreationDate: FIXED_DATE },
  });
}

/** A formal one-page confirmation: letterhead, two stops side by side, a payment box. */
function drawConfirmation(s: SampleDoc): Promise<Uint8Array> {
  const x = s.expected;
  const doc = start(s);
  doc.font('Helvetica-Bold').fontSize(18).fillColor('#123').text(s.broker.name, 54, 54);
  doc.font('Helvetica').fontSize(9).fillColor('#333').text(s.broker.lines.join('\n'), 54, 78);
  doc.font('Helvetica-Bold').fontSize(13).fillColor('#000').text(s.title, 330, 54, { width: 228, align: 'right' });
  doc
    .font('Helvetica')
    .fontSize(10)
    .text(`Order No. ${x.orderId}\nIssued ${s.issued}`, 330, 76, { width: 228, align: 'right' });
  doc.moveTo(54, 138).lineTo(558, 138).stroke('#999');

  doc.font('Helvetica-Bold').fontSize(10).text('CARRIER', 54, 150);
  doc.font('Helvetica').text([CARRIER.name, ...CARRIER.lines].join('   '), 54, 164);

  const stop = (label: string, st: Stop, date: string, contact: string, left: number) => {
    doc.font('Helvetica-Bold').fontSize(10).text(label, left, 200);
    const lines = [st.name, st.address, cityLine(st), `Scheduled: ${date}`, contact].filter(Boolean);
    doc.font('Helvetica').text(lines.join('\n'), left, 214, { width: 236 });
  };
  stop('PICKUP', x.pickup, s.printed.pickupDate, s.pickupContact, 54);
  stop('DELIVERY', x.delivery, s.printed.deliveryDate, s.deliveryContact, 322);

  doc.font('Helvetica-Bold').text('VEHICLES', 54, 310);
  doc.font('Helvetica');
  x.vehicles.forEach((v, i) => {
    doc.text(`${i + 1}.  ${v.description}`, 54, 326 + i * 16);
    doc.text(`VIN ${v.vin}`, 322, 326 + i * 16);
  });

  const top = 350 + x.vehicles.length * 16;
  doc.rect(54, top, 504, 86).stroke('#999');
  doc.font('Helvetica-Bold').text('PAYMENT', 66, top + 10);
  doc.font('Helvetica');
  let y = top + 26;
  for (const [label, amount] of s.moneyLines ?? []) {
    doc.text(`${label}: ${amount}`, 66, y);
    y += 15;
  }
  doc.font('Helvetica-Bold').text(`Total carrier pay: ${money(x.carrierPay)}`, 66, y);
  doc.font('Helvetica').text(`Terms: ${x.paymentTerms}`, 66, y + 15);

  doc.font('Helvetica-Bold').text('NOTES', 54, top + 104);
  doc.font('Helvetica').text(s.notes.map((n) => `- ${n}`).join('\n'), 54, top + 118, { width: 504 });
  doc.text('Carrier signature: ______________________      Date: ____________', 54, top + 190);
  return finish(doc);
}

/** A grid-and-table layout, with a rate per vehicle and a total. */
function drawTable(s: SampleDoc): Promise<Uint8Array> {
  const x = s.expected;
  const doc = start(s);
  doc.font('Helvetica-Bold').fontSize(15).text(s.broker.name, 54, 54);
  doc.font('Helvetica').fontSize(9).text(s.broker.lines.join('  |  '), 54, 74);
  doc.font('Helvetica-Bold').fontSize(12).text(s.title, 54, 100);

  const cell = (label: string, value: string, left: number, top: number, width: number, height = 40) => {
    doc.rect(left, top, width, height).stroke('#888');
    doc
      .font('Helvetica')
      .fontSize(7)
      .fillColor('#555')
      .text(label.toUpperCase(), left + 5, top + 4);
    doc
      .font('Helvetica')
      .fontSize(10)
      .fillColor('#000')
      .text(value, left + 5, top + 15, { width: width - 10 });
  };
  cell('Load #', x.orderId ?? '', 54, 124, 168);
  cell('Date issued', s.issued, 222, 124, 168);
  cell('Carrier', CARRIER.name, 390, 124, 168);

  const stop = (label: string, st: Stop, date: string, contact: string, top: number) => {
    cell(label, [st.name, `${st.address}, ${cityLine(st)}`].filter(Boolean).join('\n'), 54, top, 336, 56);
    cell(`${label} date`, `${date}\n${contact}`, 390, top, 168, 56);
  };
  stop('Origin', x.pickup, s.printed.pickupDate, s.pickupContact, 164);
  stop('Destination', x.delivery, s.printed.deliveryDate, s.deliveryContact, 220);

  let y = 296;
  doc.font('Helvetica-Bold').fontSize(9);
  doc.text('YEAR / MAKE / MODEL', 59, y).text('VIN', 250, y).text('RATE', 470, y, { width: 83, align: 'right' });
  doc
    .moveTo(54, y + 13)
    .lineTo(558, y + 13)
    .stroke('#888');
  doc.font('Helvetica').fontSize(10);
  x.vehicles.forEach((v, i) => {
    y += 20;
    doc.text(v.description, 59, y).text(v.vin ?? '', 250, y);
    doc.text(s.perVehicle?.[i] ?? '', 470, y, { width: 83, align: 'right' });
  });
  y += 24;
  doc.moveTo(54, y).lineTo(558, y).stroke('#888');
  y += 8;
  for (const [label, amount] of s.moneyLines ?? []) {
    doc.text(label, 322, y).text(amount, 470, y, { width: 83, align: 'right' });
    y += 16;
  }
  doc.font('Helvetica-Bold').text('Carrier pay (total)', 322, y);
  doc.text(money(x.carrierPay), 470, y, { width: 83, align: 'right' });
  doc.font('Helvetica').text(`Payment terms: ${x.paymentTerms}`, 54, y + 28);
  doc.text(`Notes: ${s.notes.join(' ')}`, 54, y + 46, { width: 504 });
  return finish(doc);
}

/** A plain typewriter-style sheet, the kind a small dispatch desk sends. */
function drawDispatch(s: SampleDoc): Promise<Uint8Array> {
  const x = s.expected;
  const doc = start(s);
  const stopLines = (st: Stop): string[] => [st.name, st.address, cityLine(st)].filter((l): l is string => !!l);
  const lines = [
    `${s.broker.name.toUpperCase()}  -  ${s.title}`,
    s.broker.lines.join('  '),
    '='.repeat(72),
    `ORDER: ${x.orderId}                 ISSUED: ${s.issued}`,
    `CARRIER: ${CARRIER.name}`,
    '-'.repeat(72),
    'ORIGIN:',
    ...stopLines(x.pickup).map((l) => `   ${l}`),
    `   PU DATE: ${s.printed.pickupDate}`,
    `   ${s.pickupContact}`,
    '',
    'DESTINATION:',
    ...stopLines(x.delivery).map((l) => `   ${l}`),
    `   DEL DATE: ${s.printed.deliveryDate}`,
    `   ${s.deliveryContact}`,
    '-'.repeat(72),
    `UNITS: ${x.vehicles.length}`,
    ...x.vehicles.map((v, i) => `   ${i + 1}) ${v.description.padEnd(26)} VIN ${v.vin}`),
    '-'.repeat(72),
    `CARRIER PAY: ${money(x.carrierPay)}`,
    `TERMS: ${x.paymentTerms}`,
    '',
    ...s.notes.map((n) => `NOTE: ${n}`),
  ];
  doc.font('Courier').fontSize(10).text(lines.join('\n'), 54, 54, { lineGap: 3 });
  return finish(doc);
}

const DRAW = { confirmation: drawConfirmation, table: drawTable, dispatch: drawDispatch };

/** A one-pixel image, standing in for the picture a mail client puts in a signature. */
const SIGNATURE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

await mkdir(new URL('expected/', OUT), { recursive: true });
for (const sample of SAMPLES) {
  await writeFile(new URL(sample.file, OUT), await DRAW[sample.layout](sample));
  const expected = `${JSON.stringify(sample.expected, null, 2)}\n`;
  await writeFile(new URL(`expected/${sample.file.replace(/\.pdf$/, '.json')}`, OUT), expected);
}
for (const mail of EMAILS) {
  const attachments: EmlAttachment[] = await Promise.all(
    mail.attach.map(async (filename) => ({
      filename,
      type: 'application/pdf',
      bytes: await readFile(new URL(filename, OUT)),
    })),
  );
  if (mail.withSignatureImage) {
    attachments.push({ filename: 'signature.png', type: 'image/png', bytes: SIGNATURE_PNG });
  }
  const headers = [
    `From: ${mail.from}`,
    `To: ${CARRIER.lines[1]}`,
    `Subject: ${mail.subject}`,
    'Date: Mon, 07 Dec 2026 09:14:00 -0600',
    `Message-ID: <${mail.file.slice(0, 2)}.sample@${mail.from.split('@')[1]}>`,
  ];
  await writeFile(new URL(mail.file, OUT), buildEml(headers, mail.body, attachments));
}
const index = [...SAMPLES, ...EMAILS].map(({ file, shows }) => ({ file, shows }));
await writeFile(new URL('index.json', OUT), `${JSON.stringify(index, null, 2)}\n`);
console.log(`Wrote ${SAMPLES.length} PDFs and ${EMAILS.length} emails to samples/`);
