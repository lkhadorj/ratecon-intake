import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FILLABLE_COLUMNS, fold } from '../src/fields.ts';
import { migrate, PG, type Pool, pgCode, transaction } from '../src/store/db.ts';
import { loadsForOrder, similarOrders } from '../src/store/loads.ts';
import { createTestDb } from './helpers/db.ts';
import { nextOrder } from './helpers/documents.ts';

let pool: Pool;
let drop: () => Promise<void>;
beforeAll(async () => {
  ({ pool, drop } = await createTestDb());
});
afterAll(() => drop());

async function bookLoad(): Promise<number> {
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO loads (order_ref, broker_name, origin, destination, carrier_pay_cents)
     VALUES ($1, 'Test Broker Co', 'Houston, TX', 'Dallas, TX', 60000) RETURNING id`,
    [nextOrder()],
  );
  return rows[0]?.id ?? 0;
}

/** Run one statement the way a commit does: inside a transaction, as the intake role. */
const asIntakeRole = (sql: string, params: unknown[] = []) =>
  transaction(pool, async (tx) => {
    await tx.query('SET LOCAL ROLE ratecon_intake');
    return tx.query(sql, params);
  });

describe('migrations', () => {
  it('have nothing left to do on a database that is up to date', async () => {
    expect(await migrate(pool)).toEqual([]);
  });
});

describe('the intake role', () => {
  it('may update exactly the columns the field list calls fillable', async () => {
    const { rows } = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.column_privileges
       WHERE grantee = 'ratecon_intake' AND table_name = 'loads' AND privilege_type = 'UPDATE'`,
    );
    expect(rows.map((r) => r.column_name).sort()).toEqual([...FILLABLE_COLUMNS].sort());
  });

  it('is refused by the database when it tries to change pay', async () => {
    const id = await bookLoad();
    const error = await asIntakeRole('UPDATE loads SET carrier_pay_cents = 1 WHERE id = $1', [id]).catch((e) => e);
    expect(pgCode(error)).toBe(PG.insufficientPrivilege);
    const { rows } = await pool.query('SELECT carrier_pay_cents FROM loads WHERE id = $1', [id]);
    expect(rows[0]?.carrier_pay_cents).toBe(60000);
  });

  it('is refused when it tries to change status, identity, or to delete', async () => {
    const id = await bookLoad();
    for (const sql of [
      "UPDATE loads SET status = 'paid' WHERE id = $1",
      "UPDATE loads SET order_ref = 'X' WHERE id = $1",
      "UPDATE loads SET broker_name = 'X' WHERE id = $1",
      'UPDATE loads SET version = 99 WHERE id = $1',
      'DELETE FROM loads WHERE id = $1',
      'DELETE FROM load_vehicles WHERE load_id = $1',
      'DELETE FROM intakes WHERE load_id = $1',
    ]) {
      const error = await asIntakeRole(sql, [id]).catch((e) => e);
      expect(pgCode(error), sql).toBe(PG.insufficientPrivilege);
    }
  });

  it('may create a load and fill a detail', async () => {
    const id = await bookLoad();
    await asIntakeRole("UPDATE loads SET pickup_name = 'Origin Yard' WHERE id = $1", [id]);
    await asIntakeRole(
      `INSERT INTO loads (order_ref, broker_name, origin, destination, carrier_pay_cents)
       VALUES ($1, 'Test Broker Co', 'Houston, TX', 'Dallas, TX', 60000)`,
      [nextOrder()],
    );
    const { rows } = await pool.query('SELECT pickup_name FROM loads WHERE id = $1', [id]);
    expect(rows[0]?.pickup_name).toBe('Origin Yard');
  });

  it('is left behind when the transaction ends', async () => {
    await asIntakeRole('SELECT 1');
    const { rows } = await pool.query<{ same: boolean }>('SELECT current_user = session_user AS same');
    expect(rows.every((r) => r.same)).toBe(true);
  });
});

