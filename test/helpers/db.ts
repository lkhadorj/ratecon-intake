import { randomBytes } from 'node:crypto';
import { inject } from 'vitest';
import { connect, type Pool } from '../../src/store/db.ts';
import { TEMPLATE_DB, withDatabase } from './template.ts';

/** A fresh database with the schema applied, for one test file. Call `drop` when done. */
export async function createTestDb(): Promise<{ pool: Pool; drop: () => Promise<void> }> {
  const adminUrl = inject('adminUrl');
  const name = `ratecon_test_${randomBytes(6).toString('hex')}`;
  const admin = connect(adminUrl);
  await admin.query(`CREATE DATABASE ${name} TEMPLATE ${TEMPLATE_DB}`);
  const pool = connect(withDatabase(adminUrl, name));
  return {
    pool,
    drop: async () => {
      await pool.end();
      await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await admin.end();
    },
  };
}
