/**
 * Parity-ext: hand-written scenarios (scenarios.json) for what the random corpora never reach
 * (overheat, system effects, then fleet boosts, fit projection, remote reps, mining…), checked two
 * ways from the SAME file:
 *   - live, against the pinned pyfa: `npm run diff -- --source=scenarios` (needs .pyfa);
 *   - offline, against committed values: runParityExt() (run at the end of `npm run test:pyfa`)
 *     compares the engine with fixtures-ext.json and prints `Summary ext: N passed, 0 failed.`.
 * `npm run diff -- --write-ext` regenerates fixtures-ext.json from the oracle; the bytes are written by
 * oracle/pyfa_oracle.py itself, so the file is identical to the Go twin's (`go run ./tools/diff
 * -write-ext`) by construction. scenarios.json, fixtures-ext.json and the oracle are byte-identical in
 * the two repos (Go: tools/diff/scenarios.go, TestParityExt).
 *
 * A scenario is an oracle fit-spec plus what our engine needs (module id/slotType/position) and a
 * `pending` note while the engine does not take one of its inputs yet (commandFits, projectedFits,
 * commandLinks…): pending scenarios are still sent to the oracle by --write-ext (their values are the
 * contract of the PR that implements the input) but skipped by both comparisons.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { oursToSchema, flatten, diffStats } from '../diff/stat-schema.mjs'

export const SCENARIOS = 'test/parity-ext/scenarios.json'
export const EXT_FIXTURES = 'test/parity-ext/fixtures-ext.json'
// Passed to the oracle verbatim (systemEffectTypeID, spoolPercent, skills, commandLinks, commandFits, projectedFits and projected also to our engine, via computeOurs).
const ORACLE_KEYS = ['systemEffectTypeID', 'factorReload', 'commandLinks', 'commandFits', 'projectedFits', 'projected', 'spoolPercent', 'skills']

export function loadScenarios(root) {
    const list = JSON.parse(readFileSync(resolve(root, SCENARIOS), 'utf8'))
    const seen = new Set()
    list.forEach((sc, i) => {
        if (!sc.id || seen.has(sc.id)) throw new Error(`${SCENARIOS}[${i}]: missing or duplicate id ${JSON.stringify(sc.id)}`)
        seen.add(sc.id)
    })
    return list
}

/**
 * The scenario as a harness corpus spec (run-diff's engine-agnostic shape). The beacon goes to both
 * engines; the ORACLE_KEYS go to the oracle verbatim (oracleExtra); the nested fits and the beacon
 * join the attribute-drift check (attr-drift.mjs specTypes reads them off the spec).
 */
/** A nested fit-spec (commandFits/projectedFits entry) in run-diff's spec shape, for our engine. */
function nestedFitSpec(f) {
    return {
        shipTypeID: f.shipTypeID, fitType: '', modeTypeID: f.modeTypeID,
        modules: f.modules ?? [], drones: f.drones ?? [], fighters: f.fighters ?? [],
        subsystems: f.subsystems ?? [], implants: f.implants ?? [],
        boosters: (f.boosters ?? []).map(b => ({ typeID: b.typeID, activeSideEffects: b.sideEffects ?? [] })),
    }
}

export function scenarioSpec(sc) {
    const oracleExtra = {}
    for (const k of ORACLE_KEYS) if (k in sc) oracleExtra[k] = sc[k]
    return {
        shipTypeID: sc.shipTypeID, fitType: sc.id, modeTypeID: sc.modeTypeID,
        modules: sc.modules ?? [], drones: sc.drones ?? [], fighters: sc.fighters ?? [],
        subsystems: sc.subsystems ?? [], implants: sc.implants ?? [],
        boosters: (sc.boosters ?? []).map(b => ({ typeID: b.typeID, activeSideEffects: b.sideEffects ?? [] })),
        systemEffectTypeID: sc.systemEffectTypeID,
        spoolPercent: sc.spoolPercent,
        skills: sc.skills,
        commandLinks: (sc.commandLinks ?? []).map(l => ({ linkType: l.linkType, strength: l.strength ?? 0,
            mindlink: l.mindlink ?? false, active: l.active ?? true })),
        commandFits: sc.commandFits, projectedFits: sc.projectedFits,
        // Single projected modules (pyfa's "Projected" list), with state, charge and range.
        projected: (sc.projected ?? []).map((p, i) => ({ id: `p${i}`, typeID: p.typeID, state: p.state ?? 'ACTIVE',
            chargeTypeID: p.chargeTypeID ?? undefined, projectionRange: p.projectionRange ?? undefined })),
        // Modules carry their rack position to the oracle too (heat.py counts the rack position, empty
        // slots included), so a scenario lists each rack in ascending position. A module's
        // `reactiveResists` (manual reactive hardener, engine) pairs with `rahPattern` (pyfa's pattern
        // override, oracle) that pyfa converges to it from.
        sendPositions: true,
        oracleExtra,
    }
}

