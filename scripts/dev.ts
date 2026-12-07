import { start } from '../src/main.ts';
import { seedDemoLoads } from './seed.ts';

/**
 * The demo, in one command: a throwaway Postgres (unless DATABASE_URL points at
 * yours), the schema, three sample loads on file, and the page.
 * Everything it creates is gone when you stop it. Run with: npm run dev
 */
const throwaway = process.env.DATABASE_URL
  ? null
  : await (await import('./throwaway-postgres.ts')).startThrowawayPostgres();
const app = await start({ ...process.env, DATABASE_URL: process.env.DATABASE_URL ?? throwaway?.url });
await seedDemoLoads(app.pool);
console.log(`\nratecon-intake is running at ${app.url}\n`);

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    await app.close();
    await throwaway?.stop();
    process.exit(0);
  });
}
