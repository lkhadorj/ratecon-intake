import { describe, expect, it } from 'vitest';
import { makeVin } from '../scripts/sample-data.ts';
import { vinCheckDigit, vinProblem } from '../src/checks/vin.ts';

describe('VIN check digit', () => {
  it('accepts well-known valid VINs', () => {
    expect(vinProblem('1HGCM82633A004352')).toBeNull();
    expect(vinProblem('11111111111111111')).toBeNull();
    expect(vinProblem('1M8GDM9AXKP042788')).toBeNull(); // a check digit of X
  });

  it('computes the digit the other 16 characters call for', () => {
    expect(vinCheckDigit('1HGCM82603A004352')).toBe('3');
    expect(vinCheckDigit('1M8GDM9A0KP042788')).toBe('X');
  });

  it('catches a wrong character at every position', () => {
    const good = '1HGCM82633A004352';
    for (let i = 0; i < good.length; i++) {
      if (i === 8) continue; // the check digit itself is covered below
      // G, P, X and 7 all count as 7, so swapping one for another is the one typo the digit cannot see.
      const wrong = '7GPX'.includes(good[i] ?? '') ? '4' : '7';
      const typo = `${good.slice(0, i)}${wrong}${good.slice(i + 1)}`;
      expect(vinProblem(typo), `position ${i + 1}`).toBe('check_digit');
    }
    expect(vinProblem('1HGCM82643A004352')).toBe('check_digit');
  });

  it('names the other ways a VIN can be wrong', () => {
    expect(vinProblem('1HGCM82633A00435')).toBe('length');
    expect(vinProblem('1HGCM82633A00435O')).toBe('characters'); // the letter O is never used
  });

  it('the sample generator builds VINs that pass', () => {
    expect(vinProblem(makeVin('4T1G11AKXMU01234'))).toBeNull();
  });
});
