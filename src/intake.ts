import { groundingFindings } from './checks/grounding.ts';
import { readEmail } from './email.ts';
import { ExtractionError, type Extractor } from './extract/extractor.ts';
import { FIELD_NAMES } from './fields.ts';
import { isPdf, pdfText, sha256 } from './pdf.ts';
import { type Plan, planIntake } from './plan.ts';
import { type Finding, type Reading, toReading } from './reading.ts';
import { PG, type Pool, pgCode, type Queryable, transaction } from './store/db.ts';
import {
  type Applied,
  decideIntake,
  findIntakeBySha,
  getIntake,
  type IntakeRow,
  type IntakeSummary,
  insertIntake,
  otherCommitted,
  reopenIntake,
} from './store/intakes.ts';
import {
  addVehicles,
  deleteLoad,
  type Fills,
  fillLoad,
  getLoad,
  insertLoad,
  loadsForOrder,
  removeVehicles,
  similarOrders,
  unfillLoad,
  vehiclesOnFile,
} from './store/loads.ts';

/**
 * The life of one document:
 *
 *   read    -> the model reads it, the checks run, the result is stored as a preview.
 *              No load is touched.
 *   commit  -> a person confirms the preview they saw. The plan is worked out again
 *              with the rows locked; if it changed, nothing is written.
 *   discard -> the preview is set aside.
 *   undo    -> a commit is reversed, as far as it still can be.
 */

export type IntakeFailure =
  | 'not_found'
  | 'not_a_pdf'
  /** The load list changed since the preview was shown. */
  | 'stale_preview'
  /** The document is not waiting for a decision (already committed, discarded or undone). */
  | 'not_previewed'
  | 'blocked'
  | 'warnings_not_acknowledged'
  | 'cannot_undo';

export class IntakeError extends Error {
  readonly failure: IntakeFailure;
  constructor(failure: IntakeFailure, message: string) {
    super(message);
    this.name = 'IntakeError';
    this.failure = failure;
  }
}

export interface Deps {
  pool: Pool;
  extractor: Extractor;
}

export interface IncomingFile {
  filename: string;
  bytes: Uint8Array;
  source: 'upload' | 'email';
  emailFrom?: string | null;
  emailSubject?: string | null;
}

export interface IntakeView {
  intake: IntakeSummary;
  reading: Reading;
  /** What committing would do. Present only while the document waits for a decision. */
  plan: Plan | null;
  /** True when this exact file had been read before and the stored reading was reused. */
  repeat: boolean;
}

/** The role every commit runs as. See migrations/002_intake_role.sql. */
const INTAKE_ROLE = 'ratecon_intake';

/**
 * The plan for a reading, from what is on file right now. With `lock`, the
 * order's loads are held until the transaction ends.
 */
async function planFor(q: Queryable, reading: Reading, findings: Finding[], lock = false): Promise<Plan> {
  if (!reading.orderRef) return planIntake(reading, findings, []);
  const sameOrder = await loadsForOrder(q, reading.orderRef, { lock });
  const similar = sameOrder.length === 0 ? await similarOrders(q, reading.orderRef) : [];
  return planIntake(reading, findings, sameOrder, similar);
}

async function view(q: Queryable, row: IntakeRow, repeat = false): Promise<IntakeView> {
  const { extraction, findings, ...intake } = row;
  const { reading } = toReading(extraction);
  const plan = row.status === 'previewed' ? await planFor(q, reading, findings) : null;
  return { intake, reading, plan, repeat };
}

/** Files being read right now, per database. A file that arrives twice at once joins the read in progress. */
const reads = new WeakMap<Pool, Map<string, Promise<{ row: IntakeRow; fresh: boolean }>>>();

/** Read one PDF and store the preview. Writes nothing to loads. */
export async function readDocument(deps: Deps, file: IncomingFile): Promise<IntakeView> {
  if (!isPdf(file.bytes)) throw new IntakeError('not_a_pdf', `${file.filename} is not a PDF.`);
  const { pool } = deps;
  const digest = sha256(file.bytes);

  const inProgress = reads.get(pool) ?? new Map<string, Promise<{ row: IntakeRow; fresh: boolean }>>();
  reads.set(pool, inProgress);
  const joined = inProgress.get(digest);
  const read = joined ?? findOrRead(deps, file, digest);
  if (!joined) {
    inProgress.set(digest, read);
    read.finally(() => inProgress.delete(digest)).catch(() => {});
  }
  const { row, fresh } = await read;
  if (fresh && !joined) return view(pool, row);

  // The same file again is recognised, not read twice: no second model call, no second answer.
  if (row.status !== 'discarded' && row.status !== 'undone') return view(pool, row, true);
  // It was set aside before: reading it again puts it back in front of a person.
  const reopened = (await reopenIntake(pool, row.id)) ?? (await getIntake(pool, row.id));
  return view(pool, reopened ?? row, true);
}

