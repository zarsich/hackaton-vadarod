import { add, fail, textId } from './shared.mjs';
import { forecastCashflow } from './forecast.mjs';
import { detectCashGaps } from './cashflow.mjs';
import { generateRecommendations } from './recommendations.mjs';

const VARIANTS = ['base', 'optimistic', 'pessimistic'];

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function scenarioName(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '' || value !== value.trim()) {
    fail('INVALID_SCENARIO', 'Scenario name must be a nonempty string without surrounding whitespace.');
  }
  return value;
}

function normalizeChanges(changes) {
  if (changes === undefined) return [];
  if (!Array.isArray(changes)) fail('INVALID_SCENARIO', 'Scenario changes must be an array.');
  for (const change of changes) {
    if (!isPlainObject(change)) fail('INVALID_SCENARIO', 'Each scenario change must be an object.');
    if (!['add', 'move', 'resize'].includes(change.type)) {
      fail('INVALID_SCENARIO', 'Change type must be add, move or resize.');
    }
  }
  // Clone so returned evidence never aliases caller-supplied scenario input.
  return changes.map(change => structuredClone(change));
}

function mergeUnique(...lists) {
  const merged = [];
  const seen = new Set();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (item === undefined) continue;
      const token = typeof item === 'string' ? `s:${item}` : `o:${JSON.stringify(item)}`;
      if (seen.has(token)) continue;
      seen.add(token);
      merged.push(item);
    }
  }
  return merged;
}

function computeDelta(baseline, modified, baselineGaps, modifiedGaps) {
  const baselineDeficit = baselineGaps?.maxDeficit ?? 0;
  const modifiedDeficit = modifiedGaps?.maxDeficit ?? 0;
  return {
    finalBalance: add(modified.finalBalance, -baseline.finalBalance),
    minimumBalance: add(modified.minimumBalance, -baseline.minimumBalance),
    firstNegativeDate: {
      before: baselineGaps?.firstNegativeDate ?? null,
      after: modifiedGaps?.firstNegativeDate ?? null,
    },
    maxDeficit: add(modifiedDeficit, -baselineDeficit),
  };
}

function describeNewRisks(baselineGaps, modifiedGaps, delta) {
  const risks = [];
  const beforeGap = baselineGaps?.hasGap === true;
  const afterGap = modifiedGaps?.hasGap === true;

  if (!beforeGap && afterGap) {
    risks.push(`The modified scenario introduces a cash deficit beginning ${modifiedGaps.firstNegativeDate}.`);
  } else if (beforeGap && afterGap) {
    const before = baselineGaps.firstNegativeDate;
    const after = modifiedGaps.firstNegativeDate;
    if (before && after && after < before) {
      risks.push(`The cash deficit begins earlier, moving from ${before} to ${after}.`);
    }
    const previousRecovery = baselineGaps.recoveryDate;
    const nextRecovery = modifiedGaps.recoveryDate;
    if (previousRecovery && nextRecovery && nextRecovery > previousRecovery) {
      risks.push(`Recovery from the cash deficit is delayed from ${previousRecovery} to ${nextRecovery}.`);
    }
  }

  if (delta.maxDeficit > 0) {
    risks.push(`The maximum cash deficit grows by ${delta.maxDeficit} minor units.`);
  }
  if (delta.minimumBalance < 0) {
    risks.push(`The projected minimum balance falls by ${-delta.minimumBalance} minor units.`);
  }
  return risks;
}

