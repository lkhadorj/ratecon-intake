import { FIELD_NAMES, FIELDS, FILLABLE_FIELDS, type FieldName, type FieldValue, type FieldValues } from '../fields.ts';
import type { LoadOnFile } from '../plan.ts';
import type { Reading, Vehicle } from '../reading.ts';
import type { Queryable } from './db.ts';

// Every column name in this file comes from the FIELDS list in the source code.
// Nothing a document or a request says is ever used as a column name.

type Row = Record<string, FieldValue>;
export type Fills = Partial<Record<FieldName, FieldValue>>;

const SELECT_LOAD = `
  SELECT l.*, (SELECT count(*)::int FROM load_vehicles v WHERE v.load_id = l.id) AS vehicle_count
  FROM loads l`;

function toLoad(row: Row): LoadOnFile {
  const values = Object.fromEntries(FIELD_NAMES.map((f) => [f, row[FIELDS[f].column] ?? null])) as FieldValues;
  return {
    id: Number(row.id),
    leg: Number(row.leg),
    version: Number(row.version),
    status: String(row.status),
    vehicleCount: Number(row.vehicle_count),
    values,
  };
}

/**
 * Read loads, optionally holding their rows until the transaction ends.
 *
 * Lock first, then read, as two statements. The vehicle count is a subquery, and
 * inside one locking statement it would come from a snapshot taken before the
 * lock was granted: it would miss the vehicles that the transaction we just
 * waited for added. A second statement sees them. (Adding a vehicle takes a key
 * lock on its load, so it waits for this lock too.)
 */
async function selectLoads(q: Queryable, where: string, params: unknown[], lock: boolean): Promise<LoadOnFile[]> {
  if (lock) await q.query(`SELECT 1 FROM loads l WHERE ${where} ORDER BY l.leg FOR UPDATE`, params);
  const { rows } = await q.query<Row>(`${SELECT_LOAD} WHERE ${where} ORDER BY l.leg`, params);
  return rows.map(toLoad);
}

/** Every load on file with this order number, first leg first. Case, spaces and punctuation do not matter. */
export function loadsForOrder(q: Queryable, orderRef: string, opts = { lock: false }): Promise<LoadOnFile[]> {
  return selectLoads(q, 'l.order_key = order_number_key($1)', [orderRef], opts.lock);
}

/**
 * Order numbers on file that this one is the start or the end of, or the other
 * way round: "40652" and "KH-40652". A number read short would otherwise pass
 * for an order that is not on file. Under four characters there is too little
 * to compare.
 */
export async function similarOrders(q: Queryable, orderRef: string): Promise<string[]> {
  const { rows } = await q.query<{ order_ref: string }>(
    `SELECT DISTINCT ON (l.order_key) l.order_ref
       FROM loads l, (SELECT order_number_key($1) AS key) k
      WHERE l.order_key <> k.key
        AND least(length(l.order_key), length(k.key)) >= 4
        AND (starts_with(l.order_key, k.key) OR right(l.order_key, length(k.key)) = k.key
          OR starts_with(k.key, l.order_key) OR right(k.key, length(l.order_key)) = l.order_key)
      ORDER BY l.order_key, l.leg
      LIMIT 3`,
    [orderRef],
  );
  return rows.map((r) => r.order_ref);
}

export async function getLoad(q: Queryable, id: number, opts = { lock: false }): Promise<LoadOnFile | null> {
  const [load] = await selectLoads(q, 'l.id = $1', [id], opts.lock);
  return load ?? null;
}

export async function insertLoad(q: Queryable, reading: Reading, leg: number): Promise<number> {
  const columns = ['leg', ...FIELD_NAMES.map((f) => FIELDS[f].column)];
  const values = [leg, ...FIELD_NAMES.map((f) => reading[f])];
  const { rows } = await q.query<{ id: number }>(
    `INSERT INTO loads (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
    values,
  );
  return (rows[0] as { id: number }).id;
}

/** Update fillable columns only, each through `set(column, parameter)`. Any other field in `values` is ignored. */
async function updateFillable(
  q: Queryable,
  id: number,
  values: Fills,
  set: (column: string, parameter: string) => string,
): Promise<void> {
  const fields = FILLABLE_FIELDS.filter((f) => values[f] !== undefined && values[f] !== null);
  if (fields.length === 0) return;
  const sets = fields.map((f, i) => `${FIELDS[f].column} = ${set(FIELDS[f].column, `$${i + 2}`)}`);
  await q.query(`UPDATE loads SET ${sets.join(', ')} WHERE id = $1`, [id, ...fields.map((f) => values[f])]);
}

/**
 * Fill blanks on a load that already exists. Only fillable columns can appear in
 * the statement, and COALESCE keeps any value that is already there, so even a
 * stale plan could not replace one.
 */
export const fillLoad = (q: Queryable, id: number, fills: Fills): Promise<void> =>
  updateFillable(q, id, fills, (column, value) => `COALESCE(${column}, ${value})`);

/** Undo of a fill: blank each field again, but only where it still holds what the document wrote. */
export const unfillLoad = (q: Queryable, id: number, fills: Fills): Promise<void> =>
  updateFillable(q, id, fills, (column, value) => `NULLIF(${column}, ${value})`);

export async function addVehicles(q: Queryable, loadId: number, vehicles: Vehicle[]): Promise<number[]> {
  const ids: number[] = [];
  for (const v of vehicles) {
    const { rows } = await q.query<{ id: number }>(
      'INSERT INTO load_vehicles (load_id, description, vin) VALUES ($1, $2, $3) RETURNING id',
      [loadId, v.description, v.vin],
    );
    ids.push((rows[0] as { id: number }).id);
  }
  return ids;
}

export interface VehicleOnFile extends Vehicle {
  id: number;
}

export async function vehiclesOnFile(q: Queryable, loadId: number): Promise<VehicleOnFile[]> {
  const { rows } = await q.query<VehicleOnFile>(
    'SELECT id, description, vin FROM load_vehicles WHERE load_id = $1 ORDER BY id',
    [loadId],
  );
  return rows;
}

export async function removeVehicles(q: Queryable, ids: number[]): Promise<void> {
  if (ids.length > 0) await q.query('DELETE FROM load_vehicles WHERE id = ANY($1::int[])', [ids]);
}

export async function deleteLoad(q: Queryable, id: number): Promise<void> {
  await q.query('DELETE FROM loads WHERE id = $1', [id]);
}

export interface LoadListItem extends LoadOnFile {
  vehicles: Vehicle[];
}

export async function listLoads(q: Queryable): Promise<LoadListItem[]> {
  const { rows } = await q.query<Row>(`${SELECT_LOAD} ORDER BY l.id`);
  const vehicles = await q.query<{ load_id: number; description: string; vin: string | null }>(
    'SELECT load_id, description, vin FROM load_vehicles ORDER BY id',
  );
  const byLoad = Map.groupBy(vehicles.rows, (v) => v.load_id);
  return rows.map((row) => ({
    ...toLoad(row),
    vehicles: (byLoad.get(Number(row.id)) ?? []).map((v) => ({ description: v.description, vin: v.vin })),
  }));
}
