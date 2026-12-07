import { describe, expect, it } from 'vitest';
import {
  brokerKey,
  FIELD_NAMES,
  FIELDS,
  FILLABLE_FIELDS,
  type FieldName,
  type FieldValues,
  fold,
  REQUIRED_FIELDS,
} from '../src/fields.ts';
import { type LoadOnFile, type Plan, planIntake } from '../src/plan.ts';
import { type Finding, type Reading, toReading } from '../src/reading.ts';
import type { Extraction } from '../src/schema.ts';
import { extraction } from './helpers/documents.ts';

const read = (overrides: Partial<Extraction> = {}): Reading =>
  toReading(extraction({ orderId: 'A-100', ...overrides })).reading;

const BLANK = Object.fromEntries(FIELD_NAMES.map((f) => [f, null])) as FieldValues;

function onFile(values: Partial<FieldValues>, more: Partial<LoadOnFile> = {}): LoadOnFile {
  return { id: 7, leg: 1, version: 1, status: 'booked', vehicleCount: 0, values: { ...BLANK, ...values }, ...more };
}

/** A load the way a phone booking leaves it: who, where and how much; every detail blank. */
function booked(r: Reading, more: Partial<LoadOnFile> = {}): LoadOnFile {
  const { orderRef, brokerName, origin, destination, carrierPayCents } = r;
  return onFile({ orderRef, brokerName, origin, destination, carrierPayCents }, more);
}

const actions = (plan: Plan) => Object.fromEntries(plan.fields.map((f) => [f.field, f.action]));
const codes = (plan: Plan) => plan.findings.map((f) => f.code);

