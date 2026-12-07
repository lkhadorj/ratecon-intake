import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import net from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';

/**
 * A real Postgres server that lives for one run: started from the binaries in
 * node_modules, on a free local port, in a scratch folder that is removed when
 * it stops. It lets `npm run dev` and `npm test` work with nothing installed.
 * Set DATABASE_URL to use your own server instead.
 */

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const PREFIX = '.pgdata-';

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0); // signal 0 only asks whether the process exists
    return true;
  } catch {
    return false;
  }
}

/**
 * A run that was killed, not stopped, leaves its scratch folder behind. Remove
 * the ones whose server is gone. A folder with no server yet is left alone
 * unless it is old, because another run may be starting in it right now.
 */
async function removeLeftovers(): Promise<void> {
  for (const name of await readdir(ROOT)) {
    if (!name.startsWith(PREFIX)) continue;
    const dir = join(ROOT, name);
    const pidFile = await readFile(join(dir, 'postmaster.pid'), 'utf8').catch(() => null);
    const stale = pidFile
      ? !isRunning(Number(pidFile.split('\n')[0]))
      : Date.now() - (await stat(dir)).mtimeMs > 10 * 60 * 1000;
    if (stale) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function startThrowawayPostgres(): Promise<{ url: string; stop: () => Promise<void> }> {
  await removeLeftovers();
  const dir = await mkdtemp(join(ROOT, PREFIX));
  const port = await freePort();
  const server = new EmbeddedPostgres({
    databaseDir: dir,
    port,
    user: 'postgres',
    password: 'postgres',
    persistent: false,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    onLog: () => {},
    onError: () => {},
  });
  await server.initialise();
  await server.start();
  return {
    url: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
    stop: async () => {
      await server.stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
