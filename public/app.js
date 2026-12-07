// The preview page. No framework and no build step: it asks the API and draws the answer.
// Everything a document or a model said reaches the page as text, never as markup.

const state = {
  fields: {},
  samples: [],
  intakes: [],
  loads: [],
  /** What the last read returned: one view per PDF, and anything that was not read. */
  views: [],
  index: 0,
  skipped: [],
  selected: null,
  reading: null,
  busy: false,
  error: null,
  touchedLoad: null,
};

const $ = (id) => document.getElementById(id);

/** Build an element. Children that are strings become text nodes. */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === false || value === null || value === undefined) continue;
    if (key === 'class') el.className = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) {
    if (child !== false && child !== null && child !== undefined) el.append(child);
  }
  return el;
}

/** Replace an element's children, leaving out the ones that are not there. */
function put(el, ...children) {
  el.replaceChildren(...children.flat().filter((child) => child !== false && child !== null && child !== undefined));
}

const ICONS = {
  file: 'M7 3h7l4 4v14H7zM14 3v4h4',
  mail: 'M3 6h18v12H3zM3 7l9 6 9-6',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  alert: 'M12 4l9 16H3zM12 10v4M12 17v.5',
  stop: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M6 6l12 12',
  lock: 'M7 11V8a5 5 0 0 1 10 0v3M6 11h12v9H6z',
  repeat: 'M4 12a8 8 0 0 1 14-5l2 2M20 5v4h-4M20 12a8 8 0 0 1-14 5l-2-2M4 19v-4h4',
};

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICONS[name]);
  svg.append(path);
  return svg;
}

async function api(method, url, body) {
  const init = { method, headers: {} };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(url, init);
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.message ?? `The server answered ${response.status}.`);
  return data;
}

// Formatting: money with two decimals, dates the way people write them.
const USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const money = (cents) => USD.format(cents / 100);
const day = (iso) => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
};
const show = (kind, value) => (kind === 'money' ? money(value) : kind === 'date' ? day(value) : value);
const sentence = (text) => text.charAt(0).toUpperCase() + text.slice(1);
const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const title = (file) => {
  const [, number, rest] = file.match(/^(\d+)-(.+)\.\w+$/) ?? [null, '', file];
  const words = rest.replaceAll('-', ' ');
  return `${number} ${sentence(words)}`.trim();
};

const STATUS = {
  previewed: ['Preview', 'chip--needs'],
  committed: ['Committed', 'chip--good'],
  discarded: ['Discarded', ''],
  undone: ['Undone', ''],
};
const statusChip = (status) => h('span', { class: `chip ${STATUS[status][1]}` }, STATUS[status][0]);

/** After a commit the same marks read in the past tense. */
const DONE = { set: 'Written', fill: 'Filled' };

const RESULT = {
  set: ['Write', 'chip--good'],
  fill: ['Fill blank', 'chip--good'],
  same: ['Same', ''],
  kept: ['Keep on file', ''],
  protected: ['Protected', 'chip--needs'],
};

const current = () => state.views[state.index] ?? null;

// ---------------------------------------------------------------- drawing

function drawSamples() {
  const byFile = new Map(state.intakes.map((i) => [i.filename, i.status]));
  $('samples').replaceChildren(
    ...state.samples.map((sample) =>
      h(
        'li',
        {},
        h(
          'button',
          {
            class: 'row',
            type: 'button',
            'aria-current': state.selected === sample.file ? 'true' : null,
            onclick: () => readSample(sample.file),
          },
          icon(sample.file.endsWith('.eml') ? 'mail' : 'file'),
          h(
            'span',
            {},
            h('span', { class: 'row__title' }, title(sample.file)),
            h('div', { class: 'row__sub' }, sample.shows),
          ),
          byFile.has(sample.file) ? statusChip(byFile.get(sample.file)) : null,
        ),
      ),
    ),
  );
}

