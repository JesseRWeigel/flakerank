// Ranking tests by how much evidence there is that they are flaky.
//
// The whole design rests on one distinction: a *rate* is not *evidence*. A test that
// failed 1 of 3 runs and a test that failed 50 of 150 runs both have a 33% failure
// rate, and a ranker that treats them the same is ranking noise. The Wilson lower
// bound at 95% separates them: 0.0615 against 0.2629.
//
// Everything else here is about what must NOT be called flaky:
//   - a test that failed every run it ran is broken, not flaky
//   - a test that only ever ran once has no evidence either way
//   - a test that was absent from a run did not "pass" that run
//   - a run where nearly everything failed at once is usually infrastructure

export const DEFAULTS = Object.freeze({
  z: 1.96,                  // 95% two-sided normal quantile
  minRunsForBroken: 3,      // failures-only below this is "insufficient", not "broken"
  quarantineThreshold: 0.2, // minimum Wilson lower bound to propose quarantine
  minCoverage: 0.5,         // fraction of usable runs a test must appear in to be quarantined
  suspectFailRate: 0.5,     // a run failing at least this fraction is a suspect candidate
  suspectMargin: 0.4,       // ...but only if it exceeds the median of the other runs by this
  suspectMinRuns: 3,        // outlier detection needs a baseline to be an outlier against
  suspectMinTests: 4,       // a 2-test run failing both is not evidence of infrastructure
  maxSuspectFraction: 1 / 3, // above this, the history is declared unreliable
  renameSimilarity: 0.6,    // Dice coefficient over character bigrams
});

export const BUCKETS = Object.freeze(['flaky', 'broken', 'insufficient', 'no_evidence', 'stable']);
const BUCKET_RANK = Object.freeze(Object.fromEntries(BUCKETS.map((b, i) => [b, i])));

/**
 * Wilson score interval for a binomial proportion.
 * Returns [low, high], both clamped to [0, 1]. n === 0 gives [0, 1]: no evidence.
 */
export function wilson(failures, n, z = DEFAULTS.z) {
  if (!Number.isInteger(failures) || !Number.isInteger(n)) {
    throw new TypeError('wilson() takes integer counts');
  }
  if (n < 0 || failures < 0 || failures > n) {
    throw new RangeError(`wilson(): need 0 <= failures <= n, got ${failures}/${n}`);
  }
  if (n === 0) return [0, 1];
  const z2 = z * z;
  const denom = n + z2;
  const centre = (failures + z2 / 2) / denom;
  const half = (z / denom) * Math.sqrt((failures * (n - failures)) / n + z2 / 4);
  return [clamp01(centre - half), clamp01(centre + half)];
}

