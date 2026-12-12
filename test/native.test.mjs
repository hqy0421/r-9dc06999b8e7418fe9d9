import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openCatalog } from '../src/catalog/workspace.mjs';
import { scenarioSpec } from '../src/catalog/validate.mjs';
import { parseStylesheet } from '../src/css/parse.mjs';
import { emitSheet, fileSizes, rewriteLocalReferences } from '../src/css/render.mjs';
import { declarationNames, segments } from '../src/css/scan.mjs';
import { alignRecording, selectorInventory } from '../src/atlas/observations.mjs';
import { makeMatrix, narrowMatrix } from '../src/atlas/matrix.mjs';
import { compareRevisions } from '../src/atlas/revision.mjs';
import { assemblePlan } from '../src/packaging/plan.mjs';
import { compareWitnesses, releaseDecision } from '../src/packaging/proof.mjs';
import { downloadPlan } from '../src/packaging/delivery.mjs';
import { makeSerialQueue, openArchive } from '../src/service/archive.mjs';
import { carryPlan } from '../src/atlas/decisions.mjs';
import { digest } from '../src/catalog/workspace.mjs';

function tinyVersion(id, sheets) {
  const built = sheets.map(({ file, kind = 'entry', label = file, text }) => {
    const tree = parseStylesheet(text, file);
    return {
      file, kind, label, text, tree,
      url: '/styles/' + id + '/' + file,
      hash: digest(text),
      size: Buffer.byteLength(text),
    };
  });
  const hashInput = built.map(sheet => sheet.file + '=' + sheet.hash).join('\n');
  return {
    id,
    hash: digest(hashInput),
    stylesheetBytes: built.reduce((total, sheet) => total + sheet.size, 0),
    sheets: built,
    entries: built.filter(sheet => sheet.kind === 'entry'),
    sheet: name => built.find(sheet => sheet.file === name),
  };
}

async function sample() {
  const catalog = await openCatalog();
  const version = catalog.version('folio');
  const sheet = version.sheet('exhibits.css');
  const rule = sheet.tree.rules.find(item => item.selector === '.overflow-card');
  const atlas = alignRecording({
    usage: [{ path: sheet.url, start: rule.start, end: rule.end, used: true, frame: 'test-frame' }],
    sheets: [{ path: sheet.url }],
    matches: [{ selector: rule.selector, count: 1, nodes: ['entry-card'] }],
  }, version);
  const run = { version: version.id, sourceHash: version.hash, atlas, scenario: 'entry-desk', id: 'run-sample' };
  return { catalog, version, sheet, rule, run };
}

test('catalog links owned styles and validates scene recipes', async () => {
  const { catalog, version } = await sample();
  const stage = catalog.scenario('gallery-reduced');
  assert.equal(stage.motion, 'reduce');
  assert.equal(version.entries.length, 2);
  assert.equal(version.sheets.length, 4);
  assert.throws(() => scenarioSpec({ ...stage, steps: [stage.steps[0], stage.steps[0]] }), /Duplicate step/);
  assert.throws(() => version.sheet('outside.css'), /Unknown stylesheet/);
  assert.match(version.hash, /^[0-9a-f]{64}$/);
});

test('CSS scanner handles quoted delimiters and nested groups using original offsets', () => {
  const text = '/* map 🗺 */\n@media screen {\n  [data-name="},"] { content: ";}"; --accent: #455; }\n}';
  const tree = parseStylesheet(text, 'map.css');
  const [rule] = tree.rules;
  assert.equal(rule.start, text.indexOf('[data'));
  assert.equal(rule.line, 3);
  assert.deepEqual(rule.context, ['@media screen']);
  assert.deepEqual(rule.properties, ['content', '--accent']);
  assert.deepEqual(segments(':is(.a,.b), [x="a,b"]', ','), [':is(.a,.b)', '[x="a,b"]']);
  assert.deepEqual(declarationNames('/* contrast */ Color: navy;'), ['color']);
  assert.throws(() => parseStylesheet('.x { color: olive;', 'bad.css'), SyntaxError);
});

test('emission preserves containing conditions and resolves owned relative URLs', () => {
  const text = '@import "./labels.css";\n@media screen { .a { color: red; } .b { color: black; } }';
  const tree = parseStylesheet(text, 'main.css');
  const css = emitSheet({ tree, text }, new Set(['main.css:0', 'main.css:1.1']));
  assert.match(css, /@media screen/);
  assert.match(css, /\.b/);
  assert.doesNotMatch(css, /\.a/);
  assert.match(rewriteLocalReferences(css, '/styles/v/main.css'), /"\/styles\/v\/labels.css"/);
  assert.equal(fileSizes('é').bytes, 2);
});