describe('planIntake', () => {
  it('creates a load when the order number is not on file', () => {
    const plan = planIntake(read(), [], []);
    expect(plan).toMatchObject({ action: 'create', load: null, leg: 1, vehicles: { action: 'add', count: 1 } });
    expect(actions(plan)).toMatchObject({ orderRef: 'set', carrierPayCents: 'set', pickupDate: 'set' });
    expect(actions(plan).brokerFeeCents).toBe('absent');
    expect(plan.findings).toEqual([]);
  });

  it('fills the blanks of a load that is on file, and nothing else', () => {
    const r = read();
    const plan = planIntake(r, [], [booked(r)]);
    expect(plan).toMatchObject({ action: 'fill', load: { id: 7, version: 1 }, leg: 1 });
    const a = actions(plan);
    for (const f of ['orderRef', 'brokerName', 'origin', 'destination', 'carrierPayCents'] as const) {
      expect(a[f]).toBe('same');
    }
    for (const f of FILLABLE_FIELDS) expect(a[f]).toBe(r[f] === null ? 'absent' : 'fill');
    expect(plan.vehicles).toEqual({ action: 'add', count: 1 });
  });

  it('never replaces a value that is on file', () => {
    const r = read();
    const load = booked(r);
    load.values.pickupDate = '2026-12-01';
    load.values.paymentTerms = 'Net 30';
    const a = actions(planIntake(r, [], [load]));
    expect(a.pickupDate).toBe('kept');
    expect(a.paymentTerms).toBe('kept');
  });

  it('has nothing to do when the load already has everything', () => {
    const r = read();
    const full = onFile(Object.fromEntries(FIELD_NAMES.map((f) => [f, r[f]])), { vehicleCount: 1 });
    const plan = planIntake(r, [], [full]);
    expect(plan.action).toBe('none');
    expect(plan.vehicles).toEqual({ action: 'keep', count: 1 });
  });

  it('shows a different pay and plans no write to it', () => {
    const r = read({ carrierPay: 1650 });
    const load = booked(r);
    load.values.carrierPayCents = 180000;
    const plan = planIntake(r, [], [load]);
    const pay = plan.fields.find((f) => f.field === 'carrierPayCents');
    expect(pay).toMatchObject({ action: 'protected', document: 165000, onFile: 180000 });
    expect(codes(plan)).toEqual(['protected_differs']);
    expect(plan.findings[0]?.message).toContain('$1,650.00');
    expect(plan.action).toBe('fill'); // the details are still filled; a person acknowledges the warning
  });

  it('matches the route however the places are spelled', () => {
    const r = read();
    const load = booked(r);
    load.values.origin = 'HOUSTON,TX';
    load.values.destination = 'dallas tx';
    const plan = planIntake(r, [], [load]);
    expect(plan.load?.id).toBe(7);
    expect(actions(plan)).toMatchObject({ origin: 'same', destination: 'same' });
    expect(codes(plan)).toEqual([]);
  });

  /** Houston to Dallas as leg 1, then Dallas to Tulsa as leg 2. */
  function twoLegs(r: Reading): [LoadOnFile, LoadOnFile] {
    const first = booked(r, { id: 1, leg: 1 });
    const second = booked(r, { id: 2, leg: 2 });
    second.values.origin = 'Dallas, TX';
    second.values.destination = 'Tulsa, OK';
    return [first, second];
  }
  const stop = (city: string | null, state = 'TX') => ({ ...extraction().pickup, city, state });

  it('adds a leg when a known order number comes with a route that carries on from an open end', () => {
    const r = read({ carrierPay: 600 });
    const legs = twoLegs(r);
    // Onward from where the last leg ends...
    const onward = read({ carrierPay: 450, pickup: stop('Tulsa', 'OK'), delivery: stop('Wichita', 'KS') });
    const plan = planIntake(onward, [], legs);
    expect(plan).toMatchObject({ action: 'create', load: null, leg: 3 });
    expect(codes(plan)).toEqual(['new_leg']);
    // ...with the pay already on file, and the pay this would add, in front of the person.
    expect(plan.findings[0]?.message).toContain('Dallas, TX to Tulsa, OK for $600.00');
    expect(plan.findings[0]?.message).toContain('its own pay of $450.00');
    // ...or a leg that brings the vehicle to where the first one starts.
    const before = planIntake(read({ pickup: stop('El Paso'), delivery: stop('Houston') }), [], legs);
    expect(before).toMatchObject({ action: 'create', leg: 3 });
    // The same route again finds its own leg.
    expect(planIntake(r, [], legs)).toMatchObject({ load: { id: 1 }, leg: 1 });
  });

  it('stops a revised leg, a fork or a route back, so one job is not paid twice', () => {
    const r = read();
    const legs = twoLegs(r); // Houston to Dallas, Dallas to Tulsa
    const routes: [string, ReturnType<typeof stop>, ReturnType<typeof stop>][] = [
      ['leg 2 with a new destination', stop('Dallas'), stop('Wichita', 'KS')],
      ['leg 1 with a new pickup', stop('Katy'), stop('Dallas')],
      ['back to where a leg came from', stop('Dallas'), stop('Houston')],
      ['from the end back to the start', stop('Tulsa', 'OK'), stop('Houston')],
      ['a leg that skips the middle', stop('Houston'), stop('Tulsa', 'OK')],
    ];
    for (const [what, pickup, delivery] of routes) {
      const plan = planIntake(read({ carrierPay: 450, pickup, delivery }), [], legs);
      expect(plan, what).toMatchObject({ action: 'blocked', load: null });
      expect(codes(plan), what).toEqual(['route_differs']);
    }
    // One leg on file, and the document is that route the other way round.
    const reversed = planIntake(read({ pickup: stop('Dallas'), delivery: stop('Houston') }), [], [booked(r)]);
    expect(codes(reversed)).toEqual(['route_differs']);
  });

  it('stops a known order number on a route that neither matches nor continues one on file', () => {
    // The pickup moved across town. It reads like a revision, and a second load would be a second pay.
    const r = read({ carrierPay: 1800 });
    const revised = read({ carrierPay: 1650, pickup: stop('Pasadena') });
    const plan = planIntake(revised, [], [booked(r)]);
    expect(plan).toMatchObject({ action: 'blocked', load: null });
    expect(codes(plan)).toEqual(['route_differs']);
    expect(plan.findings[0]?.message).toContain('$1,800.00');
  });

  it('matches a document that states part of a route to the one leg that agrees with it', () => {
    const r = read();
    expect(planIntake(read({ delivery: stop(null) }), [], [booked(r)])).toMatchObject({
      action: 'fill',
      load: { id: 7 },
    });
    expect(planIntake(read({ pickup: stop(null), delivery: stop('Tulsa', 'OK') }), [], twoLegs(r))).toMatchObject({
      action: 'fill',
      load: { id: 2 },
      leg: 2,
    });
  });

  it('does not put a document on a leg its route contradicts, or guess between legs', () => {
    const r = read();
    // Half a route, and that half is not the load on file.
    const elsewhere = planIntake(read({ pickup: stop(null), delivery: stop('Austin') }), [], [booked(r)]);
    expect(elsewhere).toMatchObject({ action: 'blocked', load: null });
    expect(codes(elsewhere)).toEqual(['route_differs']);
    expect(actions(elsewhere).deliveryName).not.toBe('fill');
    // No route at all, and two legs it could be.
    const either = planIntake(read({ pickup: stop(null), delivery: stop(null) }), [], twoLegs(r));
    expect(either).toMatchObject({ action: 'blocked', load: null });
    expect(codes(either)).toEqual(['ambiguous_leg']);
  });

  it('stops when the order number is on file under another broker', () => {
    const r = read();
    const load = booked(r);
    load.values.brokerName = 'Some Other Broker';
    const sameRoute = planIntake(r, [], [load]);
    expect(sameRoute.action).toBe('blocked');
    expect(codes(sameRoute)).toEqual(['broker_differs']);
    // The same holds when the route would have made it a new leg.
    const onward = planIntake(read({ pickup: stop('Dallas'), delivery: stop('Tulsa', 'OK') }), [], [load]);
    expect(onward.action).toBe('blocked');
    expect(codes(onward)).toContain('broker_differs');
    // A spelling difference is not another broker, and neither is a legal ending.
    for (const sameBroker of ['TEST BROKER CO.', 'Test Broker', 'Test Broker Co., Inc.', 'test broker, LLC']) {
      load.values.brokerName = sameBroker;
      const plan = planIntake(r, [], [load]);
      expect(plan.action, sameBroker).toBe('fill');
      expect(actions(plan).brokerName, sameBroker).toBe('same');
    }
    // A longer name is, and so is one with the same word in the middle of it.
    for (const otherBroker of ['Test Broker Logistics Co', 'Test Co Broker']) {
      load.values.brokerName = otherBroker;
      expect(codes(planIntake(r, [], [load])), otherBroker).toEqual(['broker_differs']);
    }
  });

  it('compares a broker name of any length in no time', () => {
    const r = read();
    const load = booked(r);
    load.values.brokerName = `Test Broker${' ,'.repeat(40_000)} Co`;
    const started = performance.now();
    expect(planIntake(r, [], [load]).action).toBe('fill');
    expect(performance.now() - started).toBeLessThan(200);
  });

  it('says so when it matched a load without a broker name to go on', () => {
    const r = read();
    const plan = planIntake(read({ brokerName: null }), [], [booked(r)]);
    expect(plan).toMatchObject({ action: 'fill', load: { id: 7 } });
    expect(codes(plan)).toEqual(['no_broker']);
    expect(plan.findings[0]?.severity).toBe('warn');
  });

  it('warns when an order number that is not on file is part of one that is', () => {
    const plan = planIntake(read({ orderId: '40652' }), [], [], ['KH-40652']);
    expect(plan.action).toBe('create');
    expect(codes(plan)).toEqual(['similar_order']);
    expect(plan.findings[0]?.message).toContain('KH-40652');
    // The warning is part of what the person approves.
    expect(plan.hash).not.toBe(planIntake(read({ orderId: '40652' }), [], []).hash);
  });

  it('blocks a document that cannot be matched or cannot stand on its own', () => {
    expect(codes(planIntake(read({ orderId: null }), [], []))).toEqual(['no_order_number']);
    expect(codes(planIntake(read({ orderId: ' -- ' }), [], []))).toEqual(['no_order_number']);
    const thin = read({ brokerName: null, carrierPay: null, pickup: stop(null), delivery: stop(null) });
    const plan = planIntake(thin, [], []);
    expect(plan.action).toBe('blocked');
    expect(codes(plan)).toEqual(['missing_required', 'missing_required', 'missing_required', 'missing_required']);
    expect(plan.findings.map((f) => f.field)).toEqual(REQUIRED_FIELDS.filter((f) => f !== 'orderRef'));
  });

  it('lets a thin document fill a load that is already on file', () => {
    const r = read();
    const thin = read({ carrierPay: null, paymentTerms: null, vehicles: [] });
    const plan = planIntake(thin, [], [booked(r)]);
    expect(plan.action).toBe('fill');
    expect(plan.findings).toEqual([]);
  });

  it('is blocked by a blocking finding from the checks', () => {
    const finding: Finding = { code: 'not_in_document', severity: 'block', field: 'carrierPayCents', message: 'x' };
    expect(planIntake(read(), [finding], []).action).toBe('blocked');
    const warning: Finding = { ...finding, severity: 'warn' };
    expect(planIntake(read(), [warning], []).action).toBe('create');
  });

  it('keeps the vehicles on file and adds them only to a load that has none', () => {
    const r = read();
    expect(planIntake(r, [], [booked(r, { vehicleCount: 2 })]).vehicles).toEqual({ action: 'keep', count: 2 });
    expect(planIntake(read({ vehicles: [] }), [], [booked(r)]).vehicles).toEqual({ action: 'none', count: 0 });
  });

  describe('the hash', () => {
    it('is the same for the same document and the same load on file', () => {
      const r = read();
      expect(planIntake(r, [], [booked(r)]).hash).toBe(planIntake(structuredClone(r), [], [booked(r)]).hash);
    });

    it('changes when the load on file changes in any way', () => {
      const r = read();
      const before = planIntake(r, [], [booked(r)]).hash;
      expect(planIntake(r, [], [booked(r, { version: 2 })]).hash).not.toBe(before);
      expect(planIntake(r, [], [booked(r, { vehicleCount: 1 })]).hash).not.toBe(before);
      expect(planIntake(r, [], []).hash).not.toBe(before);
    });
  });
});

