import { readdir, readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { evaluate, score } from '../scripts/eval.ts';
import { seedDemoLoads } from '../scripts/seed.ts';
import { RecordedExtractor, Recording } from '../src/extract/recorded.ts';
import { commitIntake, type IntakeView, type Received, receiveFile } from '../src/intake.ts';
import { RECORDED_DIR, SAMPLES_DIR } from '../src/main.ts';
import { sha256 } from '../src/pdf.ts';
import type { Pool } from '../src/store/db.ts';
import { listLoads } from '../src/store/loads.ts';
import { createTestDb } from './helpers/db.ts';
import { extraction } from './helpers/documents.ts';

const extractor = new RecordedExtractor(RECORDED_DIR);

describe('the recordings', () => {
  it('there is one for every sample PDF, filed under that exact file', async () => {
    const pdfs = (await readdir(SAMPLES_DIR)).filter((f) => f.endsWith('.pdf'));
    const recordings = await readdir(RECORDED_DIR);
    expect(recordings).toHaveLength(pdfs.length);
    for (const name of recordings) {
      const recording = Recording.parse(JSON.parse(await readFile(new URL(name, RECORDED_DIR), 'utf8')));
      const pdf = await readFile(new URL(recording.file, SAMPLES_DIR));
      expect(name, recording.file).toBe(`${sha256(pdf)}.json`);
    }
  });

  it('score 7 of 7 against the values the documents were made from', async () => {
    const scores = await evaluate(extractor);
    expect(scores).toHaveLength(7);
    expect(scores.flatMap((s) => s.wrong.map((w) => `${s.file} ${w}`))).toEqual([]);
  });

  it('the scorer names each field that differs', () => {
    const want = extraction({ orderId: 'S-1' });
    const got = { ...want, carrierPay: 601, pickup: { ...want.pickup, zip: null } };
    expect(score('x.pdf', want, got).wrong).toEqual([
      'pickup.zip: expected "77001", got null',
      'carrierPay: expected 600, got 601',
    ]);
  });
});

/**
 * The demo, start to finish: three loads on file, then every sample document in
 * order, each read from its recording and committed the way the page does it.
 */
describe('the nine samples against the demo loads', () => {
  let pool: Pool;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    ({ pool, drop } = await createTestDb());
    await seedDemoLoads(pool);
  });
  afterAll(() => drop());

  const receive = async (file: string): Promise<Received> =>
    receiveFile({ pool, extractor }, file, await readFile(new URL(file, SAMPLES_DIR)));
  const one = async (file: string): Promise<IntakeView> => {
    const { intakes, skipped } = await receive(file);
    expect(skipped).toEqual([]);
    expect(intakes).toHaveLength(1);
    return intakes[0] as IntakeView;
  };
  const commit = (view: IntakeView, acknowledgeWarnings = false) =>
    commitIntake(pool, view.intake.id, { planHash: view.plan?.hash ?? '', acknowledgeWarnings });
  const codes = (view: IntakeView) => view.plan?.findings.map((f) => f.code);
  const filled = (view: IntakeView) => view.plan?.fields.filter((f) => f.action === 'fill').map((f) => f.field);
  const load = async (orderRef: string, leg = 1) =>
    (await listLoads(pool)).find((l) => l.values.orderRef === orderRef && l.leg === leg);

  it('01: a clean document for a new order creates a load', async () => {
    const view = await one('01-keelhaven-rate-confirmation.pdf');
    expect(view.plan).toMatchObject({ action: 'create', leg: 1, findings: [] });
    await commit(view);
    expect((await load('KH-40652'))?.values).toMatchObject({ carrierPayCents: 115000, origin: 'San Antonio, TX' });
  });

  it('02: a VIN mistyped on the page is caught by its check digit', async () => {
    const view = await one('02-tallpine-three-vehicles.pdf');
    expect(view.plan?.action).toBe('create');
    expect(codes(view)).toEqual(['vin_check_digit']);
    await commit(view, true);
    expect((await load('TP-118845'))?.vehicles).toHaveLength(3);
  });

  it('03: paperwork for a load booked by phone fills its blanks', async () => {
    const view = await one('03-redrock-dispatch-sheet.pdf');
    expect(view.plan).toMatchObject({ action: 'fill', findings: [], vehicles: { action: 'add', count: 2 } });
    expect(filled(view)).toHaveLength(9);
    await commit(view);
    const after = await load('RR-58213');
    expect(after?.values).toMatchObject({ carrierPayCents: 135000, pickupDate: '2026-12-08', destinationZip: '64120' });
    expect(after?.vehicles).toHaveLength(2);
  });

  it('04: a revised confirmation with a lower rate does not change pay', async () => {
    const view = await one('04-keelhaven-revised-rate.pdf');
    expect(codes(view)).toEqual(['protected_differs']);
    expect(view.plan?.fields.find((f) => f.field === 'carrierPayCents')).toMatchObject({
      action: 'protected',
      document: 165000,
      onFile: 180000,
    });
    expect(view.plan?.vehicles).toEqual({ action: 'keep', count: 1 });
    await commit(view, true);
    expect((await load('KH-40718'))?.values).toMatchObject({ carrierPayCents: 180000, deliveryDate: '2026-12-11' });
  });

  it('05: a known order number with a new route becomes a second leg', async () => {
    const view = await one('05-fernhollow-second-leg.pdf');
    expect(view.plan).toMatchObject({ action: 'create', leg: 2 });
    expect(codes(view)).toEqual(['new_leg']);
    await commit(view, true);
    expect((await load('FH-7730', 1))?.values.destination).toBe('Memphis, TN');
    expect((await load('FH-7730', 2))?.values).toMatchObject({ origin: 'Memphis, TN', carrierPayCents: 45000 });
  });

  it('06: of three amounts on the page, the carrier pay and the fee land in the right fields', async () => {
    const view = await one('06-tallpine-customer-price.pdf');
    expect(view.plan).toMatchObject({ action: 'create', findings: [] });
    await commit(view);
    expect((await load('TP-118902'))?.values).toMatchObject({ carrierPayCents: 165000, brokerFeeCents: 25000 });
  });

  it('07: a delivery date before the pickup date is pointed out', async () => {
    const view = await one('07-redrock-date-typo.pdf');
    expect(codes(view)).toEqual(['dates_out_of_order']);
    await commit(view, true);
  });

  it('08: the same file arriving again by email is recognised', async () => {
    const view = await one('08-email-forwarded-confirmation.eml');
    expect(view).toMatchObject({ repeat: true, plan: null, intake: { status: 'committed', source: 'upload' } });
    expect(view.intake.filename).toBe('01-keelhaven-rate-confirmation.pdf');
  });

  it('09: an email with a PDF and an image: one is read, the other is listed', async () => {
    const { intakes, skipped } = await receive('09-email-two-attachments.eml');
    expect(intakes).toHaveLength(1);
    expect(intakes[0]?.repeat).toBe(true);
    expect(skipped).toEqual([{ filename: 'signature.png', reason: 'not a PDF' }]);
  });

  it('ends with eight loads on file and no pay changed', async () => {
    const pay = Object.fromEntries(
      (await listLoads(pool)).map((l) => [`${l.values.orderRef}/${l.leg}`, l.values.carrierPayCents]),
    );
    expect(pay).toEqual({
      'RR-58213/1': 135000,
      'KH-40718/1': 180000,
      'FH-7730/1': 90000,
      'KH-40652/1': 115000,
      'TP-118845/1': 240000,
      'FH-7730/2': 45000,
      'TP-118902/1': 165000,
      'RR-58377/1': 50000,
    });
  });
});