test('alignment uses owned source range and separates terminal matches', async () => {
  const { version, rule, run } = await sample();
  assert.ok(selectorInventory(version).includes(rule.selector));
  const row = run.atlas.observations.find(value => value.id === rule.id);
  assert.deepEqual(row.frames, ['test-frame']);
  assert.equal(row.matches, 1);
  assert.equal(run.atlas.evidence.groups['used-and-matched'], 1);
  assert.equal(run.atlas.summary.usedRules, 1);
});

test('matrix filters scoped rule evidence and checks source identity', async () => {
  const { rule, version, run } = await sample();
  const matrix = makeMatrix(version, [run]);
  const scoped = narrowMatrix(matrix, { term: 'overflow', use: 'single' });
  assert.deepEqual(scoped.rows.map(row => row.id), [rule.id]);
  assert.equal(matrix.perScenario[0].uniqueBytes, rule.bytes);
  assert.throws(() => makeMatrix(version, [{ ...run, sourceHash: 'old' }]), /single source/);
});

test('a source revision review pairs a deleted rule with its re-added destination', async () => {
  const { catalog } = await sample();
  const report = compareRevisions(catalog.version('folio'), catalog.version('revised'), [], []);
  const moved = report.migrations.find(row => row.from.label === '.overflow-card');
  assert.equal(moved.status, 'moved');
  assert.equal(moved.reason, 'unique-destination');
  assert.equal(moved.to.file, 'foundation.css');
  assert.equal(report.counts.deleted, 0);
  assert.equal(report.added.find(row => row.label === '.overflow-card').paired, true);
  const added = report.rows.find(row => row.status === 'added');
  assert.equal(added.migration.id, moved.id);
  const removed = report.rows.find(row => row.status === 'removed');
  assert.equal(removed.migration.id, moved.id);
});

test('equal destination candidates stay open until an editor confirms one', () => {
  const before = tinyVersion('before', [
    { file: 'base.css', text: '.keep { color: red; }\n' },
    { file: 'legacy.css', text: '.signal { color: navy; }\n' },
  ]);
  const after = tinyVersion('after', [
    { file: 'base.css', text: '.keep { color: red; }\n.signal { color: navy; }\n' },
    { file: 'extra.css', text: '.signal { color: navy; }\n' },
  ]);
  const fromRule = before.sheets[1].tree.rules[0].id;
  const right = after.sheets[1].tree.rules[0].id;
  const open = compareRevisions(before, after, [], []);
  const ambiguous = open.migrations.find(row => row.status === 'ambiguous');
  assert.equal(ambiguous.candidates.length, 2);
  assert.deepEqual(ambiguous.candidates.map(row => row.file).sort(), ['base.css', 'extra.css']);
  assert.equal(ambiguous.reason, 'multiple-destinations');
  assert.equal(open.counts.ambiguous, 1);
  assert.equal(open.counts.moved, 0);
  const confirmed = compareRevisions(before, after, [], [], [{
    id: 'decision-1', createdAt: '2026-01-01T00:00:00.000Z',
    before: { version: 'before', hash: before.hash },
    after: { version: 'after', hash: after.hash },
    fromRule, toRule: right,
  }]);
  const settled = confirmed.migrations.find(row => row.status === 'moved');
  assert.equal(settled.to.file, 'extra.css');
  assert.equal(settled.reason, 'confirmed-by-editor');
  assert.equal(confirmed.counts.ambiguous, 0);
});

test('a new-version plan carries retained rules onto their new rule ids', () => {
  const before = tinyVersion('before', [
    { file: 'base.css', text: '.keep { color: red; }\n' },
    { file: 'legacy.css', text: '.signal { color: navy; }\n.gone { color: olive; }\n' },
  ]);
  const after = tinyVersion('after', [
    { file: 'base.css', text: '.keep { color: red; }\n.signal { color: navy; }\n' },
    { file: 'legacy.css', text: '.retained { color: olive; }\n' },
  ]);
  const signal = before.sheets[1].tree.rules.find(item => item.selector === '.signal').id;
  const gone = before.sheets[1].tree.rules.find(item => item.selector === '.gone').id;
  const plan = {
    id: 'plan-old',
    source: { version: 'before', hash: before.hash },
    pins: [signal, gone],
    allocations: [
      { id: signal, scenes: ['entry-desk'] },
      { id: gone, scenes: ['gallery-guide'] },
    ],
  };
  const carried = carryPlan({ plan, previousVersion: before, version: after, decisions: [] });
  const moved = after.sheets[0].tree.rules.find(item => item.selector === '.signal').id;
  assert.deepEqual(carried.pins, [moved]);
  const retained = carried.carried.find(row => row.from.id === signal);
  assert.equal(retained.action, 'retained');
  assert.equal(retained.to.id, moved);
  // .gone vanished without a candidate, so it waits for a person rather than being dropped silently.
  const waiting = carried.carried.find(row => row.from.id === gone);
  assert.equal(waiting.action, 'pending');
  assert.deepEqual(carried.pending.map(row => row.reason), ['source-removed']);
  assert.deepEqual(carried.pending[0].rule.scenes, ['gallery-guide']);
  assert.deepEqual(carried.previous.pins, [signal, gone]);
  assert.equal(carried.previous.id, plan.id);
});