function headline(view) {
  const { plan, intake, reading } = view;
  if (plan) {
    if (plan.action === 'blocked') return 'Cannot be committed';
    if (plan.action === 'create') return plan.leg > 1 ? `New load, leg ${plan.leg}` : 'New load';
    if (plan.action === 'none') return 'Nothing to add';
    const fills = plan.fields.filter((f) => f.action === 'fill').length;
    const adds = plan.vehicles.action === 'add' ? plan.vehicles.count : 0;
    const parts = [
      fills ? `fills ${count(fills, 'blank field')}` : null,
      adds ? `adds ${count(adds, 'vehicle')}` : null,
    ];
    return sentence(parts.filter(Boolean).join(', '));
  }
  if (intake.status === 'discarded') return 'Discarded';
  if (intake.status === 'undone') return 'Undone';
  const applied = intake.applied;
  if (applied?.kind === 'create') return `Created load ${reading.orderRef}`;
  if (applied?.kind === 'fill') return `Filled ${count(Object.keys(applied.filled).length, 'field')}`;
  return 'Recorded, nothing written';
}

function actions(view) {
  const { plan, intake } = view;
  if (plan) {
    // A plan that can be committed has no blocks left, so every finding on it is a warning to acknowledge.
    const warnings = plan.action === 'blocked' ? 0 : plan.findings.length;
    return [
      h('button', { class: 'btn', type: 'button', disabled: state.busy, onclick: () => decide('discard') }, 'Discard'),
      h(
        'button',
        {
          class: 'btn btn--primary',
          type: 'button',
          disabled: state.busy || plan.action === 'blocked',
          onclick: () => decide('commit', { planHash: plan.hash, acknowledgeWarnings: warnings > 0 }),
        },
        warnings > 0 ? `Commit with ${count(warnings, 'warning')}` : 'Commit',
      ),
    ];
  }
  if (intake.status === 'committed') {
    return [h('button', { class: 'btn', type: 'button', disabled: state.busy, onclick: () => decide('undo') }, 'Undo')];
  }
  const sample = state.samples.find((s) => s.file === state.selected);
  return sample
    ? [h('button', { class: 'btn', type: 'button', onclick: () => readSample(sample.file) }, 'Read again')]
    : [];
}

function fieldRows(view) {
  const { plan, reading, intake } = view;
  if (plan) return plan.fields;
  // Decided: there is no plan any more, so show what the document said and what the commit wrote.
  const applied = intake.status === 'committed' ? intake.applied : null;
  const actionFor = (field, document) => {
    if (applied?.kind === 'create' && document !== null) return 'set';
    if (applied?.kind === 'fill' && field in applied.filled) return 'fill';
    return 'absent';
  };
  return Object.entries(state.fields).map(([field, def]) => {
    const document = reading[field];
    return { field, ...def, document, onFile: null, action: actionFor(field, document) };
  });
}

function drawTable(view) {
  const withFile = Boolean(view.plan?.load);
  // A document that was set aside did nothing, so there is no result to show.
  const withResult = Boolean(view.plan) || view.intake.status === 'committed';
  const outcome = view.plan ? 'What happens' : 'What happened';
  const head = ['Field', 'Document says', withFile ? 'On file' : null, withResult ? outcome : null];
  const rows = fieldRows(view).map((f) => {
    const result = RESULT[f.action];
    const written = f.action === 'set' || f.action === 'fill';
    return h(
      'tr',
      { class: f.action === 'protected' ? 'is-protected' : written ? 'is-written' : null },
      h('td', { class: 'field' }, f.label),
      h(
        'td',
        { class: 'document' },
        f.document === null ? h('span', { class: 'quiet' }, 'Not stated') : show(f.kind, f.document),
      ),
      withFile
        ? h(
            'td',
            { class: 'on-file' },
            f.onFile === null ? h('span', { class: 'quiet' }, 'Blank') : show(f.kind, f.onFile),
          )
        : null,
      withResult
        ? h(
            'td',
            { class: 'result' },
            result
              ? h(
                  'span',
                  { class: `chip ${result[1]}` },
                  f.action === 'protected' ? icon('lock') : null,
                  view.plan ? result[0] : DONE[f.action],
                )
              : null,
          )
        : null,
    );
  });
  return h(
    'table',
    {},
    h('thead', {}, h('tr', {}, ...head.filter(Boolean).map((text) => h('th', { scope: 'col' }, text)))),
    h('tbody', {}, ...rows),
  );
}

