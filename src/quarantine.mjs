// Turning a ranking into a patch.
//
// Quarantine is a pull request, not a side effect. Nothing here writes to a test file:
// it emits a unified diff that a person reads, `git apply`s, and reverts when the flake
// is fixed. The patch touches one line per quarantined test and adds one comment line
// recording the evidence, so `git blame` says why the test is off.
//
// The call-site finder refuses far more often than it guesses. If a leaf name matches
// two call sites in a file, or none, or the site uses `test.each`, the test is reported
// as unpatchable with the reason. A patch that skips the wrong test is worse than no
// patch, because the test it silences is one somebody trusted.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const CALL_RE = /(?<![\w$.])(test|it)((?:\.[A-Za-z_$][\w$]*)*)\s*\(\s*(['"`])((?:\\.|(?!\3)[^\\])*)\3/g;
const DESCRIBE_RE = /(?<![\w$.])describe((?:\.[A-Za-z_$][\w$]*)*)\s*\(\s*(['"`])((?:\\.|(?!\2)[^\\])*)\2/g;

// Modifiers that make a mechanical `.skip` insertion wrong or meaningless.
const REFUSED_MODIFIERS = new Set(['each', 'for', 'todo', 'skip', 'skipIf', 'runIf', 'only']);

export const NAME_SEPARATOR = ' > ';

export function leafName(fullName) {
  const parts = fullName.split(NAME_SEPARATOR);
  return parts[parts.length - 1];
}

export function describeChain(fullName) {
  const parts = fullName.split(NAME_SEPARATOR);
  return parts.slice(0, -1);
}

function unescapeLiteral(raw) {
  return raw.replace(/\\(.)/g, (_, c) => {
    if (c === 'n') return '\n';
    if (c === 't') return '\t';
    if (c === 'r') return '\r';
    return c;
  });
}

function lineIndexOf(text, offset) {
  let line = 0;
  for (let i = 0; i < offset; i++) if (text[i] === '\n') line++;
  return line;
}

/** All literal-named `test`/`it` call sites in a source text. */
export function findCallSites(text) {
  const out = [];
  CALL_RE.lastIndex = 0;
  let m;
  while ((m = CALL_RE.exec(text)) !== null) {
    const [, fn, mods, quote, raw] = m;
    if (quote === '`' && raw.includes('${')) continue; // interpolated: not a fixed name
    out.push({
      fn,
      modifiers: mods ? mods.slice(1).split('.') : [],
      name: unescapeLiteral(raw),
      offset: m.index,
      chainEnd: m.index + fn.length + mods.length,
      line: lineIndexOf(text, m.index),
    });
  }
  return out;
}

export function findDescribeNames(text) {
  const out = new Set();
  DESCRIBE_RE.lastIndex = 0;
  let m;
  while ((m = DESCRIBE_RE.exec(text)) !== null) {
    if (m[2] === '`' && m[3].includes('${')) continue;
    out.add(unescapeLiteral(m[3]));
  }
  return out;
}

/**
 * Decide how (or whether) one ranked test can be skipped in its source file.
 * Returns {ok: true, line, newLine} or {ok: false, reason}.
 */
export function planEdit(text, fullName) {
  const leaf = leafName(fullName);
  const sites = findCallSites(text).filter((s) => s.name === leaf);
  if (sites.length === 0) {
    return { ok: false, reason: 'no test call site with that literal name in the file' };
  }
  if (sites.length > 1) {
    return { ok: false, reason: `${sites.length} call sites share that name, so the target is ambiguous` };
  }
  const site = sites[0];
  const bad = site.modifiers.find((mod) => REFUSED_MODIFIERS.has(mod));
  if (bad) return { ok: false, reason: `call site uses .${bad}` };

  const chain = describeChain(fullName);
  if (chain.length) {
    const present = findDescribeNames(text);
    const missing = chain.filter((c) => !present.has(c));
    if (missing.length) {
      return { ok: false, reason: `describe block ${JSON.stringify(missing[0])} is not in this file` };
    }
  }

  const lines = text.split('\n');
  const lineStart = text.lastIndexOf('\n', site.offset - 1) + 1;
  const col = site.chainEnd - lineStart;
  const original = lines[site.line];
  const newLine = `${original.slice(0, col)}.skip${original.slice(col)}`;
  return { ok: true, line: site.line, newLine, original };
}

function evidenceComment(indent, row) {
  return (
    `${indent}// flakerank: quarantined. Wilson lower bound ${row.score.toFixed(4)} ` +
    `from ${row.failures} failures in ${row.observations} runs.`
  );
}

/**
 * Build a unified diff. `edits` is a sorted list of {index, replacement: string[]}
 * over `origLines` (the file split on '\n', without a trailing empty element).
 */
export function unifiedDiff(path, origLines, edits, context = 3) {
  if (edits.length === 0) return '';
  const groups = [];
  for (const e of edits) {
    const g = groups[groups.length - 1];
    if (g && e.index - g[g.length - 1].index <= context * 2) g.push(e);
    else groups.push([e]);
  }
  let offset = 0;
  const out = [`--- a/${path}`, `+++ b/${path}`];
  for (const g of groups) {
    const start = Math.max(0, g[0].index - context);
    const end = Math.min(origLines.length - 1, g[g.length - 1].index + context);
    const oldCount = end - start + 1;
    let newCount = oldCount;
    for (const e of g) newCount += e.replacement.length - 1;
    out.push(`@@ -${start + 1},${oldCount} +${start + 1 + offset},${newCount} @@`);
    const byIndex = new Map(g.map((e) => [e.index, e]));
    for (let i = start; i <= end; i++) {
      const e = byIndex.get(i);
      if (e) {
        out.push(`-${origLines[i]}`);
        for (const r of e.replacement) out.push(`+${r}`);
      } else {
        out.push(` ${origLines[i]}`);
      }
    }
    offset += newCount - oldCount;
  }
  return `${out.join('\n')}\n`;
}

/**
 * Build the quarantine patch for a report.
 *
 * @param {object} report  output of rank()
 * @param {object} opts    {root, readFile}
 */
export function buildQuarantinePatch(report, opts = {}) {
  const root = opts.root ?? process.cwd();
  const readFile = opts.readFile ?? ((p) => readFileSync(join(root, p), 'utf8'));

  const eligible = report.ranking.filter((r) => r.quarantine && r.quarantine.eligible);
  const byFile = new Map();
  for (const row of eligible) {
    if (!byFile.has(row.file)) byFile.set(row.file, []);
    byFile.get(row.file).push(row);
  }

  const quarantined = [];
  const refused = [];
  const chunks = [];

  for (const file of [...byFile.keys()].sort()) {
    let text;
    try {
      text = readFile(file);
    } catch (e) {
      for (const row of byFile.get(file)) {
        refused.push({ file, name: row.name, reason: `cannot read source file (${e.message})` });
      }
      continue;
    }
    if (!text.endsWith('\n')) {
      for (const row of byFile.get(file)) {
        refused.push({ file, name: row.name, reason: 'source file does not end with a newline' });
      }
      continue;
    }
    const lines = text.slice(0, -1).split('\n');
    const edits = [];
    for (const row of byFile.get(file).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const plan = planEdit(text, row.name);
      if (!plan.ok) {
        refused.push({ file, name: row.name, reason: plan.reason });
        continue;
      }
      const indent = /^\s*/.exec(plan.original)[0];
      edits.push({
        index: plan.line,
        replacement: [evidenceComment(indent, row), plan.newLine],
        name: row.name,
      });
      quarantined.push({ file, name: row.name, score: row.score, line: plan.line + 1 });
    }
    if (edits.length === 0) continue;
    edits.sort((a, b) => a.index - b.index);
    const collide = edits.find((e, i) => i > 0 && e.index === edits[i - 1].index);
    if (collide) {
      // Two tests on one physical line: the diff would be built from a line that is
      // being rewritten twice. Refuse the whole file rather than emit a broken hunk.
      for (const e of edits) {
        refused.push({ file, name: e.name, reason: 'another quarantined test shares the same source line' });
      }
      for (let i = quarantined.length - 1; i >= 0; i--) {
        if (quarantined[i].file === file) quarantined.splice(i, 1);
      }
      continue;
    }
    chunks.push(unifiedDiff(file, lines, edits));
  }

  refused.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.name < b.name ? -1 : 1));
  quarantined.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.name < b.name ? -1 : 1));
  return { patch: chunks.join(''), quarantined, refused };
}
