import { vinCheckDigit } from '../src/checks/vin.ts';
import type { Extraction } from '../src/schema.ts';

/**
 * Every sample document, as data. Each entry is both what gets drawn on the PDF
 * and the right answer for it, so the expected reading is known exactly and an
 * extraction can be scored field by field.
 *
 * All of it is made up: the companies, people, addresses, order numbers, VINs
 * and prices. Phone numbers are in the reserved fictional 555-01xx range and
 * email addresses use the reserved .example domain.
 */

/** A VIN with a correct check digit, from 16 characters (the check digit is inserted at position 9). */
export function makeVin(sixteen: string): string {
  const draft = `${sixteen.slice(0, 8)}0${sixteen.slice(8)}`;
  return `${sixteen.slice(0, 8)}${vinCheckDigit(draft)}${sixteen.slice(8)}`;
}

export interface Party {
  name: string;
  lines: string[];
}

export interface SampleDoc {
  file: string;
  layout: 'confirmation' | 'table' | 'dispatch';
  /** What the demo shows with this document. */
  shows: string;
  title: string;
  issued: string;
  broker: Party;
  /** How each date is printed, so the reading has to normalise it. */
  printed: { pickupDate: string; deliveryDate: string };
  pickupContact: string;
  deliveryContact: string;
  /** Extra lines drawn in the money box, above the carrier pay. */
  moneyLines?: [label: string, amount: string][];
  /** A price per vehicle, for the table layout. */
  perVehicle?: string[];
  notes: string[];
  /** The right answer. */
  expected: Extraction;
}

export const CARRIER: Party = {
  name: 'Prairie Road Auto Carriers LLC',
  lines: ['Houston, TX', 'dispatch@prairieroad.example', '(713) 555-0142'],
};

const KEELHAVEN: Party = {
  name: 'Keelhaven Auto Logistics',
  lines: ['410 Example Commerce Blvd, Suite 200', 'Tampa, FL 33602', 'dispatch@keelhaven.example', '(813) 555-0118'],
};
const TALLPINE: Party = {
  name: 'Tallpine Vehicle Logistics',
  lines: ['77 Sample Ridge Rd', 'Boise, ID 83702', 'loads@tallpine.example', '(208) 555-0163'],
};
const REDROCK: Party = {
  name: 'Redrock Auto Dispatch',
  lines: ['Phoenix, AZ', 'ops@redrock.example', '(602) 555-0107'],
};
const FERNHOLLOW: Party = {
  name: 'Fernhollow Carhaul Brokers',
  lines: ['Lexington, KY', 'desk@fernhollow.example', '(859) 555-0175'],
};

/** One character of this VIN is deliberately wrong on the page, so its check digit fails. */
const TYPO_VIN = (() => {
  const good = makeVin('1FTFW1E5XNFA0312');
  return `${good.slice(0, 12)}${good[12] === '7' ? '1' : '7'}${good.slice(13)}`;
})();

