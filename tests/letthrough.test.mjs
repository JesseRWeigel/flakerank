// The hard cases are the ones that look like flakes and are not.
//
// Catching a test that fails half the time is easy. This file is about everything a
// ranker will happily mislabel: a broken test, a deleted test, a renamed test, a run
// where the machine died, and a single failure that carries no information at all.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { rank, DEFAULTS } from '../src/rank.mjs';
import { normaliseRun, RUN_SCHEMA } from '../src/history.mjs';

const FILE = 't/x.test.js';

function mkRun(id, entries, over = {}) {
  return normaliseRun({
    schema: RUN_SCHEMA,
    runId: String(id),
    status: entries.some((e) => e[1] === 'failed') ? 'failed' : 'passed',
    tests: entries.map(([name, status, error]) => ({
      file: FILE,
      name,
      status,
      error: error ?? (status === 'failed' ? 'boom' : ''),
    })),
    ...over,
  });
}

const find = (report, name) => report.ranking.find((r) => r.name === name);
const eligible = (report) => report.ranking.filter((r) => r.quarantine.eligible).map((r) => r.name);

describe('a test that fails every run is broken, not flaky', () => {
  const runs = [1, 2, 3, 4, 5].map((i) =>
    mkRun(i, [['always fails', 'failed'], ['fine', 'passed'], ['also fine', 'passed'], ['still fine', 'passed']]),
  );
  const report = rank(runs);

  test('it lands in the broken bucket', () => {
    assert.equal(find(report, 'always fails').bucket, 'broken');
  });

  test('its score is zero even though its failure rate is one', () => {
    const row = find(report, 'always fails');
    assert.equal(row.failureRate, 1);
    assert.equal(row.score, 0);
  });

  test('it is never quarantined, because it is telling the truth every time', () => {
    assert.deepEqual(eligible(report), []);
  });

  test('nothing at all is ranked flaky', () => {
    assert.equal(report.ranking.filter((r) => r.bucket === 'flaky').length, 0);
  });
});

describe('a suite where everything is broken has no infrastructure outlier', () => {
  const runs = [1, 2, 3, 4].map((i) =>
    mkRun(i, [['a', 'failed'], ['b', 'failed'], ['c', 'failed'], ['d', 'failed'], ['e', 'failed']]),
  );
  const report = rank(runs);

  test('no run is excluded, because none of them is out of line with the others', () => {
    assert.deepEqual(report.suspectRuns, []);
    assert.equal(report.runs.usable, 4);
  });

  test('every test is broken and the report is not marked unreliable', () => {
    assert.equal(report.ranking.every((r) => r.bucket === 'broken'), true);
    assert.equal(report.unreliable, false);
  });
});

describe('a test that failed once in one run and was then deleted', () => {
  const runs = [
    mkRun(1, [['deleted later', 'failed'], ['steady', 'passed'], ['other', 'passed'], ['more', 'passed']]),
    ...[2, 3, 4, 5].map((i) => mkRun(i, [['steady', 'passed'], ['other', 'passed'], ['more', 'passed']])),
  ];
  const report = rank(runs);
  const row = find(report, 'deleted later');

  test('its absence from four runs is not four passes', () => {
    assert.equal(row.passes, 0);
    assert.equal(row.observations, 1);
    assert.equal(row.runsSeen, 1);
  });

  test('one failure in one run is insufficient, not broken and not flaky', () => {
    assert.equal(row.bucket, 'insufficient');
  });

  test('it is not quarantined even though its raw interval clears the threshold', () => {
    assert.ok(DEFAULTS.quarantineThreshold < row.wilsonLow);
    assert.equal(row.quarantine.eligible, false);
    assert.deepEqual(eligible(report), []);
  });

  test('the reason given is the bucket, and the absence from the last run', () => {
    assert.ok(row.quarantine.blockedBy.some((r) => r.includes('insufficient')));
    assert.ok(row.quarantine.blockedBy.includes('not present in the most recent usable run'));
  });
});

describe('a test that was deleted after genuinely flaking', () => {
  const runs = [
    mkRun(1, [['gone', 'failed'], ['steady', 'passed'], ['b', 'passed'], ['c', 'passed']]),
    mkRun(2, [['gone', 'passed'], ['steady', 'passed'], ['b', 'passed'], ['c', 'passed']]),
    ...[3, 4, 5, 6].map((i) => mkRun(i, [['steady', 'passed'], ['b', 'passed'], ['c', 'passed']])),
  ];
  const report = rank(runs);
  const row = find(report, 'gone');

  test('it is flaky, on the evidence there is', () => {
    assert.equal(row.bucket, 'flaky');
    assert.equal(row.observations, 2);
  });

  test('but it is not quarantined, because it is not there to quarantine', () => {
    assert.equal(row.quarantine.eligible, false);
    assert.ok(row.quarantine.blockedBy.includes('not present in the most recent usable run'));
    assert.ok(row.quarantine.blockedBy.some((r) => r.startsWith('seen in only')));
  });
});

