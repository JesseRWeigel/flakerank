import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { planEdit, findCallSites, findDescribeNames, unifiedDiff, buildQuarantinePatch, leafName, describeChain } from '../src/quarantine.mjs';

const SRC = `import { describe, test, expect } from 'vitest';

describe('checkout', () => {
  test('renders the total', () => {
    expect(1).toBe(1);
  });

  test('retries the webhook', async () => {
    await go();
  });
});
`;

function fakeReport(rows, extra = {}) {
  return {
    ranking: rows.map((r) => ({
      file: 't/x.test.js',
      bucket: 'flaky',
      score: 0.5,
      failures: 4,
      observations: 6,
      quarantine: { eligible: true, blockedBy: [] },
      ...r,
    })),
    ...extra,
  };
}

describe('names', () => {
  test('the leaf of a full name is the part after the last separator', () => {
    assert.equal(leafName('a > b > c'), 'c');
    assert.equal(leafName('plain'), 'plain');
  });
  test('the describe chain is everything before it', () => {
    assert.deepEqual(describeChain('a > b > c'), ['a', 'b']);
    assert.deepEqual(describeChain('plain'), []);
  });
});

describe('finding call sites', () => {
  test('finds every literal-named test', () => {
    assert.deepEqual(findCallSites(SRC).map((s) => s.name), ['renders the total', 'retries the webhook']);
  });

  test('records the modifier chain', () => {
    const sites = findCallSites("test.concurrent.fails('x', () => {});");
    assert.deepEqual(sites[0].modifiers, ['concurrent', 'fails']);
  });

  test('handles it() as well as test()', () => {
    assert.equal(findCallSites("it('does a thing', () => {});")[0].name, 'does a thing');
  });

  test('does not match a method call that ends in test', () => {
    assert.deepEqual(findCallSites("suite.test('x', () => {});"), []);
    assert.deepEqual(findCallSites("mytest('x', () => {});"), []);
  });

  test('does not match describe', () => {
    assert.deepEqual(findCallSites("describe('group', () => {});"), []);
  });

  test('skips a name built by interpolation, because there is no fixed name to match', () => {
    assert.deepEqual(findCallSites('test(`case ${n}`, () => {});'), []);
  });

  test('accepts a backtick name with no interpolation in it', () => {
    assert.equal(findCallSites('test(`plain backticks`, () => {});')[0].name, 'plain backticks');
  });

  test('unescapes an apostrophe in a name', () => {
    assert.equal(findCallSites("test('it\\'s fine', () => {});")[0].name, "it's fine");
  });

  test('tolerates whitespace and newlines before the name', () => {
    assert.equal(findCallSites("test(\n  'spread out',\n  () => {},\n);")[0].name, 'spread out');
  });

  test('finds describe names separately', () => {
    assert.deepEqual([...findDescribeNames(SRC)], ['checkout']);
  });
});

