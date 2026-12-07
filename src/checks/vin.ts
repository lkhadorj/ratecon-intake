/**
 * VIN check digit (49 CFR 565.15). Position 9 of a 17-character VIN is computed
 * from the other 16, so most misread or mistyped characters are caught by
 * arithmetic, with no lookup and no model.
 *
 * Two limits. A swap between characters that share a value in the table below
 * (A, J and 1, or G, P, X and 7) leaves the sum unchanged and is not seen. And the
 * check digit is a North American rule: a vehicle built for another market may
 * carry a VIN that fails it, which is why a failure is a warning for a person to
 * look at and never stops a document.
 */
const VALUES: Record<string, number> = {
  A: 1,
  B: 2,
  C: 3,
  D: 4,
  E: 5,
  F: 6,
  G: 7,
  H: 8,
  J: 1,
  K: 2,
  L: 3,
  M: 4,
  N: 5,
  P: 7,
  R: 9,
  S: 2,
  T: 3,
  U: 4,
  V: 5,
  W: 6,
  X: 7,
  Y: 8,
  Z: 9,
};
const WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];

export type VinProblem = 'length' | 'characters' | 'check_digit';

/** A VIN as it is compared everywhere: upper case, with no spaces or dashes of any kind. */
export const normalizeVin = (raw: string): string => raw.toUpperCase().replace(/[\s\p{Pd}]/gu, '');

/** The check digit the first eight and last eight characters call for. */
export function vinCheckDigit(vin: string): string | null {
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    const c = vin[i];
    if (c === undefined) return null;
    const value = c >= '0' && c <= '9' ? Number(c) : VALUES[c];
    if (value === undefined) return null;
    sum += value * (WEIGHTS[i] ?? 0);
  }
  const remainder = sum % 11;
  return remainder === 10 ? 'X' : String(remainder);
}

/** Null when the VIN is well formed; otherwise what is wrong with it. Expects a normalized VIN. */
export function vinProblem(vin: string): VinProblem | null {
  if (vin.length !== 17) return 'length';
  const expected = vinCheckDigit(vin);
  if (expected === null) return 'characters'; // I, O and Q are never used in a VIN
  return vin[8] === expected ? null : 'check_digit';
}