describe('a test whose name changed', () => {
  const runs = [
    ...[1, 2, 3].map((i) =>
      mkRun(i, [['formats currency', i === 2 ? 'failed' : 'passed'], ['steady', 'passed'], ['b', 'passed'], ['c', 'passed']]),
    ),
    ...[4, 5, 6].map((i) =>
      mkRun(i, [['formats currency amounts', i === 5 ? 'failed' : 'passed'], ['steady', 'passed'], ['b', 'passed'], ['c', 'passed']]),
    ),
  ];
  const report = rank(runs);

  test('the two names are two identities, never silently merged', () => {
    assert.equal(find(report, 'formats currency').observations, 3);
    assert.equal(find(report, 'formats currency amounts').observations, 3);
  });

  test('the pair is reported as a rename candidate for a human to judge', () => {
    assert.equal(report.renameCandidates.length, 1);
    const c = report.renameCandidates[0];
    assert.equal(c.disappeared, 'formats currency');
    assert.equal(c.appeared, 'formats currency amounts');
    assert.equal(c.lastSeenRun, '3');
    assert.equal(c.appearedAtRun, '4');
    assert.ok(c.similarity > DEFAULTS.renameSimilarity);
  });

  test('the old name is not quarantined, because a rename is not a flake', () => {
    const old = find(report, 'formats currency');
    assert.equal(old.quarantine.eligible, false);
    assert.ok(old.quarantine.blockedBy.includes('looks like it was renamed rather than deleted'));
  });

  test('two tests with similar names that ran side by side are not a rename', () => {
    // The rename rule is about succession. If both names appear in the same run, one
    // did not become the other, however alike they look.
    // The new name arrives in run 2, while the old name is still running, and the old
    // name lasts until run 3. They coexisted, so neither replaced the other.
    const overlap = rank([
      mkRun(1, [['formats currency', 'passed'], ['a', 'passed'], ['b', 'passed'], ['c', 'passed']]),
      mkRun(2, [['formats currency', 'passed'], ['formats currency amounts', 'passed'], ['a', 'passed'], ['b', 'passed']]),
      mkRun(3, [['formats currency', 'passed'], ['formats currency amounts', 'passed'], ['a', 'passed'], ['b', 'passed']]),
      mkRun(4, [['formats currency amounts', 'passed'], ['a', 'passed'], ['b', 'passed'], ['c', 'passed']]),
    ]);
    assert.deepEqual(overlap.renameCandidates, []);
  });

  test('an unrelated deletion is not called a rename', () => {
    const other = rank([
      mkRun(1, [['completely different thing', 'failed'], ['a', 'passed'], ['b', 'passed'], ['c', 'passed']]),
      mkRun(2, [['zzz nothing alike', 'passed'], ['a', 'passed'], ['b', 'passed'], ['c', 'passed']]),
      mkRun(3, [['zzz nothing alike', 'passed'], ['a', 'passed'], ['b', 'passed'], ['c', 'passed']]),
    ]);
    assert.deepEqual(other.renameCandidates, []);
  });
});

describe('a run where CI ran out of memory', () => {
  const names = ['a', 'b', 'c', 'd', 'e', 'f'];
  const runs = [1, 2, 3, 4, 5, 6].map((i) =>
    mkRun(
      i,
      names.map((n) => [n, i === 4 ? 'failed' : n === 'c' && i === 2 ? 'failed' : 'passed', i === 4 ? 'JavaScript heap out of memory' : 'boom']),
    ),
  );
  const report = rank(runs);

  test('the run is excluded and the reason names the numbers', () => {
    assert.equal(report.suspectRuns.length, 1);
    assert.equal(report.suspectRuns[0].runId, '4');
    assert.match(report.suspectRuns[0].reasons[0], /6 of 6 tests failed/);
    assert.equal(report.runs.usable, 5);
  });

  test('the five tests that only failed in that run are not flaky', () => {
    for (const n of ['a', 'b', 'd', 'e', 'f']) {
      assert.equal(find(report, n).bucket, 'stable', `${n} should be stable`);
      assert.equal(find(report, n).failures, 0);
    }
  });

  test('the one test that also failed elsewhere is still flaky', () => {
    assert.equal(find(report, 'c').bucket, 'flaky');
    assert.equal(find(report, 'c').failures, 1);
  });

  test('without the exclusion every test would have looked flaky', () => {
    const naive = rank(runs, { suspectFailRate: 2 });
    assert.equal(naive.ranking.filter((r) => r.bucket === 'flaky').length, 6);
  });
});

