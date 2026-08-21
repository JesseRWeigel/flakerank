// The reporter is exercised against hand-built stand-ins for the objects vitest hands
// a reporter. verify.sh runs the real thing seven times and compares the output against
// a checked-in file, so these tests cover the shapes, not the integration.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import FlakeRankReporter, { RUN_SCHEMA } from '../src/reporter.mjs';
import { normaliseRun } from '../src/history.mjs';

function fakeCase(fullName, state, moduleId = '/repo/t/a.test.js', errors = []) {
  return {
    name: fullName.split(' > ').pop(),
    fullName,
    module: { moduleId },
    result: () => ({ state, errors }),
  };
}

function report(cases, opts = {}) {
  const r = new FlakeRankReporter({ root: '/repo', write: false, runId: '1', ...opts });
  r.onInit();
  for (const c of cases) r.onTestCaseResult(c);
  return r.onTestRunEnd([], [], cases.some((c) => c.result().state === 'failed') ? 'failed' : 'passed');
}

describe('run records', () => {
  test('carry the schema the loader demands', () => {
    const rec = report([fakeCase('a', 'passed')]);
    assert.equal(rec.schema, RUN_SCHEMA);
    assert.doesNotThrow(() => normaliseRun(rec));
  });

  test('use the full name, so two tests in different describes stay distinct', () => {
    const rec = report([fakeCase('checkout > total', 'passed'), fakeCase('billing > total', 'passed')]);
    assert.deepEqual(rec.tests.map((t) => t.name), ['billing > total', 'checkout > total']);
  });

  test('make module paths relative to the project root', () => {
    const rec = report([fakeCase('a', 'passed', '/repo/tests/deep/a.test.js')]);
    assert.equal(rec.tests[0].file, 'tests/deep/a.test.js');
  });

  test('leave an already relative path alone', () => {
    const rec = report([fakeCase('a', 'passed', 't/a.test.js')]);
    assert.equal(rec.tests[0].file, 't/a.test.js');
  });

  test('mark a case with no module id rather than dropping it', () => {
    const rec = report([fakeCase('a', 'passed', '')]);
    assert.equal(rec.tests[0].file, '<unknown>');
  });

  test('record the first error message of a failure', () => {
    const rec = report([fakeCase('a', 'failed', '/repo/t/a.test.js', [{ message: 'boom' }, { message: 'and again' }])]);
    assert.equal(rec.tests[0].error, 'boom');
  });

  test('treat pending as skipped, because the body never ran', () => {
    const rec = report([fakeCase('a', 'pending')]);
    assert.equal(rec.tests[0].status, 'skipped');
  });

  test('treat an unknown state as skipped rather than as a pass', () => {
    const rec = report([fakeCase('a', 'something-new')]);
    assert.equal(rec.tests[0].status, 'skipped');
  });

  test('sort tests so the file does not depend on execution order', () => {
    const a = report([fakeCase('b', 'passed'), fakeCase('a', 'passed')]);
    const b = report([fakeCase('a', 'passed'), fakeCase('b', 'passed')]);
    assert.deepEqual(a.tests, b.tests);
  });

  test('carry the run status through from the reason vitest gives', () => {
    const r = new FlakeRankReporter({ root: '/repo', write: false, runId: '1' });
    r.onInit();
    r.onTestCaseResult(fakeCase('a', 'passed'));
    assert.equal(r.onTestRunEnd([], [], 'interrupted').status, 'interrupted');
  });

  test('count unhandled errors', () => {
    const r = new FlakeRankReporter({ root: '/repo', write: false, runId: '1' });
    r.onInit();
    assert.equal(r.onTestRunEnd([], [{ message: 'unhandled' }], 'failed').unhandledErrors, 1);
  });

  test('record a module that failed to load', () => {
    const r = new FlakeRankReporter({ root: '/repo', write: false, runId: '1' });
    r.onInit();
    const rec = r.onTestRunEnd(
      [{ moduleId: '/repo/t/b.test.js', errors: () => [{ message: 'SyntaxError' }] }],
      [],
      'failed',
    );
    assert.deepEqual(rec.moduleErrors, [{ file: 't/b.test.js', message: 'SyntaxError' }]);
  });

  test('a module with no errors adds nothing', () => {
    const r = new FlakeRankReporter({ root: '/repo', write: false, runId: '1' });
    r.onInit();
    const rec = r.onTestRunEnd([{ moduleId: '/repo/t/b.test.js', errors: () => [] }], [], 'passed');
    assert.deepEqual(rec.moduleErrors, []);
  });

  test('accept a result object instead of a result function', () => {
    const r = new FlakeRankReporter({ root: '/repo', write: false, runId: '1' });
    r.onInit();
    r.onTestCaseResult({ fullName: 'a', module: { moduleId: '/repo/t/a.test.js' }, result: { state: 'failed', errors: [] } });
    assert.equal(r.onTestRunEnd([], [], 'failed').tests[0].status, 'failed');
  });

  test('starting a second run clears the first', () => {
    const r = new FlakeRankReporter({ root: '/repo', write: false, runId: '1' });
    r.onInit();
    r.onTestCaseResult(fakeCase('a', 'passed'));
    r.onTestRunEnd([], [], 'passed');
    r.onTestRunStart();
    r.onTestCaseResult(fakeCase('b', 'passed'));
    assert.deepEqual(r.onTestRunEnd([], [], 'passed').tests.map((t) => t.name), ['b']);
  });

  test('a suite with no tests still produces a record', () => {
    const rec = report([]);
    assert.deepEqual(rec.tests, []);
    assert.doesNotThrow(() => normaliseRun(rec));
  });
});

