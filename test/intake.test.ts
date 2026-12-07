import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeVin } from '../scripts/sample-data.ts';
import { type Extracted, ExtractionError, type Extractor } from '../src/extract/extractor.ts';
import {
  commitIntake,
  discardIntake,
  type IntakeError,
  type IntakeFailure,
  type IntakeView,
  readDocument,
  receiveFile,
  undoIntake,
  viewIntake,
} from '../src/intake.ts';
import { sha256 } from '../src/pdf.ts';
import type { Extraction } from '../src/schema.ts';
import { PG, type Pool, pgCode } from '../src/store/db.ts';
import { findIntakeBySha } from '../src/store/intakes.ts';
import { loadsForOrder } from '../src/store/loads.ts';
import { createTestDb } from './helpers/db.ts';
import { emlWith, extraction, pdfFor, pdfWith, ScriptedExtractor, VALID_VIN } from './helpers/documents.ts';

let pool: Pool;
let drop: () => Promise<void>;
beforeAll(async () => {
  ({ pool, drop } = await createTestDb());
});
afterAll(() => drop());

type Omit = Parameters<typeof pdfFor>[1];

/** A document arrives: the model answers `x`, and the PDF says the same unless told to leave something out. */
async function arrive(x: Extraction, opts?: Omit): Promise<IntakeView> {
  const bytes = await pdfFor(x, opts);
  return readDocument({ pool, extractor: new ScriptedExtractor(x) }, { filename: 'doc.pdf', bytes, source: 'upload' });
}

const hashOf = (view: IntakeView): string => view.plan?.hash ?? '';
const commit = (view: IntakeView, acknowledgeWarnings = false) =>
  commitIntake(pool, view.intake.id, { planHash: hashOf(view), acknowledgeWarnings });

/** The failure a call ends in, by name. */
async function failure(work: Promise<unknown>): Promise<IntakeFailure | 'did not fail'> {
  return work.then(
    () => 'did not fail' as const,
    (error: IntakeError) => error.failure,
  );
}

/** A load taken by phone before any paperwork: order, broker, route and pay; details blank. */
async function book(
  x: Extraction,
  more: { pay?: number; origin?: string; destination?: string } = {},
): Promise<number> {
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO loads (order_ref, broker_name, origin, destination, carrier_pay_cents)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [
      x.orderId,
      x.brokerName,
      more.origin ?? `${x.pickup.city}, ${x.pickup.state}`,
      more.destination ?? `${x.delivery.city}, ${x.delivery.state}`,
      Math.round((more.pay ?? x.carrierPay ?? 0) * 100),
    ],
  );
  return rows[0]?.id ?? 0;
}

