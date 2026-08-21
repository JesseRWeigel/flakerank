import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadHistory, normaliseRun, naturalCompare, HistoryError, RUN_SCHEMA, HISTORY_SCHEMA } from '../src/history.mjs';

function validRun(over = {}) {
  return {
    schema: RUN_SCHEMA,
    runId: '1',
    status: 'failed',
    tests: [{ file: 't/a.test.js', name: 'x', status: 'failed', error: 'boom' }],
    ...over,
  };
}

function scratch() {
  const d = mkdtempSync(join(tmpdir(), 'flakerank-hist-'));
  return d;
}

describe('run validation', () => {
  test('accepts a minimal valid run', () => {
    const r = normaliseRun(validRun());
    assert.equal(r.runId, '1');
    assert.equal(r.tests.length, 1);
    assert.equal(r.unhandledErrors, 0);
    assert.deepEqual(r.moduleErrors, []);
  });

  test('rejects a missing schema rather than guessing the shape', () => {
    assert.throws(() => normaliseRun(validRun({ schema: undefined })), HistoryError);
  });

  test('rejects a schema from a future version', () => {
    assert.throws(() => normaliseRun(validRun({ schema: 'flakerank/run@2' })), HistoryError);
  });

  test('rejects a misspelled test status instead of treating it as a pass', () => {
    const bad = validRun({ tests: [{ file: 'a', name: 'b', status: 'faild' }] });
    assert.throws(() => normaliseRun(bad), /status must be one of/);
  });

  test('rejects a misspelled run status', () => {
    assert.throws(() => normaliseRun(validRun({ status: 'aborted' })), /status must be one of/);
  });

  test('rejects an empty test name', () => {
    assert.throws(() => normaliseRun(validRun({ tests: [{ file: 'a', name: '', status: 'passed' }] })), HistoryError);
  });

  test('rejects an empty file path', () => {
    assert.throws(() => normaliseRun(validRun({ tests: [{ file: '', name: 'b', status: 'passed' }] })), HistoryError);
  });

  test('rejects a non-integer unhandledErrors', () => {
    assert.throws(() => normaliseRun(validRun({ unhandledErrors: 1.5 })), HistoryError);
    assert.throws(() => normaliseRun(validRun({ unhandledErrors: -1 })), HistoryError);
  });

  test('rejects tests that are not an array', () => {
    assert.throws(() => normaliseRun(validRun({ tests: {} })), HistoryError);
  });

  test('rejects an array in place of a run object', () => {
    assert.throws(() => normaliseRun([]), HistoryError);
  });

  test('rejects a numeric runId, because a job id is not always a number', () => {
    assert.throws(() => normaliseRun(validRun({ runId: 3 })), HistoryError);
  });

  test('does not mutate its input', () => {
    const raw = validRun();
    const before = JSON.stringify(raw);
    normaliseRun(raw);
    assert.equal(JSON.stringify(raw), before);
  });

  test('fills in a missing error with an empty string', () => {
    const r = normaliseRun(validRun({ tests: [{ file: 'a', name: 'b', status: 'failed' }] }));
    assert.equal(r.tests[0].error, '');
  });

  test('accepts module errors and requires a file for each', () => {
    const ok = normaliseRun(validRun({ moduleErrors: [{ file: 't/b.test.js', message: 'SyntaxError' }] }));
    assert.equal(ok.moduleErrors[0].file, 't/b.test.js');
    assert.throws(() => normaliseRun(validRun({ moduleErrors: [{ message: 'x' }] })), HistoryError);
  });
});

describe('natural ordering', () => {
  test('run-2 sorts before run-10', () => {
    const names = ['run-10.json', 'run-2.json', 'run-1.json'];
    assert.deepEqual(names.sort(naturalCompare), ['run-1.json', 'run-2.json', 'run-10.json']);
  });

  test('lexicographic ordering would have got that wrong', () => {
    assert.deepEqual(['run-10.json', 'run-2.json'].sort(), ['run-10.json', 'run-2.json']);
  });

  test('non-numeric ids still order deterministically', () => {
    const ids = ['beta', 'alpha', 'gamma'];
    assert.deepEqual([...ids].sort(naturalCompare), ['alpha', 'beta', 'gamma']);
  });

  test('a prefix sorts before a longer string starting with it', () => {
    assert.ok(naturalCompare('run-1', 'run-1a') < 0);
  });
});

describe('loading', () => {
  test('loads a directory of run files in natural order', () => {
    const d = scratch();
    for (const i of [1, 2, 10]) {
      writeFileSync(join(d, `run-${i}.json`), JSON.stringify(validRun({ runId: String(i) })));
    }
    const runs = loadHistory(d);
    assert.deepEqual(runs.map((r) => r.runId), ['1', '2', '10']);
    rmSync(d, { recursive: true });
  });

  test('loads a history file and keeps its array order', () => {
    const d = scratch();
    const p = join(d, 'h.json');
    writeFileSync(p, JSON.stringify({
      schema: HISTORY_SCHEMA,
      runs: [validRun({ runId: 'b' }), validRun({ runId: 'a' })],
    }));
    assert.deepEqual(loadHistory(p).map((r) => r.runId), ['b', 'a']);
    rmSync(d, { recursive: true });
  });

  test('loads a single run file', () => {
    const d = scratch();
    const p = join(d, 'one.json');
    writeFileSync(p, JSON.stringify(validRun()));
    assert.equal(loadHistory(p).length, 1);
    rmSync(d, { recursive: true });
  });

  test('refuses a history with two runs sharing an id', () => {
    const d = scratch();
    const p = join(d, 'h.json');
    writeFileSync(p, JSON.stringify({ schema: HISTORY_SCHEMA, runs: [validRun(), validRun()] }));
    assert.throws(() => loadHistory(p), /duplicate runId/);
    rmSync(d, { recursive: true });
  });

  test('refuses an empty directory instead of reporting zero flakes', () => {
    const d = scratch();
    mkdirSync(join(d, 'empty'));
    assert.throws(() => loadHistory(join(d, 'empty')), /no .json run files/);
    rmSync(d, { recursive: true });
  });

  test('refuses a path that does not exist', () => {
    assert.throws(() => loadHistory('/nowhere/at/all'), /no such history path/);
  });

  test('refuses invalid JSON', () => {
    const d = scratch();
    const p = join(d, 'bad.json');
    writeFileSync(p, '{not json');
    assert.throws(() => loadHistory(p), /invalid JSON/);
    rmSync(d, { recursive: true });
  });

  test('names the offending file when a run in a directory is malformed', () => {
    const d = scratch();
    writeFileSync(join(d, 'run-1.json'), JSON.stringify(validRun()));
    writeFileSync(join(d, 'run-2.json'), JSON.stringify(validRun({ runId: '2', status: 'nope' })));
    assert.throws(() => loadHistory(d), /run-2\.json/);
    rmSync(d, { recursive: true });
  });

  test('ignores non-json files in a run directory', () => {
    const d = scratch();
    writeFileSync(join(d, 'run-1.json'), JSON.stringify(validRun()));
    writeFileSync(join(d, 'notes.txt'), 'ignore me');
    assert.equal(loadHistory(d).length, 1);
    rmSync(d, { recursive: true });
  });
});