/** The engine side of every comparison (harness and ext suite): All-V, Uniform, the spec's options. */
export function computeOurs(computeFit, dataset, ourFit, spec, skillProfile, damageProfile) {
    return flatten(oursToSchema(computeFit(ourFit, dataset, ourOptions(spec, skillProfile, damageProfile))))
}

/** The scenario's pilot: every skill at `default` except `levels` (absent = All V). Skills at 0 are left
 *  out, like an ESI import. */
function pilotProfile(skills, allV) {
    if (!skills) return allV
    const levels = Object.keys(allV.skills).map(id => [id, skills.levels?.[id] ?? skills.default ?? 5])
    return { name: 'scenario pilot', isDefault: false, source: 'manual', skills: Object.fromEntries(levels.filter(([, l]) => l > 0)) }
}

/** ComputeFitOptions of a scenario (computeOurs and the graph suite: a graph of a fit under projections
 *  sees them like pyfa, whose graph_spec builds the fit with build_fit + link_fits). */
export function ourOptions(spec, skillProfile, damageProfile) {
    return { skillProfile: pilotProfile(spec.skills, skillProfile), damageProfile, systemEffectTypeID: spec.systemEffectTypeID ?? null,
        ...(spec.spoolPercent !== undefined ? { spoolPercent: spec.spoolPercent } : {}),
        ...(spec.commandLinks?.length ? { commandLinks: spec.commandLinks } : {}),
        // skillProfile absent: the engine's default for nested fits (All V, like the oracle).
        ...(spec.commandFits?.length ? { commandFits: spec.commandFits.map(c => ({
            fit: scenarioToOurFit(nestedFitSpec(c.fit)), active: c.active ?? true })) } : {}),
        ...(spec.projectedFits?.length ? { projectedFits: spec.projectedFits.map(p => ({
            fit: scenarioToOurFit(nestedFitSpec(p.fit)), amount: p.amount ?? 1,
            projectionRange: p.projectionRange ?? undefined, active: p.active ?? true })) } : {}),
        ...(spec.projected?.length ? { projected: spec.projected } : {}) }
}

/** run-diff's toOurFit, for the ext suite (same mapping). */
export function scenarioToOurFit(spec) {
    return {
        shipTypeID: spec.shipTypeID, name: spec.fitType, visibility: 'PRIVATE', tags: [],
        modules: spec.modules, cargo: [],
        fighters: spec.fighters.map((f, i) => ({ id: `f${i}`, typeID: f.typeID, count: f.count, abilityState: {} })),
        implants: spec.implants.map((im, i) => ({ id: `i${i}`, typeID: im.typeID, slot: im.slot ?? i + 1 })),
        boosters: spec.boosters.map((b, i) => ({ id: `b${i}`, typeID: b.typeID, slot: b.slot ?? i + 1, activeSideEffects: b.activeSideEffects })),
        drones: spec.drones.map((d, i) => ({ id: `d${i}`, typeID: d.typeID, countTotal: d.count, countActive: d.active })),
        subsystems: spec.subsystems.map((s, i) => ({ id: `s${i}`, slot: i + 1, typeID: s.typeID })),
        modeTypeID: spec.modeTypeID,
    }
}

/**
 * The offline parity-ext suite. Every stat key of every non-pending scenario is one assertion,
 * compared like the harness (diffStats, 1 % / 0.01). Returns { passed, failed, pending, failures }.
 */
export function runParityExt({ root, computeFit, dataset, skillProfile, damageProfile }) {
    const res = { passed: 0, failed: 0, pending: [], failures: [] }
    const expected = new Map(JSON.parse(readFileSync(resolve(root, EXT_FIXTURES), 'utf8')).fixtures.map(f => [f.id, f.expected]))
    for (const sc of loadScenarios(root)) {
        if (sc.pending) { res.pending.push(`${sc.id} (${sc.pending})`); continue }
        const exp = expected.get(sc.id)
        if (!exp) {
            res.failed++
            res.failures.push(`${sc.id}: no fixture — regenerate with \`npm run diff -- --write-ext\``)
            continue
        }
        const spec = scenarioSpec(sc)
        let ours
        try {
            ours = computeOurs(computeFit, dataset, scenarioToOurFit(spec), spec, skillProfile, damageProfile)
        } catch (e) {
            res.failed++; res.failures.push(`${sc.id}: ${e.message}`); continue
        }
        const keys = new Set([...Object.keys(ours), ...Object.keys(exp)])
        const diffs = diffStats(ours, exp, { tol: 0.01, eps: 0.01 })
        res.failed += diffs.length
        res.passed += keys.size - diffs.length
        for (const d of diffs) res.failures.push(`${sc.id}: ${d.key} ours=${d.ours} pyfa=${d.pyfa}`)
    }
    return res
}
