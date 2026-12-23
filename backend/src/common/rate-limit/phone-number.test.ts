import { describe, expect, it } from 'vitest';
import { normalisePhone, phoneSpellings } from './phone-number';

const SPELLINGS = [
  '9876543210',
  '09876543210',
  '919876543210',
  '+919876543210',
  '00919876543210',
  '+91 9876543210',
  '+91 98765 43210',
  '+91-98765-43210',
  '+91 987-654-3210',
  '+9109876543210',
  '98765 43210'
];

describe('phone numbers', () => {
  it.each(SPELLINGS)('reads %s as the same ten digits, and looks it up among saved spellings', (spelling) => {
    expect(normalisePhone(` ${spelling} `)).toBe('9876543210');
    expect(phoneSpellings('9876543210')).toContain(spelling);
    expect(phoneSpellings(spelling)).toContain('9876543210');
  });

  it('keeps ten digits that start with 91 or 0, and numbers of other lengths', () => {
    expect(normalisePhone('9198765432')).toBe('9198765432');
    expect(normalisePhone('+1 987 654 3210')).toBe('19876543210');
    expect(phoneSpellings('+1 987 654 3210')).toEqual(['+1 987 654 3210', '19876543210', '+19876543210']);
  });
});