describe('planning an edit', () => {
  test('inserts .skip after the call name', () => {
    const plan = planEdit(SRC, 'checkout > renders the total');
    assert.equal(plan.ok, true);
    assert.equal(plan.newLine, "  test.skip('renders the total', () => {");
    assert.equal(plan.line, 3);
  });

  test('inserts .skip after an existing modifier chain', () => {
    const src = "test.concurrent('x', () => {});\n";
    assert.equal(planEdit(src, 'x').newLine, "test.concurrent.skip('x', () => {});");
  });

  test('refuses when the name is not in the file', () => {
    const plan = planEdit(SRC, 'checkout > not here');
    assert.equal(plan.ok, false);
    assert.match(plan.reason, /no test call site/);
  });

  test('refuses when two call sites share the name', () => {
    const src = "test('twin', () => {});\ntest('twin', () => {});\n";
    const plan = planEdit(src, 'twin');
    assert.equal(plan.ok, false);
    assert.match(plan.reason, /2 call sites/);
  });

  test('refuses a .each call site rather than skipping the whole table', () => {
    const plan = planEdit("test.each('adds one', () => {});\n", 'adds one');
    assert.equal(plan.ok, false);
    assert.match(plan.reason, /\.each/);
  });

  test('the table form of test.each is invisible to the finder, so it is refused as missing', () => {
    // In `test.each([1, 2])('adds %i')` the name belongs to a second call, and the
    // generated names ("adds 1") never appear in the source at all. Nothing here can
    // skip a single row of a table, and pretending otherwise would skip all of them.
    const src = "test.each([1, 2])('adds %i', () => {});\n";
    assert.deepEqual(findCallSites(src), []);
    assert.match(planEdit(src, 'adds 1').reason, /no test call site/);
  });

  test('refuses a test.only', () => {
    const plan = planEdit("test.only('x', () => {});\n", 'x');
    assert.equal(plan.ok, false);
    assert.match(plan.reason, /\.only/);
  });

  test('refuses a test that is already skipped', () => {
    const plan = planEdit("test.skip('x', () => {});\n", 'x');
    assert.equal(plan.ok, false);
    assert.match(plan.reason, /\.skip/);
  });

  test('refuses a todo', () => {
    assert.match(planEdit("test.todo('x');\n", 'x').reason, /\.todo/);
  });

  test('refuses when the describe block named in the full name is elsewhere', () => {
    const plan = planEdit(SRC, 'billing > renders the total');
    assert.equal(plan.ok, false);
    assert.match(plan.reason, /describe block "billing"/);
  });

  test('allows a modifier it has no opinion about', () => {
    assert.equal(planEdit("test.sequential('x', () => {});\n", 'x').ok, true);
  });
});

describe('unified diff', () => {
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);

  test('produces a header and a hunk', () => {
    const d = unifiedDiff('t/x.js', lines, [{ index: 5, replacement: ['new a', 'new b'] }]);
    const got = d.split('\n');
    assert.equal(got[0], '--- a/t/x.js');
    assert.equal(got[1], '+++ b/t/x.js');
    assert.equal(got[2], '@@ -3,7 +3,8 @@');
  });

  test('the hunk counts match the lines it emits', () => {
    const d = unifiedDiff('t/x.js', lines, [{ index: 5, replacement: ['a'] }]);
    const [, , header, ...body] = d.trimEnd().split('\n');
    const [, oldCount, newCount] = /@@ -\d+,(\d+) \+\d+,(\d+) @@/.exec(header);
    assert.equal(body.filter((l) => l.startsWith(' ') || l.startsWith('-')).length, Number(oldCount));
    assert.equal(body.filter((l) => l.startsWith(' ') || l.startsWith('+')).length, Number(newCount));
  });

  test('two nearby edits share one hunk', () => {
    const d = unifiedDiff('t/x.js', lines, [
      { index: 4, replacement: ['a'] },
      { index: 6, replacement: ['b'] },
    ]);
    assert.equal(d.split('\n').filter((l) => l.startsWith('@@')).length, 1);
  });

  test('two distant edits get their own hunks, and the second offsets by the first', () => {
    const long = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
    const d = unifiedDiff('t/x.js', long, [
      { index: 4, replacement: ['a', 'b'] },
      { index: 30, replacement: ['c'] },
    ]);
    const headers = d.split('\n').filter((l) => l.startsWith('@@'));
    assert.equal(headers.length, 2);
    assert.equal(headers[1], '@@ -28,7 +29,7 @@');
  });

  test('an edit at the start of the file does not run off the top', () => {
    const d = unifiedDiff('t/x.js', lines, [{ index: 0, replacement: ['a'] }]);
    assert.equal(d.split('\n')[2], '@@ -1,4 +1,4 @@');
  });

  test('an edit at the end of the file does not run off the bottom', () => {
    const d = unifiedDiff('t/x.js', lines, [{ index: 11, replacement: ['a'] }]);
    assert.equal(d.split('\n')[2], '@@ -9,4 +9,4 @@');
  });

  test('no edits produces no diff at all', () => {
    assert.equal(unifiedDiff('t/x.js', lines, []), '');
  });
});