function clamp01(x) {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

// A NUL separator, because a space would make ("a.js", "x y") and ("a.js x", "y")
// the same key, and a NUL cannot appear in a path or in a test name coming out of
// a JS runner.
const KEY_SEP = "\u0000";

export function testKey(file, name) {
  return `${file}${KEY_SEP}${name}`;
}

function median(xs) {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Dice coefficient over character bigrams. Deterministic, cheap, no dependencies. */
export function bigramDice(a, b) {
  const grams = (s) => {
    const out = new Map();
    for (let i = 0; i + 1 < s.length; i++) {
      const g = s.slice(i, i + 2);
      out.set(g, (out.get(g) ?? 0) + 1);
    }
    return out;
  };
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const ga = grams(a);
  const gb = grams(b);
  let shared = 0;
  let total = 0;
  for (const c of ga.values()) total += c;
  for (const [g, c] of gb) {
    total += c;
    const av = ga.get(g);
    if (av !== undefined) shared += Math.min(av, c);
  }
  return (2 * shared) / total;
}

/** Flag runs that look like the infrastructure failed rather than the code. */
export function findSuspectRuns(runs, opts) {
  const o = { ...DEFAULTS, ...opts };
  const stats = runs.map((r) => {
    let passed = 0;
    let failed = 0;
    for (const t of r.tests) {
      if (t.status === 'passed') passed++;
      else if (t.status === 'failed') failed++;
    }
    const n = passed + failed;
    return { runId: r.runId, passed, failed, n, failRate: n === 0 ? 0 : failed / n };
  });

  const suspect = new Map();
  for (let i = 0; i < runs.length; i++) {
    const reasons = [];
    if (runs[i].status === 'interrupted') reasons.push('run reported status=interrupted');
    if (runs[i].unhandledErrors > 0) {
      reasons.push(`run reported ${runs[i].unhandledErrors} unhandled error(s) outside any test`);
    }
    const s = stats[i];
    if (
      runs.length >= o.suspectMinRuns &&
      s.n >= o.suspectMinTests &&
      s.failRate >= o.suspectFailRate
    ) {
      const others = stats.filter((_, j) => j !== i).map((x) => x.failRate);
      const base = median(others);
      if (s.failRate - base >= o.suspectMargin) {
        reasons.push(
          `${s.failed} of ${s.n} tests failed (${pct(s.failRate)}), against a median of ${pct(base)} across the other ${others.length} runs`,
        );
      }
    }
    if (reasons.length) suspect.set(runs[i].runId, reasons);
  }
  return { suspect, stats };
}

function pct(x) {
  return `${(x * 100).toFixed(1)}%`;
}

/**
 * Rank the tests in a history.
 *
 * @param {Array} runs   normalised runs, oldest first
 * @param {object} opts  overrides for DEFAULTS
 */
export function rank(runs, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  if (!Array.isArray(runs)) throw new TypeError('rank() takes an array of runs');

  const { suspect, stats } = findSuspectRuns(runs, o);
  const usable = runs.filter((r) => !suspect.has(r.runId));
  const unreliable = runs.length > 0 && suspect.size > runs.length * o.maxSuspectFraction;

  // Every test seen in any run, including suspect ones, so the report can mention them.
  const tests = new Map();
  const ensure = (file, name) => {
    const k = testKey(file, name);
    let t = tests.get(k);
    if (!t) {
      t = {
        key: k,
        file,
        name,
        passed: 0,
        failed: 0,
        skipped: 0,
        seenIn: [],          // usable runs only
        seenInAny: [],       // including suspect runs
        duplicated: false,
        errors: new Map(),
      };
      tests.set(k, t);
    }
    return t;
  };

  for (const r of runs) {
    const seenThisRun = new Set();
    const suspectRun = suspect.has(r.runId);
    // Collapse duplicates within one run: a full name that appears twice is one
    // identity as far as this tool can tell, and a failure in either instance is a
    // failure of that identity.
    const perRun = new Map();
    for (const t of r.tests) {
      const k = testKey(t.file, t.name);
      const entry = ensure(t.file, t.name);
      entry.seenInAny.push(r.runId);
      if (seenThisRun.has(k)) entry.duplicated = true;
      seenThisRun.add(k);
      const prev = perRun.get(k);
      const worst = prev === undefined ? t.status : worseStatus(prev.status, t.status);
      perRun.set(k, { status: worst, error: t.error || prev?.error || '' });
    }
    if (suspectRun) continue;
    for (const [k, v] of perRun) {
      const entry = tests.get(k);
      entry.seenIn.push(r.runId);
      if (v.status === 'passed') entry.passed++;
      else if (v.status === 'failed') {
        entry.failed++;
        if (v.error) entry.errors.set(v.error, (entry.errors.get(v.error) ?? 0) + 1);
      } else entry.skipped++;
    }
  }

  const usableIds = usable.map((r) => r.runId);
  const lastUsable = usableIds.length ? usableIds[usableIds.length - 1] : null;

  const rows = [];
  for (const t of tests.values()) {
    const n = t.passed + t.failed;
    const [low, high] = wilson(t.failed, n, o.z);
    const bucket = classify(t.failed, n, o);
    const coverage = usable.length === 0 ? 0 : t.seenIn.length / usable.length;
    const presentInLast = lastUsable !== null && t.seenIn.includes(lastUsable);
    rows.push({
      file: t.file,
      name: t.name,
      bucket,
      score: bucket === 'flaky' ? low : 0,
      wilsonLow: low,
      wilsonHigh: high,
      failures: t.failed,
      passes: t.passed,
      skips: t.skipped,
      observations: n,
      failureRate: n === 0 ? 0 : t.failed / n,
      runsSeen: t.seenIn.length,
      coverage,
      presentInLastRun: presentInLast,
      duplicated: t.duplicated,
      distinctErrors: t.errors.size,
      topError: topError(t.errors),
    });
  }

  rows.sort(compareRows);

  const renameCandidates = findRenames(rows, usable, o);
  const renamedAway = new Set(renameCandidates.map((c) => testKey(c.file, c.disappeared)));

  for (const row of rows) {
    row.quarantine = quarantineDecision(row, { ...o, unreliable, renamedAway });
  }

  return {
    schema: 'flakerank/report@1',
    options: {
      z: o.z,
      minRunsForBroken: o.minRunsForBroken,
      quarantineThreshold: o.quarantineThreshold,
      minCoverage: o.minCoverage,
    },
    runs: {
      total: runs.length,
      usable: usable.length,
      ids: runs.map((r) => r.runId),
      usableIds,
    },
    unreliable,
    unreliableReason: unreliable
      ? `${suspect.size} of ${runs.length} runs look like infrastructure failures; too much of the history would have to be discarded to rank anything`
      : '',
    suspectRuns: [...suspect.entries()].map(([runId, reasons]) => ({ runId, reasons })),
    runStats: stats,
    moduleErrorRuns: runs
      .filter((r) => r.moduleErrors.length > 0)
      .map((r) => ({ runId: r.runId, files: r.moduleErrors.map((m) => m.file) })),
    renameCandidates,
    ranking: rows,
  };
}

function worseStatus(a, b) {
  const order = { skipped: 0, passed: 1, failed: 2 };
  return order[a] >= order[b] ? a : b;
}

function topError(errors) {
  let best = '';
  let bestN = -1;
  for (const [msg, n] of [...errors.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1))) {
    if (n > bestN) {
      best = msg;
      bestN = n;
    }
  }
  return best;
}

export function classify(failed, n, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  if (n === 0) return 'no_evidence';
  if (failed === 0) return 'stable';
  if (failed < n) return 'flaky';
  return n >= o.minRunsForBroken ? 'broken' : 'insufficient';
}

function compareRows(a, b) {
  const d = BUCKET_RANK[a.bucket] - BUCKET_RANK[b.bucket];
  if (d !== 0) return d;
  if (b.score !== a.score) return b.score - a.score;
  if (b.failures !== a.failures) return b.failures - a.failures;
  if (b.observations !== a.observations) return b.observations - a.observations;
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return 0;
}

/**
 * A rename looks exactly like one test being deleted and another appearing, and this
 * tool never guesses which it was. It reports the pair and lets a human decide, because
 * merging two histories on a similarity score would invent evidence that does not exist.
 */
export function findRenames(rows, usableRuns, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const index = new Map(usableRuns.map((r, i) => [r.runId, i]));
  const withSpan = rows
    .filter((r) => r.runsSeen > 0)
    .map((r) => ({ row: r, first: Infinity, last: -Infinity }));
  const byKey = new Map();
  for (const w of withSpan) byKey.set(testKey(w.row.file, w.row.name), w);
  for (const r of usableRuns) {
    const i = index.get(r.runId);
    for (const t of r.tests) {
      const w = byKey.get(testKey(t.file, t.name));
      if (!w) continue;
      if (i < w.first) w.first = i;
      if (i > w.last) w.last = i;
    }
  }
  const lastIdx = usableRuns.length - 1;
  const gone = withSpan.filter((w) => w.last < lastIdx);
  const arrived = withSpan.filter((w) => w.first > 0);

  const out = [];
  for (const g of gone) {
    let best = null;
    for (const a of arrived) {
      if (a.row.file !== g.row.file) continue;
      if (a.first <= g.last) continue; // must appear only after the other left
      const sim = bigramDice(g.row.name, a.row.name);
      if (sim < o.renameSimilarity) continue;
      if (!best || sim > best.similarity || (sim === best.similarity && a.row.name < best.appeared)) {
        best = { similarity: sim, appeared: a.row.name, appearedAtRun: usableRuns[a.first].runId };
      }
    }
    if (best) {
      out.push({
        file: g.row.file,
        disappeared: g.row.name,
        lastSeenRun: usableRuns[g.last].runId,
        appeared: best.appeared,
        appearedAtRun: best.appearedAtRun,
        similarity: best.similarity,
      });
    }
  }
  out.sort((x, y) =>
    y.similarity - x.similarity ||
    (x.file < y.file ? -1 : x.file > y.file ? 1 : 0) ||
    (x.disappeared < y.disappeared ? -1 : 1),
  );
  return out;
}

function quarantineDecision(row, o) {
  const reasons = [];
  if (o.unreliable) reasons.push('history is unreliable');
  if (row.bucket !== 'flaky') reasons.push(`bucket is ${row.bucket}, not flaky`);
  if (row.score < o.quarantineThreshold) {
    reasons.push(`score ${row.score.toFixed(4)} is below the threshold ${o.quarantineThreshold}`);
  }
  if (row.coverage < o.minCoverage) {
    reasons.push(`seen in only ${row.runsSeen} of the usable runs`);
  }
  if (!row.presentInLastRun) reasons.push('not present in the most recent usable run');
  if (row.duplicated) reasons.push('the same full name appears more than once in a run');
  if (o.renamedAway.has(testKey(row.file, row.name))) {
    reasons.push('looks like it was renamed rather than deleted');
  }
  return { eligible: reasons.length === 0, blockedBy: reasons };
}
