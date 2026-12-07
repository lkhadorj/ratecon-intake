import type { TestProject } from 'vitest/node';
import { connect, migrate } from '../src/store/db.ts';
import { TEMPLATE_DB, withDatabase } from './helpers/template.ts';

/**
 * Once per test run: find a Postgres server (DATABASE_URL in CI, a throwaway one
 * otherwise) and build a template database with the migrations applied. Each
 * test file then clones the template, so files run in parallel without sharing rows.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  // Loaded only when it is needed, so a run against DATABASE_URL never touches the bundled server.
  const throwaway = process.env.DATABASE_URL
    ? null
    : await (await import('../scripts/throwaway-postgres.ts')).startThrowawayPostgres();
  const adminUrl = process.env.DATABASE_URL ?? throwaway?.url ?? '';

  const admin = connect(adminUrl);
  await admin.query(`DROP DATABASE IF EXISTS ${TEMPLATE_DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${TEMPLATE_DB}`);
  await admin.end();
  const template = connect(withDatabase(adminUrl, TEMPLATE_DB));
  await migrate(template);
  await template.end();

  project.provide('adminUrl', adminUrl);
  return async () => {
    await throwaway?.stop();
  };
}

declare module 'vitest' {
  export interface ProvidedContext {
    adminUrl: string;
  }
}