/**
 * The rules that matter most, checked against a few thousand generated cases
 * instead of the handful someone thought of. The generator is seeded, so a
 * failure names a case that fails again on the next run.
 */
describe('planIntake, on generated cases', () => {
  function seeded(seed: number): () => number {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Few places and few brokers, so routes meet and names agree often enough to reach every rule.
  const PLACES = ['Houston, TX', 'Dallas, TX', 'Memphis, TN', 'Tulsa, OK'];
  const BROKERS = ['Acme Lot', 'ACME LOT, LLC', 'Acme Lot Inc.', 'Other Broker'];
  const TEXT = ['Acme Yard', 'COD', '77001', 'A-100'];
  const DATES = ['2026-12-08', '2026-12-09', '2026-12-10'];
  const MONEY = [45000, 115000, 165000];

  function poolFor(field: FieldName): readonly (string | number)[] {
    if (field === 'origin' || field === 'destination') return PLACES;
    if (field === 'brokerName') return BROKERS;
    return { text: TEXT, date: DATES, money: MONEY }[FIELDS[field].kind];
  }

  function value(next: () => number, field: FieldName): FieldValues[FieldName] {
    if (next() < 0.3) return null;
    const pool = poolFor(field);
    return pool[Math.floor(next() * pool.length)] ?? null;
  }

  function generate(next: () => number): { reading: Reading; loads: LoadOnFile[] } {
    const values = Object.fromEntries(FIELD_NAMES.map((f) => [f, value(next, f)])) as FieldValues;
    const vehicles = next() < 0.7 ? [{ description: 'Generated car', vin: null }] : [];
    const reading = { ...values, vehicles } as Reading;
    const loads: LoadOnFile[] = [];
    for (let i = 0; i < Math.floor(next() * 3); i++) {
      const on = Object.fromEntries(FIELD_NAMES.map((f) => [f, value(next, f)])) as FieldValues;
      // A load on file always has its identity and its pay; only details can be blank.
      on.orderRef = reading.orderRef ?? 'A-100';
      on.brokerName ??= 'Acme Lot';
      on.origin ??= 'Houston, TX';
      on.destination ??= 'Dallas, TX';
      on.carrierPayCents ??= 45000;
      loads.push(onFile(on, { id: i + 1, leg: i + 1, version: 1 + Math.floor(next() * 3), vehicleCount: i }));
    }
    return { reading, loads };
  }

  it('holds the write rules on every one of them', () => {
    const next = seeded(20261206);
    let newLegs = 0;
    for (let n = 0; n < 3000; n++) {
      const { reading, loads } = generate(next);
      const plan = planIntake(reading, [], loads);
      const label = `case ${n}: ${JSON.stringify({ reading, loads })}`;

      for (const f of plan.fields) {
        if (f.action === 'fill') {
          // The only write to an existing load: a fillable field that is blank on file.
          expect(f.rule, label).toBe('fillable');
          expect(f.onFile, label).toBeNull();
          expect(f.document, label).not.toBeNull();
        }
        if (plan.load) expect(f.action, label).not.toBe('set');
        else expect(['set', 'absent'], label).toContain(f.action);
        if (f.rule !== 'fillable' && plan.load)
          expect(['same', 'kept', 'protected', 'absent'], label).toContain(f.action);
      }
      if (plan.findings.some((f) => f.severity === 'block')) expect(plan.action, label).toBe('blocked');
      if (plan.action === 'create') expect(reading.carrierPayCents, label).not.toBeNull();
      if (plan.action === 'none')
        expect(
          plan.fields.filter((f) => f.action === 'fill'),
          label,
        ).toEqual([]);
      if (!plan.load && plan.action !== 'blocked') {
        expect(plan.leg, label).toBe(Math.max(0, ...loads.map((l) => l.leg)) + 1);
      }

      // Which load it is matched to: never one whose route or broker the document contradicts.
      const matched = loads.find((l) => l.id === plan.load?.id);
      expect(Boolean(plan.load), label).toBe(Boolean(matched));
      const differs = (a: FieldValues[FieldName], b: FieldValues[FieldName]) => a !== null && fold(a) !== fold(b);
      if (matched) {
        expect(differs(reading.origin, matched.values.origin), label).toBe(false);
        expect(differs(reading.destination, matched.values.destination), label).toBe(false);
        expect(plan.leg, label).toBe(matched.leg);
      }
      const otherBroker = (l: LoadOnFile) =>
        reading.brokerName !== null && brokerKey(reading.brokerName) !== brokerKey(l.values.brokerName);
      if (reading.orderRef && loads.some(otherBroker)) expect(plan.action, label).toBe('blocked');
      // A second load for an order that is on file is one new leg at an open end of it.
      if (plan.action === 'create' && loads.length > 0) {
        newLegs++;
        const leavesFrom = (place: FieldValues[FieldName]) => loads.some((l) => fold(l.values.origin) === fold(place));
        const arrivesAt = (place: FieldValues[FieldName]) =>
          loads.some((l) => fold(l.values.destination) === fold(place));
        // It joins the order at one end only: onward from a place a leg arrives at, or into one a leg leaves from.
        expect(arrivesAt(reading.origin) !== leavesFrom(reading.destination), label).toBe(true);
        // Never a second way out of a place, or a second way into one.
        expect(leavesFrom(reading.origin), label).toBe(false);
        expect(arrivesAt(reading.destination), label).toBe(false);
        expect(codes(plan), label).toContain('new_leg');
      }
      if (plan.vehicles.action === 'add') expect(matched?.vehicleCount ?? 0, label).toBe(0);
      expect(planIntake(reading, [], loads).hash, label).toBe(plan.hash);
    }
    // The generator does reach the case the last block is about.
    expect(newLegs).toBeGreaterThan(10);
  });
});
