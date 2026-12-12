import { indexRules } from '../css/parse.mjs';

function headingKey(rule) {
  return JSON.stringify([rule.file, rule.type, rule.label, rule.context]);
}

function ordinalIndex(rules) {
  const counters = new Map();
  const index = new Map();
  for (const rule of rules) {
    const base = headingKey(rule);
    const ordinal = counters.get(base) ?? 0;
    counters.set(base, ordinal + 1);
    index.set(base + ':' + ordinal, rule);
  }
  return index;
}

function collectScenes(runs, field) {
  const seen = new Map();
  for (const run of runs) {
    for (const rule of run.atlas.observations) {
      if (!rule[field]) continue;
      const use = seen.get(rule.id) ?? new Set();
      use.add(run.scenario);
      seen.set(rule.id, use);
    }
  }
  return new Map([...seen].map(([id, scenes]) => [id, [...scenes].sort()]));
}

export function snapshot(rule, used, loaded) {
  if (!rule) return null;
  return {
    id: rule.id,
    file: rule.file,
    type: rule.type,
    label: rule.label,
    context: rule.context,
    sourceKind: rule.sourceKind,
    line: rule.line,
    column: rule.column,
    bytes: rule.bytes,
    scenes: used.get(rule.id) ?? [],
    loaded: loaded.get(rule.id) ?? [],
  };
}

function normalized(text) {
  return text.replace(/\s+/gu, ' ').trim();
}

function sameContext(a, b) {
  return JSON.stringify(a.context) === JSON.stringify(b.context);
}

function matchScore(base, candidate) {
  if (base.type !== candidate.type) return 0;
  const textMatches = normalized(base.text) === normalized(candidate.text);
  if (textMatches && sameContext(base, candidate)) return 3;
  if (textMatches) return 2;
  if (base.label === candidate.label && sameContext(base, candidate)) return 1;
  return 0;
}

function bySourceOrder(a, b) {
  return a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column;
}

function candidatesFor(removed, added) {
  const scored = added
    .map(rule => ({ rule, score: matchScore(removed, rule) }))
    .filter(candidate => candidate.score > 0);
  if (scored.length === 0) return [];
  const best = Math.max(...scored.map(candidate => candidate.score));
  return scored
    .filter(candidate => candidate.score === best)
    .map(candidate => candidate.rule)
    .sort(bySourceOrder);
}

function decisionFor(decisions, base, candidate, fromRule) {
  return decisions.find(decision => decision.fromRule === fromRule
    && decision.before.version === base.id
    && decision.before.hash === base.hash
    && decision.after.version === candidate.id
    && decision.after.hash === candidate.hash) ?? null;
}

function buildMigrations({ removedRules, addedRules, base, candidate, decisions, used, loaded }) {
  const beforeUsed = used.before;
  const beforeLoaded = loaded.before;
  const afterUsed = used.after;
  const afterLoaded = loaded.after;
  const pools = new Map();
  const claimants = new Map();
  for (const rule of removedRules) {
    const pool = candidatesFor(rule, addedRules);
    pools.set(rule.id, pool);
    for (const destination of pool) {
      const list = claimants.get(destination.id) ?? [];
      list.push(rule.id);
      claimants.set(destination.id, list);
    }
  }
  const migrations = [];
  const claimed = new Set();
  const applied = [];
  for (const rule of [...removedRules].sort(bySourceOrder)) {
    const pool = pools.get(rule.id);
    const decision = decisionFor(decisions, base, candidate, rule.id);
    let rejectedDecision = null;
    if (decision) {
      applied.push({ ...decision, resolved: decision.toRule });
      if (decision.toRule === null) {
        migrations.push({
          id: rule.id,
          status: 'deleted',
          reason: 'confirmed-deleted',
          from: snapshot(rule, beforeUsed, beforeLoaded),
          to: null,
          candidates: [],
          byteChange: -rule.bytes,
          decision: { id: decision.id, toRule: null, createdAt: decision.createdAt },
        });
        claimed.add(rule.id);
        continue;
      }
      const confirmed = pool.find(destination => destination.id === decision.toRule);
      if (confirmed) {
        migrations.push({
          id: rule.id,
          status: 'moved',
          reason: 'confirmed-by-editor',
          from: snapshot(rule, beforeUsed, beforeLoaded),
          to: snapshot(confirmed, afterUsed, afterLoaded),
          candidates: [],
          byteChange: confirmed.bytes - rule.bytes,
          decision: { id: decision.id, toRule: confirmed.id, createdAt: decision.createdAt },
        });
        claimed.add(rule.id);
        continue;
      }
      rejectedDecision = { id: decision.id, toRule: decision.toRule, createdAt: decision.createdAt };
    }
    const contested = Boolean(rejectedDecision)
      || pool.length > 1
      || (pool.length === 1 && claimants.get(pool[0].id).length > 1);
    if (contested) {
      migrations.push({
        id: rule.id,
        status: 'ambiguous',
        reason: rejectedDecision ? 'decision-no-longer-applies'
          : pool.length > 1 ? 'multiple-destinations' : 'multiple-sources',
        from: snapshot(rule, beforeUsed, beforeLoaded),
        to: null,
        candidates: pool.map(destination => snapshot(destination, afterUsed, afterLoaded)),
        byteChange: 0,
        rejectedDecision,
      });
      claimed.add(rule.id);
      continue;
    }
    if (pool.length === 1) {
      migrations.push({
        id: rule.id,
        status: 'moved',
        reason: 'unique-destination',
        from: snapshot(rule, beforeUsed, beforeLoaded),
        to: snapshot(pool[0], afterUsed, afterLoaded),
        candidates: [],
        byteChange: pool[0].bytes - rule.bytes,
        rejectedDecision,
      });
      claimed.add(rule.id);
      continue;
    }
    migrations.push({
      id: rule.id,
      status: 'deleted',
      reason: 'no-destination',
      from: snapshot(rule, beforeUsed, beforeLoaded),
      to: null,
      candidates: [],
      byteChange: -rule.bytes,
      rejectedDecision,
    });
    claimed.add(rule.id);
  }
  const paired = new Set(migrations.flatMap(item => item.to ? [item.to.id] : []));
  const added = addedRules
    .map(rule => snapshot(rule, afterUsed, afterLoaded))
    .sort(bySourceOrder)
    .map(rule => ({ ...rule, paired: paired.has(rule.id) }));
  return {
    migrations: migrations.sort((a, b) => bySourceOrder(a.from, b.from)),
    added,
    decisions: applied,
  };
}