function drawVehicles(view) {
  const { reading, plan } = view;
  if (reading.vehicles.length === 0) return null;
  const note =
    plan?.vehicles.action === 'add'
      ? h('span', { class: 'chip chip--good' }, plan.load ? 'Add' : 'Write')
      : plan?.vehicles.action === 'keep'
        ? h('span', { class: 'chip' }, `Keep the ${count(plan.vehicles.count, 'vehicle')} on file`)
        : null;
  return h(
    'div',
    { class: 'vehicles' },
    h('div', { class: 'vehicles__head' }, h('h3', {}, 'Vehicles'), note),
    ...reading.vehicles.map((v) =>
      h('div', { class: 'vehicle' }, h('span', {}, v.description), h('span', { class: 'vin' }, v.vin ?? 'No VIN')),
    ),
  );
}

function drawPreview() {
  const box = $('preview');
  if (state.reading) {
    // The work shows where the answer will land.
    put(
      box,
      h('div', { class: 'source' }, icon('file'), `Reading ${state.reading}`),
      h('div', { class: 'skeleton' }, ...Array.from({ length: 7 }, () => h('span'))),
    );
    return;
  }

  const error = state.error ? h('div', { class: 'note note--error', role: 'alert' }, icon('stop'), state.error) : null;
  const skipped = state.skipped.map((s) =>
    h('div', { class: 'note' }, icon('file'), `Not read: ${s.filename} (${s.reason})`),
  );
  const view = current();
  if (!view) {
    put(
      box,
      ...(error || skipped.length ? [h('div', { class: 'notes' }, error, ...skipped)] : []),
      h(
        'div',
        { class: 'empty' },
        h('div', {}, h('strong', {}, 'Pick a sample document'), h('p', {}, 'or upload a PDF or an email (.eml)')),
      ),
    );
    return;
  }

  const { intake, reading, plan } = view;
  const findings = plan?.findings ?? [];
  // The chip beside the headline: its icon and its colour, when the state calls for one.
  const mark =
    plan?.action === 'blocked'
      ? ['stop', 'chip--bad']
      : findings.length
        ? ['alert', 'chip--needs']
        : intake.status === 'committed'
          ? ['check', 'chip--good']
          : null;

  put(
    box,
    h(
      'div',
      { class: 'source' },
      h('span', {}, intake.filename),
      intake.source === 'email' ? h('span', {}, `from ${intake.emailFrom}: ${intake.emailSubject}`) : null,
      h('span', {}, `read by ${intake.model}`),
      view.repeat ? h('span', { class: 'chip' }, icon('repeat'), 'Seen before, not read twice') : null,
    ),
    state.views.length > 1
      ? h(
          'div',
          { class: 'tabs' },
          ...state.views.map((v, i) =>
            h(
              'button',
              { class: 'btn', type: 'button', 'aria-pressed': String(i === state.index), onclick: () => pick(i) },
              v.intake.filename,
            ),
          ),
        )
      : null,
    h(
      'div',
      { class: 'head' },
      h(
        'div',
        { class: 'head__words' },
        h('h2', {}, headline(view)),
        h(
          'div',
          { class: 'muted' },
          [reading.orderRef ?? 'No order number', reading.brokerName].filter(Boolean).join(' · '),
        ),
      ),
      mark
        ? h('span', { class: `chip ${mark[1]}` }, icon(mark[0]), STATUS[intake.status][0])
        : statusChip(intake.status),
      h('div', { class: 'head__actions' }, ...actions(view)),
    ),
    error || skipped.length || findings.length
      ? h(
          'div',
          { class: 'notes' },
          error,
          ...findings.map((f) =>
            h('div', { class: `note note--${f.severity}` }, icon(f.severity === 'block' ? 'stop' : 'alert'), f.message),
          ),
          ...skipped,
        )
      : null,
    drawTable(view),
    drawVehicles(view),
  );
}