test('a confirmed removal settles the carried retention', () => {
  const before = tinyVersion('before', [{
    file: 'base.css',
    text: '.keep { color: red; }\n.gone { color: olive; }\n',
  }]);
  const after = tinyVersion('after', [{
    file: 'base.css',
    text: '.keep { color: red; }\n',
  }]);
  const gone = before.sheets[0].tree.rules.find(item => item.selector === '.gone').id;
  const plan = {
    id: 'plan-old',
    source: { version: 'before', hash: before.hash },
    pins: [gone],
    allocations: [{ id: gone, scenes: ['entry-desk'] }],
  };
  const decisions = [{
    id: 'decision-1', createdAt: '2026-01-01T00:00:00.000Z',
    before: { version: 'before', hash: before.hash },
    after: { version: 'after', hash: after.hash },
    fromRule: gone, toRule: null,
  }];
  const carried = carryPlan({ plan, previousVersion: before, version: after, decisions });
  assert.deepEqual(carried.pins, []);
  assert.deepEqual(carried.pending, []);
  const dropped = carried.carried.find(row => row.from.id === gone);
  assert.equal(dropped.action, 'dropped');
  assert.equal(dropped.reason, 'confirmed-deletion');
  assert.deepEqual(carried.decisions, ['decision-1']);
});

test('a source revision review records text changes and preserves evidence references', async () => {
  const { catalog, version, run } = await sample();
  const after = catalog.version('revised');
  const review = compareRevisions(version, after, [run], []);
  assert.deepEqual(review.before.runs, [run.id]);
  assert.ok(review.counts.edited > 0);
  assert.ok(review.rows.some(row => row.status === 'removed' && row.before.label === '.overflow-card'));
});

test('split plan files carry their own digest, reserve is excluded from installation', async () => {
  const { rule, version, run } = await sample();
  const plan = assemblePlan({ version, runs: [run], pins: [rule.id], budget: 2000 });
  plan.id = 'plan-test';
  assert.ok(plan.files.some(file => file.target === 'reserve'));
  assert.equal(plan.allocations.find(row => row.id === rule.id).reason, 'retained-by-editor');
  assert.equal(plan.deliveries[0].files.some(name => name.includes('reserve')), false);
  assert.equal(plan.files[0].sha256.length, 64);
  const archive = downloadPlan(plan, version);
  assert.equal(archive.readUInt32LE(0), 0x04034b50);
  assert.equal(archive.readUInt32LE(archive.length - 22), 0x06054b50);
  assert.ok(archive.includes(Buffer.from('manifest.json')));
  assert.ok(archive.includes(Buffer.from('css/' + plan.files[0].name)));
});

test('proof compares stored style and layout witnesses and release consumes the result', () => {
  const witness = { mark: 'p', text: 'Panel', styles: { color: 'green' }, box: { width: 300 } };
  const modified = { ...witness, styles: { color: 'orange' } };
  assert.equal(compareWitnesses([witness], [modified])[0].field, 'color');
  const plan = { id: 'plan-test', deliveries: [{ scenario: 'gallery', withinBudget: true }] };
  assert.equal(releaseDecision(plan, null).eligible, false);
  assert.equal(releaseDecision(plan, { id: 'proof-test', rows: [{ scenario: 'gallery', pass: true }] }).eligible, true);
});

test('archive keeps independent records and serial queue survives rejected jobs', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'css-atlas-unit-'));
  try {
    const archive = openArchive(directory);
    assert.deepEqual(await archive.gather('runs'), []);
    const entries = await Promise.all([archive.save('runs', { number: 1 }), archive.save('runs', { number: 2 })]);
    assert.notEqual(entries[0].id, entries[1].id);
    assert.equal((await openArchive(directory).get('runs', entries[0].id)).number, 1);
    const queue = makeSerialQueue();
    const order = [];
    const broken = queue.enter(() => { order.push(1); throw new Error('sample'); });
    const next = queue.enter(() => { order.push(2); return 'open'; });
    await assert.rejects(broken, /sample/);
    assert.equal(await next, 'open');
    assert.deepEqual(order, [1, 2]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
