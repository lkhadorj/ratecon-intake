import { describe, expect, it } from 'vitest';
import { isoDate, toReading } from '../src/reading.ts';
import { extraction, VALID_VIN } from './helpers/documents.ts';

const codes = (x: Parameters<typeof toReading>[0]) => toReading(x).findings.map((f) => f.code);

describe('toReading', () => {
  it('turns a clean answer into values, with nothing to report', () => {
    const { reading, findings } = toReading(extraction({ orderId: ' KH-1 ', carrierPay: 1150, brokerFee: 250 }));
    expect(findings).toEqual([]);
    expect(reading).toMatchObject({
      orderRef: 'KH-1',
      origin: 'Houston, TX',
      destination: 'Dallas, TX',
      carrierPayCents: 115000,
      brokerFeeCents: 25000,
      pickupDate: '2026-12-10',
      originZip: '77001',
    });
  });

  it('keeps money exact in cents', () => {
    expect(toReading(extraction({ carrierPay: 1150.1 })).reading.carrierPayCents).toBe(115010);
    expect(toReading(extraction({ carrierPay: 0.29 })).reading.carrierPayCents).toBe(29);
    expect(toReading(extraction({ carrierPay: 21_474_836.47 })).reading.carrierPayCents).toBe(2_147_483_647);
  });

  it('blocks an amount that is not money', () => {
    // The last one is a real amount, and more than the database's integer column of cents can hold.
    for (const bad of [-5, 12.345, Number.NaN, Number.POSITIVE_INFINITY, 30_000_000]) {
      const { reading, findings } = toReading(extraction({ carrierPay: bad }));
      expect(reading.carrierPayCents).toBeNull();
      expect(findings).toContainEqual(expect.objectContaining({ code: 'bad_money', severity: 'block' }));
    }
  });

  it('leaves a field blank rather than keep a value that is not real', () => {
    const base = extraction();
    const { reading, findings } = toReading({
      ...base,
      pickup: { ...base.pickup, date: '2026-02-30', zip: 'TX' },
    });
    expect(reading.pickupDate).toBeNull();
    expect(reading.originZip).toBeNull();
    expect(findings.map((f) => f.code).sort()).toEqual(['bad_date', 'bad_zip']);
  });

  it('treats a missing city or state as no place at all', () => {
    const base = extraction();
    expect(toReading({ ...base, pickup: { ...base.pickup, city: null } }).reading.origin).toBeNull();
    expect(toReading({ ...base, delivery: { ...base.delivery, state: '  ' } }).reading.destination).toBeNull();
  });

  it('normalises a VIN and flags one that fails its check digit', () => {
    const spaced = `${VALID_VIN.slice(0, 5)} ${VALID_VIN.slice(5).toLowerCase()}`;
    const ok = toReading(extraction({ vehicles: [{ description: 'Car', vin: spaced }] }));
    expect(ok.reading.vehicles[0]?.vin).toBe(VALID_VIN);
    expect(ok.findings).toEqual([]);

    const typo = `${VALID_VIN.slice(0, 16)}${VALID_VIN[16] === '1' ? '2' : '1'}`;
    expect(codes(extraction({ vehicles: [{ description: 'Car', vin: typo }] }))).toEqual(['vin_check_digit']);
    expect(codes(extraction({ vehicles: [{ description: 'Classic', vin: 'ABC123' }] }))).toEqual(['vin_length']);
  });

  it('warns about the things a person should look at', () => {
    const base = extraction();
    expect(codes({ ...base, vehicles: [] })).toEqual(['no_vehicles']);
    expect(codes({ ...base, delivery: { ...base.delivery, date: '2026-12-01' } })).toEqual(['dates_out_of_order']);
    expect(codes({ ...base, carrierPay: 200, brokerFee: 200 })).toEqual(['fee_exceeds_pay']);
    expect(codes({ ...base, pickup: { ...base.pickup, state: 'ZZ' } })).toEqual(['bad_state']);
  });

  it('is deterministic, so a stored answer can be read again at commit time', () => {
    const x = extraction();
    expect(toReading(x)).toEqual(toReading(structuredClone(x)));
  });
});

describe('isoDate', () => {
  it('accepts only real calendar days', () => {
    expect(isoDate('2028-02-29')).toBe('2028-02-29');
    expect(isoDate('2026-02-29')).toBeNull();
    expect(isoDate('12/09/2026')).toBeNull();
    expect(isoDate(null)).toBeNull();
  });
});
