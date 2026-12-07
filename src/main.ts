import { AnthropicExtractor } from './extract/anthropic.ts';
import type { Extractor } from './extract/extractor.ts';
import { RecordedExtractor } from './extract/recorded.ts';
import { buildServer } from './server.ts';
import { connect, migrate, type Pool } from './store/db.ts';

export const SAMPLES_DIR = new URL('../samples/', import.meta.url);
export const RECORDED_DIR = new URL('../samples/recorded/', import.meta.url);
export const PUBLIC_DIR = new URL('../public/', import.meta.url);

type Env = Record<string, string | undefined>;

/**
 * Offline by default: the bundled recordings, no key, no cost.
 * RATECON_EXTRACTOR=live calls the model named in RATECON_MODEL.
 */
export function extractorFromEnv(env: Env = process.env): Extractor {
  if (env.RATECON_EXTRACTOR === 'live') {
    return new AnthropicExtractor({ model: env.RATECON_MODEL ?? 'claude-opus-5-5' });
  }
  return new RecordedExtractor(RECORDED_DIR);
}

export async function start(env: Env = process.env): Promise<{ pool: Pool; url: string; close: () => Promise<void> }> {
  if (!env.DATABASE_URL) {
    throw new Error('DATABASE_URL is not set. For a throwaway database with sample loads, run: npm run dev');
  }
  const pool = connect(env.DATABASE_URL);
  await migrate(pool);
  const app = await buildServer({
    pool,
    extractor: extractorFromEnv(env),
    samplesDir: SAMPLES_DIR,
    publicDir: PUBLIC_DIR,
    logger: true,
  });
  // Local only on purpose: there is no sign-in.
  const url = await app.listen({ host: '127.0.0.1', port: Number(env.PORT ?? 4310) });
  return {
    pool,
    url,
    close: async () => {
      await app.close();
      await pool.end();
    },
  };
}

if (import.meta.main) await start();