function drawLoads() {
  $('load-count').textContent = String(state.loads.length);
  $('loads').replaceChildren(
    ...state.loads.map((load) => {
      const v = load.values;
      const dates = [v.pickupDate, v.deliveryDate].filter(Boolean).map(day).join(' to ');
      const detail = [dates, load.vehicles.length ? count(load.vehicles.length, 'vehicle') : null].filter(Boolean);
      return h(
        'li',
        { class: `load${load.id === state.touchedLoad ? ' is-touched' : ''}` },
        h(
          'div',
          {},
          h('strong', {}, v.orderRef),
          load.leg > 1 ? h('span', { class: 'muted' }, ` leg ${load.leg}`) : null,
          h('div', { class: 'muted' }, v.brokerName),
        ),
        h(
          'div',
          { class: 'load__route' },
          `${v.origin} to ${v.destination}`,
          h('div', { class: 'muted' }, detail.length ? detail.join(' · ') : 'No details yet'),
        ),
        h('div', { class: 'load__status' }, h('span', { class: 'chip' }, sentence(load.status.replace('_', ' ')))),
        h('div', { class: 'load__pay' }, money(v.carrierPayCents)),
      );
    }),
  );
}

function draw() {
  drawSamples();
  drawPreview();
  drawLoads();
}

// ---------------------------------------------------------------- acting

async function refresh() {
  [state.intakes, state.loads] = await Promise.all([api('GET', '/api/intakes'), api('GET', '/api/loads')]);
}

async function receive(label, send) {
  state.reading = label;
  state.error = null;
  state.touchedLoad = null;
  draw();
  try {
    const received = await send();
    state.views = received.intakes;
    state.skipped = received.skipped;
    if (received.intakes.length === 0) state.error = 'No PDF in this file could be read.';
  } catch (error) {
    state.views = [];
    state.skipped = [];
    state.error = error.message;
  }
  state.index = 0;
  state.reading = null;
  await refresh();
  draw();
  // On a phone the list sits above the preview, so bring the answer to the reader.
  if (matchMedia('(max-width: 900px)').matches) $('preview').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function readSample(file) {
  state.selected = file;
  return receive(title(file), () => api('POST', '/api/intakes', { sample: file }));
}

function upload(file) {
  state.selected = null;
  const form = new FormData();
  form.append('file', file);
  return receive(file.name, () => api('POST', '/api/intakes', form));
}

function pick(index) {
  state.index = index;
  state.error = null;
  draw();
}

/** Commit, discard or undo the document on screen. */
async function decide(action, body) {
  const view = current();
  state.busy = true;
  state.error = null;
  draw();
  try {
    const next = await api('POST', `/api/intakes/${view.intake.id}/${action}`, body);
    state.views[state.index] = { ...next, repeat: view.repeat };
    state.touchedLoad = next.intake.loadId ?? view.intake.loadId;
  } catch (error) {
    state.error = error.message;
    // The answer may be "the loads changed": show the plan as it stands now.
    const fresh = await api('GET', `/api/intakes/${view.intake.id}`).catch(() => null);
    if (fresh) state.views[state.index] = { ...fresh, repeat: view.repeat };
  }
  state.busy = false;
  await refresh();
  draw();
}

$('upload').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', (event) => {
  const [file] = event.target.files;
  event.target.value = '';
  if (file) upload(file);
});

[state.fields, state.samples] = await Promise.all([api('GET', '/api/fields'), api('GET', '/api/samples')]);
await refresh();
draw();