async function findOrRead(
  { pool, extractor }: Deps,
  file: IncomingFile,
  digest: string,
): Promise<{ row: IntakeRow; fresh: boolean }> {
  const seen = await findIntakeBySha(pool, digest);
  if (seen) return { row: seen, fresh: false };

  const [{ extraction, model }, text] = await Promise.all([extractor.extract(file.bytes), pdfText(file.bytes)]);
  const { reading, findings } = toReading(extraction);
  const row = await insertIntake(pool, {
    sha256: digest,
    filename: file.filename,
    source: file.source,
    emailFrom: file.emailFrom ?? null,
    emailSubject: file.emailSubject ?? null,
    model,
    extraction,
    findings: [...findings, ...groundingFindings(reading, text)],
  });
  if (row) return { row, fresh: true };

  // Another process stored the same new file first. Its reading is the one that counts.
  const winner = await findIntakeBySha(pool, digest);
  if (!winner) throw new Error('intake vanished between insert and read');
  return { row: winner, fresh: false };
}

export interface Received {
  intakes: IntakeView[];
  /** Anything that arrived and was not read, with the reason. */
  skipped: { filename: string; reason: string }[];
}

/** The front door: one PDF, or an email (.eml) carrying PDFs. */
export async function receiveFile(deps: Deps, filename: string, bytes: Uint8Array): Promise<Received> {
  if (isPdf(bytes)) {
    return { intakes: [await readDocument(deps, { filename, bytes, source: 'upload' })], skipped: [] };
  }
  if (!filename.toLowerCase().endsWith('.eml')) {
    throw new IntakeError('not_a_pdf', `${filename} is neither a PDF nor an email (.eml).`);
  }
  const mail = await readEmail(bytes);
  const received: Received = { intakes: [], skipped: mail.skipped };
  for (const pdf of mail.pdfs) {
    try {
      const file = { ...pdf, source: 'email' as const, emailFrom: mail.from, emailSubject: mail.subject };
      received.intakes.push(await readDocument(deps, file));
    } catch (error) {
      // One attachment the model could not read does not sink the others.
      if (!(error instanceof ExtractionError)) throw error;
      received.skipped.push({ filename: pdf.filename, reason: error.message });
    }
  }
  return received;
}

export async function viewIntake(pool: Pool, id: number): Promise<IntakeView> {
  const row = await getIntake(pool, id);
  if (!row) throw new IntakeError('not_found', `No document with id ${id}.`);
  return view(pool, row);
}

/** The document, locked until the transaction ends, so two decisions about it cannot run at once. */
async function lockIntake(tx: Queryable, id: number): Promise<IntakeRow> {
  const row = await getIntake(tx, id, { lock: true });
  if (!row) throw new IntakeError('not_found', `No document with id ${id}.`);
  return row;
}

async function lockPreviewed(tx: Queryable, id: number): Promise<IntakeRow> {
  const row = await lockIntake(tx, id);
  if (row.status !== 'previewed') {
    throw new IntakeError('not_previewed', `This document is already ${row.status}.`);
  }
  return row;
}

const STALE = 'The loads on file changed since this preview. Review it again.';

export interface CommitOptions {
  /** The hash of the plan the person was shown. */
  planHash: string;
  /** The person has read the warnings. Required when the plan has any. */
  acknowledgeWarnings?: boolean;
}

