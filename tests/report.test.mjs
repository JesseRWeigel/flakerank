import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown } from '../src/report.mjs';
import { rank } from '../src/rank.mjs';
import { normaliseRun, RUN_SCHEMA } from '../src/history.mjs';

function mkRun(id, entries, over = {}) {
  return normaliseRun({
    schema: RUN_SCHEMA,
    runId: String(id),
    status: entries.some((e) => e[1] === 'failed') ? 'failed' : 'passed',
    tests: entries.map(([name, status]) => ({ file: 't/x.test.js', name, status, error: status === 'failed' ? 'boom' : '' })),
    ...over,
  });
}

const mixed = rank([1, 2, 3, 4, 5, 6].map((i) =>
  mkRun(i, [
    ['flakes a lot', i <= 4 ? 'failed' : 'passed'],
    ['flakes once', i === 1 ? 'failed' : 'passed'],
    ['always broken', 'failed'],
    ['never runs', 'skipped'],
    ['fine', 'passed'],
  ]),
));

describe('markdown', () => {
  const md = renderMarkdown(mixed);

  test('starts with a heading and says how many runs were used', () => {
    assert.match(md, /^# Flake ranking\n/);
    assert.match(md, /6 of 6 runs were used/);
  });

  test('lists the flaky tests in ranked order', () => {
    const rows = md.split('\n').filter((l) => l.startsWith('| ') && l.includes('t/x.test.js'));
    assert.equal(rows.length, 2);
    assert.ok(rows[0].includes('flakes a lot'));
    assert.ok(rows[1].includes('flakes once'));
  });

  test('the score column holds the score, not the failure rate', () => {
    const row = md.split('\n').find((l) => l.includes('flakes a lot'));
    const cells = row.split('|').map((c) => c.trim());
    const top = mixed.ranking[0];
    assert.equal(cells[2], top.score.toFixed(4));
    assert.equal(cells[5], top.failureRate.toFixed(3));
    assert.notEqual(top.score.toFixed(4), top.failureRate.toFixed(4));
  });

  test('every line of the table is the same width', () => {
    const table = md.split('\n').filter((l) => l.startsWith('|'));
    const widths = new Set(table.map((l) => l.length));
    assert.equal(widths.size, 1, `widths were ${[...widths].join(', ')}`);
  });

  test('puts broken and never-run tests in their own section', () => {
    assert.match(md, /## Not flaky, but not fine either/);
    assert.match(md, /`t\/x\.test\.js > always broken`: \*\*broken\*\*/);
    assert.match(md, /`t\/x\.test\.js > never runs`: \*\*no_evidence\*\*/);
  });

  test('explains why a flaky test was not quarantined', () => {
    assert.match(md, /## Flaky but not quarantined/);
    assert.match(md, /flakes once`: score 0\.0301 is below the threshold 0\.2/);
  });

  test('contains no timestamp, duration, or path from this machine', () => {
    assert.doesNotMatch(md, /\d{4}-\d{2}-\d{2}/);
    assert.doesNotMatch(md, /\d+\s?ms\b/);
    assert.doesNotMatch(md, /\/home\/|\/Users\//);
  });

  test('renders identically when called twice', () => {
    assert.equal(renderMarkdown(mixed), md);
  });

  test('ends with exactly one newline', () => {
    assert.ok(md.endsWith('\n'));
    assert.ok(!md.endsWith('\n\n'));
  });

  test('escapes a pipe in a test name so the table survives it', () => {
    const piped = rank([1, 2, 3, 4].map((i) =>
      mkRun(i, [['a | b', i <= 2 ? 'failed' : 'passed'], ['c', 'passed'], ['d', 'passed'], ['e', 'passed']])));
    assert.match(renderMarkdown(piped), /a \\\| b/);
  });
});

describe('markdown for the awkward cases', () => {
  test('says plainly when nothing is flaky', () => {
    const clean = rank([1, 2, 3].map((i) => mkRun(i, [['a', 'passed'], ['b', 'passed']])));
    const md = renderMarkdown(clean);
    assert.match(md, /No test both passed and failed/);
    assert.doesNotMatch(md, /## Flaky but not quarantined/);
  });

  test('an empty history renders without a table', () => {
    const md = renderMarkdown(rank([]));
    assert.match(md, /0 of 0 runs were used/);
    assert.doesNotMatch(md, /^\|/m);
  });

  test('warns at the top when the history is unreliable', () => {
    const runs = [1, 2, 3, 4].map((i) =>
      mkRun(i, ['a', 'b', 'c', 'd', 'e'].map((n) => [n, i === 2 || i === 3 ? 'failed' : 'passed'])));
    const md = renderMarkdown(rank(runs));
    assert.match(md, /> \*\*Unreliable\.\*\*/);
  });

  test('names the excluded runs and the reason', () => {
    const runs = [1, 2, 3, 4].map((i) =>
      mkRun(i, ['a', 'b', 'c', 'd', 'e'].map((n) => [n, i === 2 ? 'failed' : 'passed'])));
    const md = renderMarkdown(rank(runs));
    assert.match(md, /## Runs excluded as infrastructure failures/);
    assert.match(md, /run `2`: 5 of 5 tests failed/);
  });

  test('reports a rename candidate without claiming it is one', () => {
    const runs = [
      ...[1, 2, 3].map((i) => mkRun(i, [['formats currency', 'passed'], ['b', 'passed'], ['c', 'passed'], ['d', 'passed']])),
      ...[4, 5, 6].map((i) => mkRun(i, [['formats currency amounts', 'passed'], ['b', 'passed'], ['c', 'passed'], ['d', 'passed']])),
    ];
    const md = renderMarkdown(rank(runs));
    assert.match(md, /## Possible renames/);
    assert.match(md, /reported, never merged/);
  });

  test('flags names that are not unique', () => {
    const runs = [1, 2, 3, 4].map((i) =>
      mkRun(i, [['twin', 'passed'], ['twin', 'failed'], ['b', 'passed'], ['c', 'passed']]));
    const md = renderMarkdown(rank(runs));
    assert.match(md, /## Names that are not unique/);
  });

  test('mentions a run where a test file failed to load', () => {
    const runs = [
      mkRun(1, [['a', 'passed'], ['b', 'passed']]),
      mkRun(2, [['a', 'passed']], { moduleErrors: [{ file: 't/b.test.js', message: 'SyntaxError' }] }),
    ];
    const md = renderMarkdown(rank(runs));
    assert.match(md, /## Runs where a test file failed to load/);
    assert.match(md, /Absence is not a pass/);
  });
});