export const SAMPLES: SampleDoc[] = [
  {
    file: '01-keelhaven-rate-confirmation.pdf',
    layout: 'confirmation',
    shows: 'A clean document for an order that is not on file: a new load.',
    title: 'RATE CONFIRMATION',
    issued: 'December 7, 2026',
    broker: KEELHAVEN,
    printed: { pickupDate: 'Dec 9, 2026', deliveryDate: 'Dec 12, 2026' },
    pickupContact: 'Contact: Dana R., (210) 555-0131',
    deliveryContact: 'Contact: Front desk, (303) 555-0190',
    notes: ['Vehicle runs and drives. Keys with the gate office.', 'Call the delivery location one hour ahead.'],
    expected: {
      orderId: 'KH-40652',
      brokerName: 'Keelhaven Auto Logistics',
      vehicles: [{ description: '2021 Toyota Camry', vin: makeVin('4T1G11AKXMU01234') }],
      pickup: {
        name: 'Alamo Sample Auto Auction',
        address: '1200 Example Pkwy',
        city: 'San Antonio',
        state: 'TX',
        zip: '78219',
        date: '2026-12-09',
      },
      delivery: {
        name: 'Front Range Sample Motors',
        address: '845 Test Ave',
        city: 'Denver',
        state: 'CO',
        zip: '80216',
        date: '2026-12-12',
      },
      carrierPay: 1150,
      brokerFee: null,
      paymentTerms: 'ACH, 5 business days after delivery',
    },
  },
  {
    file: '02-tallpine-three-vehicles.pdf',
    layout: 'table',
    shows: 'Three vehicles. One VIN is mistyped on the page, and its check digit gives it away.',
    title: 'Carrier Rate Confirmation',
    issued: '12/07/2026',
    broker: TALLPINE,
    printed: { pickupDate: '12/10/2026', deliveryDate: '12/13/2026' },
    pickupContact: 'Ask for: Marcus (yard), 713-555-0155',
    deliveryContact: 'Ask for: Receiving, 404-555-0122',
    perVehicle: ['$800.00', '$800.00', '$800.00'],
    notes: ['All units run. One key per unit.'],
    expected: {
      orderId: 'TP-118845',
      brokerName: 'Tallpine Vehicle Logistics',
      vehicles: [
        { description: '2022 Honda CR-V', vin: makeVin('2HKRW2H5XNH60456') },
        { description: '2022 Ford F-150', vin: TYPO_VIN },
        { description: '2020 Chevrolet Malibu', vin: makeVin('1G1ZD5STXLF07891') },
      ],
      pickup: {
        name: 'Bayou Sample Wholesale Yard',
        address: '9400 Sample Freight Rd',
        city: 'Houston',
        state: 'TX',
        zip: '77029',
        date: '2026-12-10',
      },
      delivery: {
        name: 'Peachtree Example Auto Group',
        address: '3120 Example Industrial Way',
        city: 'Atlanta',
        state: 'GA',
        zip: '30318',
        date: '2026-12-13',
      },
      carrierPay: 2400,
      brokerFee: null,
      paymentTerms: 'Check on delivery',
    },
  },
  {
    file: '03-redrock-dispatch-sheet.pdf',
    layout: 'dispatch',
    shows: 'The paperwork for a load booked by phone: it fills the blanks and replaces nothing.',
    title: 'DISPATCH SHEET',
    issued: '12/06/2026',
    broker: REDROCK,
    printed: { pickupDate: '12/08/2026', deliveryDate: '12/10/2026' },
    pickupContact: 'PU CONTACT: Lot attendant 214-555-0109',
    deliveryContact: 'DEL CONTACT: Priya (service) 816-555-0148',
    notes: ['Second unit is inoperable. Winch required.'],
    expected: {
      orderId: 'RR-58213',
      brokerName: 'Redrock Auto Dispatch',
      vehicles: [
        { description: '2019 Nissan Altima', vin: makeVin('1N4BL4BVXKC12345') },
        { description: '2017 Jeep Cherokee', vin: makeVin('1C4PJMCBXHW56789') },
      ],
      pickup: {
        name: 'Trinity Sample Auto Auction',
        address: '2200 Example Loop',
        city: 'Dallas',
        state: 'TX',
        zip: '75212',
        date: '2026-12-08',
      },
      delivery: {
        name: 'Heartland Test Motors',
        address: '615 Sample Station Dr',
        city: 'Kansas City',
        state: 'MO',
        zip: '64120',
        date: '2026-12-10',
      },
      carrierPay: 1350,
      brokerFee: null,
      paymentTerms: 'COD - cash or certified funds',
    },
  },
  {
    file: '04-keelhaven-revised-rate.pdf',
    layout: 'confirmation',
    shows: 'A revised confirmation with a lower rate than the load on file. Pay is not changed.',
    title: 'RATE CONFIRMATION (REVISED)',
    issued: 'December 7, 2026',
    broker: KEELHAVEN,
    printed: { pickupDate: 'Dec 8, 2026', deliveryDate: 'Dec 11, 2026' },
    pickupContact: 'Contact: Gate office, (713) 555-0166',
    deliveryContact: 'Contact: Luis M., (312) 555-0184',
    notes: ['This revision replaces the confirmation issued December 4, 2026.'],
    expected: {
      orderId: 'KH-40718',
      brokerName: 'Keelhaven Auto Logistics',
      vehicles: [{ description: '2023 Kia Telluride', vin: makeVin('5XYP5DHCXPG34567') }],
      pickup: {
        name: 'Gulf Sample Auto Auction',
        address: '16500 Example Port Rd',
        city: 'Houston',
        state: 'TX',
        zip: '77015',
        date: '2026-12-08',
      },
      delivery: {
        name: 'Lakeshore Example Imports',
        address: '2750 Test Halsted St',
        city: 'Chicago',
        state: 'IL',
        zip: '60608',
        date: '2026-12-11',
      },
      carrierPay: 1650,
      brokerFee: null,
      paymentTerms: 'ACH, 5 business days after delivery',
    },
  },
  {
    file: '05-fernhollow-second-leg.pdf',
    layout: 'dispatch',
    shows: 'An order number that is on file, on a route that continues it: a second leg, not a duplicate.',
    title: 'DISPATCH SHEET',
    issued: '12/07/2026',
    broker: FERNHOLLOW,
    printed: { pickupDate: '12/11/2026', deliveryDate: '12/12/2026' },
    pickupContact: 'PU CONTACT: Terminal desk 901-555-0113',
    deliveryContact: 'DEL CONTACT: Owner will meet driver 502-555-0177',
    notes: ['LEG 2 OF 2. Unit was dropped at the Memphis terminal by the first carrier.'],
    expected: {
      orderId: 'FH-7730',
      brokerName: 'Fernhollow Carhaul Brokers',
      vehicles: [{ description: '2018 Subaru Outback', vin: makeVin('4S4BSANCXJ323456') }],
      pickup: {
        name: 'Riverbend Sample Terminal',
        address: '480 Example Wharf St',
        city: 'Memphis',
        state: 'TN',
        zip: '38106',
        date: '2026-12-11',
      },
      delivery: {
        name: null,
        address: '1908 Test Orchard Ln',
        city: 'Louisville',
        state: 'KY',
        zip: '40218',
        date: '2026-12-12',
      },
      carrierPay: 450,
      brokerFee: null,
      paymentTerms: 'Zelle on delivery',
    },
  },
  {
    file: '06-tallpine-customer-price.pdf',
    layout: 'table',
    shows: 'Three amounts on one page: the customer price, the broker fee and the carrier pay.',
    title: 'Carrier Rate Confirmation',
    issued: '12/07/2026',
    broker: TALLPINE,
    printed: { pickupDate: '12/14/2026', deliveryDate: '12/17/2026' },
    pickupContact: 'Ask for: Sales office, 512-555-0126',
    deliveryContact: 'Ask for: Jordan, 615-555-0139',
    moneyLines: [
      ['Customer price', '$1,900.00'],
      ['Broker fee (deducted)', '$250.00'],
    ],
    perVehicle: ['$1,650.00'],
    notes: ['Enclosed trailer not required.'],
    expected: {
      orderId: 'TP-118902',
      brokerName: 'Tallpine Vehicle Logistics',
      vehicles: [{ description: '2024 Tesla Model Y', vin: makeVin('7SAYGDEEXRF45678') }],
      pickup: {
        name: 'Hill Country Example Autos',
        address: '5300 Sample Lamar Blvd',
        city: 'Austin',
        state: 'TX',
        zip: '78751',
        date: '2026-12-14',
      },
      delivery: {
        name: 'Cumberland Test Auto Sales',
        address: '1410 Example Pike',
        city: 'Nashville',
        state: 'TN',
        zip: '37210',
        date: '2026-12-17',
      },
      carrierPay: 1650,
      brokerFee: 250,
      paymentTerms: 'ACH, 2 business days after delivery',
    },
  },
  {
    file: '07-redrock-date-typo.pdf',
    layout: 'dispatch',
    shows: 'The delivery date printed on the page is before the pickup date.',
    title: 'DISPATCH SHEET',
    issued: '12/07/2026',
    broker: REDROCK,
    printed: { pickupDate: '12/15/2026', deliveryDate: '12/13/2026' },
    pickupContact: 'PU CONTACT: Fleet office 405-555-0151',
    deliveryContact: 'DEL CONTACT: Parts counter 316-555-0194',
    notes: ['Runs and drives.'],
    expected: {
      orderId: 'RR-58377',
      brokerName: 'Redrock Auto Dispatch',
      vehicles: [{ description: '2020 Ram 1500', vin: makeVin('1C6SRFFTXLN67890') }],
      pickup: {
        name: 'Red Dirt Sample Fleet Sales',
        address: '7100 Example Reno Ave',
        city: 'Oklahoma City',
        state: 'OK',
        zip: '73127',
        date: '2026-12-15',
      },
      delivery: {
        name: 'Prairie Test Truck Center',
        address: '3300 Sample Kellogg Dr',
        city: 'Wichita',
        state: 'KS',
        zip: '67218',
        date: '2026-12-13',
      },
      carrierPay: 500,
      brokerFee: null,
      paymentTerms: 'COD - cash or certified funds',
    },
  },
];

