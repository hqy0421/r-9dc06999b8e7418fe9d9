import { button, bytes, detail, empty, heading, label, link, node, table, timestamp } from './client.js';

const useTerms = {
  all: 'Every selected scene',
  single: 'One scene',
  several: 'Several scenes',
  unobserved: 'Loaded; no use observed',
  unloaded: 'Unloaded',
  structural: 'Definition or directive',
};

export function useFilters() {
  return [
    { id: '', title: 'All rules' },
    ...Object.entries(useTerms).map(([id, title]) => ({ id, title })),
  ];
}

function group(children, className = 'details') {
  return node('div', { className }, ...children);
}

export function section(title, children) {
  return group([heading(title), ...children], 'result-section');
}

function statistics(entries) {
  return node('dl', { className: 'statistics' }, ...entries.map(([title, value]) => (
    node('div', {}, node('dt', { text: title }), node('dd', { text: value }))
  )));
}

function names(values) {
  return values.length ? values.join(', ') : '—';
}

export function recordings(rows, selected, toggle, open) {
  if (rows.length === 0) return empty('Record a scene to start the rule matrix.');
  return table(['Use', 'Scene', 'Revision', 'Viewport', 'Used rules', 'CSS transferred', 'Recording'], rows.map(run => {
    const viewport = run.condition.viewport;
    const check = node('input', { attrs: { type: 'checkbox', 'aria-label': 'Select ' + run.scenario + ', ' + timestamp(run.createdAt) } });
    check.checked = selected.has(run.id);
    check.addEventListener('change', () => toggle(run.id, check.checked));
    return [
      check,
      run.scenario,
      run.version,
      viewport.width + ' × ' + viewport.height,
      String(run.ruleCount),
      bytes(run.requestBytes),
      button(timestamp(run.createdAt), () => open(run.id), run.id),
    ];
  }));
}

function requestTable(requests) {
  if (!requests.length) return empty('No stylesheet requests observed.');
  return table(['Stylesheet', 'Status', 'Encoding', 'Body', 'Transferred', 'Start'], requests.map(request => [
    link(request.path, request.path, { target: '_blank' }),
    request.error || String(request.status ?? 'Pending'),
    request.encoding ?? '—',
    request.bodyBytes === null || request.bodyBytes === undefined ? '—' : bytes(request.bodyBytes),
    request.transferBytes === null ? '—' : bytes(request.transferBytes),
    request.start + ' ms',
  ]));
}

function timelineTable(timeline) {
  return table(['Step', 'Action', 'Page time'], timeline.map(point => [
    point.step,
    point.action ?? 'navigation',
    point.at + ' ms',
  ]));
}

export function captureDetail(run) {
  const { facts, engine, timeline, requests, styleTransferBytes } = run.recording;
  const used = run.atlas.observations.filter(row => row.used);
  return section(run.scenario + ' · ' + timestamp(run.createdAt), [
    statistics([
      ['Chromium', engine.product],
      ['Document elements', facts.elements],
      ['Used rules', run.atlas.summary.usedRules],
      ['Stylesheet transfer', bytes(styleTransferBytes)],
      ['Compressed body bytes', run.recording.stylesheetTransport ? bytes(run.recording.stylesheetTransport.bodyBytes) : '—'],
      ['Unmapped ranges', run.atlas.summary.unboundRanges],
    ]),
    detail('Scenario timeline', false, timelineTable(timeline)),
    detail('Stylesheet requests', true, requestTable(requests.filter(entry => entry.type === 'Stylesheet'))),
    detail('Used rules and terminal DOM matches', false,
      table(['Rule', 'Location', 'Browser frames', 'Matches'], used.map(row => [
        row.label, row.file + ':' + row.line, String(row.frames.length), String(row.matches ?? '—'),
      ]))),
    evidenceDetail(run.atlas.evidence),
    group([
      link('Open recording JSON', '/api/runs/' + run.id, { target: '_blank' }),
      link('Download recording dossier', '/recordings/' + run.id + '.html', { download: run.id + '.html' }),
    ], 'inline-actions'),
  ]);
}

function evidenceDetail(evidence) {
  if (!evidence) return null;
  return detail('Reconcile CDP use and DOM matches', false, group([
    table(['Source file', 'Loaded rules', 'Observed rules', 'Used, no DOM match', 'DOM match, no observed use'],
      evidence.sources.map(source => [
        source.file, String(source.loaded), String(source.observed),
        String(source.groups['used-only']), String(source.groups['matched-only']),
      ])),
    table(['Rule', 'Source', 'Evidence', 'DOM matches'], evidence.differences.map(row => [
      row.label, row.file + ':' + row.line, row.evidence, String(row.matches),
    ])),
  ]));
}

