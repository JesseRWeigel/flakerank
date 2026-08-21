import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { wilson, DEFAULTS } from '../src/rank.mjs';

const close = (a, b, eps = 1e-9) =>
  assert.ok(Math.abs(a - b) < eps, `${a} is not within ${eps} of ${b}`);

describe('wilson interval', () => {
  test('reproduces hand-computed bounds for 1 of 3', () => {
    const [lo, hi] = wilson(1, 3);
    close(lo, 0.06149031527616044, 1e-12);
    close(hi, 0.7923450448735121, 1e-12);
  });

  test('reproduces hand-computed bounds for 50 of 150', () => {
    const [lo, hi] = wilson(50, 150);
    close(lo, 0.2628864565745069, 1e-12);
    close(hi, 0.4121039231407327, 1e-12);
  });

  test('the same failure rate at different sample sizes gives different lower bounds', () => {
    const small = wilson(1, 3)[0];
    const large = wilson(50, 150)[0];
    close(1 / 3, 50 / 150);
    assert.ok(large > small * 4, `${large} should dwarf ${small}`);
  });

  test('the lower bound rises with evidence at a fixed rate', () => {
    let prev = -1;
    for (const n of [3, 6, 30, 150, 1500]) {
      const lo = wilson(n / 3, n)[0];
      assert.ok(lo > prev, `n=${n}: ${lo} should exceed ${prev}`);
      prev = lo;
    }
    assert.ok(prev < 1 / 3, 'the lower bound never reaches the observed rate');
  });

  test('no observations means no information', () => {
    assert.deepEqual(wilson(0, 0), [0, 1]);
  });

  test('zero failures gives a zero lower bound at any sample size', () => {
    for (const n of [1, 5, 500]) assert.equal(wilson(0, n)[0], 0);
  });

  test('all failures gives an upper bound of exactly one', () => {
    for (const n of [1, 5, 500]) assert.equal(wilson(n, n)[1], 1);
  });

  test('one failure in one run outscores a real 30% flake, which is why the interval alone cannot decide', () => {
    // 1/1 scores 0.2065 and 6/20 scores 0.1455. The Wilson bound punishes a small
    // sample, but a sample of one that failed still lands above the default
    // quarantine threshold. Only the bucket rule stops it: a test that failed every
    // run it ran is never flaky, whatever its interval says.
    assert.ok(wilson(1, 1)[0] > wilson(6, 20)[0]);
    assert.ok(wilson(1, 1)[0] > DEFAULTS.quarantineThreshold);
  });

  test('the interval always contains the observed rate', () => {
    for (let n = 1; n <= 40; n++) {
      for (let f = 0; f <= n; f++) {
        const [lo, hi] = wilson(f, n);
        const rate = f / n;
        assert.ok(lo <= rate + 1e-12 && rate <= hi + 1e-12, `${f}/${n} outside [${lo}, ${hi}]`);
      }
    }
  });

  test('bounds stay inside zero and one', () => {
    for (let n = 1; n <= 40; n++) {
      for (let f = 0; f <= n; f++) {
        const [lo, hi] = wilson(f, n);
        assert.ok(lo >= 0 && hi <= 1);
      }
    }
  });

  test('a wider z gives a wider interval', () => {
    const [lo1, hi1] = wilson(5, 20, 1.96);
    const [lo2, hi2] = wilson(5, 20, 2.576);
    assert.ok(lo2 < lo1 && hi2 > hi1);
  });

  test('the default z is the 95% two-sided quantile', () => {
    assert.equal(DEFAULTS.z, 1.96);
  });

  test('rejects impossible counts', () => {
    assert.throws(() => wilson(4, 3), RangeError);
    assert.throws(() => wilson(-1, 3), RangeError);
    assert.throws(() => wilson(1, -3), RangeError);
  });

  test('rejects non-integer counts rather than silently rounding', () => {
    assert.throws(() => wilson(1.5, 3), TypeError);
    assert.throws(() => wilson(1, 3.5), TypeError);
    assert.throws(() => wilson('1', 3), TypeError);
  });
});
