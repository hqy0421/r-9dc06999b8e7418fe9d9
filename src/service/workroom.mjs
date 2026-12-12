import { makeMatrix, narrowMatrix } from '../atlas/matrix.mjs';
import { alignRecording, describeRun, ruleDetail, selectorInventory } from '../atlas/observations.mjs';
import { compareRevisions } from '../atlas/revision.mjs';
import { carryPlan, decisionInput, decisionView } from '../atlas/decisions.mjs';
import { integer, list, safeIdList, scopeOptions, slug } from '../catalog/validate.mjs';
import { scenarioIdentity } from '../catalog/workspace.mjs';
import { assemblePlan, publicPlan } from '../packaging/plan.mjs';
import { documentPath, releaseDecision, verifyPlan } from '../packaging/proof.mjs';
import { recordScene } from '../recorder/capture.mjs';
import { makeSerialQueue } from './archive.mjs';

function invalidPins(values) {
  const pins = list(values ?? [], 'Pinned rules', 60);
  for (const pin of pins) {
    if (typeof pin !== 'string' || pin.length > 100) throw new TypeError('Invalid pinned rule');
  }
  return [...new Set(pins)];
}

function comparisonRuns(runs, version, scenario) {
  return runs.filter(run => run.version === version.id && run.sourceHash === version.hash
    && (!scenario || run.scenario === scenario));
}

function planCards(plans) {
  return plans.map(({ id, createdAt, source, scenarios, deliveries, totals }) => ({
    id,
    createdAt,
    source,
    scenarios,
    totals,
    overBudget: deliveries.filter(row => !row.withinBudget).length,
  }));
}

function proofCard(proof) {
  const { id, createdAt, plan, source, pass, tested, total } = proof;
  return { id, createdAt, plan, source, pass, tested, total };
}

async function latestProof(archive, plan) {
  const all = await archive.gather('proofs');
  return all.find(proof => proof.plan === plan) ?? null;
}

export function workroom({ archive, catalog }) {
  const browserQueue = makeSerialQueue();

  async function capture(body, origin) {
    const { version, scenario } = scopeOptions(body, catalog);
    const target = documentPath(version.id, scenario.id);
    return browserQueue.enter(async () => {
      const recording = await recordScene({
        origin,
        target,
        scenario,
        selectors: selectorInventory(version),
      });
      const run = await archive.save('runs', {
        ...scenarioIdentity(version, scenario),
        target,
        recording,
        atlas: alignRecording(recording, version),
      });
      return { run: describeRun(run), summary: run.atlas.summary };
    });
  }

  async function findRuns(request, maximum) {
    const ids = safeIdList(request, 'Recordings', maximum);
    return Promise.all(ids.map(id => archive.get('runs', id)));
  }

  async function carryFrom(body) {
    if (!body?.carryFrom) return null;
    const previous = await archive.get('plans', slug(body.carryFrom, 'Previous plan'));
    if (previous.source.version === body.version) {
      throw new TypeError('A carried plan must start from a different source revision');
    }
    const previousVersion = catalog.version(previous.source.version);
    if (previousVersion.hash !== previous.source.hash) {
      throw new TypeError('The previous plan source was changed after it was built');
    }
    return { plan: previous, previousVersion, version: catalog.version(body.version) };
  }

  async function matrix(body) {
    const version = catalog.version(body?.version);
    const runs = await findRuns(body?.runs, 24);
    return narrowMatrix(makeMatrix(version, runs), body?.filter ?? {});
  }

  async function revision(body) {
    const before = catalog.version(body?.before);
    const after = catalog.version(body?.after);
    const scene = body.scenario ? catalog.scenario(body.scenario).id : null;
    const [runs, decisions] = await Promise.all([archive.gather('runs'), archive.gather('decisions')]);
    const report = compareRevisions(
      before, after,
      comparisonRuns(runs, before, scene), comparisonRuns(runs, after, scene),
      decisions,
    );
    return { ...report, decisions: decisions.filter(decision => decision.before.version === before.id
      && decision.before.hash === before.hash
      && decision.after.version === after.id
      && decision.after.hash === after.hash).map(decisionView) };
  }

  async function createPlan(body) {
    const version = catalog.version(body?.version);
    const runs = await findRuns(body?.runs, 24);
    const carry = await carryFrom(body);
    let pins = invalidPins(body?.pins);
    let carried = null;
    if (carry) {
      const decisions = await archive.gather('decisions');
      carried = carryPlan({ ...carry, decisions });
      pins = [...new Set([...pins, ...carried.pins])];
    }
    const budget = integer(body?.budget ?? 2_000, 100, 500_000, 'Gzip byte budget');
    const plan = assemblePlan({ version, runs, pins, budget, carry: carried });
    return publicPlan(await archive.save('plans', plan));
  }

  async function decisions(body) {
    const all = await archive.gather('decisions');
    const before = body?.before ? catalog.version(body.before) : null;
    const after = body?.after ? catalog.version(body.after) : null;
    return all.filter(decision => (!before || (decision.before.version === before.id
      && decision.before.hash === before.hash))
      && (!after || (decision.after.version === after.id && decision.after.hash === after.hash)))
      .map(decisionView);
  }

  async function confirmDecision(body) {
    const input = decisionInput(body, catalog);
    const before = catalog.version(input.before.version);
    const after = catalog.version(input.after.version);
    const report = compareRevisions(before, after, [], [], []);
    const migration = report.migrations.find(row => row.from.id === input.fromRule);
    if (!migration) {
      throw new TypeError('The source rule is not removed between these revisions');
    }
    if (migration.status === 'moved') {
      throw new TypeError('That rule already resolves to ' + migration.to.id);
    }
    if (input.toRule !== null && !migration.candidates.some(candidate => candidate.id === input.toRule)) {
      throw new TypeError('The destination is not one of the candidate rules');
    }
    const existing = (await archive.gather('decisions')).find(decision => decision.before.version === input.before.version
      && decision.before.hash === input.before.hash
      && decision.after.version === input.after.version
      && decision.after.hash === input.after.hash
      && decision.fromRule === input.fromRule);
    if (existing) {
      throw new TypeError('A decision for that rule already exists: '
        + (existing.toRule === null ? 'confirmed removal' : 'kept at ' + existing.toRule));
    }
    return decisionView(await archive.save('decisions', input));
  }

  async function proof(id, body, origin) {
    const plan = await archive.get('plans', id);
    const selected = body?.scenario === undefined ? null : slug(body.scenario, 'Scenario');
    return browserQueue.enter(async () => {
      const report = await verifyPlan({ catalog, plan, origin, selected });
      return archive.save('proofs', report);
    });
  }

  return {
    describe: () => ({ ...catalog.describe(), pending: browserQueue.size() }),
    capture,
    matrix,
    revision,
    decisions,
    confirmDecision,
    rule: (version, id) => ruleDetail(catalog.version(version), id),
    createPlan,
    proof,
    async runs() {
      return (await archive.gather('runs')).map(describeRun);
    },
    run: id => archive.get('runs', id),
    rawPlan: id => archive.get('plans', id),
    async plan(id) {
      return publicPlan(await archive.get('plans', id));
    },
    async plans() {
      return planCards(await archive.gather('plans'));
    },
    async proofs(planId) {
      const all = await archive.gather('proofs');
      return all.filter(row => row.plan === planId).map(proofCard);
    },
    report: id => archive.get('proofs', id),
    async release(id) {
      return releaseDecision(await archive.get('plans', id), await latestProof(archive, id));
    },
  };
}