function scopeCells(row, scenarios) {
  return scenarios.map(scene => {
    const active = row.scenes.includes(scene);
    const loaded = row.loaded.includes(scene);
    const description = active ? 'Used' : loaded ? 'Loaded' : 'Unloaded';
    return node('span', {
      text: description,
      className: active ? 'cell-used' : 'cell-idle',
      attrs: { title: scene + ': ' + description },
    });
  });
}

export function matrixView(matrix, openRule) {
  const count = matrix.visible ?? matrix.summary;
  return group([
    statistics([
      ['Rules shown', count.rules + ' / ' + matrix.summary.rules],
      ['Stylesheet bytes shown', bytes(count.totalBytes)],
      ['Observed-use bytes', bytes(count.usedBytes)],
      ['Scenes', matrix.scenarios.length],
    ]),
    detail('Source files', false,
      table(['File', 'Role', 'Rules', 'Source bytes', 'Used bytes'], matrix.files.map(file => [
        file.file, file.kind, String(file.rules), bytes(file.totalBytes), bytes(file.usedBytes),
      ]))),
    detail('Use by scene and property', false, group([
      table(['Scene', 'Used rules', 'Unique CSS', 'Shared CSS', 'Source files'], matrix.perScenario.map(scene => [
        scene.scenario, String(scene.used), bytes(scene.uniqueBytes), bytes(scene.sharedBytes), names(scene.files),
      ])),
      table(['Property group', 'Rules', 'Observed', 'Rule bytes', 'Source files'], matrix.properties.map(property => [
        property.id, String(property.rules), String(property.used), bytes(property.bytes), names(property.files),
      ])),
    ])),
    matrix.rows.length > 0
      ? table(['Source rule', 'Context', 'Evidence', ...matrix.scenarios], matrix.rows.map(row => [
        group([
          button(row.label, () => openRule(row.id)),
          label(row.file + ':' + row.line),
        ], 'rule-cell'),
        names(row.context),
        useTerms[row.usage],
        ...scopeCells(row, matrix.scenarios),
      ]))
      : empty('No rules match these filters.'),
  ]);
}

export function ruleView(rule, pinned, change, allowRetention = true) {
  const controls = [link('Open stylesheet', rule.url, { target: '_blank' })];
  if (rule.sourceKind === 'entry' && allowRetention) {
    controls.unshift(button(pinned ? 'Remove retention' : 'Retain in shared files', change));
  }
  return section(rule.file + ':' + rule.line, [
    label(rule.label + (rule.context.length ? ' · ' + rule.context.join(' › ') : '')),
    node('pre', { text: rule.text, className: 'source' }),
    group(controls, 'inline-actions'),
  ]);
}