describe('writing', () => {
  test('writes run-<id>.json under the output directory', () => {
    const d = mkdtempSync(join(tmpdir(), 'flakerank-rep-'));
    const r = new FlakeRankReporter({ root: d, outDir: '.flake-runs', runId: '7' });
    r.onInit();
    r.onTestCaseResult(fakeCase('a', 'passed', join(d, 't/a.test.js')));
    r.onTestRunEnd([], [], 'passed');
    const p = join(d, '.flake-runs', 'run-7.json');
    assert.ok(existsSync(p));
    assert.equal(JSON.parse(readFileSync(p, 'utf8')).runId, '7');
    rmSync(d, { recursive: true });
  });

  test('sanitises a run id that would be an awkward filename', () => {
    const d = mkdtempSync(join(tmpdir(), 'flakerank-rep-'));
    const r = new FlakeRankReporter({ root: d, runId: 'ci/job 12' });
    r.onInit();
    r.onTestRunEnd([], [], 'passed');
    assert.ok(existsSync(join(d, '.flake-runs', 'run-ci_job_12.json')));
    assert.equal(JSON.parse(readFileSync(join(d, '.flake-runs', 'run-ci_job_12.json'), 'utf8')).runId, 'ci/job 12');
    rmSync(d, { recursive: true });
  });

  test('picks the next free integer when nobody supplies a run id', () => {
    const d = mkdtempSync(join(tmpdir(), 'flakerank-rep-'));
    mkdirSync(join(d, '.flake-runs'));
    writeFileSync(join(d, '.flake-runs', 'run-1.json'), '{}');
    writeFileSync(join(d, '.flake-runs', 'run-9.json'), '{}');
    const r = new FlakeRankReporter({ root: d, runId: null });
    r.onInit();
    assert.equal(r.onTestRunEnd([], [], 'passed').runId, '10');
    rmSync(d, { recursive: true });
  });

  test('starts at one in an empty directory', () => {
    const d = mkdtempSync(join(tmpdir(), 'flakerank-rep-'));
    const r = new FlakeRankReporter({ root: d, runId: null });
    r.onInit();
    assert.equal(r.onTestRunEnd([], [], 'passed').runId, '1');
    rmSync(d, { recursive: true });
  });

  test('an absolute output directory is used as given', () => {
    const d = mkdtempSync(join(tmpdir(), 'flakerank-rep-'));
    const out = join(d, 'elsewhere');
    const r = new FlakeRankReporter({ root: '/repo', outDir: out, runId: '2' });
    r.onInit();
    r.onTestRunEnd([], [], 'passed');
    assert.ok(existsSync(join(out, 'run-2.json')));
    rmSync(d, { recursive: true });
  });

  test('two runs of the same suite differ only where the results differ', () => {
    const one = report([fakeCase('a', 'passed'), fakeCase('b', 'failed', '/repo/t/a.test.js', [{ message: 'x' }])]);
    const two = report([fakeCase('a', 'passed'), fakeCase('b', 'passed')]);
    assert.equal(one.tests[0].name, two.tests[0].name);
    assert.notEqual(one.tests[1].status, two.tests[1].status);
  });
});
