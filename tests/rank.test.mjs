import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { rank, classify, bigramDice, findSuspectRuns, testKey, BUCKETS, DEFAULTS } from '../src/rank.mjs';
import { normaliseRun, RUN_SCHEMA } from '../src/history.mjs';

function mkRun(id, entries, over = {}) {
  return normaliseRun({
    schema: RUN_SCHEMA,
    runId: String(id),
    status: entries.some((e) => e[1] === 'failed') ? 'failed' : 'passed',
    tests: entries.map(([file, name, status, error]) => ({ file, name, status, error: error ?? '' })),
    ...over,
  });
}

describe('classify', () => {
  test('no observations is no evidence', () => {
    assert.equal(classify(0, 0), 'no_evidence');
  });
  test('zero failures is stable', () => {
    assert.equal(classify(0, 9), 'stable');
  });
  test('mixed results are flaky at any sample size', () => {
    assert.equal(classify(1, 2), 'flaky');
    assert.equal(classify(99, 100), 'flaky');
  });
  test('failing every run needs three runs before it counts as broken', () => {
    assert.equal(classify(1, 1), 'insufficient');
    assert.equal(classify(2, 2), 'insufficient');
    assert.equal(classify(3, 3), 'broken');
  });
  test('the threshold for broken is configurable', () => {
    assert.equal(classify(2, 2, { minRunsForBroken: 2 }), 'broken');
    assert.equal(classify(5, 5, { minRunsForBroken: 9 }), 'insufficient');
  });
  test('every bucket it can return is declared', () => {
    const seen = new Set([classify(0, 0), classify(0, 3), classify(1, 3), classify(3, 3), classify(1, 1)]);
    for (const b of seen) assert.ok(BUCKETS.includes(b));
    assert.equal(seen.size, 5);
  });
});

describe('ordering', () => {
  const runs = [1, 2, 3, 4, 5, 6].map((i) =>
    mkRun(i, [
      ['t/a.test.js', 'often', i <= 4 ? 'failed' : 'passed'],
      ['t/a.test.js', 'rarely', i === 1 ? 'failed' : 'passed'],
      ['t/a.test.js', 'broken', 'failed'],
      ['t/a.test.js', 'stable', 'passed'],
      ['t/a.test.js', 'never runs', 'skipped'],
    ]),
  );
  const report = rank(runs);

  test('flaky comes first, then broken, then insufficient, then no evidence, then stable', () => {
    assert.deepEqual(report.ranking.map((r) => r.bucket), [
      'flaky', 'flaky', 'broken', 'no_evidence', 'stable',
    ]);
  });

  test('within the flaky bucket the higher score is first', () => {
    assert.deepEqual(report.ranking.slice(0, 2).map((r) => r.name), ['often', 'rarely']);
  });

  test('a weaker rate with more evidence outranks a stronger rate with less', () => {
    // 4 of 12 is a lower failure rate than 1 of 2, and a higher lower bound: 0.1376
    // against 0.0946. Sorting on the rate would put them the other way round, which is
    // the whole thing this ranker exists not to do.
    const runs = [];
    for (let i = 1; i <= 12; i++) {
      const entries = [
        ['t/a.test.js', 'often but thinly observed', i === 1 ? 'failed' : 'passed'],
        ['t/a.test.js', 'filler one', 'passed'],
        ['t/a.test.js', 'filler two', 'passed'],
        ['t/a.test.js', 'seldom but well observed', i % 3 === 0 ? 'failed' : 'passed'],
      ];
      // the thinly observed test only exists in the first two runs
      runs.push(mkRun(i, i <= 2 ? entries : entries.slice(1)));
    }
    const report = rank(runs, { minCoverage: 0 });
    const flaky = report.ranking.filter((r) => r.bucket === 'flaky');
    assert.equal(flaky[0].name, 'seldom but well observed');
    assert.equal(flaky[1].name, 'often but thinly observed');
    assert.ok(flaky[0].failureRate < flaky[1].failureRate);
    assert.ok(flaky[0].score > flaky[1].score);
  });

  test('ties break deterministically on file then name', () => {
    const tied = rank([1, 2, 3, 4].map((i) =>
      mkRun(i, [
        ['t/b.test.js', 'zebra', i === 1 ? 'failed' : 'passed'],
        ['t/a.test.js', 'zebra', i === 1 ? 'failed' : 'passed'],
        ['t/a.test.js', 'apple', i === 1 ? 'failed' : 'passed'],
      ]),
    ));
    assert.deepEqual(
      tied.ranking.map((r) => `${r.file}:${r.name}`),
      ['t/a.test.js:apple', 't/a.test.js:zebra', 't/b.test.js:zebra'],
    );
  });

  test('ranking the same history twice gives byte-identical output', () => {
    assert.equal(JSON.stringify(rank(runs)), JSON.stringify(rank(runs)));
  });

  test('the order of tests inside a run does not change the ranking', () => {
    const reversed = runs.map((r) => ({ ...r, tests: [...r.tests].reverse() }));
    assert.equal(JSON.stringify(rank(reversed).ranking), JSON.stringify(report.ranking));
  });
});

