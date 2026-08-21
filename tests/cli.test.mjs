import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, main } from '../bin/flakerank.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const HISTORIES = join(ROOT, 'fixtures', 'histories');

function capture(argv) {
  let out = '';
  let err = '';
  const code = main(argv, { out: (s) => (out += s), err: (s) => (err += s) });
  return { code, out, err };
}

describe('argument parsing', () => {
  test('accepts the documented rank invocation', () => {
    const { command, flags } = parseArgs(['rank', '--in', 'runs/', '--out-json', 'flaky.json']);
    assert.equal(command, 'rank');
    assert.equal(flags['--in'], 'runs/');
  });

  test('rejects an unknown command', () => {
    assert.throws(() => parseArgs(['analyse', '--in', 'x']), /unknown command/);
  });

  test('rejects an unknown flag rather than ignoring it', () => {
    assert.throws(() => parseArgs(['rank', '--in', 'x', '--sort-by', 'name']), /unknown flag/);
  });

  test('rejects a flag that belongs to the other command', () => {
    assert.throws(() => parseArgs(['rank', '--in', 'x', '--root', 'y']), /not a flag of/);
    assert.throws(() => parseArgs(['quarantine', '--in', 'x', '--out-md', 'y']), /not a flag of/);
  });

  test('rejects a value-taking flag with no value', () => {
    assert.throws(() => parseArgs(['rank', '--in']), /needs a value/);
    assert.throws(() => parseArgs(['rank', '--in', '--json']), /needs a value/);
  });

  test('rejects a positional argument', () => {
    assert.throws(() => parseArgs(['rank', 'runs/']), /unexpected argument/);
  });

  test('requires --in', () => {
    assert.throws(() => parseArgs(['rank']), /needs --in/);
  });

  test('takes help and version in either form', () => {
    for (const argv of [['help'], ['--help'], ['-h'], ['rank', '--in', 'x', '--help']]) {
      assert.equal(parseArgs(argv).command, 'help');
    }
    for (const argv of [['version'], ['--version'], ['-v']]) {
      assert.equal(parseArgs(argv).command, 'version');
    }
  });

  test('rejects an empty command line', () => {
    assert.throws(() => parseArgs([]), /no command/);
  });
});

describe('exit codes', () => {
  test('help exits zero and prints usage', () => {
    const r = capture(['help']);
    assert.equal(r.code, 0);
    assert.match(r.out, /flakerank rank --in/);
  });

  test('a usage error exits 2 and prints usage on stderr', () => {
    const r = capture(['rank', '--nope']);
    assert.equal(r.code, 2);
    assert.match(r.err, /unknown flag/);
    assert.equal(r.out, '');
  });

  test('a missing history exits 1, not 0', () => {
    const r = capture(['rank', '--in', '/nowhere/at/all']);
    assert.equal(r.code, 1);
    assert.match(r.err, /no such history path/);
  });

  test('a malformed history exits 1', () => {
    const d = mkdtempSync(join(tmpdir(), 'flakerank-cli-'));
    writeFileSync(join(d, 'h.json'), '{"schema": "flakerank/history@1", "runs": [{}]}');
    assert.equal(capture(['rank', '--in', join(d, 'h.json')]).code, 1);
    rmSync(d, { recursive: true });
  });

  test('a non-numeric threshold exits 2', () => {
    const r = capture(['rank', '--in', join(HISTORIES, 'evidence_3runs.json'), '--threshold', 'high']);
    assert.equal(r.code, 2);
    assert.match(r.err, /must be a number/);
  });

  test('a fractional --min-runs exits 2', () => {
    const r = capture(['rank', '--in', join(HISTORIES, 'evidence_3runs.json'), '--min-runs', '2.5']);
    assert.equal(r.code, 2);
  });

  test('a negative --z exits 2', () => {
    const r = capture(['rank', '--in', join(HISTORIES, 'evidence_3runs.json'), '--z', '-1']);
    assert.equal(r.code, 2);
  });

  test('--exit-code stays 0 when nothing is worth quarantining', () => {
    const r = capture(['rank', '--in', join(HISTORIES, 'evidence_3runs.json'), '--exit-code']);
    assert.equal(r.code, 0);
  });

  test('--exit-code returns 3 when something is', () => {
    const r = capture(['rank', '--in', join(HISTORIES, 'evidence_150runs.json'), '--exit-code']);
    assert.equal(r.code, 3);
  });

  test('without --exit-code the same history still exits 0', () => {
    assert.equal(capture(['rank', '--in', join(HISTORIES, 'evidence_150runs.json')]).code, 0);
  });
});

describe('output', () => {
  test('rank prints markdown by default', () => {
    const r = capture(['rank', '--in', join(HISTORIES, 'evidence_150runs.json')]);
    assert.match(r.out, /^# Flake ranking/);
    assert.match(r.err, /1 flaky, 0 broken, 1 eligible/);
  });

  test('--json prints a parseable report instead', () => {
    const r = capture(['rank', '--in', join(HISTORIES, 'evidence_3runs.json'), '--json']);
    const doc = JSON.parse(r.out);
    assert.equal(doc.schema, 'flakerank/report@1');
    assert.equal(doc.ranking.length, 2);
  });

  test('--out-json and --out-md write the files', () => {
    const d = mkdtempSync(join(tmpdir(), 'flakerank-cli-'));
    const r = capture([
      'rank', '--in', join(HISTORIES, 'evidence_3runs.json'),
      '--out-json', join(d, 'nested', 'flaky.json'),
      '--out-md', join(d, 'flaky.md'),
    ]);
    assert.equal(r.code, 0);
    assert.ok(existsSync(join(d, 'nested', 'flaky.json')));
    assert.match(readFileSync(join(d, 'flaky.md'), 'utf8'), /# Flake ranking/);
    rmSync(d, { recursive: true });
  });

  test('quarantine prints a patch and says what it refused', () => {
    const r = capture([
      'quarantine', '--in', join(HISTORIES, 'demo.json'), '--root', join(ROOT, 'fixtures', 'demo-suite'),
    ]);
    assert.equal(r.code, 0);
    assert.match(r.out, /^--- a\/t\/api\.test\.js/m);
    assert.match(r.err, /2 quarantined, 0 refused/);
  });

  test('quarantine writes nothing when the sources are not where it was told', () => {
    const r = capture(['quarantine', '--in', join(HISTORIES, 'demo.json'), '--root', tmpdir()]);
    assert.equal(r.out, '');
    assert.match(r.err, /cannot read source file/);
    assert.match(r.err, /0 quarantined, 2 refused/);
  });

  test('the same command twice gives the same bytes', () => {
    const a = capture(['rank', '--in', join(HISTORIES, 'demo.json'), '--json']);
    const b = capture(['rank', '--in', join(HISTORIES, 'demo.json'), '--json']);
    assert.equal(a.out, b.out);
  });
});
