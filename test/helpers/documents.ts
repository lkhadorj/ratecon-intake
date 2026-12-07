import PDFDocument from 'pdfkit';
import { buildEml, type EmlAttachment } from '../../scripts/eml.ts';
import { makeVin } from '../../scripts/sample-data.ts';
import type { Extracted, Extractor } from '../../src/extract/extractor.ts';
import type { Extraction } from '../../src/schema.ts';

export const VALID_VIN = makeVin('1HGCM8263A004352');

let serial = 0;
/** An order number no other test has used, so tests in one file never match each other's loads. */
export const nextOrder = (): string => `T-${String(++serial).padStart(4, '0')}-${process.pid}`;

/** A complete, valid model answer. Pass only what the test is about. */
export function extraction(overrides: Partial<Extraction> = {}): Extraction {
  return {
    orderId: nextOrder(),
    brokerName: 'Test Broker Co',
    vehicles: [{ description: '2020 Test Sedan', vin: VALID_VIN }],
    pickup: {
      name: 'Origin Yard',
      address: '1 Example Rd',
      city: 'Houston',
      state: 'TX',
      zip: '77001',
      date: '2026-12-10',
    },
    delivery: {
      name: 'Destination Lot',
      address: '2 Example Rd',
      city: 'Dallas',
      state: 'TX',
      zip: '75201',
      date: '2026-12-11',
    },
    carrierPay: 600,
    brokerFee: null,
    paymentTerms: 'COD',
    ...overrides,
  };
}

/** A real one-page PDF with these lines in its text layer. */
export function pdfWith(lines: string[]): Promise<Uint8Array> {
  const doc = new PDFDocument({ size: 'LETTER', margin: 54 });
  const chunks: Buffer[] = [];
  doc.on('data', (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<Uint8Array>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));
  doc.font('Helvetica').fontSize(11).text(lines.join('\n'));
  doc.end();
  return done;
}

const usd = (n: number): string => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2 })}`;

/**
 * A PDF that prints what the answer claims (order number, amounts, VINs), so the
 * grounding check passes. `omit` leaves lines out, to stand in for a model that
 * returned something the page does not say. Each call gives different bytes.
 */
export function pdfFor(x: Extraction, opts: { omit?: ('order' | 'pay' | 'fee' | 'vins')[] } = {}): Promise<Uint8Array> {
  const omit = new Set(opts.omit ?? []);
  const lines = [`Test rate confirmation, copy ${++serial} of process ${process.pid}`, `Broker: ${x.brokerName}`];
  if (!omit.has('order')) lines.push(`Order number: ${x.orderId}`);
  if (!omit.has('pay') && x.carrierPay !== null) lines.push(`Carrier pay: ${usd(x.carrierPay)}`);
  if (!omit.has('fee') && x.brokerFee !== null) lines.push(`Broker fee: ${usd(x.brokerFee)}`);
  if (!omit.has('vins')) for (const v of x.vehicles) lines.push(`${v.description} VIN ${v.vin}`);
  return pdfWith(lines);
}

/** A raw email (.eml) with these attachments, the way a mail server hands it over. */
export function emlWith(attachments: EmlAttachment[]): Uint8Array {
  const headers = [
    'From: Dispatch Desk <dispatch@broker.example>',
    'To: Carrier Office <office@carrier.example>',
    'Subject: Rate confirmation attached',
  ];
  return Buffer.from(buildEml(headers, 'Please see the attached rate confirmation.\n', attachments));
}

/** Stands in for the model: returns the answer it was given, or throws the error it was given. */
export class ScriptedExtractor implements Extractor {
  calls = 0;
  answer: Extraction | Error;

  constructor(answer: Extraction | Error) {
    this.answer = answer;
  }

  async extract(): Promise<Extracted> {
    this.calls++;
    if (this.answer instanceof Error) throw this.answer;
    return { extraction: this.answer, model: 'scripted' };
  }
}