export function revisions(report, { openRule, confirm, confirmDeletion }) {
  const rows = report.rows.filter(row => row.status !== 'unchanged');
  const item = (rule, version) => rule
    ? group([
      openRule
        ? button(rule.label, () => openRule(rule.id, version), rule.file + ':' + rule.line)
        : node('code', { text: rule.label }),
      label(rule.file + ':' + rule.line),
      label('Used: ' + names(rule.scenes) + ' · loaded: ' + names(rule.loaded)),
    ], 'rule-cell')
    : null;
  const changes = rows.filter(row => row.status !== 'added' && row.status !== 'removed');
  const migrationRows = report.migrations.map(migration => [
    label({ moved: 'Moved', ambiguous: 'Needs a decision', deleted: 'Removed' }[migration.status],
      migration.status === 'moved' ? 'ok' : 'warn'),
    item(migration.from, report.before.version),
    migration.to
      ? item(migration.to, report.after.version)
      : migration.candidates.length
        ? group(migration.candidates.map(candidate => group([
          node('code', { text: candidate.label }),
          label(candidate.file + ':' + candidate.line),
          label('Used: ' + names(candidate.scenes) + ' · loaded: ' + names(candidate.loaded)),
        ], 'rule-cell')), 'candidate-list')
        : label('No destination', 'warn'),
    migration.status === 'ambiguous'
      ? group([
        ...migration.candidates.map(candidate => button(
          'Confirm ' + candidate.file + ':' + candidate.line,
          () => confirm(migration, candidate.id),
          'Keep ' + migration.from.label + ' at ' + candidate.label + ' in ' + candidate.file,
        )),
        button('Confirm removal', () => confirmDeletion(migration), 'Keep this rule deleted in the new revision'),
      ], 'inline-actions')
      : migration.status === 'deleted'
        ? group([
          label('No candidate carries this rule', 'warn'),
          button('Confirm removal', () => confirmDeletion(migration), 'Keep this rule deleted in the new revision'),
        ], 'inline-actions')
        : label(migration.reason === 'confirmed-by-editor'
          ? 'Confirmed ' + migration.to.file
          : 'Unique destination in ' + migration.to.file, 'ok'),
    String(migration.byteChange),
  ]);
  return group([
    statistics(Object.entries(report.counts).map(([key, amount]) => [key.replace('-', ' '), amount])),
    detail('Recorded use in each revision', false, table(
      ['Revision', 'Recordings', 'Scenes', 'Rules in use', 'Rules loaded'],
      [report.before, report.after].map(side => [
        side.version,
        String(side.runs.length),
        names(side.scenarios ?? []),
        String(side.usedRules ?? 0),
        String(side.loadedRules ?? 0),
      ]),
    )),
    report.migrations.length
      ? detail('Rule migrations between files', true,
        table(['Result', report.before.version, report.after.version, 'Disposition', 'Bytes Δ'], migrationRows))
      : null,
    changes.length
      ? table(['Change', report.before.version, report.after.version, 'Bytes Δ'], changes.map(row => [
        row.status, item(row.before, report.before.version), item(row.after, report.after.version), String(row.byteChange),
      ]))
      : empty('The selected revisions have no recorded rule differences.'),
    detail('Every added and removed rule', false,
      table(['Change', report.before.version, report.after.version, 'Paired by migration'], rows
        .filter(row => row.status === 'added' || row.status === 'removed')
        .map(row => [
          row.status,
          item(row.before, report.before.version),
          item(row.after, report.after.version),
          row.migration ? 'yes · ' + row.migration.status : 'no',
        ]))),
    detail('Confirmed decisions for this pair', false, decisionTable(report.decisions ?? [])),
  ]);
}

function decisionTable(decisions) {
  if (!decisions.length) return empty('No migration decision has been confirmed for this revision pair.');
  return table(['Confirmed', 'From', 'To', 'Kind', 'Note'], decisions.map(decision => [
    timestamp(decision.createdAt),
    decision.fromRule,
    decision.toRule ?? 'removed',
    decision.reason,
    decision.note || '—',
  ]));
}

export function plans(rows, open) {
  if (!rows.length) return empty('Build a plan after selecting one or more recordings of the same revision.');
  return table(['Saved', 'Source', 'Scenes', 'Generated CSS', 'Scene budgets'], rows.map(plan => [
    button(timestamp(plan.createdAt), () => open(plan.id), plan.id),
    plan.source.version,
    names(plan.scenarios),
    bytes(plan.totals.generated),
    plan.overBudget ? String(plan.overBudget) + ' over budget' : 'Within budget',
  ]));
}

function planFiles(plan) {
  return table(['File', 'Scope', 'Rules', 'CSS', 'Gzip', 'Brotli'], plan.files.map(file => [
    link(file.name, '/bundle/' + plan.id + '/' + file.name + '?download', { download: file.name, title: file.sha256 }),
    file.target,
    String(file.rules),
    bytes(file.bytes),
    bytes(file.gzip),
    bytes(file.brotli),
  ]));
}

function deliveryTable(plan, check) {
  return table(['Scene', 'Preview', 'Files', 'Gzip', 'Budget', 'Chromium'], plan.deliveries.map(scene => [
    scene.scenario,
    link('Open combined', '/stage/' + plan.source.version + '/' + scene.scenario + '?plan=' + plan.id, { target: '_blank' }),
    String(scene.requests),
    bytes(scene.gzip),
    label(scene.withinBudget ? 'Within' : 'Over', scene.withinBudget ? 'ok' : 'warn'),
    button('Proof scene', () => check(scene.scenario)),
  ]));
}

function archiveReports(reports, view) {
  if (!reports.length) return empty('No proof has been run for this plan.');
  return table(['Saved proof', 'Status', 'Scenes checked'], reports.map(report => [
    button(timestamp(report.createdAt), () => view(report.id), report.id),
    label(report.pass ? 'Equivalent' : 'Different', report.pass ? 'ok' : 'warn'),
    String(report.tested) + ' / ' + String(report.total),
  ]));
}