export interface SampleEmail {
  file: string;
  shows: string;
  from: string;
  subject: string;
  body: string;
  /** Sample PDFs attached, by file name. */
  attach: string[];
  /** Also attach a small image, as a mail client's signature would. */
  withSignatureImage: boolean;
}

export const EMAILS: SampleEmail[] = [
  {
    file: '08-email-forwarded-confirmation.eml',
    shows: 'An email carrying document 01 again: the same file is recognised, not read twice.',
    from: 'dispatch@keelhaven.example',
    subject: 'Fwd: Rate confirmation KH-40652',
    body: 'Hello,\n\nResending the rate confirmation for KH-40652 in case the first copy did not arrive.\n\nThank you,\nKeelhaven dispatch\n',
    attach: ['01-keelhaven-rate-confirmation.pdf'],
    withSignatureImage: false,
  },
  {
    file: '09-email-two-attachments.eml',
    shows: 'An email with a PDF and a signature image: the PDF is read, the image is listed as skipped.',
    from: 'ops@redrock.example',
    subject: 'Dispatch RR-58377 OKC to Wichita',
    body: 'Dispatch sheet attached. Please confirm pickup.\n\nRedrock ops\n',
    attach: ['07-redrock-date-typo.pdf'],
    withSignatureImage: true,
  },
];