export function simulateFinancialDecision(data, scenario = {}) {
  if (scenario === undefined || scenario === null) scenario = {};
  if (!isPlainObject(scenario)) fail('INVALID_SCENARIO', 'Scenario must be an object.');

  const name = scenarioName(scenario.name) ?? 'Simulation';
  const forecastOptions = scenario.forecastOptions === undefined ? {} : scenario.forecastOptions;
  if (!isPlainObject(forecastOptions)) fail('INVALID_SCENARIO', 'forecastOptions must be an object.');
  if (Object.hasOwn(forecastOptions, 'changes')) fail('INVALID_SCENARIO', 'Supply changes at the scenario level.');
  const changes = normalizeChanges(scenario.changes);

  // Baseline projection is computed without any scenario changes.
  const baseline = forecastCashflow(data, { ...forecastOptions });
  // Modified projection reuses the same options and lets forecast apply the
  // scenario changes through its internal options.changes hook. That hook owns
  // target validation and the ordered, double-count-safe re-projection.
  const modified = forecastCashflow(data, { ...forecastOptions, changes });

  const baselineGaps = detectCashGaps(baseline);
  const modifiedGaps = detectCashGaps(modified);
  const delta = computeDelta(baseline, modified, baselineGaps, modifiedGaps);
  const newRisks = describeNewRisks(baselineGaps, modifiedGaps, delta);

  const facts = mergeUnique(
    baseline.facts,
    modified.facts,
    [
      { code: 'SIMULATION_BASELINE_FINAL_BALANCE', value: baseline.finalBalance },
      { code: 'SIMULATION_MODIFIED_FINAL_BALANCE', value: modified.finalBalance },
      { code: 'SIMULATION_CHANGE_COUNT', value: changes.length },
    ],
  );

  const assumptions = mergeUnique(
    baseline.assumptions,
    modified.assumptions,
    ['Scenario changes are applied to the projected operations without mutating the source snapshot.'],
  );

  const calculations = mergeUnique(
    baseline.calculations,
    modified.calculations,
    [
      { code: 'SIMULATION_DELTA_FINAL_BALANCE', before: baseline.finalBalance, after: modified.finalBalance, delta: delta.finalBalance },
      { code: 'SIMULATION_DELTA_MINIMUM_BALANCE', before: baseline.minimumBalance, after: modified.minimumBalance, delta: delta.minimumBalance },
      { code: 'SIMULATION_DELTA_MAX_DEFICIT', before: baselineGaps.maxDeficit ?? 0, after: modifiedGaps.maxDeficit ?? 0, delta: delta.maxDeficit },
      { code: 'SIMULATION_DELTA_FIRST_NEGATIVE_DATE', before: delta.firstNegativeDate.before, after: delta.firstNegativeDate.after },
    ],
  );

  const sources = mergeUnique(baseline.sources, modified.sources);
  const warnings = mergeUnique(baseline.warnings, modified.warnings);
  const missingData = mergeUnique(baseline.missingData, modified.missingData);

  const recommendations = generateRecommendations({
    baseline,
    modified,
    delta,
    baselineGaps,
    modifiedGaps,
  });

  return {
    name,
    baseline,
    modified,
    baselineGaps,
    modifiedGaps,
    delta,
    newRisks,
    operations: changes,
    facts,
    assumptions,
    calculations,
    sources,
    warnings,
    missingData,
    recommendations,
  };
}

function normalizeScenarioDefinition(scenario) {
  if (!isPlainObject(scenario)) fail('INVALID_SCENARIO', 'Each scenario must be an object.');
  const id = textId(scenario.id);
  const name = scenarioName(scenario.name) ?? id;
  let variant = 'base';
  if (scenario.variant !== undefined) {
    if (!VARIANTS.includes(scenario.variant)) fail('INVALID_SCENARIO', 'Unknown scenario variant.', { id });
    variant = scenario.variant;
  }
  return { id, name, variant, changes: normalizeChanges(scenario.changes) };
}

export function compareFinancialScenarios(data, scenarios, options = {}) {
  if (scenarios === null) scenarios = undefined;
  if (options === undefined || options === null) options = {};
  if (!isPlainObject(options)) fail('INVALID_SCENARIO', 'Options must be an object.');
  if (Object.hasOwn(options, 'changes')) fail('INVALID_SCENARIO', 'Supply changes in each scenario.');

  const usingDefaults = scenarios === undefined;
  let definitions;
  if (usingDefaults) {
    definitions = [
      { id: 'base', name: 'Base', variant: 'base', changes: [] },
      { id: 'optimistic', name: 'Optimistic', variant: 'optimistic', changes: [] },
      { id: 'pessimistic', name: 'Pessimistic', variant: 'pessimistic', changes: [] },
    ];
  } else {
    if (!Array.isArray(scenarios) || !scenarios.length) fail('INVALID_SCENARIO', 'Supply at least one scenario.');
    definitions = scenarios.map(normalizeScenarioDefinition);
    const ids = new Set();
    for (const definition of definitions) {
      if (ids.has(definition.id)) {
        fail('DUPLICATE_SCENARIO', 'Scenario identifiers must be unique.', { id: definition.id });
      }
      ids.add(definition.id);
    }
  }

  // Shared options control scope and horizon; the baseline is always the base
  // variant so every scenario delta is measured against the same reference.
  const baseline = forecastCashflow(data, { ...options, variant: 'base' });
  const baselineGaps = detectCashGaps(baseline);

  const warningLists = [baseline.warnings];
  if (usingDefaults) {
    const historyDays = baseline.quality?.historyDays;
    if (!baseline.quality.expensesModeled || historyDays < 14) {
      warningLists.push([{
        code: 'INSUFFICIENT_HISTORY',
        message: 'Historical evidence is insufficient for reliable scenario comparison; modeled variants are indicative only.',
      }]);
    }
  }

  const results = definitions.map(definition => {
    const forecastOptions = { ...options, variant: definition.variant, changes: definition.changes };
    const forecast = forecastCashflow(data, forecastOptions);
    const cashGaps = detectCashGaps(forecast);
    const delta = computeDelta(baseline, forecast, baselineGaps, cashGaps);
    const recommendations = generateRecommendations({
      baseline,
      modified: forecast,
      delta,
      baselineGaps,
      modifiedGaps: cashGaps,
    });
    warningLists.push(forecast.warnings);
    return { id: definition.id, name: definition.name, forecast, cashGaps, delta, recommendations };
  });

  return { baseline, scenarios: results, warnings: mergeUnique(...warningLists) };
}
