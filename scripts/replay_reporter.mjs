#!/usr/bin/env node
// Replay a recorded history back through the reporter.
//
// Each recorded test becomes a stand-in for the object vitest hands to
// `onTestCaseResult`, with an absolute module id and a result function, and the reporter
// is asked to rebuild the run record. A faithful reporter returns what it was given. If
// it mislabels a status, loses the describe prefix, or fails to make a path relative,
// the round trip stops being the identity and the measurement moves.
//
//   replay_reporter.mjs <history.json>

import { readFileSync } from 'node:fs';
import FlakeRankReporter from '../src/reporter.mjs';

const ROOT = '/repo';

function main(argv) {
  if (argv.length !== 1) {
    process.stderr.write('usage: replay_reporter.mjs <history.json>\n');
    return 2;
  }
  const doc = JSON.parse(readFileSync(argv[0], 'utf8'));
  const out = [];
  for (const run of doc.runs) {
    const reporter = new FlakeRankReporter({ root: ROOT, write: false, runId: run.runId });
    reporter.onInit();
    for (const t of run.tests) {
      reporter.onTestCaseResult({
        name: t.name.split(' > ').pop(),
        fullName: t.name,
        module: { moduleId: `${ROOT}/${t.file}` },
        result: () => ({
          state: t.status,
          errors: t.error ? [{ message: t.error }] : [],
        }),
      });
    }
    const modules = run.moduleErrors.map((m) => ({
      moduleId: `${ROOT}/${m.file}`,
      errors: () => [{ message: m.message }],
    }));
    const unhandled = Array.from({ length: run.unhandledErrors }, (_, i) => ({ message: `unhandled ${i}` }));
    out.push(reporter.onTestRunEnd(modules, unhandled, run.status));
  }
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  return 0;
}

process.exit(main(process.argv.slice(2)));
