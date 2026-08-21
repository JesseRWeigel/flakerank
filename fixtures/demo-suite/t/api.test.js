import { describe, test, expect } from 'vitest';

const RUN = Number(process.env.FLAKERANK_RUN ?? '0');

describe('api', () => {
  // Fails five of six. Lower bound 0.4365, the top of the ranking.
  test('handles a 500 from upstream', () => {
    if ([1, 2, 5, 6, 7].includes(RUN)) throw new Error('upstream returned 500, retry budget exhausted');
    expect(true).toBe(true);
  });

  test('sums line items', () => {
    expect([1, 2, 3].reduce((a, b) => a + b, 0)).toBe(6);
  });

  // Never runs at all, so there is no evidence either way and no bucket to put it in.
  test.skip('sorts results by relevance', () => {
    expect(true).toBe(true);
  });

  // Fails every single run. Broken, not flaky, and never quarantined: hiding it would
  // hide a test that is telling the truth every time it runs.
  test('parses the v2 receipt', () => {
    throw new TypeError("cannot read properties of undefined (reading 'lineItems')");
  });
});

// Present in the first run only, and it failed. One observation, one failure: the rate
// is 100% and the evidence is nothing.
if (RUN === 1) {
  test('parses the v1 receipt', () => {
    throw new Error('v1 receipts are no longer supported');
  });
}

// Renamed between run 3 and run 5. To the ranker this is one test disappearing and a
// different test appearing, which is exactly what a deletion also looks like.
test(RUN <= 3 ? 'applies the coupon' : 'applies the coupon code', () => {
  if (RUN === 2) throw new Error('coupon service returned a stale total');
  expect(true).toBe(true);
});
