import { createHash } from 'node:crypto';
import {
  brokerKey,
  FIELD_NAMES,
  FIELDS,
  type FieldName,
  type FieldValue,
  type FieldValues,
  fold,
  type Kind,
  REQUIRED_FIELDS,
  type Rule,
} from './fields.ts';
import { dollars, type Finding, type Reading } from './reading.ts';

/**
 * The plan: what committing this document would do, field by field.
 *
 * `planIntake` is a pure function of the reading and the loads already on file.
 * It runs twice for every commit: once to show the preview, and again inside the
 * commit transaction with the rows locked. If the two plans differ, the preview
 * is stale and nothing is written.
 */

export interface LoadOnFile {
  id: number;
  leg: number;
  version: number;
  status: string;
  vehicleCount: number;
  values: FieldValues;
}

export type FieldAction =
  /** New load: the document's value is written. */
  | 'set'
  /** Blank on file: the document's value fills it. */
  | 'fill'
  /** The document and the file agree. */
  | 'same'
  /** They differ and the file wins: a document never replaces a value. */
  | 'kept'
  /** They differ on a protected field: shown to a person, never written. */
  | 'protected'
  /** The document does not state this field. */
  | 'absent';

export interface PlannedField {
  field: FieldName;
  label: string;
  kind: Kind;
  rule: Rule;
  action: FieldAction;
  document: FieldValue;
  onFile: FieldValue;
}

export interface Plan {
  /** `blocked`: a finding stops the commit. `none`: the load on file already has everything. */
  action: 'create' | 'fill' | 'none' | 'blocked';
  /** The load on file this document is about, when there is one. */
  load: { id: number; version: number } | null;
  /** That load's leg, or the leg a new load would get. */
  leg: number;
  fields: PlannedField[];
  vehicles: { action: 'add' | 'keep' | 'none'; count: number };
  findings: Finding[];
  /** Fingerprint of everything above. Commit must present the hash of the plan the person saw. */
  hash: string;
}

const sameBroker = (a: FieldValue, b: FieldValue): boolean => brokerKey(a) === brokerKey(b);

/**
 * Identity fields compare folded ("HOUSTON,TX" is "Houston, TX"), and a broker's
 * name also without its legal ending. Everything else compares exactly.
 */
function agrees(field: FieldName, a: FieldValue, b: FieldValue): boolean {
  if (field === 'brokerName') return sameBroker(a, b);
  return FIELDS[field].rule === 'identity' ? fold(a) === fold(b) : a === b;
}

const route = (v: Pick<FieldValues, 'origin' | 'destination'>): string => `${v.origin} to ${v.destination}`;

/** The legs on file the way a person would say them: each route, and what it pays. */
const legsOnFile = (loads: LoadOnFile[]): string =>
  loads
    .map((l) => {
      const pay = l.values.carrierPayCents;
      return pay === null ? route(l.values) : `${route(l.values)} for ${dollars(pay)}`;
    })
    .join(', and ');

/**
 * Does this route carry the order on from the legs on file? Only at an open end:
 * it starts where a leg ended and no leg leaves from, or it ends where a leg
 * started and no leg arrives at, and its other end is a place the order has not
 * been. A second way out of a place (a fork) or a route back along the order (a
 * reversal) is far more often a revised document than a new job.
 */
function continuesOrder(reading: Reading, sameOrder: LoadOnFile[]): boolean {
  const starts = new Set(sameOrder.map((l) => fold(l.values.origin)));
  const ends = new Set(sameOrder.map((l) => fold(l.values.destination)));
  const [from, to] = [fold(reading.origin), fold(reading.destination)];
  const unvisited = (place: string) => !starts.has(place) && !ends.has(place);
  const carriesOn = ends.has(from) && !starts.has(from) && unvisited(to);
  const leadsIn = starts.has(to) && !ends.has(to) && unvisited(from);
  return carriesOn || leadsIn;
}

type Match =
  /** The document is about this load on file. */
  | { kind: 'load'; load: LoadOnFile }
  /** Nothing on file is this load. `continues` says whether its route carries on from a leg that is. */
  | { kind: 'new'; continues: boolean }
  /** It cannot be said which load this is, and guessing would put one load's details on another. */
  | { kind: 'unclear'; code: string; message: string };

/**
 * Which load on file is this document about? The same order number and the same
 * route. A document that states only part of a route is matched when exactly one
 * leg agrees with the part it states, and to nothing otherwise.
 */
function matchLoad(reading: Reading, sameOrder: LoadOnFile[]): Match {
  const first = sameOrder[0];
  if (!first) return { kind: 'new', continues: false };

  const agreeing = sameOrder.filter(
    (l) =>
      (!reading.origin || fold(l.values.origin) === fold(reading.origin)) &&
      (!reading.destination || fold(l.values.destination) === fold(reading.destination)),
  );
  if (reading.origin && reading.destination) {
    if (agreeing[0]) return { kind: 'load', load: agreeing[0] };
    return { kind: 'new', continues: continuesOrder(reading, sameOrder) };
  }
  if (agreeing.length === 1 && agreeing[0]) return { kind: 'load', load: agreeing[0] };
  const order = reading.orderRef;
  return agreeing.length === 0
    ? {
        kind: 'unclear',
        code: 'route_differs',
        message: `The part of the route this document states does not match order ${order} on file (${legsOnFile(sameOrder)}).`,
      }
    : {
        kind: 'unclear',
        code: 'ambiguous_leg',
        message: `Order ${order} has ${agreeing.length} legs on file, and this document does not state a full route to say which one it is about.`,
      };
}