describe('the loads table', () => {
  it('counts every change in its version', async () => {
    const id = await bookLoad();
    await pool.query("UPDATE loads SET pickup_name = 'A' WHERE id = $1", [id]);
    await pool.query("UPDATE loads SET pickup_name = 'B' WHERE id = $1", [id]);
    const { rows } = await pool.query('SELECT version FROM loads WHERE id = $1', [id]);
    expect(rows[0]?.version).toBe(3);
  });

  it('gives a date back as the day it was given', async () => {
    const id = await bookLoad();
    await pool.query("UPDATE loads SET pickup_date = '2026-12-31' WHERE id = $1", [id]);
    const { rows } = await pool.query('SELECT pickup_date FROM loads WHERE id = $1', [id]);
    expect(rows[0]?.pickup_date).toBe('2026-12-31');
  });

  it('refuses a load with no pay, and a second load with the same order number and leg', async () => {
    const order = nextOrder();
    const insert = (pay: number) =>
      pool.query(
        `INSERT INTO loads (order_ref, broker_name, origin, destination, carrier_pay_cents)
         VALUES ($1, 'Test Broker Co', 'Houston, TX', 'Dallas, TX', $2)`,
        [order, pay],
      );
    expect(pgCode(await insert(0).catch((e) => e))).toBe('23514');
    await insert(60000);
    expect(pgCode(await insert(60000).catch((e) => e))).toBe(PG.uniqueViolation);
  });

  it('treats an order number typed another way as the same order', async () => {
    const order = nextOrder(); // "T-0001-1234"
    const insert = (orderRef: string) =>
      pool.query(
        `INSERT INTO loads (order_ref, broker_name, origin, destination, carrier_pay_cents)
         VALUES ($1, 'Test Broker Co', 'Houston, TX', 'Dallas, TX', 60000)`,
        [orderRef],
      );
    await insert(order);
    for (const typed of [order.toLowerCase(), order.replaceAll('-', ' '), `#${order.replaceAll('-', '')}`]) {
      expect(pgCode(await insert(typed).catch((e) => e)), typed).toBe(PG.uniqueViolation);
      expect(await loadsForOrder(pool, typed), typed).toHaveLength(1);
    }
    // An order number with no letter or digit in it is not an order number.
    expect(pgCode(await insert(' -- ').catch((e) => e))).toBe('23514');
  });

  it('finds order numbers on file that a number is part of, as the intake role', async () => {
    await pool.query(
      `INSERT INTO loads (order_ref, leg, broker_name, origin, destination, carrier_pay_cents)
       VALUES ('ZQ-70652', 1, 'Test Broker Co', 'Houston, TX', 'Dallas, TX', 60000),
              ('zq 70652', 2, 'Test Broker Co', 'Dallas, TX', 'Tulsa, OK', 60000)`,
    );
    const similar = (orderRef: string) =>
      transaction(pool, async (tx) => {
        await tx.query('SET LOCAL ROLE ratecon_intake');
        return similarOrders(tx, orderRef);
      });
    // A prefix or a suffix dropped, or one added: one answer per order, whatever its legs.
    for (const read of ['70652', 'ZQ-7065', 'ZQ-70652-B', 'x zq70652']) {
      expect(await similar(read), read).toEqual(['ZQ-70652']);
    }
    // The order itself, the middle of it, and anything too short to compare.
    for (const read of ['zq-70652', '7065', '652', 'ZQ', '']) expect(await similar(read), read).toEqual([]);
  });

  it('folds an order number the same way the application does', async () => {
    for (const ref of ['KH-40652', 'kh 40652', ' Ld/2400.b ', 'É-1', '']) {
      const { rows } = await pool.query<{ key: string }>('SELECT order_number_key($1) AS key', [ref]);
      expect(rows[0]?.key, ref).toBe(fold(ref));
    }
  });
});