describe('half the runs being infrastructure failures makes the whole history unreliable', () => {
  const names = ['a', 'b', 'c', 'd', 'e'];
  const runs = [1, 2, 3, 4].map((i) =>
    mkRun(i, names.map((n) => [n, i === 2 || i === 3 ? 'failed' : 'passed', 'JavaScript heap out of memory'])),
  );
  const report = rank(runs);

  test('the report says so rather than ranking two runs of noise', () => {
    assert.equal(report.unreliable, true);
    assert.match(report.unreliableReason, /2 of 4 runs/);
  });

  test('nothing is eligible for quarantine while the history is unreliable', () => {
    assert.deepEqual(eligible(report), []);
  });

  test('a test that would otherwise be quarantined is held back by that alone', () => {
    // Two of five runs died, which is over the limit. In the three that survived, one
    // test failed twice: on its own that clears the threshold at 0.2077.
    const names = ['a', 'b', 'c', 'd'];
    const partial = [1, 2, 3, 4, 5].map((i) => {
      if (i === 2 || i === 4) {
        return mkRun(i, names.map((n) => [n, 'failed', 'JavaScript heap out of memory']));
      }
      return mkRun(i, names.map((n) => [n, n === 'a' && i !== 5 ? 'failed' : 'passed']));
    });
    const strict = rank(partial);
    const lenient = rank(partial, { maxSuspectFraction: 1 });
    assert.equal(strict.unreliable, true);
    assert.ok(strict.ranking[0].score >= DEFAULTS.quarantineThreshold);
    assert.deepEqual(strict.ranking[0].quarantine.blockedBy, ['history is unreliable']);
    assert.equal(strict.ranking[0].quarantine.eligible, false);
    assert.equal(lenient.ranking[0].quarantine.eligible, true);
  });
});

describe('an interrupted run is not evidence', () => {
  const runs = [
    mkRun(1, [['a', 'passed'], ['b', 'passed'], ['c', 'passed'], ['d', 'passed']]),
    mkRun(2, [['a', 'passed'], ['b', 'passed'], ['c', 'passed'], ['d', 'passed']]),
    mkRun(3, [['a', 'failed'], ['b', 'passed']], { status: 'interrupted' }),
    mkRun(4, [['a', 'passed'], ['b', 'passed'], ['c', 'passed'], ['d', 'passed']]),
  ];
  const report = rank(runs);

  test('it is excluded on its own say-so', () => {
    assert.deepEqual(report.suspectRuns.map((s) => s.runId), ['3']);
    assert.equal(report.suspectRuns[0].reasons[0], 'run reported status=interrupted');
  });

  test('the failure it recorded does not make anything flaky', () => {
    assert.equal(find(report, 'a').bucket, 'stable');
  });
});

describe('an unhandled error outside any test taints the run', () => {
  const runs = [1, 2, 3, 4].map((i) =>
    mkRun(i, [['a', i === 2 ? 'failed' : 'passed'], ['b', 'passed'], ['c', 'passed'], ['d', 'passed']],
      i === 2 ? { unhandledErrors: 1 } : {}),
  );
  const report = rank(runs);

  test('the run is excluded and says why', () => {
    assert.deepEqual(report.suspectRuns.map((s) => s.runId), ['2']);
    assert.match(report.suspectRuns[0].reasons[0], /unhandled error/);
  });

  test('and the test it blamed goes back to stable', () => {
    assert.equal(find(report, 'a').bucket, 'stable');
  });
});

describe('evidence, not rate', () => {
  const scant = rank([
    mkRun(1, [['t', 'passed']]),
    mkRun(2, [['t', 'failed']]),
    mkRun(3, [['t', 'passed']]),
  ]);
  const ample = rank(
    Array.from({ length: 150 }, (_, i) => mkRun(i + 1, [['t', (i + 1) % 3 === 0 ? 'failed' : 'passed']])),
  );

  test('both histories show the same failure rate', () => {
    assert.equal(find(scant, 't').failureRate.toFixed(6), find(ample, 't').failureRate.toFixed(6));
  });

  test('the scores differ by more than a factor of four', () => {
    assert.ok(find(ample, 't').score > find(scant, 't').score * 4);
  });

  test('only the one with evidence behind it is quarantined', () => {
    assert.deepEqual(eligible(scant), []);
    assert.deepEqual(eligible(ample), ['t']);
  });

  test('a single failure in three runs is below the threshold by a wide margin', () => {
    assert.ok(find(scant, 't').score < DEFAULTS.quarantineThreshold / 3);
  });
});

