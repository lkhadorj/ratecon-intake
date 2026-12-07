import { FIELDS, MONEY_FIELDS } from '../fields.ts';
import { dollars, type Finding, type Reading } from '../reading.ts';
import { normalizeVin } from './vin.ts';

/**
 * Grounding: is each exact value the model returned actually printed in the document?
 *
 * The check reads the PDF's own text layer, with no model involved, and looks for
 * the three values where a made-up or misread answer costs the most: the order
 * number, every dollar amount, and every VIN. A value that is nowhere on the page
 * is a block (order number, money) or a warning (VIN).
 *
 * What this cannot catch: a real value put in the wrong field (the customer price
 * returned as the carrier pay). The preview and the write-protection on pay are
 * there for that.
 */

/** Below this much text a PDF is treated as a scan with no usable text layer. */
const MIN_TEXT = 40;

/**
 * An amount counts as printed money only when the page writes it as money:
 *   - with a dollar sign or "USD" in front ("$1,650", "USD 1650.5"),
 *   - with "USD" behind it ("1650 USD"), or
 *   - with cents, standing on its own ("1,650.00").
 * A bare run of digits does not count. A ZIP code, a phone number, a date or the
 * digits inside an order number would otherwise "confirm" almost any amount.
 * (`\p{Pd}` is every kind of dash, the plain hyphen included. A dash joined to
 * a word in front, as in "KH-1650.00", makes the digits part of that word; a
 * dash standing alone, as in "Total -1,650.00", is only a minus sign.)
 */
const NUMBER = String.raw`\d{1,3}(?:,\d{3})+|\d+`;
const NOT_INSIDE = String.raw`(?<![\w$.,/#(]|[\w)]\p{Pd})`;
const MONEY = new RegExp(
  [
    String.raw`(?:\$|\bUSD)\s?(?<marked>${NUMBER})(?:\.(?<markedCents>\d{1,2}))?(?!\d|[.,\p{Pd}]\d)`,
    String.raw`${NOT_INSIDE}(?<before>${NUMBER})(?:\.(?<beforeCents>\d{1,2}))?\s?USD\b`,
    String.raw`${NOT_INSIDE}(?<plain>${NUMBER})\.(?<plainCents>\d{2})(?![\w/\p{Pd}]|[.,]\d)`,
  ].join('|'),
  'giu',
);

/** Every amount printed as money in the text, in cents. */
export function amountsIn(text: string): Set<number> {
  const amounts = new Set<number>();
  for (const { groups = {} } of text.matchAll(MONEY)) {
    const whole = Number((groups.marked ?? groups.before ?? groups.plain ?? '').replaceAll(',', ''));
    const cents = groups.markedCents ?? groups.beforeCents ?? groups.plainCents ?? '';
    amounts.add(whole * 100 + Number(cents.padEnd(2, '0')));
  }
  return amounts;
}

/** A letter, a digit or an underscore: what a longer number or word would continue with. */
const IN_WORD = String.raw`[\p{L}\p{N}_]`;

/**
 * Is this order number printed on the page as a whole number of its own? Case,
 * spaces and dashes of any kind inside it are ignored, so "KH - 40652" is
 * "KH-40652". A piece of a longer one is not a match: "KH-4065" and "40652" are
 * not printed on a page that says "KH-40652" or "PO_40652".
 *
 * What this cannot tell apart: a prefix set off by a space ("KH 40652") from a
 * label in front of the number ("No. 40652"). The plan warns when a number that
 * is not on file is part of one that is.
 */
export function printsOrderNumber(text: string, orderRef: string): boolean {
  const characters = [...orderRef.replace(/[\s\p{Pd}]/gu, '')];
  if (!characters.some((c) => /[a-z0-9]/i.test(c))) return false;
  const body = characters.map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(String.raw`[\s\p{Pd}]*`);
  const pattern = `(?<!${IN_WORD}|${IN_WORD}\\p{Pd})${body}(?!${IN_WORD}|\\p{Pd}${IN_WORD})`;
  return new RegExp(pattern, 'iu').test(text);
}

export function groundingFindings(reading: Reading, text: string | null): Finding[] {
  if (text === null || text.replace(/\s/g, '').length < MIN_TEXT) {
    return [
      {
        code: 'no_text_layer',
        severity: 'warn',
        field: null,
        message: 'This PDF has no text layer (a scan), so the values could not be checked against it.',
      },
    ];
  }
  const findings: Finding[] = [];
  const missing = (severity: Finding['severity'], field: string, what: string) =>
    findings.push({ code: 'not_in_document', severity, field, message: `${what} does not appear in the document.` });

  if (reading.orderRef && !printsOrderNumber(text, reading.orderRef)) {
    missing('block', 'orderRef', `Order number "${reading.orderRef}"`);
  }
  const amounts = amountsIn(text);
  for (const field of MONEY_FIELDS) {
    const cents = reading[field];
    if (cents !== null && !amounts.has(cents)) {
      missing('block', field, `${FIELDS[field].label} ${dollars(cents)}`);
    }
  }
  const squeezed = normalizeVin(text);
  for (const v of reading.vehicles) {
    if (v.vin && !squeezed.includes(v.vin)) missing('warn', 'vehicles', `${v.description}: VIN ${v.vin}`);
  }
  return findings;
}
