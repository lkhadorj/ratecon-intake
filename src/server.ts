import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ExtractionError } from './extract/extractor.ts';
import { FIELDS } from './fields.ts';
import {
  commitIntake,
  type Deps,
  discardIntake,
  IntakeError,
  type IntakeFailure,
  receiveFile,
  undoIntake,
  viewIntake,
} from './intake.ts';
import { listIntakes } from './store/intakes.ts';
import { listLoads } from './store/loads.ts';

export interface ServerOptions extends Deps {
  /** Bundled sample documents the page can read with one click. */
  samplesDir: URL;
  publicDir: URL;
  logger?: boolean;
}

const HTTP_STATUS: Record<IntakeFailure, number> = {
  not_found: 404,
  not_a_pdf: 415,
  stale_preview: 409,
  not_previewed: 409,
  cannot_undo: 409,
  blocked: 422,
  warnings_not_acknowledged: 422,
};

/** An id that fits the database's integer type, so a number too large is a 400 and never reaches a query. */
const Id = z.object({ id: z.coerce.number().int().positive().max(2_147_483_647) });
const CommitBody = z.object({ planHash: z.string().min(1), acknowledgeWarnings: z.boolean().optional() });
const SampleBody = z.object({ sample: z.string().min(1) });
const SampleIndex = z.array(z.object({ file: z.string(), shows: z.string() }));

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const hostname = (host: string): string => host.replace(/:\d+$/, '').toLowerCase();

/**
 * There is no sign-in, so the server answers only its own page.
 *
 * It listens on this machine alone, but a browser on this machine will happily
 * carry a request here from any site the person has open. Two checks stop that:
 * the Host must be this machine (a name an attacker points at 127.0.0.1 is not),
 * and a request that changes anything must not come from another origin.
 */
function refusal(request: FastifyRequest): string | null {
  const host = request.headers.host ?? '';
  if (!LOCAL_HOSTS.has(hostname(host))) return 'This server answers only on this machine.';
  if (request.method === 'GET' || request.method === 'HEAD') return null;

  const { origin } = request.headers;
  const site = request.headers['sec-fetch-site'];
  const sameOrigin = origin === undefined || origin === `http://${host}`;
  const sameSite = site === undefined || site === 'same-origin' || site === 'none';
  return sameOrigin && sameSite ? null : 'Requests from another site are refused.';
}

/**
 * The HTTP surface: a single-user demo meant to run on your own machine. Every
 * answer a person acts on comes from src/intake.ts; this file only translates
 * requests and errors.
 */
export async function buildServer(opts: ServerOptions): Promise<FastifyInstance> {
  const { pool } = opts;
  const app = Fastify({ logger: opts.logger ?? false });
  await app.register(multipart, { limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
  await app.register(fastifyStatic, { root: fileURLToPath(opts.publicDir) });
  // A request body is JSON or a file upload. Plain text is what a form on another site can send.
  app.removeContentTypeParser('text/plain');

  app.addHook('onRequest', async (request, reply) => {
    const why = refusal(request);
    if (why) return reply.code(403).send({ error: 'forbidden', message: why });
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof IntakeError) {
      return reply.code(HTTP_STATUS[error.failure]).send({ error: error.failure, message: error.message });
    }
    if (error instanceof ExtractionError) {
      // Offline mode not knowing a file is the caller's problem; anything else is the model's.
      const status = error.failure === 'no_recording' ? 422 : 502;
      return reply.code(status).send({ error: error.failure, message: error.message });
    }
    if (error instanceof z.ZodError) {
      return reply.code(400).send({ error: 'bad_request', message: z.prettifyError(error) });
    }
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    if (status < 500) return reply.code(status).send({ error: 'bad_request', message: (error as Error).message });
    // What went wrong inside stays in the log. The caller is not told how the database is built.
    request.log.error(error);
    return reply.code(500).send({ error: 'internal', message: 'Something went wrong on the server.' });
  });

  // The page loads nothing from any other origin, runs no inline script and cannot be framed.
  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('content-security-policy', "default-src 'self'; frame-ancestors 'none'; form-action 'self'");
    reply.header('x-content-type-options', 'nosniff');
    return payload;
  });

  app.get('/api/health', async () => {
    await pool.query('SELECT 1');
    return { ok: true };
  });

  /** The field list, so the page labels and formats values the same way the preview does. */
  app.get('/api/fields', async () => FIELDS);

  /** The bundled sample documents, each with a line on what it shows. */
  const samples = SampleIndex.parse(JSON.parse(await readFile(new URL('index.json', opts.samplesDir), 'utf8')));
  app.get('/api/samples', async () => samples);

  // Read a document: a multipart upload, or `{ "sample": "<name>" }` for a bundled one.
  app.post('/api/intakes', async (request, reply) => {
    let filename: string;
    let bytes: Uint8Array;
    if (request.isMultipart()) {
      const file = await request.file();
      if (!file) throw new IntakeError('not_a_pdf', 'No file was sent.');
      filename = file.filename;
      bytes = await file.toBuffer();
    } else {
      const { sample } = SampleBody.parse(request.body);
      // Only a name on the list is accepted, so a request cannot reach any other file.
      if (!samples.some((s) => s.file === sample)) throw new IntakeError('not_found', `No sample named ${sample}.`);
      filename = sample;
      bytes = await readFile(new URL(sample, opts.samplesDir));
    }
    return reply.code(201).send(await receiveFile(opts, filename, bytes));
  });

  app.get('/api/intakes', async () => listIntakes(pool));

  app.get('/api/intakes/:id', async (request) => viewIntake(pool, Id.parse(request.params).id));

  app.post('/api/intakes/:id/commit', async (request) =>
    commitIntake(pool, Id.parse(request.params).id, CommitBody.parse(request.body)),
  );

  app.post('/api/intakes/:id/discard', async (request) => discardIntake(pool, Id.parse(request.params).id));

  app.post('/api/intakes/:id/undo', async (request) => undoIntake(pool, Id.parse(request.params).id));

  app.get('/api/loads', async () => listLoads(pool));

  return app;
}