function planField(field: FieldName, document: FieldValue, load: LoadOnFile | undefined): PlannedField {
  const { label, kind, rule } = FIELDS[field];
  const onFile = load?.values[field] ?? null;
  let action: FieldAction;
  if (document === null) action = 'absent';
  else if (!load) action = 'set';
  else if (onFile === null) action = rule === 'fillable' ? 'fill' : 'kept';
  else if (agrees(field, document, onFile)) action = 'same';
  else action = rule === 'protected' ? 'protected' : 'kept';
  return { field, label, kind, rule, action, document, onFile };
}

/** Vehicles are added only to a load that has none. A list on file is never replaced or added to. */
function planVehicles(reading: Reading, load: LoadOnFile | undefined): Plan['vehicles'] {
  if (reading.vehicles.length === 0) return { action: 'none', count: 0 };
  if (load && load.vehicleCount > 0) return { action: 'keep', count: load.vehicleCount };
  return { action: 'add', count: reading.vehicles.length };
}

/**
 * @param reading        the document, as read
 * @param docFindings    what was already found wrong with the reading itself
 * @param sameOrder      every load on file with the document's order number, first leg first
 * @param similarOrders  order numbers on file that this one is part of, or that are part of it
 */
export function planIntake(
  reading: Reading,
  docFindings: Finding[],
  sameOrder: LoadOnFile[],
  similarOrders: string[] = [],
): Plan {
  const findings = [...docFindings];
  const block = (code: string, field: FieldName, message: string) =>
    findings.push({ code, severity: 'block', field, message });
  const warn = (code: string, field: FieldName, message: string) =>
    findings.push({ code, severity: 'warn', field, message });

  const order = reading.orderRef;
  const match = matchLoad(reading, sameOrder);
  const load = match.kind === 'load' ? match.load : undefined;
  const leg = load ? load.leg : Math.max(0, ...sameOrder.map((l) => l.leg)) + 1;
  const fields = FIELD_NAMES.map((f) => planField(f, reading[f], load));
  const [first] = sameOrder;

  if (!fold(order)) {
    block('no_order_number', 'orderRef', 'No order number was read, so the document cannot be matched to a load.');
  } else {
    // Order numbers belong to one broker. The same number under another name may be another broker's order.
    const stranger = sameOrder.find((l) => reading.brokerName && !sameBroker(l.values.brokerName, reading.brokerName));
    if (stranger) {
      block(
        'broker_differs',
        'brokerName',
        `Order ${order} is on file under "${stranger.values.brokerName}", not "${reading.brokerName}". It may be another broker's order, so a person has to decide.`,
      );
    }
    if (match.kind === 'unclear') block(match.code, 'origin', match.message);
    if (match.kind === 'load' && !reading.brokerName) {
      warn(
        'no_broker',
        'brokerName',
        `No broker name was read. This document was matched to order ${order} on its number and route alone.`,
      );
    }
    if (match.kind === 'new') {
      // A new load has to stand on its own.
      for (const f of REQUIRED_FIELDS) {
        if (!reading[f]) {
          block('missing_required', f, `${FIELDS[f].label} was not read, and a new load cannot be created without it.`);
        }
      }
      // A number read short ("40652" for "KH-40652") looks like an order that is not on file.
      if (!first && similarOrders.length > 0) {
        warn(
          'similar_order',
          'orderRef',
          `Order ${order} is not on file, but ${similarOrders.join(' and ')} ${similarOrders.length === 1 ? 'is' : 'are'}, and one number is part of the other. If this is the same order, discard this document. Committing it creates a second load.`,
        );
      }
      if (first && match.continues) {
        const pay = reading.carrierPayCents;
        warn(
          'new_leg',
          'orderRef',
          `Order ${order} is on file as ${legsOnFile(sameOrder)}. This document's route joins that one at one end, so it would be added as leg ${leg}${pay === null ? '' : `, with its own pay of ${dollars(pay)}`}.`,
        );
      }
      // The same order on a route that neither matches a leg nor carries on from an
      // open end is most often a revision. A load for it would pay the same job twice.
      if (first && !match.continues && reading.origin && reading.destination) {
        block(
          'route_differs',
          'origin',
          `Order ${order} is on file as ${legsOnFile(sameOrder)}. This document's route, ${route(reading)}, neither matches a leg nor joins the order at one end. It may be a revision, so no second load is created.`,
        );
      }
    }
    for (const f of fields) {
      if (f.action === 'protected' && typeof f.document === 'number' && typeof f.onFile === 'number') {
        warn(
          'protected_differs',
          f.field,
          `${f.label} is ${dollars(f.document)} on the document and ${dollars(f.onFile)} on file. Nothing is changed: a document never changes pay.`,
        );
      }
    }
  }

  const vehicles = planVehicles(reading, load);

  let action: Plan['action'];
  if (findings.some((f) => f.severity === 'block')) action = 'blocked';
  else if (!load) action = 'create';
  else if (vehicles.action === 'add' || fields.some((f) => f.action === 'fill')) action = 'fill';
  else action = 'none';

  const body = { action, load: load ? { id: load.id, version: load.version } : null, leg, fields, vehicles, findings };
  const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 16);
  return { ...body, hash };
}