function usageSummary(runs, used, loaded) {
  const scenarios = [...new Set(runs.map(run => run.scenario))].sort();
  let usedRules = 0;
  let loadedRules = 0;
  const ownedRules = runs.length
    ? [...new Set(runs.flatMap(run => run.atlas.observations.map(row => row.id)))]
    : [];
  for (const id of ownedRules) {
    if ((used.get(id) ?? []).length) usedRules++;
    if ((loaded.get(id) ?? []).length) loadedRules++;
  }
  return { scenarios, usedRules, loadedRules };
}

export function compareRevisions(base, candidate, baseRuns, candidateRuns, decisions = []) {
  const baseIndex = ordinalIndex(indexRules(base));
  const newIndex = ordinalIndex(indexRules(candidate));
  const used = {
    before: collectScenes(baseRuns, 'used'),
    after: collectScenes(candidateRuns, 'used'),
  };
  const loaded = {
    before: collectScenes(baseRuns, 'loaded'),
    after: collectScenes(candidateRuns, 'loaded'),
  };
  const keys = [...new Set([...baseIndex.keys(), ...newIndex.keys()])].sort();
  const rows = [];
  const removedRules = [];
  const addedRules = [];
  for (const key of keys) {
    const before = baseIndex.get(key);
    const after = newIndex.get(key);
    if (before && after) {
      let status;
      if (before.text !== after.text) status = 'edited';
      else if (JSON.stringify(used.before.get(before.id)) !== JSON.stringify(used.after.get(after.id))) {
        status = 'usage-changed';
      } else status = 'unchanged';
      rows.push({
        status,
        before: snapshot(before, used.before, loaded.before),
        after: snapshot(after, used.after, loaded.after),
        byteChange: after.bytes - before.bytes,
      });
    } else if (before) {
      removedRules.push(before);
    } else {
      addedRules.push(after);
    }
  }
  const built = buildMigrations({
    removedRules, addedRules, base, candidate, decisions, used, loaded,
  });
  const migrationByFrom = new Map(built.migrations.map(item => [item.from.id, item]));
  const migrationByTo = new Map(built.migrations.flatMap(item => item.to ? [[item.to.id, item]] : []));
  for (const row of rows) {
    const migration = migrationByFrom.get(row.before.id) ?? migrationByTo.get(row.after.id);
    if (migration) row.migration = { id: migration.id, status: migration.status };
  }
  for (const rule of [...removedRules].sort(bySourceOrder)) {
    const migration = migrationByFrom.get(rule.id);
    rows.push({
      status: 'removed',
      before: snapshot(rule, used.before, loaded.before),
      after: null,
      byteChange: -rule.bytes,
      migration: { id: migration.id, status: migration.status },
    });
  }
  for (const rule of built.added) {
    const migration = migrationByTo.get(rule.id);
    rows.push({
      status: 'added',
      before: null,
      after: rule,
      byteChange: rule.bytes,
      migration: migration ? { id: migration.id, status: migration.status, from: migration.from.id } : null,
    });
  }
  rows.sort((a, b) => bySourceOrder(a.before ?? a.after, b.before ?? b.after));
  const counts = {
    added: built.added.length,
    removed: removedRules.length,
    moved: 0,
    ambiguous: 0,
    deleted: 0,
    edited: 0,
    'usage-changed': 0,
    unchanged: 0,
  };
  for (const row of rows) {
    if (row.status === 'removed' || row.status === 'added') continue;
    counts[row.status]++;
  }
  for (const migration of built.migrations) {
    if (migration.status === 'moved') counts.moved++;
    else if (migration.status === 'ambiguous') counts.ambiguous++;
    else counts.deleted++;
  }
  return {
    before: {
      version: base.id,
      hash: base.hash,
      runs: baseRuns.map(run => run.id),
      ...usageSummary(baseRuns, used.before, loaded.before),
    },
    after: {
      version: candidate.id,
      hash: candidate.hash,
      runs: candidateRuns.map(run => run.id),
      ...usageSummary(candidateRuns, used.after, loaded.after),
    },
    counts,
    rows,
    migrations: built.migrations,
    added: built.added,
    decisions: built.decisions,
  };
}

export function migrationIndex(base, candidate, decisions = []) {
  const report = compareRevisions(base, candidate, [], [], decisions);
  const index = new Map();
  for (const row of report.rows) {
    if (!row.before || !row.after) continue;
    index.set(row.before.id, { status: 'direct', to: row.after, candidates: [] });
  }
  for (const migration of report.migrations) {
    index.set(migration.id, {
      status: migration.status,
      to: migration.to,
      candidates: migration.candidates,
      decision: migration.decision ?? null,
      rejectedDecision: migration.rejectedDecision ?? null,
    });
  }
  return { index, report };
}
