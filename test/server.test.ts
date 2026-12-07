import { readFile } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RecordedExtractor } from '../src/extract/recorded.ts';
import { PUBLIC_DIR, RECORDED_DIR, SAMPLES_DIR } from '../src/main.ts';
import { buildServer } from '../src/server.ts';
import { createTestDb } from './helpers/db.ts';
import { pdfWith } from './helpers/documents.ts';

const SAMPLE = '01-keelhaven-rate-confirmation.pdf';

let app: FastifyInstance;
let drop: () => Promise<void>;
beforeAll(async () => {
  const db = await createTestDb();
  drop = db.drop;
  app = await buildServer({
    pool: db.pool,
    extractor: new RecordedExtractor(RECORDED_DIR),
    samplesDir: SAMPLES_DIR,
    publicDir: PUBLIC_DIR,
  });
});
afterAll(async () => {
  await app.close();
  await drop();
});

const post = (url: string, payload?: object) => app.inject({ method: 'POST', url, payload });

/** One file as a browser's upload form sends it. */
function upload(filename: string, bytes: Uint8Array) {
  const boundary = 'test-upload-boundary';
  const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
  return app.inject({
    method: 'POST',
    url: '/api/intakes',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat([Buffer.from(head), bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]),
  });
}

describe('the HTTP API', () => {
  it('reports health, and lists the samples with what each one shows', async () => {
    expect((await app.inject('/api/health')).json()).toEqual({ ok: true });
    const samples = (await app.inject('/api/samples')).json();
    expect(samples).toHaveLength(9);
    expect(samples[0]).toEqual({ file: SAMPLE, shows: expect.stringContaining('new load') });
  });

  it('serves the page, which may load nothing from anywhere else', async () => {
    const page = await app.inject('/');
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.headers['content-security-policy']).toBe(
      "default-src 'self'; frame-ancestors 'none'; form-action 'self'",
    );
    expect(page.body).not.toMatch(/<script(?![^>]*src=)|style=|https?:/);

    const fields = (await app.inject('/api/fields')).json();
    expect(fields.carrierPayCents).toMatchObject({ label: 'Carrier pay', rule: 'protected', kind: 'money' });
  });

  it('reads a sample, commits it with the hash it was shown, and lists the load', async () => {
    const read = await post('/api/intakes', { sample: SAMPLE });
    expect(read.statusCode).toBe(201);
    const [view] = read.json().intakes;
    expect(view.plan.action).toBe('create');
    expect((await app.inject('/api/loads')).json()).toEqual([]);

    const wrong = await post(`/api/intakes/${view.intake.id}/commit`, { planHash: 'something-else' });
    expect(wrong.statusCode).toBe(409);
    expect(wrong.json().error).toBe('stale_preview');

    const done = await post(`/api/intakes/${view.intake.id}/commit`, { planHash: view.plan.hash });
    expect(done.statusCode).toBe(200);
    expect(done.json().intake.status).toBe('committed');
    expect((await app.inject('/api/loads')).json()).toMatchObject([{ values: { orderRef: 'KH-40652' } }]);

    expect((await app.inject(`/api/intakes/${view.intake.id}`)).json().plan).toBeNull();
    const list = (await app.inject('/api/intakes')).json();
    expect(list[0]).toMatchObject({ id: view.intake.id, status: 'committed' });
    expect(list[0]).not.toHaveProperty('extraction');

    const undone = await post(`/api/intakes/${view.intake.id}/undo`);
    expect(undone.json().intake.status).toBe('undone');
    expect((await post(`/api/intakes/${view.intake.id}/undo`)).statusCode).toBe(409);
  });

  it('takes an upload', async () => {
    const pdf = await readFile(new URL('06-tallpine-customer-price.pdf', SAMPLES_DIR));
    const read = await upload('anything.pdf', pdf);
    expect(read.statusCode).toBe(201);
    const [view] = read.json().intakes;
    expect(view.intake.filename).toBe('anything.pdf');
    expect((await post(`/api/intakes/${view.intake.id}/discard`)).json().intake.status).toBe('discarded');
  });

  it('will not read a file that is not on the sample list', async () => {
    for (const sample of ['../package.json', 'index.json', 'recorded', '..\\src\\main.ts', `./${SAMPLE}`]) {
      const response = await post('/api/intakes', { sample });
      expect(response.statusCode, sample).toBe(404);
    }
  });

  it('answers a bad request with what was wrong, not a crash', async () => {
    expect((await upload('notes.txt', Buffer.from('hello'))).statusCode).toBe(415);
    expect((await post('/api/intakes', {})).statusCode).toBe(400);
    expect((await post('/api/intakes/1/commit', {})).statusCode).toBe(400);
    expect((await app.inject('/api/intakes/abc')).statusCode).toBe(400);
    expect((await app.inject('/api/intakes/99999999999')).statusCode).toBe(400);
    expect((await app.inject('/api/intakes/999999')).statusCode).toBe(404);
    expect((await post('/api/intakes/999999/discard')).statusCode).toBe(404);
  });

  it('refuses a request that another site sends through the browser', async () => {
    const read = await post('/api/intakes', { sample: '03-redrock-dispatch-sheet.pdf' });
    const url = `/api/intakes/${read.json().intakes[0].intake.id}/discard`;
    const send = (headers: Record<string, string>, payload?: string) =>
      app.inject({ method: 'POST', url, headers, payload });

    // What a form on another page can send without asking: a plain-text POST carrying that page's origin.
    expect((await send({ origin: 'https://other.example', 'content-type': 'text/plain' }, 'x')).statusCode).toBe(403);
    expect((await send({ 'sec-fetch-site': 'cross-site' })).statusCode).toBe(403);
    expect((await send({ origin: 'null' })).statusCode).toBe(403);
    // A name someone else points at this machine is not this machine.
    const rebound = await app.inject({ url: '/api/loads', headers: { host: 'other.example:4310' } });
    expect(rebound.statusCode).toBe(403);
    // Plain text is not a body this API reads, wherever it comes from.
    const text = await app.inject({
      method: 'POST',
      url: '/api/intakes',
      headers: { 'content-type': 'text/plain' },
      payload: '{"sample":"03-redrock-dispatch-sheet.pdf"}',
    });
    expect(text.statusCode).toBe(415);
    expect((await app.inject(url.replace('/discard', ''))).json().intake.status).toBe('previewed');

    // The page's own request goes through.
    const own = { host: '127.0.0.1:4310', origin: 'http://127.0.0.1:4310', 'sec-fetch-site': 'same-origin' };
    expect((await send(own)).json().intake.status).toBe('discarded');
  });

  it('says so when offline mode is given a document it has no reading for', async () => {
    const response = await upload('new.pdf', await pdfWith(['A document nobody recorded']));
    expect(response.statusCode).toBe(422);
    expect(response.json().error).toBe('no_recording');
  });
});