describe('tests that never ran', () => {
  const runs = [1, 2, 3, 4].map((i) =>
    mkRun(i, [['skipped forever', 'skipped'], ['a', 'passed'], ['b', 'passed'], ['c', 'passed']]),
  );
  const report = rank(runs);

  test('a permanently skipped test has no evidence and no score', () => {
    const row = find(report, 'skipped forever');
    assert.equal(row.bucket, 'no_evidence');
    assert.equal(row.observations, 0);
    assert.equal(row.skips, 4);
    assert.equal(row.score, 0);
  });

  test('a skip is not a pass', () => {
    assert.equal(find(report, 'skipped forever').passes, 0);
  });

  test('skipping does not count against a test that otherwise flakes', () => {
    const mixed = rank([
      mkRun(1, [['t', 'failed'], ['a', 'passed'], ['b', 'passed'], ['c', 'passed']]),
      mkRun(2, [['t', 'skipped'], ['a', 'passed'], ['b', 'passed'], ['c', 'passed']]),
      mkRun(3, [['t', 'passed'], ['a', 'passed'], ['b', 'passed'], ['c', 'passed']]),
      mkRun(4, [['t', 'failed'], ['a', 'passed'], ['b', 'passed'], ['c', 'passed']]),
    ]);
    const row = find(mixed, 't');
    assert.equal(row.observations, 3);
    assert.equal(row.skips, 1);
    assert.equal(row.failures, 2);
  });
});

describe('two tests with the same full name', () => {
  const runs = [1, 2, 3, 4, 5, 6].map((i) =>
    mkRun(i, [
      ['twin', 'passed'],
      ['twin', i <= 4 ? 'failed' : 'passed'],
      ['other', 'passed'],
      ['another', 'passed'],
    ]),
  );
  const report = rank(runs);
  const row = find(report, 'twin');

  test('they collapse to one identity, failing if either failed', () => {
    assert.equal(row.observations, 6);
    assert.equal(row.failures, 4);
    assert.equal(row.duplicated, true);
  });

  test('the identity is flaky and clears the threshold', () => {
    assert.equal(row.bucket, 'flaky');
    assert.ok(row.score >= DEFAULTS.quarantineThreshold);
  });

  test('and it is still not quarantined, because no patch can tell them apart', () => {
    assert.equal(row.quarantine.eligible, false);
    assert.ok(row.quarantine.blockedBy.includes('the same full name appears more than once in a run'));
  });
});

describe('a test file that failed to load', () => {
  const runs = [
    mkRun(1, [['a', 'passed'], ['b', 'passed'], ['c', 'passed'], ['d', 'passed']]),
    mkRun(2, [['a', 'passed'], ['b', 'passed'], ['c', 'passed'], ['d', 'passed']]),
    mkRun(3, [['a', 'passed']], { moduleErrors: [{ file: 't/y.test.js', message: 'SyntaxError' }] }),
    mkRun(4, [['a', 'passed'], ['b', 'passed'], ['c', 'passed'], ['d', 'passed']]),
  ];
  const report = rank(runs);

  test('the run is reported without being thrown away', () => {
    assert.deepEqual(report.moduleErrorRuns, [{ runId: '3', files: ['t/y.test.js'] }]);
    assert.equal(report.runs.usable, 4);
  });

  test('the tests that produced no result simply have fewer observations', () => {
    assert.equal(find(report, 'b').observations, 3);
    assert.equal(find(report, 'b').bucket, 'stable');
  });
});

describe('one run tells you nothing', () => {
  const report = rank([mkRun(1, [['fails', 'failed'], ['passes', 'passed']])]);

  test('a failure is insufficient rather than broken', () => {
    assert.equal(find(report, 'fails').bucket, 'insufficient');
  });

  test('a pass is stable but on one observation', () => {
    assert.equal(find(report, 'passes').bucket, 'stable');
    assert.equal(find(report, 'passes').observations, 1);
  });

  test('nothing is quarantined from a single run', () => {
    assert.deepEqual(eligible(report), []);
  });
});

describe('an empty history', () => {
  const report = rank([]);

  test('produces an empty ranking rather than throwing', () => {
    assert.deepEqual(report.ranking, []);
    assert.equal(report.runs.total, 0);
  });

  test('is not marked unreliable, because there is nothing to be unreliable about', () => {
    assert.equal(report.unreliable, false);
  });
});
