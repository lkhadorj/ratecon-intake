import { describe, expect, it } from 'vitest';
import { amountsIn, groundingFindings, printsOrderNumber } from '../src/checks/grounding.ts';
import { toReading } from '../src/reading.ts';
import { extraction, VALID_VIN } from './helpers/documents.ts';

const PAGE = `Keelhaven Auto Logistics  RATE CONFIRMATION
Order No. KH-40652   Issued December 7, 2026
2021 Toyota Camry  VIN ${VALID_VIN}
Customer price $1,900.00  Broker fee (deducted) $250.00
Total carrier pay: $1,650.00, due 5 business days after delivery.`;

const read = (overrides: Parameters<typeof extraction>[0]) =>
  toReading(extraction({ orderId: 'KH-40652', carrierPay: 1650, brokerFee: 250, ...overrides })).reading;

describe('amountsIn', () => {
  it('reads amounts the ways documents print money', () => {
    const cents = amountsIn('Pay $1,850.00 or USD 1850 or $1,850.5; fee 75.00. Total: $12,000, net.');
    expect([...cents].sort((a, b) => a - b)).toEqual([7500, 185000, 185050, 1200000]);
  });

  it('reads an amount with USD behind it', () => {
    expect(amountsIn('Linehaul 1650 USD, fuel 85.5 USD, total 1,735.50USD')).toEqual(new Set([165000, 8550, 173550]));
    // ...but not the end of an order number that happens to stand in front of "USD".
    expect(amountsIn('Order KH-1650 USD')).toEqual(new Set());
  });

  it('does not find an amount inside a longer number', () => {
    expect(amountsIn('Total $21,850.00')).not.toContain(185000);
    expect(amountsIn('Ref 118500')).not.toContain(185000);
  });

  it('does not take a bare run of digits for money', () => {
    // A phone number, a ZIP, two dates, a VIN, an order number, payment terms and a version.
    const page =
      '(713) 555-1650 Houston, TX 77029 Issued 2026-12-07 or 12.07.2026 VIN 1HGCM82633A004352 Order LD-2400 Net 30 v1.25';
    expect(amountsIn(page)).toEqual(new Set());
    // The same with a typeset dash in front, where a hyphen would be, or inside what follows a dollar sign.
    expect(amountsIn('Ref KH–1650.00')).toEqual(new Set());
    expect(amountsIn('Lot $1–650')).toEqual(new Set());
  });

  it('reads an amount with a minus sign in front of it', () => {
    expect(amountsIn('Total –1,650.00 and fee -75.00')).toEqual(new Set([165000, 7500]));
  });
});

describe('printsOrderNumber', () => {
  it('finds the number as printed, whatever its case or spacing', () => {
    // The last two are typeset dashes: an en dash and a non-breaking hyphen.
    const pages = ['Order KH-40652.', 'ORDER: kh 40652', 'Load #KH - 40652\nIssued', 'KH40652', 'KH–40652', 'KH‑40652'];
    for (const printed of pages) expect(printsOrderNumber(printed, 'KH-40652'), printed).toBe(true);
  });

  it('does not find it inside a longer number, or with a part missing', () => {
    for (const printed of ['Order KH-406521', 'Order XKH-40652', 'Order KH-40652-B', 'Order 40652']) {
      expect(printsOrderNumber(printed, 'KH-40652'), printed).toBe(false);
    }
    for (const read of ['KH-4065', '40652', '40', 'H-40652', '--', '']) {
      expect(printsOrderNumber('Order KH-40652 issued', read), read).toBe(false);
    }
    // A prefix joined by an underscore or a typeset dash is still part of the number.
    for (const printed of ['PO_40652', 'KH–40652', '40652_B', '40652‑B']) {
      expect(printsOrderNumber(printed, '40652'), printed).toBe(false);
    }
  });

  it('cannot tell a prefix set off by a space from a label, which the plan covers with a warning', () => {
    expect(printsOrderNumber('Order KH 40652', '40652')).toBe(true);
    expect(printsOrderNumber('Order No 40652', '40652')).toBe(true);
  });
});

describe('groundingFindings', () => {
  it('passes a reading whose values are all on the page', () => {
    expect(groundingFindings(read({}), PAGE)).toEqual([]);
  });

  it('blocks an order number that is not on the page', () => {
    const findings = groundingFindings(read({ orderId: 'KH-40653' }), PAGE);
    expect(findings).toEqual([expect.objectContaining({ field: 'orderRef', severity: 'block' })]);
  });

  it('blocks money that is not on the page, including a total the model added up itself', () => {
    const invented = groundingFindings(read({ carrierPay: 1700 }), PAGE);
    expect(invented).toEqual([expect.objectContaining({ field: 'carrierPayCents', severity: 'block' })]);
    const computed = groundingFindings(read({ brokerFee: 2150 }), PAGE);
    expect(computed).toEqual([expect.objectContaining({ field: 'brokerFeeCents', severity: 'block' })]);
  });

  it('is not satisfied by the same digits printed as something that is not money', () => {
    // 2 x $850.00 = 1700 is not printed, but "1700" is: in the order number and in a street address.
    const page = `${PAGE.replace('KH-40652', 'LD-1700')}\nDeliver to 1700 Example Rd`;
    const findings = groundingFindings(read({ orderId: 'LD-1700', carrierPay: 1700 }), page);
    expect(findings).toEqual([expect.objectContaining({ field: 'carrierPayCents', severity: 'block' })]);
  });

  it('warns about a VIN that is not on the page', () => {
    const other = `${VALID_VIN.slice(0, 16)}${VALID_VIN[16] === '1' ? '2' : '1'}`;
    const findings = groundingFindings(read({ vehicles: [{ description: 'Camry', vin: other }] }), PAGE);
    expect(findings).toEqual([expect.objectContaining({ field: 'vehicles', severity: 'warn' })]);
  });

  it('finds an order number or VIN however the page spaces it', () => {
    const spaced = PAGE.replace('KH-40652', 'KH - 40652').replace(VALID_VIN, VALID_VIN.split('').join(' '));
    expect(groundingFindings(read({}), spaced)).toEqual([]);
  });

  it('says it could not check a scan, instead of passing it', () => {
    for (const text of [null, '', '  \n ']) {
      expect(groundingFindings(read({}), text)).toEqual([expect.objectContaining({ code: 'no_text_layer' })]);
    }
  });
});
