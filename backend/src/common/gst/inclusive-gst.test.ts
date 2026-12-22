import { describe, expect, it } from 'vitest';
import { buildOrderGstTaxLines, computeInclusiveGstSplit } from './inclusive-gst';

const line = (name: string, lineTotalPaise: number, taxRatePercent: number, discountEligible?: boolean) => ({
  name,
  hsnCode: '',
  quantity: 1,
  unitPricePaise: lineTotalPaise,
  lineTotalPaise,
  taxRatePercent,
  ...(discountEligible === undefined ? {} : { discountEligible })
});

describe('buildOrderGstTaxLines discount scope', () => {
  it('leaves lines outside the coupon at full value and still reconciles exactly', () => {
    const lines = buildOrderGstTaxLines({
      items: [line('A', 60000, 5, true), line('B', 40000, 18, false)],
      discountPaise: 10000,
      isInterState: true
    });
    expect(lines.map((row) => row.lineTotalPaise)).toEqual([50000, 40000]);
    expect(lines[1]).toMatchObject({ igstPaise: 6102 });
  });

  it('spreads the discount over every line when the covered ones cannot absorb it', () => {
    const lines = buildOrderGstTaxLines({
      items: [line('A', 5000, 5, true), line('B', 95000, 18, false)],
      discountPaise: 10000,
      isInterState: false
    });
    expect(lines.map((row) => row.lineTotalPaise)).toEqual([4500, 85500]);
  });

  it('carves a fractional slab exactly', () => {
    expect(computeInclusiveGstSplit(100250, 0.25, true)).toEqual({
      taxableValuePaise: 100000,
      cgstPaise: 0,
      sgstPaise: 0,
      igstPaise: 250
    });
  });
});
