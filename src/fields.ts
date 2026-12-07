/**
 * The one list of what a document may say about a load, and what it may do with it.
 *
 * Each field carries a rule, and the rule decides everything downstream. The
 * preview and the SQL are built from this list, and a test holds the database
 * grants to it.
 *
 *   identity   What makes it this load (order number, broker, route). Set when a
 *              document creates the load; used to match later documents.
 *   protected  Money the carrier is owed. Set when a document creates the load.
 *              After that no document can change it: a difference is shown to a
 *              person and nothing is written.
 *   fillable   Details. A document may fill a blank, and never replaces a value.
 *
 * A new load cannot exist without its identity and its pay, so those fields are
 * also the required ones. Everything fillable may stay blank.
 */
export type Rule = 'identity' | 'protected' | 'fillable';
export type Kind = 'text' | 'money' | 'date';

interface FieldDef {
  column: string;
  label: string;
  rule: Rule;
  kind: Kind;
}

export const FIELDS = {
  orderRef: { column: 'order_ref', label: 'Order number', rule: 'identity', kind: 'text' },
  brokerName: { column: 'broker_name', label: 'Broker', rule: 'identity', kind: 'text' },
  origin: { column: 'origin', label: 'Pickup place', rule: 'identity', kind: 'text' },
  destination: { column: 'destination', label: 'Delivery place', rule: 'identity', kind: 'text' },
  carrierPayCents: { column: 'carrier_pay_cents', label: 'Carrier pay', rule: 'protected', kind: 'money' },
  brokerFeeCents: { column: 'broker_fee_cents', label: 'Broker fee', rule: 'fillable', kind: 'money' },
  paymentTerms: { column: 'payment_terms', label: 'Payment terms', rule: 'fillable', kind: 'text' },
  pickupDate: { column: 'pickup_date', label: 'Pickup date', rule: 'fillable', kind: 'date' },
  pickupName: { column: 'pickup_name', label: 'Pickup location', rule: 'fillable', kind: 'text' },
  pickupAddress: { column: 'pickup_address', label: 'Pickup address', rule: 'fillable', kind: 'text' },
  originZip: { column: 'origin_zip', label: 'Pickup ZIP', rule: 'fillable', kind: 'text' },
  deliveryDate: { column: 'delivery_date', label: 'Delivery date', rule: 'fillable', kind: 'date' },
  deliveryName: { column: 'delivery_name', label: 'Delivery location', rule: 'fillable', kind: 'text' },
  deliveryAddress: { column: 'delivery_address', label: 'Delivery address', rule: 'fillable', kind: 'text' },
  destinationZip: { column: 'destination_zip', label: 'Delivery ZIP', rule: 'fillable', kind: 'text' },
} as const satisfies Record<string, FieldDef>;

export type FieldName = keyof typeof FIELDS;
export type FieldValue = string | number | null;

/** Money is whole cents; text and dates are strings (a date stays "YYYY-MM-DD" end to end). */
type ValueOf<K extends Kind> = K extends 'money' ? number : string;
/** One value per field, each typed by its kind. */
export type FieldValues = { [F in FieldName]: ValueOf<(typeof FIELDS)[F]['kind']> | null };

export const FIELD_NAMES = Object.keys(FIELDS) as FieldName[];

const withRule = (...rules: Rule[]): FieldName[] => FIELD_NAMES.filter((f) => rules.includes(FIELDS[f].rule));

type MoneyField = { [F in FieldName]: (typeof FIELDS)[F]['kind'] extends 'money' ? F : never }[FieldName];
export const MONEY_FIELDS = FIELD_NAMES.filter((f): f is MoneyField => FIELDS[f].kind === 'money');
/** What a new load cannot be created without. */
export const REQUIRED_FIELDS = withRule('identity', 'protected');
/**
 * The only fields, and so the only columns, a document may ever update on a load
 * that already exists. The UPDATE statements are built from this list, and the
 * database grants are checked against it by a test.
 */
export const FILLABLE_FIELDS = withRule('fillable');
export const FILLABLE_COLUMNS: readonly string[] = FILLABLE_FIELDS.map((f) => FIELDS[f].column);

/**
 * How identity values are compared everywhere: letters and digits only, any case.
 * "KH-40652" is "kh 40652", and "HOUSTON,TX" is "Houston, TX". The database has
 * the same rule for order numbers (order_number_key, in the first migration).
 */
export const fold = (value: FieldValue): string =>
  String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');

/** Last words that do not make a different company: "Keelhaven Auto Logistics, LLC" is "Keelhaven Auto Logistics". */
const LEGAL_ENDINGS = new Set(['llc', 'inc', 'incorporated', 'corp', 'corporation', 'co', 'company', 'ltd', 'limited']);

/**
 * How a broker's name is compared: folded, without its legal ending. The form
 * of company is not compared, so "Acme Co" and "Acme Corp" are one name.
 */
export const brokerKey = (name: FieldValue): string => {
  const words = String(name ?? '')
    .split(/[\s,]+/)
    .map(fold)
    .filter(Boolean);
  let kept = words.length;
  while (kept > 1 && LEGAL_ENDINGS.has(words[kept - 1] ?? '')) kept--;
  return words.slice(0, kept).join('');
};