describe('options', () => {
  const runs = [1, 2, 3, 4, 5, 6].map((i) =>
    mkRun(i, [
      ['t/a.test.js', 'sometimes', i <= 2 ? 'failed' : 'passed'],
      ['t/a.test.js', 'b', 'passed'],
      ['t/a.test.js', 'c', 'passed'],
      ['t/a.test.js', 'd', 'passed'],
    ]),
  );

  test('a lower threshold lets a weaker flake through to quarantine', () => {
    const strict = rank(runs);
    const loose = rank(runs, { quarantineThreshold: 0.05 });
    assert.equal(strict.ranking[0].quarantine.eligible, false);
    assert.equal(loose.ranking[0].quarantine.eligible, true);
  });

  test('the options actually used are recorded in the report', () => {
    const r = rank(runs, { quarantineThreshold: 0.42, z: 2.5 });
    assert.equal(r.options.quarantineThreshold, 0.42);
    assert.equal(r.options.z, 2.5);
  });

  test('a narrower z raises every score', () => {
    const wide = rank(runs, { z: 1.96 }).ranking[0].score;
    const narrow = rank(runs, { z: 1.0 }).ranking[0].score;
    assert.ok(narrow > wide);
  });

  test('rank rejects something that is not an array of runs', () => {
    assert.throws(() => rank(null), TypeError);
    assert.throws(() => rank({ runs: [] }), TypeError);
  });
});

describe('suspect run detection', () => {
  const good = (i, fail = false) =>
    mkRun(i, [
      ['t/a.test.js', 'a', fail ? 'failed' : 'passed'],
      ['t/a.test.js', 'b', 'passed'],
      ['t/a.test.js', 'c', 'passed'],
      ['t/a.test.js', 'd', 'passed'],
    ]);
  const allFail = (i) =>
    mkRun(i, ['a', 'b', 'c', 'd'].map((n) => ['t/a.test.js', n, 'failed']));

  test('needs at least three runs before anything can be an outlier', () => {
    const { suspect } = findSuspectRuns([good(1), allFail(2)], {});
    assert.equal(suspect.size, 0);
  });

  test('needs at least four tests before a wipeout means anything', () => {
    const tiny = [1, 2, 3].map((i) =>
      mkRun(i, [['t/a.test.js', 'a', i === 2 ? 'failed' : 'passed'], ['t/a.test.js', 'b', i === 2 ? 'failed' : 'passed']]),
    );
    const { suspect } = findSuspectRuns(tiny, {});
    assert.equal(suspect.size, 0);
  });

  test('a wipeout among healthy runs is suspect', () => {
    const { suspect } = findSuspectRuns([good(1), allFail(2), good(3), good(4)], {});
    assert.deepEqual([...suspect.keys()], ['2']);
  });

  test('a wipeout among mostly-failing runs is not, because it is not out of line', () => {
    const { suspect } = findSuspectRuns([allFail(1), allFail(2), allFail(3), allFail(4)], {});
    assert.equal(suspect.size, 0);
  });

  test('half a run failing is not enough when the other runs are also unhappy', () => {
    // 3 of 6 in run 2 against 1 of 6 elsewhere: over the rate floor, under the margin.
    const six = (i, failing) =>
      mkRun(i, ['a', 'b', 'c', 'd', 'e', 'f'].map((n, j) => ['t/a.test.js', n, j < failing ? 'failed' : 'passed']));
    const { suspect } = findSuspectRuns([six(1, 1), six(2, 3), six(3, 1), six(4, 1)], {});
    assert.equal(suspect.size, 0);
  });

  test('but three times the failures of every other run is', () => {
    const six = (i, failing) =>
      mkRun(i, ['a', 'b', 'c', 'd', 'e', 'f'].map((n, j) => ['t/a.test.js', n, j < failing ? 'failed' : 'passed']));
    const { suspect } = findSuspectRuns([six(1, 1), six(2, 4), six(3, 1), six(4, 1)], {});
    assert.deepEqual([...suspect.keys()], ['2']);
  });

  test('skipped tests are not counted in a run fail rate', () => {
    const withSkips = [1, 2, 3].map((i) =>
      mkRun(i, [
        ['t/a.test.js', 'a', i === 2 ? 'failed' : 'passed'],
        ['t/a.test.js', 'b', 'skipped'],
        ['t/a.test.js', 'c', 'skipped'],
      ]),
    );
    const { stats } = findSuspectRuns(withSkips, {});
    assert.equal(stats[1].n, 1);
    assert.equal(stats[1].failRate, 1);
  });
});

