import type { Pool } from '../src/store/db.ts';
import { makeVin } from './sample-data.ts';

/**
 * Three loads that are already on file when the demo starts, the way a
 * dispatcher books them by phone before any paperwork arrives: an order number,
 * a route and an agreed rate, with most details still blank.
 *
 * The sample documents are written against them:
 *   03 fills the blanks on RR-58213,
 *   04 states a different rate for KH-40718 (and the rate is not changed),
 *   05 is a second leg of FH-7730.
 */
export async function seedDemoLoads(pool: Pool): Promise<void> {
  const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM loads');
  if ((rows[0]?.n ?? 0) > 0) return;

  await pool.query(
    `INSERT INTO loads (order_ref, broker_name, origin, destination, carrier_pay_cents)
     VALUES ('RR-58213', 'Redrock Auto Dispatch', 'Dallas, TX', 'Kansas City, MO', 135000)`,
  );
  const keelhaven = await pool.query<{ id: number }>(
    `INSERT INTO loads (order_ref, broker_name, origin, destination, carrier_pay_cents, pickup_date)
     VALUES ('KH-40718', 'Keelhaven Auto Logistics', 'Houston, TX', 'Chicago, IL', 180000, '2026-12-08')
     RETURNING id`,
  );
  await pool.query('INSERT INTO load_vehicles (load_id, description, vin) VALUES ($1, $2, $3)', [
    keelhaven.rows[0]?.id,
    '2023 Kia Telluride',
    makeVin('5XYP5DHCXPG34567'),
  ]);
  await pool.query(
    `INSERT INTO loads (order_ref, broker_name, origin, destination, carrier_pay_cents, pickup_date, delivery_date)
     VALUES ('FH-7730', 'Fernhollow Carhaul Brokers', 'Houston, TX', 'Memphis, TN', 90000, '2026-12-09', '2026-12-10')`,
  );
}
