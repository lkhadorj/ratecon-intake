import { normalizeVin, type VinProblem, vinProblem } from './checks/vin.ts';
import { FIELDS, type FieldName, type FieldValues } from './fields.ts';
import type { Extraction } from './schema.ts';

/**
 * A finding is one thing a person should know before a document is committed.
 * `block` means it cannot be committed; `warn` means a person has to say they checked.
 */
export type Severity = 'block' | 'warn';
export interface Finding {
  code: string;
  severity: Severity;
  /** The field it is about, when it is about one. */
  field: string | null;
  message: string;
}

export interface Vehicle {
  description: string;
  vin: string | null;
}

/** The model's answer turned into the values the rest of the system works with. */
export type Reading = FieldValues & { vehicles: Vehicle[] };

const US_STATES = new Set(
  'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(
    ' ',
  ),
);

/** The largest amount an `integer` column of cents can hold: $21,474,836.47. */
const MAX_CENTS = 2_147_483_647;

const VIN_PROBLEMS: Record<VinProblem, string> = {
  check_digit: 'fails its check digit, so at least one character is wrong.',
  characters: 'has a character a VIN never uses.',
  length: 'is not 17 characters (normal only for a pre-1981 vehicle).',
};

const clean = (s: string | null | undefined): string | null => s?.replace(/\s+/g, ' ').trim() || null;

/** A real calendar day written YYYY-MM-DD, or null. */
export function isoDate(raw: string | null): string | null {
  const m = raw?.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const d = new Date(Date.UTC(year, month - 1, day));
  const real = d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
  return real ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

export const dollars = (cents: number): string =>
  `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * Turn the model's raw answer into a Reading, and say what was wrong with it.
 * Pure and deterministic: the same extraction always gives the same reading, so a
 * stored extraction can be re-read at commit time without calling the model again.
 */
export function toReading(x: Extraction): { reading: Reading; findings: Finding[] } {
  const findings: Finding[] = [];
  const warn = (code: string, field: string, message: string) =>
    findings.push({ code, severity: 'warn', field, message });
  const block = (code: string, field: string, message: string) =>
    findings.push({ code, severity: 'block', field, message });
  const label = (field: FieldName): string => FIELDS[field].label;

  const cents = (value: number | null, field: FieldName): number | null => {
    if (value === null) return null;
    const rounded = Math.round(value * 100);
    const valid = Number.isFinite(value) && value >= 0 && Math.abs(value * 100 - rounded) <= 1e-6;
    if (!valid || rounded > MAX_CENTS) {
      block('bad_money', field, `${label(field)} is not a valid dollar amount (${value}).`);
      return null;
    }
    return rounded;
  };

  const date = (raw: string | null, field: FieldName): string | null => {
    if (clean(raw) === null) return null;
    const iso = isoDate(raw);
    if (iso === null) warn('bad_date', field, `${label(field)} "${raw}" is not a real date; it is left blank.`);
    return iso;
  };

  const place = (stop: Extraction['pickup'], field: FieldName): string | null => {
    const city = clean(stop.city);
    const state = clean(stop.state)?.toUpperCase() ?? null;
    if (!city || !state) return null;
    if (!US_STATES.has(state)) warn('bad_state', field, `${label(field)}: "${state}" is not a US state code.`);
    return `${city}, ${state}`;
  };

  const zip = (raw: string | null, field: FieldName): string | null => {
    const z = clean(raw);
    if (z === null) return null;
    const m = z.match(/^(\d{5})(-\d{4})?$/);
    if (!m) warn('bad_zip', field, `${label(field)} "${z}" is not a ZIP code; it is left blank.`);
    return m?.[1] ?? null;
  };

  const vehicles: Vehicle[] = [];
  for (const v of x.vehicles) {
    const description = clean(v.description);
    const vin = normalizeVin(clean(v.vin) ?? '') || null;
    if (!description && !vin) continue;
    const name = description ?? 'Vehicle';
    const problem = vin ? vinProblem(vin) : null;
    if (problem) warn(`vin_${problem}`, 'vehicles', `${name}: VIN ${vin} ${VIN_PROBLEMS[problem]}`);
    vehicles.push({ description: name, vin });
  }
  if (vehicles.length === 0) warn('no_vehicles', 'vehicles', 'No vehicle was read from the document.');

  const reading: Reading = {
    orderRef: clean(x.orderId),
    brokerName: clean(x.brokerName),
    origin: place(x.pickup, 'origin'),
    destination: place(x.delivery, 'destination'),
    carrierPayCents: cents(x.carrierPay, 'carrierPayCents'),
    brokerFeeCents: cents(x.brokerFee, 'brokerFeeCents'),
    paymentTerms: clean(x.paymentTerms),
    pickupDate: date(x.pickup.date, 'pickupDate'),
    pickupName: clean(x.pickup.name),
    pickupAddress: clean(x.pickup.address),
    originZip: zip(x.pickup.zip, 'originZip'),
    deliveryDate: date(x.delivery.date, 'deliveryDate'),
    deliveryName: clean(x.delivery.name),
    deliveryAddress: clean(x.delivery.address),
    destinationZip: zip(x.delivery.zip, 'destinationZip'),
    vehicles,
  };

  if (reading.pickupDate && reading.deliveryDate && reading.deliveryDate < reading.pickupDate) {
    warn('dates_out_of_order', 'deliveryDate', 'The delivery date is before the pickup date.');
  }
  if (
    reading.carrierPayCents !== null &&
    reading.brokerFeeCents !== null &&
    reading.brokerFeeCents >= reading.carrierPayCents
  ) {
    warn('fee_exceeds_pay', 'brokerFeeCents', 'The broker fee is as large as the carrier pay.');
  }
  return { reading, findings };
}