describe('bigram similarity', () => {
  test('identical strings score one', () => {
    assert.equal(bigramDice('renders the total', 'renders the total'), 1);
  });
  test('a suffix added to a name still scores high', () => {
    assert.ok(bigramDice('applies the coupon', 'applies the coupon code') > 0.8);
  });
  test('unrelated names score low', () => {
    assert.ok(bigramDice('parses the receipt', 'zzz qqq www') < 0.2);
  });
  test('it is symmetric', () => {
    assert.equal(bigramDice('alpha beta', 'beta alpha'), bigramDice('beta alpha', 'alpha beta'));
  });
  test('a one-character string cannot form a bigram and scores zero', () => {
    assert.equal(bigramDice('a', 'ab'), 0);
  });
  test('empty against empty is one, by the identity rule', () => {
    assert.equal(bigramDice('', ''), 1);
  });
  test('repeated bigrams are counted with multiplicity', () => {
    assert.ok(bigramDice('abab', 'ab') < 1);
  });
});

describe('test identity', () => {
  test('the file and the name are both part of the key', () => {
    assert.notEqual(testKey('a.js', 'x'), testKey('b.js', 'x'));
  });

  test('a space in a name cannot be confused with the separator', () => {
    assert.notEqual(testKey('t/a.js', 'x y'), testKey('t/a.js x', 'y'));
  });

  test('the same name in two files is two tests', () => {
    const runs = [1, 2, 3, 4].map((i) =>
      mkRun(i, [
        ['t/a.test.js', 'shared name', i === 1 ? 'failed' : 'passed'],
        ['t/b.test.js', 'shared name', 'passed'],
        ['t/b.test.js', 'other', 'passed'],
        ['t/b.test.js', 'more', 'passed'],
      ]),
    );
    const report = rank(runs);
    assert.equal(report.ranking.filter((r) => r.name === 'shared name').length, 2);
    assert.equal(report.ranking.find((r) => r.file === 't/b.test.js' && r.name === 'shared name').bucket, 'stable');
  });
});

describe('error messages', () => {
  const runs = [1, 2, 3, 4].map((i) =>
    mkRun(i, [
      ['t/a.test.js', 'two ways to fail', i <= 2 ? 'failed' : 'passed', i === 1 ? 'ECONNRESET' : 'timeout'],
      ['t/a.test.js', 'b', 'passed'],
      ['t/a.test.js', 'c', 'passed'],
      ['t/a.test.js', 'd', 'passed'],
    ]),
  );
  const report = rank(runs);

  test('distinct failure messages are counted', () => {
    assert.equal(report.ranking[0].distinctErrors, 2);
  });

  test('the reported message is stable when the counts tie', () => {
    assert.equal(report.ranking[0].topError, 'ECONNRESET');
  });

  test('a test that never failed has no error', () => {
    assert.equal(report.ranking.find((r) => r.name === 'b').topError, '');
    assert.equal(report.ranking.find((r) => r.name === 'b').distinctErrors, 0);
  });
});

describe('defaults are frozen so a caller cannot change them for everyone', () => {
  test('DEFAULTS cannot be mutated', () => {
    assert.throws(() => {
      'use strict';
      DEFAULTS.quarantineThreshold = 0;
    });
  });
});
