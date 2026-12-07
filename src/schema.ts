import { z } from 'zod';

/**
 * What the model is asked to return for one rate confirmation.
 *
 * This is the only shape the model can produce: the API constrains its output to
 * this schema, and the same schema parses the answer again on our side. Every
 * field the document may not state is nullable, so "not on the page" has an
 * honest answer and the model is never pushed to invent one.
 */
const Stop = z.object({
  name: z
    .string()
    .nullable()
    .describe('Business or location at this stop (an auction, dealer or yard), never a contact person'),
  address: z.string().nullable().describe('Street line only, e.g. "1200 Example Rd" (no city, state or ZIP)'),
  city: z.string().nullable(),
  state: z.string().nullable().describe('2-letter US state code'),
  zip: z.string().nullable(),
  date: z.string().nullable().describe('YYYY-MM-DD'),
});

export const Extraction = z.object({
  orderId: z.string().nullable().describe("The broker's load or order number for this shipment"),
  brokerName: z
    .string()
    .nullable()
    .describe('The company the carrier is working for on this load (broker or shipper), not the carrier'),
  vehicles: z.array(
    z.object({
      description: z.string().describe('Year, make and model, e.g. "2021 Toyota Camry"'),
      vin: z.string().nullable(),
    }),
  ),
  pickup: Stop,
  delivery: Stop,
  carrierPay: z.number().nullable().describe('Total the CARRIER is paid for the load, in dollars'),
  brokerFee: z.number().nullable().describe('Broker fee in dollars, only if the document states one separately'),
  paymentTerms: z.string().nullable().describe('e.g. "ACH, 5 business days" or "Cash on delivery"'),
});
export type Extraction = z.infer<typeof Extraction>;
