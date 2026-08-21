// A deliberately flaky suite. Which tests fail is a function of FLAKERANK_RUN, so the
// same seven runs reproduce anywhere. Real flakes are not reproducible; that is the
// only thing this fixture cannot imitate, and the ranker never depends on it.
import { describe, test, expect } from 'vitest';

const RUN = Number(process.env.FLAKERANK_RUN ?? '0');

describe('checkout', () => {
  test('renders the total', () => {
    expect(1999 + 500).toBe(2499);
  });

  // Fails in four of the six usable runs. Wilson lower bound 0.3000, above the
  // default quarantine threshold, so this one ends up in the patch.
  test('retries the payment webhook', () => {
    if ([2, 3, 6, 7].includes(RUN)) throw new Error('payment webhook timed out after 2000ms');
    expect(true).toBe(true);
  });

  // Fails once. One failure is not evidence: lower bound 0.0301, no quarantine.
  test('formats currency', () => {
    if (RUN === 5) throw new Error('locale data was not loaded yet');
    expect(true).toBe(true);
  });
});
