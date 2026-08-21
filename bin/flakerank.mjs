#!/usr/bin/env node
// flakerank command line.
//
// Exit codes: 0 fine, 2 bad usage, 1 a history that could not be read or ranked,
// 3 with --exit-code when at least one test is eligible for quarantine.

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadHistory, HistoryError } from '../src/history.mjs';
import { rank, DEFAULTS } from '../src/rank.mjs';
import { renderMarkdown } from '../src/report.mjs';
import { buildQuarantinePatch } from '../src/quarantine.mjs';

const VERSION = '0.1.0';

const USAGE = `flakerank ${VERSION}

  flakerank rank --in <dir|file> [options]
  flakerank quarantine --in <dir|file> [options]
  flakerank help
  flakerank version

Input:
  --in <path>           directory of run-*.json files, a history file, or one run file

rank options:
  --out-json <path>     write the full report as JSON
  --out-md <path>       write the markdown table
  --json                print the report as JSON on stdout
  --threshold <float>   minimum Wilson lower bound to propose quarantine (default ${DEFAULTS.quarantineThreshold})
  --min-coverage <f>    fraction of usable runs a test must appear in (default ${DEFAULTS.minCoverage})
  --min-runs <int>      runs needed before failures-only counts as broken (default ${DEFAULTS.minRunsForBroken})
  --z <float>           normal quantile for the interval (default ${DEFAULTS.z})
  --exit-code           exit 3 if any test is eligible for quarantine

quarantine options:
  --root <dir>          where the test sources live (default: the current directory)
  --out <path>          write the unified diff here (default: stdout)
  --threshold, --min-coverage, --min-runs, --z, --exit-code as above
`;

const FLAG_ARITY = {
  '--in': 1,
  '--out-json': 1,
  '--out-md': 1,
  '--out': 1,
  '--root': 1,
  '--threshold': 1,
  '--min-coverage': 1,
  '--min-runs': 1,
  '--z': 1,
  '--json': 0,
  '--exit-code': 0,
  '--help': 0,
  '--version': 0,
};

const COMMAND_FLAGS = {
  rank: ['--in', '--out-json', '--out-md', '--json', '--threshold', '--min-coverage', '--min-runs', '--z', '--exit-code'],
  quarantine: ['--in', '--out', '--root', '--threshold', '--min-coverage', '--min-runs', '--z', '--exit-code'],
};

class UsageError extends Error {}

export function parseArgs(argv) {
  if (argv.length === 0) throw new UsageError('no command given');
  let command = argv[0];
  let rest = argv.slice(1);
  if (command === '--help' || command === '-h') return { command: 'help', flags: {} };
  if (command === '--version' || command === '-v') return { command: 'version', flags: {} };
  if (!Object.prototype.hasOwnProperty.call(COMMAND_FLAGS, command)) {
    if (command === 'help' || command === 'version') return { command, flags: {} };
    throw new UsageError(`unknown command ${JSON.stringify(command)}`);
  }
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith('--')) throw new UsageError(`unexpected argument ${JSON.stringify(a)}`);
    if (!Object.prototype.hasOwnProperty.call(FLAG_ARITY, a)) {
      throw new UsageError(`unknown flag ${JSON.stringify(a)}`);
    }
    if (a === '--help') return { command: 'help', flags: {} };
    if (a === '--version') return { command: 'version', flags: {} };
    if (!COMMAND_FLAGS[command].includes(a)) {
      throw new UsageError(`${a} is not a flag of \`flakerank ${command}\``);
    }
    if (FLAG_ARITY[a] === 0) {
      flags[a] = true;
    } else {
      const v = rest[i + 1];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`);
      flags[a] = v;
      i++;
    }
  }
  if (!flags['--in']) throw new UsageError(`\`flakerank ${command}\` needs --in`);
  return { command, flags };
}

function num(flags, key, fallback) {
  if (flags[key] === undefined) return fallback;
  const v = Number(flags[key]);
  if (!Number.isFinite(v)) throw new UsageError(`${key} must be a number, got ${JSON.stringify(flags[key])}`);
  return v;
}

function options(flags) {
  const o = {
    quarantineThreshold: num(flags, '--threshold', DEFAULTS.quarantineThreshold),
    minCoverage: num(flags, '--min-coverage', DEFAULTS.minCoverage),
    minRunsForBroken: num(flags, '--min-runs', DEFAULTS.minRunsForBroken),
    z: num(flags, '--z', DEFAULTS.z),
  };
  if (o.z <= 0) throw new UsageError('--z must be positive');
  if (!Number.isInteger(o.minRunsForBroken) || o.minRunsForBroken < 1) {
    throw new UsageError('--min-runs must be a positive integer');
  }
  return o;
}

function writeOut(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

export function main(argv, io = {}) {
  const out = io.out ?? ((s) => process.stdout.write(s));
  const err = io.err ?? ((s) => process.stderr.write(s));
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    if (e instanceof UsageError) {
      err(`flakerank: ${e.message}\n\n${USAGE}`);
      return 2;
    }
    throw e;
  }
  const { command, flags } = parsed;
  if (command === 'help') {
    out(USAGE);
    return 0;
  }
  if (command === 'version') {
    out(`${VERSION}\n`);
    return 0;
  }

  let report;
  let opts;
  try {
    opts = options(flags);
    report = rank(loadHistory(flags['--in']), opts);
  } catch (e) {
    if (e instanceof UsageError) {
      err(`flakerank: ${e.message}\n\n${USAGE}`);
      return 2;
    }
    if (e instanceof HistoryError) {
      err(`flakerank: ${e.message}\n`);
      return 1;
    }
    throw e;
  }

  const eligible = report.ranking.filter((r) => r.quarantine.eligible);

  if (command === 'rank') {
    if (flags['--out-json']) writeOut(flags['--out-json'], `${JSON.stringify(report, null, 2)}\n`);
    if (flags['--out-md']) writeOut(flags['--out-md'], renderMarkdown(report));
    if (flags['--json']) out(`${JSON.stringify(report, null, 2)}\n`);
    else out(renderMarkdown(report));
    err(
      `flakerank: ${report.ranking.filter((r) => r.bucket === 'flaky').length} flaky, ` +
        `${report.ranking.filter((r) => r.bucket === 'broken').length} broken, ` +
        `${eligible.length} eligible for quarantine, ` +
        `${report.runs.usable}/${report.runs.total} runs used\n`,
    );
  } else {
    const built = buildQuarantinePatch(report, { root: flags['--root'] ?? process.cwd() });
    if (flags['--out']) writeOut(flags['--out'], built.patch);
    else out(built.patch);
    for (const q of built.quarantined) err(`flakerank: quarantining ${q.file} > ${q.name}\n`);
    for (const r of built.refused) err(`flakerank: refusing ${r.file} > ${r.name}: ${r.reason}\n`);
    err(`flakerank: ${built.quarantined.length} quarantined, ${built.refused.length} refused\n`);
  }

  if (flags['--exit-code'] && eligible.length > 0) return 3;
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