export function planDetail(plan, reports, release, check, view, openPlan) {
  const verdict = release.eligible ? 'Eligible for release' : 'Release pending';
  return section(plan.source.version + ' · ' + timestamp(plan.createdAt), [
    statistics([
      ['Original CSS', bytes(plan.totals.original)],
      ['Generated CSS', bytes(plan.totals.generated)],
      ['Held in reserve', bytes(plan.totals.reserve)],
      ['Gzip budget', bytes(plan.budget)],
    ]),
    group([
      label(verdict, release.eligible ? 'ok' : 'warn'),
      button('Proof all scenes', () => check()),
      link('Open plan JSON', '/api/plans/' + plan.id, { target: '_blank' }),
      link('Download installation ZIP', '/deliveries/' + plan.id + '.zip', { download: plan.id + '.zip' }),
    ], 'inline-actions'),
    release.problems.length
      ? node('ul', { className: 'release-problems' }, ...release.problems.map(issue => node('li', {
        text: issue.scenario + ' · ' + ({ 'proof-differs': 'proof differs', 'over-budget': 'over budget', 'not-proofed': 'proof missing' })[issue.reason],
      })))
      : null,
    plan.carry ? carriedPlan(plan.carry, openPlan) : null,
    deliveryTable(plan, check),
    detail('Download split stylesheets', true, planFiles(plan)),
    detail('Rule allocations', false, table(['Source rule', 'Used scenes', 'Placement', 'Reason'], plan.allocations.map(row => [
      row.label, names(row.scenes), names(row.targets), row.reason,
    ]))),
    detail('Archived proofs', true, archiveReports(reports, view)),
  ]);
}

const pendingTerms = {
  'ambiguous-destination': 'Several new rules could carry this retention — confirm one in the revision review',
  'decision-no-longer-applies': 'The confirmed destination is no longer a candidate — confirm one again',
  'source-removed': 'The source rule no longer exists — decide whether to drop the retention',
  'destination-not-entry': 'The new rule is not in an entry stylesheet and cannot be retained',
};

function carriedPlan(carry, openPlan) {
  return detail('Carried from ' + carry.previous.id + ' (' + carry.previous.source.version + ')', true, group([
    group([
      openPlan ? button('Open previous plan', () => openPlan(carry.previous.id), carry.previous.id) : null,
      label('Its retained rules and allocations stay archived there.'),
    ], 'inline-actions'),
    carry.pending.length
      ? group([
        node('p', { text: 'Retentions waiting for an editor', className: 'warn' }),
        table(['Previous rule', 'Used scenes', 'Why it is waiting', 'Candidates'], carry.pending.map(row => [
          row.rule.id + ' · ' + row.rule.label,
          names(row.rule.scenes),
          pendingTerms[row.reason] ?? row.reason,
          row.candidates.length ? names(row.candidates.map(candidate => candidate.file + ':' + candidate.line)) : '—',
        ])),
        node('p', {
          text: 'Open Source revision review for the same two versions, confirm a destination or removal, then rebuild this plan.',
          className: 'subtle',
        }),
      ], 'result-section')
      : null,
    carry.carried.length
      ? table(['Previous rule', 'Outcome', 'New rule', 'Reason'], carry.carried.map(row => [
        row.from.id + ' · ' + row.from.label,
        row.action === 'retained' ? 'Retained' : row.action === 'dropped' ? 'Dropped' : 'Waiting',
        row.to ? row.to.id + ' · ' + row.to.label : '—',
        row.reason,
      ]))
      : empty('No retained rule was carried from the previous plan.'),
  ]));
}

function showDifference(rows) {
  if (!rows.length) return empty('Recorded witnesses agree.');
  return table(['Witness', 'Property', 'Source', 'Combined'], rows.map(change => [
    change.mark, change.field, String(change.original), String(change.combined),
  ]));
}

export function proofDetail(proof) {
  const rows = proof.rows.map(row => detail(row.scenario + (row.pass ? ' · Equivalent' : ' · Different'), true, group([
    statistics([
      ['Witness differences', row.changes.length],
      ['Missing files', row.requests.missing.length],
      ['Source CSS transfer', bytes(row.original.styleTransferBytes)],
      ['Combined CSS transfer', bytes(row.combined.styleTransferBytes)],
    ]),
    showDifference(row.changes),
    ...row.requests.missing.map(path => node('p', { text: 'Missing ' + path, className: 'warn' })),
    detail('Combined stylesheet requests', false, requestTable(row.requests.actual)),
  ])));
  return section('Chromium proof · ' + timestamp(proof.createdAt), [
    label(proof.pass ? 'Tested scenes equivalent' : 'Differences found', proof.pass ? 'ok' : 'warn'),
    ...rows,
    link('Open complete proof JSON', '/api/proofs/' + proof.id, { target: '_blank' }),
  ]);
}
