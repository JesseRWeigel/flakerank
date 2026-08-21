// Markdown rendering of a ranking.
//
// Nothing here prints a date, a duration, or a hostname. The markdown is a function of
// the run history and nothing else, so two people running the same history get the same
// file and a diff of two reports is a diff of the flakiness.

const HEAD = ['#', 'score', 'fails', 'runs', 'rate', 'bucket', 'quarantine', 'test'];

function esc(s) {
  return String(s).replace(/\|/g, '\\|');
}

function table(rows) {
  const widths = HEAD.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const line = (cells) => `| ${cells.map((c, i) => String(c).padEnd(widths[i])).join(' | ')} |`;
  const sep = `|${widths.map((w) => '-'.repeat(w + 2)).join('|')}|`;
  return [line(HEAD), sep, ...rows.map(line)].join('\n');
}

export function renderMarkdown(report) {
  const out = [];
  out.push('# Flake ranking');
  out.push('');
  out.push(
    `${report.runs.usable} of ${report.runs.total} runs were used ` +
      `(${report.ranking.length} distinct tests seen).`,
  );
  out.push('');

  if (report.unreliable) {
    out.push(`> **Unreliable.** ${report.unreliableReason}`);
    out.push('');
  }

  const flaky = report.ranking.filter((r) => r.bucket === 'flaky');
  if (flaky.length === 0) {
    out.push('No test both passed and failed across the usable runs, so nothing is ranked as flaky.');
  } else {
    out.push(
      '`score` is the lower bound of the 95% Wilson interval on the failure rate. ' +
        'It is deliberately low when there is little evidence: one failure in three runs ' +
        'scores 0.0615, fifty in a hundred and fifty scores 0.2629, and those are the same rate.',
    );
    out.push('');
    out.push(
      table(
        flaky.map((r, i) => [
          i + 1,
          r.score.toFixed(4),
          `${r.failures}/${r.observations}`,
          `${r.runsSeen}/${report.runs.usable}`,
          r.failureRate.toFixed(3),
          r.bucket,
          r.quarantine.eligible ? 'yes' : 'no',
          esc(`${r.file} > ${r.name}`),
        ]),
      ),
    );
  }
  out.push('');

  const others = report.ranking.filter((r) => r.bucket !== 'flaky' && r.bucket !== 'stable');
  if (others.length) {
    out.push('## Not flaky, but not fine either');
    out.push('');
    for (const r of others) {
      out.push(`- \`${r.file} > ${r.name}\`: **${r.bucket}** (${r.failures} failures in ${r.observations} runs)`);
    }
    out.push('');
  }

  const dupes = report.ranking.filter((r) => r.duplicated);
  if (dupes.length) {
    out.push('## Names that are not unique');
    out.push('');
    out.push('Two tests in one file answered to the same full name in at least one run. They are counted as one identity, and no patch can tell them apart.');
    out.push('');
    for (const r of dupes) out.push(`- \`${r.file} > ${r.name}\``);
    out.push('');
  }

  const blocked = report.ranking.filter(
    (r) => r.bucket === 'flaky' && !r.quarantine.eligible,
  );
  if (blocked.length) {
    out.push('## Flaky but not quarantined');
    out.push('');
    for (const r of blocked) {
      out.push(`- \`${r.file} > ${r.name}\`: ${r.quarantine.blockedBy.join('; ')}`);
    }
    out.push('');
  }

  if (report.suspectRuns.length) {
    out.push('## Runs excluded as infrastructure failures');
    out.push('');
    for (const s of report.suspectRuns) {
      out.push(`- run \`${s.runId}\`: ${s.reasons.join('; ')}`);
    }
    out.push('');
  }

  if (report.renameCandidates.length) {
    out.push('## Possible renames');
    out.push('');
    out.push('These are reported, never merged. Two histories are not one history because the names look alike.');
    out.push('');
    for (const c of report.renameCandidates) {
      out.push(
        `- \`${c.file}\`: ${JSON.stringify(c.disappeared)} last seen in run \`${c.lastSeenRun}\`, ` +
          `${JSON.stringify(c.appeared)} first seen in run \`${c.appearedAtRun}\` ` +
          `(similarity ${c.similarity.toFixed(3)})`,
      );
    }
    out.push('');
  }

  if (report.moduleErrorRuns.length) {
    out.push('## Runs where a test file failed to load');
    out.push('');
    out.push('Tests in these files produced no result at all. Absence is not a pass, so they are simply missing from those runs.');
    out.push('');
    for (const m of report.moduleErrorRuns) {
      out.push(`- run \`${m.runId}\`: ${m.files.join(', ')}`);
    }
    out.push('');
  }

  return `${out.join('\n').replace(/\n+$/, '')}\n`;
}
