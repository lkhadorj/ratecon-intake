import type { Finding } from '../reading.ts';
import { Extraction } from '../schema.ts';
import type { Queryable } from './db.ts';
import type { Fills } from './loads.ts';

export type IntakeStatus = 'previewed' | 'committed' | 'discarded' | 'undone';

/** What a commit wrote. Stored on the intake so it can be shown later and reversed by undo. */
export type Applied =
  | { kind: 'create'; loadId: number; vehicleIds: number[] }
  | { kind: 'fill'; loadId: number; filled: Fills; vehicleIds: number[] }
  | { kind: 'none'; loadId: number };

/** One document, without the model's answer: what a list needs. */
export interface IntakeSummary {
  id: number;
  sha256: string;
  filename: string;
  source: 'upload' | 'email';
  emailFrom: string | null;
  emailSubject: string | null;
  model: string;
  status: IntakeStatus;
  loadId: number | null;
  applied: Applied | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface IntakeRow extends IntakeSummary {
  extraction: Extraction;
  findings: Finding[];
}

const SUMMARY_COLUMNS =
  'id, sha256, filename, source, email_from, email_subject, model, status, load_id, applied, created_at, decided_at';

// biome-ignore lint/suspicious/noExplicitAny: a database row, shaped by the SELECT that produced it
function toSummary(r: any): IntakeSummary {
  return {
    id: r.id,
    sha256: r.sha256,
    filename: r.filename,
    source: r.source,
    emailFrom: r.email_from,
    emailSubject: r.email_subject,
    model: r.model,
    status: r.status,
    loadId: r.load_id,
    applied: r.applied,
    createdAt: r.created_at.toISOString(),
    decidedAt: r.decided_at?.toISOString() ?? null,
  };
}

// biome-ignore lint/suspicious/noExplicitAny: a database row, shaped by the SELECT that produced it
function toIntake(r: any): IntakeRow {
  return { ...toSummary(r), extraction: Extraction.parse(r.extraction), findings: r.findings };
}

export type NewIntake = Pick<
  IntakeRow,
  'sha256' | 'filename' | 'source' | 'emailFrom' | 'emailSubject' | 'model' | 'extraction' | 'findings'
>;

/** Returns null when another request stored the same file first. */
export async function insertIntake(q: Queryable, n: NewIntake): Promise<IntakeRow | null> {
  const { rows } = await q.query(
    `INSERT INTO intakes (sha256, filename, source, email_from, email_subject, model, extraction, findings)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (sha256) DO NOTHING
     RETURNING *`,
    [
      n.sha256,
      n.filename,
      n.source,
      n.emailFrom,
      n.emailSubject,
      n.model,
      JSON.stringify(n.extraction),
      JSON.stringify(n.findings),
    ],
  );
  return rows[0] ? toIntake(rows[0]) : null;
}

export async function getIntake(q: Queryable, id: number, opts = { lock: false }): Promise<IntakeRow | null> {
  const { rows } = await q.query(`SELECT * FROM intakes WHERE id = $1${opts.lock ? ' FOR UPDATE' : ''}`, [id]);
  return rows[0] ? toIntake(rows[0]) : null;
}

export async function findIntakeBySha(q: Queryable, sha256: string): Promise<IntakeRow | null> {
  const { rows } = await q.query('SELECT * FROM intakes WHERE sha256 = $1', [sha256]);
  return rows[0] ? toIntake(rows[0]) : null;
}

/** Every document, newest first, without the stored answers. */
export async function listIntakes(q: Queryable): Promise<IntakeSummary[]> {
  const { rows } = await q.query(`SELECT ${SUMMARY_COLUMNS} FROM intakes ORDER BY id DESC`);
  return rows.map(toSummary);
}

/** Record a decision. A commit also records the load and what was written to it. */
export async function decideIntake(q: Queryable, id: number, status: IntakeStatus, applied?: Applied): Promise<void> {
  if (applied) {
    await q.query('UPDATE intakes SET status = $2, load_id = $3, applied = $4, decided_at = now() WHERE id = $1', [
      id,
      status,
      applied.loadId,
      JSON.stringify(applied),
    ]);
  } else {
    await q.query('UPDATE intakes SET status = $2, decided_at = now() WHERE id = $1', [id, status]);
  }
}

/**
 * A discarded or undone document read again goes back to a fresh preview, with
 * the stored reading reused. Null when it was not set aside (someone else already
 * reopened it, or it is committed).
 */
export async function reopenIntake(q: Queryable, id: number): Promise<IntakeRow | null> {
  const { rows } = await q.query(
    `UPDATE intakes SET status = 'previewed', load_id = NULL, applied = NULL, decided_at = NULL
     WHERE id = $1 AND status IN ('discarded', 'undone')
     RETURNING *`,
    [id],
  );
  return rows[0] ? toIntake(rows[0]) : null;
}

/** What every other committed document wrote to this load. */
export async function otherCommitted(q: Queryable, loadId: number, exceptId: number): Promise<Applied[]> {
  const { rows } = await q.query<{ applied: Applied }>(
    "SELECT applied FROM intakes WHERE load_id = $1 AND id <> $2 AND status = 'committed' AND applied IS NOT NULL",
    [loadId, exceptId],
  );
  return rows.map((r) => r.applied);
}
