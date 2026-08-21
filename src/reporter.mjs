// The Vitest reporter.
//
// It imports nothing, from vitest or anywhere except node:fs and node:path. Vitest
// reporters are duck-typed: any object with the right method names is a reporter, so
// there is no base class to extend and no version of vitest to pin.
//
// One run of the suite produces one JSON file. Ranking happens later, over many files,
// because a single run cannot tell you anything about flakiness by construction.

import { mkdirSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join, relative, isAbsolute } from 'node:path';

export const RUN_SCHEMA = 'flakerank/run@1';

function normStatus(state) {
  if (state === 'passed') return 'passed';
  if (state === 'failed') return 'failed';
  // vitest reports 'skipped' and 'pending'; both mean the body never ran.
  return 'skipped';
}

export default class FlakeRankReporter {
  constructor(options = {}) {
    this.outDir = options.outDir ?? '.flake-runs';
    this.root = options.root ?? process.cwd();
    this.runId = options.runId ?? process.env.FLAKERANK_RUN ?? null;
    this.commit = options.commit ?? process.env.FLAKERANK_COMMIT ?? process.env.GITHUB_SHA ?? '';
    this.write = options.write ?? true;
    this.cases = [];
    this.lastReport = null;
  }

  onInit() {
    this.cases = [];
  }

  onTestRunStart() {
    this.cases = [];
  }

  onTestCaseResult(testCase) {
    const result = typeof testCase.result === 'function' ? testCase.result() : testCase.result;
    const moduleId = testCase.module?.moduleId ?? testCase.file?.filepath ?? '';
    const errors = (result?.errors ?? []).map((e) => (e && e.message) || String(e));
    this.cases.push({
      file: this.relativise(moduleId),
      name: testCase.fullName ?? testCase.name ?? '<unnamed>',
      status: normStatus(result?.state),
      error: errors.length ? errors[0] : '',
    });
  }

  onTestRunEnd(testModules = [], unhandledErrors = [], reason = 'passed') {
    const moduleErrors = [];
    for (const m of testModules) {
      const err = typeof m?.errors === 'function' ? m.errors() : m?.errors;
      if (Array.isArray(err) && err.length) {
        moduleErrors.push({
          file: this.relativise(m.moduleId ?? ''),
          message: (err[0] && err[0].message) || String(err[0]),
        });
      }
    }
    const record = {
      schema: RUN_SCHEMA,
      runId: String(this.runId ?? this.nextRunId()),
      status: reason === 'interrupted' ? 'interrupted' : reason === 'failed' ? 'failed' : 'passed',
      commit: this.commit,
      unhandledErrors: Array.isArray(unhandledErrors) ? unhandledErrors.length : 0,
      moduleErrors,
      tests: [...this.cases].sort(
        (a, b) => cmp(a.file, b.file) || cmp(a.name, b.name) || cmp(a.status, b.status),
      ),
    };
    this.lastReport = record;
    if (this.write) {
      const dir = isAbsolute(this.outDir) ? this.outDir : join(this.root, this.outDir);
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `run-${sanitise(record.runId)}.json`);
      writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`);
      this.writtenTo = path;
    }
    return record;
  }

  relativise(moduleId) {
    if (!moduleId) return '<unknown>';
    const rel = isAbsolute(moduleId) ? relative(this.root, moduleId) : moduleId;
    return rel.split('\\').join('/');
  }

  /**
   * When nobody supplied a run id, pick the next free integer in the output directory.
   * This keeps a bare `vitest run` loop working, and it is why the id is a string: a CI
   * matrix will pass a job id, and a job id is not always a number.
   */
  nextRunId() {
    const dir = isAbsolute(this.outDir) ? this.outDir : join(this.root, this.outDir);
    let n = 0;
    if (existsSync(dir)) {
      for (const f of readdirSync(dir)) {
        const m = /^run-(\d+)\.json$/.exec(f);
        if (m) n = Math.max(n, Number(m[1]));
      }
    }
    return String(n + 1);
  }
}

function sanitise(id) {
  return id.replace(/[^A-Za-z0-9._-]+/g, '_');
}

function cmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