const loads = (x: Extraction) => loadsForOrder(pool, x.orderId ?? '');
const vehicleCount = async (loadId: number): Promise<number> =>
  (await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM load_vehicles WHERE load_id = $1', [loadId])).rows[0]
    ?.n ?? 0;

describe('reading a document', () => {
  it('shows what would happen and writes nothing to loads', async () => {
    const x = extraction();
    const view = await arrive(x);
    expect(view.intake.status).toBe('previewed');
    expect(view.plan).toMatchObject({ action: 'create', findings: [] });
    expect(view.repeat).toBe(false);
    expect(await loads(x)).toEqual([]);
  });

  it('recognises the same file again and does not ask the model twice', async () => {
    const x = extraction();
    const bytes = await pdfFor(x);
    const file = { filename: 'doc.pdf', bytes, source: 'upload' as const };
    const first = await readDocument({ pool, extractor: new ScriptedExtractor(x) }, file);
    const again = new ScriptedExtractor(x);
    const second = await readDocument({ pool, extractor: again }, { ...file, filename: 'renamed.pdf' });
    expect(second.intake.id).toBe(first.intake.id);
    expect(second.repeat).toBe(true);
    expect(again.calls).toBe(0);
  });

  it('asks the model once and stores one row when the same new file arrives twice at once', async () => {
    const x = extraction();
    const bytes = await pdfFor(x);
    const extractor = new ScriptedExtractor(x);
    const read = () => readDocument({ pool, extractor }, { filename: 'doc.pdf', bytes, source: 'upload' });
    const [a, b] = await Promise.all([read(), read()]);
    expect(a.intake.id).toBe(b.intake.id);
    expect([a.repeat, b.repeat]).toEqual([false, true]);
    expect(extractor.calls).toBe(1);
    const { rows } = await pool.query('SELECT id FROM intakes WHERE sha256 = $1', [sha256(bytes)]);
    expect(rows).toHaveLength(1);
  });

  it('refuses a file that is not a PDF', async () => {
    const bytes = Buffer.from('order number 12345, carrier pay $500');
    const deps = { pool, extractor: new ScriptedExtractor(extraction()) };
    expect(await failure(readDocument(deps, { filename: 'note.pdf', bytes, source: 'upload' }))).toBe('not_a_pdf');
    expect(await failure(receiveFile(deps, 'note.txt', bytes))).toBe('not_a_pdf');
    expect(deps.extractor.calls).toBe(0);
  });

  it('stores nothing when the model fails', async () => {
    const bytes = await pdfFor(extraction());
    const extractor = new ScriptedExtractor(
      new ExtractionError('refused', 'The model declined to read this document.'),
    );
    const error = await readDocument({ pool, extractor }, { filename: 'doc.pdf', bytes, source: 'upload' }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ExtractionError);
    expect(await findIntakeBySha(pool, sha256(bytes))).toBeNull();
  });

  it('blocks an answer the page does not back up', async () => {
    const x = extraction({ carrierPay: 1850 });
    const view = await arrive(x, { omit: ['pay'] });
    expect(view.plan?.action).toBe('blocked');
    expect(view.plan?.findings).toContainEqual(
      expect.objectContaining({ code: 'not_in_document', field: 'carrierPayCents', severity: 'block' }),
    );
    expect(await failure(commit(view, true))).toBe('blocked');
    expect(await loads(x)).toEqual([]);
  });
});

describe('committing', () => {
  it('creates the load the preview showed', async () => {
    const x = extraction({ carrierPay: 1150, brokerFee: 100 });
    const done = await commit(await arrive(x));
    expect(done.intake).toMatchObject({ status: 'committed', applied: { kind: 'create' } });
    expect(done.plan).toBeNull();

    const [load] = await loads(x);
    expect(load?.values).toMatchObject({
      carrierPayCents: 115000,
      brokerFeeCents: 10000,
      origin: 'Houston, TX',
      pickupDate: '2026-12-10',
      paymentTerms: 'COD',
    });
    expect(load?.id).toBe(done.intake.loadId);
    expect(load?.vehicleCount).toBe(1);
  });

  it('fills blanks on a load that is on file and leaves every other value alone', async () => {
    const x = extraction({ carrierPay: 900 });
    const id = await book(x);
    await pool.query("UPDATE loads SET pickup_date = '2026-12-01', payment_terms = 'Net 30' WHERE id = $1", [id]);

    const view = await arrive(x);
    expect(view.plan).toMatchObject({ action: 'fill', load: { id } });
    const done = await commit(view);
    expect(done.intake.applied).toMatchObject({ kind: 'fill', loadId: id });

    const [load] = await loads(x);
    expect(load?.values).toMatchObject({
      pickupDate: '2026-12-01', // was on file: kept
      paymentTerms: 'Net 30', // was on file: kept
      pickupName: 'Origin Yard', // was blank: filled
      deliveryDate: '2026-12-11',
      destinationZip: '75201',
      carrierPayCents: 90000,
    });
    expect(load?.vehicleCount).toBe(1);
  });

  it('does not change pay, whatever the document says', async () => {
    const x = extraction({ carrierPay: 1650 });
    const id = await book(x, { pay: 1800 });
    const view = await arrive(x);
    expect(view.plan?.findings.map((f) => f.code)).toEqual(['protected_differs']);

    expect(await failure(commit(view))).toBe('warnings_not_acknowledged');
    await commit(view, true);
    const [load] = await loads(x);
    expect(load?.id).toBe(id);
    expect(load?.values.carrierPayCents).toBe(180000);
    expect(load?.values.pickupName).toBe('Origin Yard');
  });

  it('asks a person to confirm a warning before it commits', async () => {
    const typo = `${VALID_VIN.slice(0, 16)}${VALID_VIN[16] === '1' ? '2' : '1'}`;
    const x = extraction({ vehicles: [{ description: '2020 Test Sedan', vin: typo }] });
    const view = await arrive(x);
    expect(view.plan?.findings.map((f) => f.code)).toEqual(['vin_check_digit']);
    expect(await failure(commit(view))).toBe('warnings_not_acknowledged');
    expect(await loads(x)).toEqual([]);
    expect((await commit(view, true)).intake.status).toBe('committed');
  });

  it('adds a leg when the order number is on file with another route', async () => {
    const x = extraction();
    await book(x, { origin: 'El Paso, TX', destination: 'Houston, TX' });
    const view = await arrive(x);
    expect(view.plan).toMatchObject({ action: 'create', leg: 2 });
    expect(view.plan?.findings.map((f) => f.code)).toEqual(['new_leg']);
    await commit(view, true);
    expect((await loads(x)).map((l) => [l.leg, l.values.origin])).toEqual([
      [1, 'El Paso, TX'],
      [2, 'Houston, TX'],
    ]);
  });

  it('stops a revised document whose route moved, so the order is not paid twice', async () => {
    const x = extraction({ carrierPay: 1650 });
    await book(x, { pay: 1800, origin: 'Pasadena, TX' });
    const view = await arrive(x);
    expect(view.plan?.action).toBe('blocked');
    expect(view.plan?.findings.map((f) => f.code)).toEqual(['route_differs']);
    expect(await failure(commit(view, true))).toBe('blocked');
    expect((await loads(x)).map((l) => l.values.carrierPayCents)).toEqual([180000]);
  });

  it('stops a revised second leg, so the order is not paid a third time', async () => {
    const x = extraction();
    await book(x, { origin: 'El Paso, TX', destination: 'Houston, TX' });
    await commit(await arrive(x), true); // leg 2, Houston to Dallas
    const revised = { ...x, carrierPay: 450, delivery: { ...x.delivery, city: 'Austin' } };
    const view = await arrive(revised);
    expect(view.plan?.findings.map((f) => f.code)).toEqual(['route_differs']);
    expect(await failure(commit(view, true))).toBe('blocked');
    expect(await loads(x)).toHaveLength(2);
  });

  it('warns before a number read short becomes a second load', async () => {
    const x = extraction(); // "T-0001-1234" is on file...
    await book(x);
    const short = { ...x, orderId: (x.orderId ?? '').slice(2) }; // ...and this document reads "0001-1234"
    const view = await arrive(short);
    expect(view.plan).toMatchObject({ action: 'create', leg: 1 });
    expect(view.plan?.findings.map((f) => f.code)).toEqual(['similar_order']);
    expect(view.plan?.findings[0]?.message).toContain(x.orderId);
    expect(await failure(commit(view))).toBe('warnings_not_acknowledged');
    expect(await loads(short)).toEqual([]);
  });

  it('finds the load however the order number is typed, so a repeat cannot become a second load', async () => {
    const x = extraction();
    const id = await book(x);
    const typed = { ...x, orderId: (x.orderId ?? '').toLowerCase().replaceAll('-', ' ') };
    const view = await arrive(typed);
    expect(view.plan).toMatchObject({ action: 'fill', load: { id }, findings: [] });
    await commit(view);
    expect(await loads(typed)).toHaveLength(1);
    expect(await loads(x)).toHaveLength(1);
  });

  it('records a document that adds nothing, without touching the load', async () => {
    const x = extraction();
    await commit(await arrive(x));
    const [before] = await loads(x);
    const again = await arrive(x); // the same content in a different file
    expect(again.plan?.action).toBe('none');
    expect((await commit(again)).intake.applied).toEqual({ kind: 'none', loadId: before?.id });
    expect((await loads(x))[0]?.version).toBe(before?.version);
  });

  it('refuses a commit when the load changed after the preview', async () => {
    const x = extraction();
    const id = await book(x);
    const view = await arrive(x);
    await pool.query("UPDATE loads SET pickup_name = 'Entered by hand' WHERE id = $1", [id]);

    expect(await failure(commit(view))).toBe('stale_preview');
    expect((await loads(x))[0]?.values.deliveryName).toBeNull();

    // Looking again gives the current plan, which no longer fills that field, and commits.
    const fresh = await viewIntake(pool, view.intake.id);
    expect(fresh.plan?.fields.find((f) => f.field === 'pickupName')?.action).toBe('kept');
    await commit(fresh);
    expect((await loads(x))[0]?.values).toMatchObject({
      pickupName: 'Entered by hand',
      deliveryName: 'Destination Lot',
    });
  });

  it('refuses a commit when the order appeared on file after the preview', async () => {
    const x = extraction();
    const view = await arrive(x);
    await book(x);
    expect(await failure(commit(view))).toBe('stale_preview');
    expect(await loads(x)).toHaveLength(1);
  });

  it('lets only one of two documents create the same load', async () => {
    const x = extraction();
    const [a, b] = [await arrive(x), await arrive(x)]; // two different files that say the same thing
    expect(a.intake.id).not.toBe(b.intake.id);
    const results = await Promise.allSettled([commit(a), commit(b)]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const lost = results.flatMap((r) => (r.status === 'rejected' ? [r.reason as IntakeError] : []));
    expect(lost.map((error) => error.failure)).toEqual(['stale_preview']);
    expect(await loads(x)).toHaveLength(1);
  });

  it('waits for a commit in progress on the same load, and then sees what that commit wrote', async () => {
    // The load has every detail this document states, so all that is left to add is the vehicle.
    // Adding a vehicle does not update the load's own row, so its version cannot give the change away.
    const bare = { name: null, address: null, zip: null, date: null };
    const base = extraction({ paymentTerms: null });
    const x = { ...base, pickup: { ...base.pickup, ...bare }, delivery: { ...base.delivery, ...bare } };
    const id = await book(x);
    const view = await arrive(x);
    expect(view.plan).toMatchObject({ action: 'fill', vehicles: { action: 'add', count: 1 } });
    expect(view.plan?.fields.filter((f) => f.action === 'fill')).toEqual([]);

    // Another commit is part-way through: it holds the load and has added the vehicle.
    const other = await pool.connect();
    try {
      await other.query('BEGIN');
      await other.query('SELECT 1 FROM loads WHERE id = $1 FOR UPDATE', [id]);
      await other.query("INSERT INTO load_vehicles (load_id, description) VALUES ($1, 'Added by the other commit')", [
        id,
      ]);
      const waiting = failure(commit(view));
      await expect
        .poll(async () => {
          const { rows } = await pool.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
          );
          return rows[0]?.n;
        })
        .toBe(1);
      await other.query('COMMIT');
      expect(await waiting).toBe('stale_preview');
    } finally {
      other.release();
    }
    expect(await vehicleCount(id)).toBe(1);
    expect((await viewIntake(pool, view.intake.id)).plan?.vehicles).toEqual({ action: 'keep', count: 1 });
  });

  it('cannot be done twice, or without the hash of a plan', async () => {
    const x = extraction();
    const view = await arrive(x);
    expect(await failure(commitIntake(pool, view.intake.id, { planHash: 'not-the-hash' }))).toBe('stale_preview');
    await commit(view);
    expect(await failure(commit(view))).toBe('not_previewed');
    expect(await failure(commitIntake(pool, 2_000_000, { planHash: 'x' }))).toBe('not_found');
    expect(await loads(x)).toHaveLength(1);
  });

  it('runs as the intake role, so the database decides what it may write', async () => {
    const x = extraction();
    const view = await arrive(x);
    await pool.query('REVOKE INSERT ON loads FROM ratecon_intake');
    try {
      const error = await commit(view).catch((e: unknown) => e);
      expect(pgCode(error)).toBe(PG.insufficientPrivilege);
      expect(await loads(x)).toEqual([]);
      expect((await viewIntake(pool, view.intake.id)).intake.status).toBe('previewed');
    } finally {
      await pool.query('GRANT INSERT ON loads TO ratecon_intake');
    }
    expect((await commit(view)).intake.status).toBe('committed');
  });
});

describe('discarding and undoing', () => {
  it('sets a preview aside, and brings it back when the file is read again', async () => {
    const x = extraction();
    const bytes = await pdfFor(x);
    const deps = { pool, extractor: new ScriptedExtractor(x) };
    const file = { filename: 'doc.pdf', bytes, source: 'upload' as const };
    const view = await readDocument(deps, file);

    expect((await discardIntake(pool, view.intake.id)).intake.status).toBe('discarded');
    expect(await failure(commit(view))).toBe('not_previewed');
    expect(await failure(discardIntake(pool, view.intake.id))).toBe('not_previewed');

    const back = await readDocument(deps, file);
    expect(back).toMatchObject({ repeat: true, intake: { id: view.intake.id, status: 'previewed' } });
    expect(back.plan?.action).toBe('create');
    expect(deps.extractor.calls).toBe(1);
  });

  it('removes a load the document created', async () => {
    const x = extraction();
    const done = await commit(await arrive(x));
    const loadId = done.intake.loadId ?? 0;
    expect(await vehicleCount(loadId)).toBe(1);

    const undone = await undoIntake(pool, done.intake.id);
    expect(undone.intake.status).toBe('undone');
    expect(await loads(x)).toEqual([]);
    expect(await vehicleCount(loadId)).toBe(0);
    expect(await failure(undoIntake(pool, done.intake.id))).toBe('cannot_undo');
  });

  it('blanks what a fill wrote, except where someone has changed it since', async () => {
    const x = extraction();
    const id = await book(x);
    await pool.query("UPDATE loads SET pickup_date = '2026-12-01' WHERE id = $1", [id]);
    const done = await commit(await arrive(x));
    await pool.query("UPDATE loads SET payment_terms = 'Net 15, agreed by phone' WHERE id = $1", [id]);

    await undoIntake(pool, done.intake.id);
    const [load] = await loads(x);
    expect(load?.values).toMatchObject({
      pickupDate: '2026-12-01', // never the document's to remove
      paymentTerms: 'Net 15, agreed by phone', // changed by hand after the fill: stays
      pickupName: null,
      deliveryDate: null,
      destinationZip: null,
      carrierPayCents: 60000,
    });
    expect(load?.vehicleCount).toBe(0);
  });

  it('leaves a load alone once work on it has moved on', async () => {
    const x = extraction();
    const done = await commit(await arrive(x));
    await pool.query("UPDATE loads SET status = 'picked_up' WHERE id = $1", [done.intake.loadId]);
    expect(await failure(undoIntake(pool, done.intake.id))).toBe('cannot_undo');
    expect(await loads(x)).toHaveLength(1);
    expect((await viewIntake(pool, done.intake.id)).intake.status).toBe('committed');

    // The same for a document that only filled blanks.
    const y = extraction();
    const id = await book(y);
    const filled = await commit(await arrive(y));
    await pool.query("UPDATE loads SET status = 'delivered' WHERE id = $1", [id]);
    expect(await failure(undoIntake(pool, filled.intake.id))).toBe('cannot_undo');
    expect((await loads(y))[0]).toMatchObject({ vehicleCount: 1, values: { paymentTerms: 'COD' } });
  });

  it('never removes a vehicle that was corrected by hand', async () => {
    const corrected = makeVin('1HGCM8263A004353');
    const correct = (loadId: number | null) =>
      pool.query('UPDATE load_vehicles SET vin = $2 WHERE load_id = $1', [loadId, corrected]);
    const vins = async (loadId: number | null) =>
      (await pool.query<{ vin: string }>('SELECT vin FROM load_vehicles WHERE load_id = $1', [loadId])).rows.map(
        (r) => r.vin,
      );

    // A load the document created: the load stays, with the correction.
    const x = extraction();
    const created = await commit(await arrive(x));
    await correct(created.intake.loadId);
    expect(await failure(undoIntake(pool, created.intake.id))).toBe('cannot_undo');
    expect(await vins(created.intake.loadId)).toEqual([corrected]);

    // A load the document filled: its details are taken back, and the corrected vehicle stays.
    const y = extraction();
    const id = await book(y);
    const filled = await commit(await arrive(y));
    await correct(id);
    expect((await undoIntake(pool, filled.intake.id)).intake.status).toBe('undone');
    expect((await loads(y))[0]?.values.paymentTerms).toBeNull();
    expect(await vins(id)).toEqual([corrected]);
  });

  it('will not remove a load another document is committed to', async () => {
    const x = extraction();
    const first = await commit(await arrive(x));
    const second = await commit(await arrive(x));
    expect(await failure(undoIntake(pool, first.intake.id))).toBe('cannot_undo');
    await undoIntake(pool, second.intake.id);
    await undoIntake(pool, first.intake.id);
    expect(await loads(x)).toEqual([]);
  });

  it('will not remove a load that was changed after the document created it', async () => {
    const x = extraction();
    const done = await commit(await arrive(x));
    const loadId = done.intake.loadId;

    await pool.query("UPDATE loads SET payment_terms = 'Net 15, agreed by phone' WHERE id = $1", [loadId]);
    expect(await failure(undoIntake(pool, done.intake.id))).toBe('cannot_undo');
    await pool.query("UPDATE loads SET payment_terms = 'COD' WHERE id = $1", [loadId]); // as the document wrote it

    const added = await pool.query<{ id: number }>(
      "INSERT INTO load_vehicles (load_id, description) VALUES ($1, 'Added by hand') RETURNING id",
      [loadId],
    );
    expect(await failure(undoIntake(pool, done.intake.id))).toBe('cannot_undo');
    expect(await loads(x)).toHaveLength(1);

    // Back to exactly what the document wrote: now it can be taken back.
    await pool.query('DELETE FROM load_vehicles WHERE id = $1', [added.rows[0]?.id]);
    expect((await undoIntake(pool, done.intake.id)).intake.status).toBe('undone');
    expect(await loads(x)).toEqual([]);
  });

  it('leaves a field that another committed document has filled since', async () => {
    const x = extraction();
    const id = await book(x);
    const first = await commit(await arrive(x));
    await pool.query('UPDATE loads SET payment_terms = NULL WHERE id = $1', [id]); // blanked by hand
    const second = await commit(await arrive(x)); // another file fills it again
    expect(second.intake.applied).toEqual({
      kind: 'fill',
      loadId: id,
      filled: { paymentTerms: 'COD' },
      vehicleIds: [],
    });

    await undoIntake(pool, first.intake.id);
    expect((await loads(x))[0]?.values).toMatchObject({ paymentTerms: 'COD', pickupName: null });
    await undoIntake(pool, second.intake.id);
    expect((await loads(x))[0]?.values.paymentTerms).toBeNull();
  });

  it('refuses to undo what was never committed', async () => {
    const view = await arrive(extraction());
    expect(await failure(undoIntake(pool, view.intake.id))).toBe('cannot_undo');
    expect(await failure(undoIntake(pool, 2_000_000))).toBe('not_found');
  });
});

describe('an email', () => {
  it('has its PDF read, and says what else was attached', async () => {
    const x = extraction();
    const eml = emlWith([
      { filename: 'ratecon.pdf', type: 'application/pdf', bytes: await pdfFor(x) },
      { filename: 'logo.png', type: 'image/png', bytes: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]) },
    ]);
    const received = await receiveFile({ pool, extractor: new ScriptedExtractor(x) }, 'forwarded.eml', eml);
    expect(received.skipped).toEqual([{ filename: 'logo.png', reason: 'not a PDF' }]);
    expect(received.intakes).toHaveLength(1);
    expect(received.intakes[0]?.intake).toMatchObject({
      source: 'email',
      filename: 'ratecon.pdf',
      emailFrom: 'dispatch@broker.example',
      emailSubject: 'Rate confirmation attached',
    });
  });

  it('still reads the other attachments when the model fails on one', async () => {
    const x = extraction();
    /** Fails on the first document it is given and answers the second. */
    class FailsOnce implements Extractor {
      calls = 0;
      async extract(): Promise<Extracted> {
        if (++this.calls === 1) throw new ExtractionError('truncated', "The model's answer was cut off.");
        return { extraction: x, model: 'scripted' };
      }
    }
    const eml = emlWith([
      { filename: 'unreadable.pdf', type: 'application/pdf', bytes: await pdfWith(['A long document']) },
      { filename: 'ratecon.pdf', type: 'application/pdf', bytes: await pdfFor(x) },
    ]);
    const received = await receiveFile({ pool, extractor: new FailsOnce() }, 'two.eml', eml);
    expect(received.intakes.map((i) => i.intake.filename)).toEqual(['ratecon.pdf']);
    expect(received.skipped).toEqual([{ filename: 'unreadable.pdf', reason: "The model's answer was cut off." }]);
  });
});
