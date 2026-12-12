import { indexRules } from '../css/parse.mjs';
import { migrationIndex } from './revision.mjs';

const ruleIdPattern = /^[a-z][a-z0-9-]{0,47}\.css:[0-9]+(?:\.[0-9]+)*$/;

export function ruleId(value, label = 'Rule') {
  if (typeof value !== 'string' || !ruleIdPattern.test(value)) {
    throw new TypeError(label + ' must be a source rule identifier');
  }
  return value;
}

function ruleRef(rule, scenes = []) {
  return rule
    ? { id: rule.id, file: rule.file, line: rule.line, label: rule.label, scenes }
    : null;
}

export function applicableDecisions(decisions, before, after) {
  return decisions.filter(decision => decision.before.version === before.id
    && decision.before.hash === before.hash
    && decision.after.version === after.id
    && decision.after.hash === after.hash);
}

export function decisionInput(body, catalog) {
  const before = catalog.version(body?.before);
  const after = catalog.version(body?.after);
  if (before.id === after.id) throw new TypeError('Confirm a move between two source revisions');
  const fromRule = ruleId(body?.fromRule, 'Source rule');
  const toRule = body?.toRule === null ? null : ruleId(body?.toRule, 'Destination rule');
  return {
    before: { version: before.id, hash: before.hash },
    after: { version: after.id, hash: after.hash },
    fromRule,
    toRule,
    note: typeof body?.note === 'string' ? body.note.trim().slice(0, 240) : '',
  };
}

export function decisionView(decision) {
  const { id, createdAt, before, after, fromRule, toRule, note } = decision;
  return {
    id,
    createdAt,
    before,
    after,
    fromRule,
    toRule,
    reason: toRule === null ? 'confirmed-deletion' : 'confirmed-move',
    note: note ?? '',
  };
}

export function pinIds(plan) {
  const pins = new Set(plan.pins ?? []);
  for (const allocation of plan.allocations ?? []) {
    if (allocation.reason === 'retained-by-editor') pins.add(allocation.id);
  }
  return [...pins];
}

function allocationScenes(plan) {
  return new Map((plan.allocations ?? []).map(row => [row.id, row.scenes ?? []]));
}

export function carryPlan({ plan, previousVersion, version, decisions = [] }) {
  const previousRules = new Map(indexRules(previousVersion).map(rule => [rule.id, rule]));
  const scenes = allocationScenes(plan);
  const relevant = applicableDecisions(decisions, previousVersion, version);
  const { index } = migrationIndex(previousVersion, version, relevant);
  const pins = [];
  const carried = [];
  const pending = [];
  const usedDecisions = [];
  for (const id of pinIds(plan)) {
    const previous = previousRules.get(id);
    const outcome = index.get(id) ?? { status: 'absent', to: null, candidates: [] };
    if (outcome.status === 'direct' || outcome.status === 'moved') {
      if (outcome.to.sourceKind !== 'entry') {
        pending.push({
          rule: ruleRef(previous, scenes.get(id)),
          reason: 'destination-not-entry',
          previousPlan: plan.id,
          previousSource: plan.source,
          previousStatus: 'retained',
          candidates: [ruleRef(outcome.to)],
        });
        continue;
      }
      pins.push(outcome.to.id);
      carried.push({
        from: ruleRef(previous, scenes.get(id)),
        to: ruleRef(outcome.to),
        action: 'retained',
        reason: outcome.decision ? 'confirmed-destination'
          : outcome.status === 'direct' ? 'direct-match' : 'moved-rule',
        decision: outcome.decision?.id ?? null,
        previousPlan: plan.id,
        previousSource: plan.source,
      });
      if (outcome.decision) usedDecisions.push(outcome.decision.id);
      continue;
    }
    if (outcome.status === 'ambiguous') {
      pending.push({
        rule: ruleRef(previous, scenes.get(id)),
        reason: outcome.rejectedDecision ? 'decision-no-longer-applies' : 'ambiguous-destination',
        previousPlan: plan.id,
        previousSource: plan.source,
        previousStatus: 'retained',
        rejectedDecision: outcome.rejectedDecision?.id ?? null,
        candidates: outcome.candidates.map(candidate => ruleRef(candidate)),
      });
      carried.push({
        from: ruleRef(previous, scenes.get(id)),
        to: null,
        action: 'pending',
        reason: 'ambiguous-destination',
        decision: null,
        previousPlan: plan.id,
        previousSource: plan.source,
      });
      continue;
    }
    const confirmed = outcome.decision && outcome.decision.toRule === null;
    carried.push({
      from: ruleRef(previous, scenes.get(id)),
      to: null,
      action: confirmed ? 'dropped' : 'pending',
      reason: confirmed ? 'confirmed-deletion' : 'source-removed',
      decision: confirmed ? outcome.decision.id : null,
      previousPlan: plan.id,
      previousSource: plan.source,
    });
    if (confirmed) {
      usedDecisions.push(outcome.decision.id);
    } else {
      pending.push({
        rule: ruleRef(previous, scenes.get(id)),
        reason: 'source-removed',
        previousPlan: plan.id,
        previousSource: plan.source,
        previousStatus: 'retained',
        candidates: [],
      });
    }
  }
  return {
    pins,
    carried,
    pending,
    decisions: usedDecisions,
    previous: { id: plan.id, source: plan.source, pins: pinIds(plan) },
  };
}