export async function commitIntake(pool: Pool, id: number, opts: CommitOptions): Promise<IntakeView> {
  try {
    await transaction(pool, async (tx) => {
      // From here to COMMIT the database itself will refuse a write to a protected column.
      await tx.query(`SET LOCAL ROLE ${INTAKE_ROLE}`);

      const row = await lockPreviewed(tx, id);
      const { reading } = toReading(row.extraction);
      const plan = await planFor(tx, reading, row.findings, true);

      if (plan.hash !== opts.planHash) throw new IntakeError('stale_preview', STALE);
      if (plan.action === 'blocked') {
        throw new IntakeError('blocked', 'This document has a problem that stops it from being committed.');
      }
      if (plan.findings.length > 0 && !opts.acknowledgeWarnings) {
        throw new IntakeError('warnings_not_acknowledged', 'Confirm that you have checked the warnings.');
      }

      await decideIntake(tx, id, 'committed', await apply(tx, reading, plan));
    });
  } catch (error) {
    // Two documents created the same new load at the same moment. The database let one in.
    if (pgCode(error) === PG.uniqueViolation) throw new IntakeError('stale_preview', STALE);
    throw error;
  }
  return viewIntake(pool, id);
}

/** Write exactly what the plan says, and return a record of it for undo. */
async function apply(tx: Queryable, reading: Reading, plan: Plan): Promise<Applied> {
  if (!plan.load) {
    const loadId = await insertLoad(tx, reading, plan.leg);
    return { kind: 'create', loadId, vehicleIds: await addVehicles(tx, loadId, reading.vehicles) };
  }
  const loadId = plan.load.id;
  if (plan.action === 'none') return { kind: 'none', loadId };

  const filled: Fills = {};
  for (const f of plan.fields) if (f.action === 'fill') filled[f.field] = f.document;
  await fillLoad(tx, loadId, filled);
  const added = plan.vehicles.action === 'add' ? await addVehicles(tx, loadId, reading.vehicles) : [];
  return { kind: 'fill', loadId, filled, vehicleIds: added };
}

export async function discardIntake(pool: Pool, id: number): Promise<IntakeView> {
  await transaction(pool, async (tx) => {
    await lockPreviewed(tx, id);
    await decideIntake(tx, id, 'discarded');
  });
  return viewIntake(pool, id);
}

/**
 * Reverse a commit: take back what this document wrote, and only that, while
 * the load is still booked.
 *
 * A fill is blanked again where the field still holds what the document wrote,
 * unless another committed document filled the same field since. A vehicle the
 * document added is removed only if it is still as the document wrote it. A
 * load the document created is removed only while it is still exactly what the
 * document wrote: no other document committed to it, no value changed, no
 * vehicle added, removed or edited. Otherwise the load stays and the undo is
 * refused.
 *
 * Undo is a person's action, not a document's, and it has to delete: it runs as
 * the application's own role, not as the restricted commit role. These checks
 * are its only guard.
 */
export async function undoIntake(pool: Pool, id: number): Promise<IntakeView> {
  await transaction(pool, async (tx) => {
    const row = await lockIntake(tx, id);
    const applied = row.status === 'committed' ? row.applied : null;
    if (!applied) throw new IntakeError('cannot_undo', 'Only a committed document can be undone.');
    const refuse = (why: string) => new IntakeError('cannot_undo', why);

    const load = await getLoad(tx, applied.loadId, { lock: true });
    if (load && applied.kind !== 'none') {
      if (load.status !== 'booked') throw refuse(`The load is already ${load.status}, so it stays as it is.`);
      const { reading } = toReading(row.extraction);
      const others = await otherCommitted(tx, load.id, id);
      const vehicles = await vehiclesOnFile(tx, load.id);
      // The commit added the document's vehicles in order, so the two lists line up.
      const untouched = applied.vehicleIds.filter((vehicleId, i) => {
        const now = vehicles.find((v) => v.id === vehicleId);
        const written = reading.vehicles[i];
        return now && written && now.description === written.description && now.vin === written.vin;
      });

      if (applied.kind === 'fill') {
        const theirs = new Set(others.flatMap((other) => (other.kind === 'fill' ? Object.keys(other.filled) : [])));
        const mine = Object.fromEntries(Object.entries(applied.filled).filter(([field]) => !theirs.has(field)));
        await unfillLoad(tx, load.id, mine);
        await removeVehicles(tx, untouched);
      } else {
        if (others.length > 0) throw refuse('Another document is committed to this load. Undo that one first.');
        const asWritten =
          FIELD_NAMES.every((f) => load.values[f] === reading[f]) &&
          untouched.length === applied.vehicleIds.length &&
          vehicles.length === untouched.length;
        if (!asWritten) throw refuse('The load was changed after this document created it, so it stays.');
        await deleteLoad(tx, load.id);
      }
    }
    await decideIntake(tx, id, 'undone');
  });
  return viewIntake(pool, id);
}
