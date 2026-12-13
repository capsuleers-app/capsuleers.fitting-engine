import { applyModifiers, type ComputeFitOptions } from '../engine'
import type { Fit, FittingDataset } from '../types'
import { computeGraphFromState } from './graphs'
import type { GraphRequest, GraphResult } from './types'

/**
 * Computes one fit-tool graph (Go twin: fitengine.ComputeGraph): same options as computeFit, plus the
 * request. The curves are ports of pyfa's graphs/data/* getters (plan SITE-230 §B, shape and units in
 * docs/claude/graphs.md); the "total" curve is compared with pyfa (test/parity-ext, `Summary ext-graphs`).
 */
export function computeGraph(fit: Fit, dataset: FittingDataset, opts: ComputeFitOptions, req: GraphRequest): GraphResult {
    const st = applyModifiers(fit, dataset, opts)
    return computeGraphFromState(st, fit, dataset, opts, req, (f, o) => applyModifiers(f, dataset, o))
}

export type { GraphRequest, GraphResult, GraphParams, GraphTarget, GraphResists, GraphSettings, GraphSeries, GraphMarker } from './types'
