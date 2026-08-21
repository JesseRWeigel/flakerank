// Loading and validating run histories.
//
// A "run" is one execution of the whole suite against one commit. A "history" is an
// ordered list of runs. Order matters: the ranker uses it to tell a test that was
// deleted from a test that was added, and to find rename candidates.
//
// The loader is deliberately strict. A history that silently accepts a run with a
// misspelled status is a history that quietly turns failures into passes.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const RUN_SCHEMA = 'flakerank/run@1';
export const HISTORY_SCHEMA = 'flakerank/history@1';

export const TEST_STATUSES = ['passed', 'failed', 'skipped'];
export const RUN_STATUSES = ['passed', 'failed', 'interrupted'];

export class HistoryError extends Error {}

function fail(msg) {
  throw new HistoryError(msg);
}

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Validate and normalise one run record. Returns a fresh object; never mutates input. */
export function normaliseRun(raw, origin = '<memory>') {
  if (!isPlainObject(raw)) fail(`${origin}: run must be a JSON object`);
  if (raw.schema !== RUN_SCHEMA) {
    fail(`${origin}: expected schema ${RUN_SCHEMA}, got ${JSON.stringify(raw.schema)}`);
  }
  if (typeof raw.runId !== 'string' || raw.runId === '') {
    fail(`${origin}: runId must be a non-empty string`);
  }
  if (!RUN_STATUSES.includes(raw.status)) {
    fail(`${origin}: status must be one of ${RUN_STATUSES.join('|')}, got ${JSON.stringify(raw.status)}`);
  }
  if (!Array.isArray(raw.tests)) fail(`${origin}: tests must be an array`);

  const unhandledErrors = raw.unhandledErrors ?? 0;
  if (!Number.isInteger(unhandledErrors) || unhandledErrors < 0) {
    fail(`${origin}: unhandledErrors must be a non-negative integer`);
  }

  const moduleErrorsRaw = raw.moduleErrors ?? [];
  if (!Array.isArray(moduleErrorsRaw)) fail(`${origin}: moduleErrors must be an array`);
  const moduleErrors = moduleErrorsRaw.map((m, i) => {
    if (!isPlainObject(m)) fail(`${origin}: moduleErrors[${i}] must be an object`);
    if (typeof m.file !== 'string' || m.file === '') fail(`${origin}: moduleErrors[${i}].file must be a non-empty string`);
    return { file: m.file, message: typeof m.message === 'string' ? m.message : '' };
  });

  const tests = raw.tests.map((t, i) => {
    if (!isPlainObject(t)) fail(`${origin}: tests[${i}] must be an object`);
    if (typeof t.file !== 'string' || t.file === '') fail(`${origin}: tests[${i}].file must be a non-empty string`);
    if (typeof t.name !== 'string' || t.name === '') fail(`${origin}: tests[${i}].name must be a non-empty string`);
    if (!TEST_STATUSES.includes(t.status)) {
      fail(`${origin}: tests[${i}].status must be one of ${TEST_STATUSES.join('|')}, got ${JSON.stringify(t.status)}`);
    }
    return {
      file: t.file,
      name: t.name,
      status: t.status,
      error: typeof t.error === 'string' ? t.error : '',
    };
  });

  return {
    runId: raw.runId,
    status: raw.status,
    commit: typeof raw.commit === 'string' ? raw.commit : '',
    unhandledErrors,
    moduleErrors,
    tests,
    origin,
  };
}

/**
 * Natural-order comparison so run-2 sorts before run-10.
 * Splits each string into digit and non-digit chunks and compares chunkwise.
 */
export function naturalCompare(a, b) {
  const re = /(\d+)|(\D+)/g;
  const as = String(a).match(re) ?? [];
  const bs = String(b).match(re) ?? [];
  for (let i = 0; i < Math.max(as.length, bs.length); i++) {
    const x = as[i];
    const y = bs[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d < 0 ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

/** Load a history from a directory of run files, a single history file, or a single run file. */
export function loadHistory(path) {
  let st;
  try {
    st = statSync(path);
  } catch {
    fail(`no such history path: ${path}`);
  }
  if (st.isDirectory()) {
    const names = readdirSync(path).filter((n) => n.endsWith('.json')).sort(naturalCompare);
    if (names.length === 0) fail(`no .json run files in ${path}`);
    const runs = names.map((n) => normaliseRun(readJson(join(path, n)), n));
    return finaliseHistory(runs);
  }
  const doc = readJson(path);
  if (isPlainObject(doc) && doc.schema === HISTORY_SCHEMA) {
    if (!Array.isArray(doc.runs)) fail(`${path}: history.runs must be an array`);
    const runs = doc.runs.map((r, i) => normaliseRun(r, `${path}#runs[${i}]`));
    return finaliseHistory(runs);
  }
  return finaliseHistory([normaliseRun(doc, path)]);
}

function readJson(p) {
  let text;
  try {
    text = readFileSync(p, 'utf8');
  } catch (e) {
    fail(`cannot read ${p}: ${e.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    fail(`${p}: invalid JSON (${e.message})`);
  }
}

function finaliseHistory(runs) {
  const seen = new Set();
  for (const r of runs) {
    if (seen.has(r.runId)) fail(`duplicate runId ${JSON.stringify(r.runId)}; runs must be distinguishable`);
    seen.add(r.runId);
  }
  return runs;
}