describe('building a patch', () => {
  const files = { 't/x.test.js': SRC };
  const readFile = (p) => {
    if (!(p in files)) throw new Error('ENOENT');
    return files[p];
  };

  test('patches the tests it was given', () => {
    const built = buildQuarantinePatch(fakeReport([{ name: 'checkout > retries the webhook' }]), { readFile });
    assert.equal(built.quarantined.length, 1);
    assert.equal(built.refused.length, 0);
    assert.match(built.patch, /\+  test\.skip\('retries the webhook'/);
  });

  test('records the evidence in a comment above the line', () => {
    const built = buildQuarantinePatch(fakeReport([{ name: 'checkout > retries the webhook' }]), { readFile });
    assert.match(built.patch, /\+  \/\/ flakerank: quarantined\. Wilson lower bound 0\.5000 from 4 failures in 6 runs\./);
  });

  test('the comment keeps the indentation of the test it describes', () => {
    const built = buildQuarantinePatch(fakeReport([{ name: 'checkout > retries the webhook' }]), { readFile });
    const line = built.patch.split('\n').find((l) => l.includes('flakerank: quarantined'));
    assert.ok(line.startsWith('+  //'), line);
  });

  test('ignores rows that are not eligible', () => {
    const report = fakeReport([
      { name: 'checkout > retries the webhook', quarantine: { eligible: false, blockedBy: ['too weak'] } },
    ]);
    const built = buildQuarantinePatch(report, { readFile });
    assert.equal(built.patch, '');
    assert.deepEqual(built.quarantined, []);
  });

  test('reports a refusal rather than dropping it silently', () => {
    const built = buildQuarantinePatch(fakeReport([{ name: 'checkout > gone from source' }]), { readFile });
    assert.equal(built.patch, '');
    assert.equal(built.refused.length, 1);
    assert.match(built.refused[0].reason, /no test call site/);
  });

  test('reports an unreadable file as a refusal', () => {
    const built = buildQuarantinePatch(fakeReport([{ name: 'x', file: 't/missing.test.js' }]), { readFile });
    assert.match(built.refused[0].reason, /cannot read source file/);
  });

  test('refuses a file with no trailing newline instead of corrupting it', () => {
    const built = buildQuarantinePatch(fakeReport([{ name: 'x' }]), {
      readFile: () => "test('x', () => {});",
    });
    assert.match(built.refused[0].reason, /does not end with a newline/);
  });

  test('refuses the whole file when two quarantined tests share a source line', () => {
    const oneLiner = "test('a', () => {}); test('b', () => {});\n";
    const built = buildQuarantinePatch(
      fakeReport([{ name: 'a' }, { name: 'b' }]),
      { readFile: () => oneLiner },
    );
    assert.equal(built.patch, '');
    assert.equal(built.quarantined.length, 0);
    assert.equal(built.refused.length, 2);
    assert.match(built.refused[0].reason, /same source line/);
  });

  test('two tests in one file produce one file header and one hunk each', () => {
    const src = `${'x\n'.repeat(20)}test('a', () => {});\n${'y\n'.repeat(20)}test('b', () => {});\n`;
    const built = buildQuarantinePatch(fakeReport([{ name: 'a' }, { name: 'b' }]), { readFile: () => src });
    assert.equal(built.patch.split('\n').filter((l) => l.startsWith('--- ')).length, 1);
    assert.equal(built.patch.split('\n').filter((l) => l.startsWith('@@')).length, 2);
  });

  test('output is stable regardless of the order rows arrive in', () => {
    const src = `${'x\n'.repeat(20)}test('a', () => {});\n${'y\n'.repeat(20)}test('b', () => {});\n`;
    const one = buildQuarantinePatch(fakeReport([{ name: 'a' }, { name: 'b' }]), { readFile: () => src });
    const two = buildQuarantinePatch(fakeReport([{ name: 'b' }, { name: 'a' }]), { readFile: () => src });
    assert.equal(one.patch, two.patch);
  });
});
