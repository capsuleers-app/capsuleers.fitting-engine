/**
 * Parity-ext, graphs (SITE-230 §B): graph-scenarios.json = scenario fits (same shape as scenarios.json)
 * plus `requests: [{id, request}]`, where request is the engine's GraphRequest (docs/claude/graphs.md).
 * fixtures-graphs.json holds, per request, the series pyfa's own getter (graphs/data/*\/getter.py, run
 * headless by the oracle, op graph-fixtures) returns; bytes written by the oracle, identical in the two
 * repos (Go twin: tools/diff/graphs.go, TestParityGraphs). runParityGraphs() compares the engine's
 * "total" series point by point (same number of points, x and y within abs 1e-6 + rel 1e-9): one
 * assertion per request, `Summary ext-graphs: N passed, 0 failed, M pending-data.` A request whose result
 * lists dataGaps (a type field the bundle does not carry yet, e.g. `radius`) is pending-data, never
 * passed; allowed only while the dataset really lacks the field.
 * `npm run diff -- --write-graphs` regenerates the fixtures.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { scenarioSpec, scenarioToOurFit } from './scenarios.mjs'

export const GRAPH_SCENARIOS = 'test/parity-ext/graph-scenarios.json'
export const GRAPH_FIXTURES = 'test/parity-ext/fixtures-graphs.json'
const TOL_REL = 1e-9
const TOL_ABS = 1e-6

export function loadGraphScenarios(root) {
    const list = JSON.parse(readFileSync(resolve(root, GRAPH_SCENARIOS), 'utf8'))
    const seen = new Set()
    list.forEach((sc, i) => {
        if (!sc.id || seen.has(sc.id)) throw new Error(`${GRAPH_SCENARIOS}[${i}]: missing or duplicate id ${JSON.stringify(sc.id)}`)
        seen.add(sc.id)
        const ids = new Set()
        for (const r of sc.requests ?? []) {
            if (!r.id || ids.has(r.id)) throw new Error(`${GRAPH_SCENARIOS} ${sc.id}: missing or duplicate request id ${JSON.stringify(r.id)}`)
            ids.add(r.id)
        }
    })
    return list
}

function close(ours, pyfa) {
    if (pyfa === null) return !Number.isFinite(ours)
    return Math.abs(ours - pyfa) <= TOL_ABS + TOL_REL * Math.abs(pyfa)
}

/** The bundle carries the type `radius` field (added for the graphs); probed on a hull (Rifter). */
export function datasetHasRadius(dataset) {
    return dataset.getType(587)?.radius !== undefined
}

/** The offline graph suite. Returns { passed, failed, pending, failures }. */
export function runParityGraphs({ root, computeGraph, dataset, skillProfile, damageProfile }) {
    const res = { passed: 0, failed: 0, pending: [], failures: [] }
    const expected = new Map(JSON.parse(readFileSync(resolve(root, GRAPH_FIXTURES), 'utf8')).fixtures.map(f => [`${f.id}/${f.graph}`, f]))
    for (const sc of loadGraphScenarios(root)) {
        const spec = scenarioSpec(sc)
        for (const r of sc.requests) {
            const name = `${sc.id}/${r.id}`
            const fail = msg => { res.failed++; res.failures.push(`${name}: ${msg}`) }
            const exp = expected.get(name)
            if (!exp) { fail('no fixture — regenerate with `npm run diff -- --write-graphs`'); continue }
            let out
            try {
                out = computeGraph(scenarioToOurFit(spec), dataset,
                    { skillProfile, damageProfile, systemEffectTypeID: spec.systemEffectTypeID ?? null }, r.request)
            } catch (e) {
                fail(e.message); continue
            }
            if (out.dataGaps.length > 0) { res.pending.push(`${name} (${out.dataGaps.join(',')})`); continue }
            const total = out.series[0]
            let bad = ''
            for (let i = 0; i < total.xs.length && i < exp.xs.length; i++) {
                if (!close(total.xs[i], exp.xs[i]) || !close(total.ys[i], exp.ys[i])) {
                    bad = `point ${i}: ours (${total.xs[i]}, ${total.ys[i]}) pyfa (${exp.xs[i]}, ${exp.ys[i]})`
                    break
                }
            }
            if (!bad && total.xs.length !== exp.xs.length) bad = `${total.xs.length} points, pyfa ${exp.xs.length}`
            if (bad) { fail(bad); continue }
            res.passed++
        }
    }
    if (res.pending.length > 0 && datasetHasRadius(dataset)) {
        res.failed++
        res.failures.push(`${res.pending.length} graph requests pending on data the dataset now carries`)
    }
    return res
}
