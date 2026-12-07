/**
 * The instruction that goes with the PDF. The schema (src/schema.ts) fixes the
 * shape of the answer; this fixes its meaning: which of two amounts is the
 * carrier's pay, which company is the broker, and that a blank beats a guess.
 */
export const PROMPT = `This document is an auto transport load document: a broker's rate confirmation, a dispatch sheet, or an order printout.

Extract the load's details. Rules:
- carrierPay is the total the CARRIER (the trucking company) is paid to haul the load: the "carrier pay", "total pay" or rate confirmation amount. It is not the price the end customer paid the broker.
- brokerFee only if the document separately states a fee the carrier owes or that was deducted.
- brokerName is the company the carrier is working for on this load (the broker or shipper), not the carrier itself.
- One vehicles entry per vehicle on the load. Copy each VIN exactly as printed, even if it looks wrong.
- pickup.name and delivery.name are the business or location at that stop (an auction, dealer or yard), never a contact person.
- pickup.address and delivery.address are the street line only, without city, state or ZIP.
- Dates as YYYY-MM-DD. Prefer the scheduled pickup and delivery dates when actual dates are absent.
- Use null for anything the document does not state. Never guess, and never compute a value the document does not print.`;
