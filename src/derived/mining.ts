// Mining yield (m³/s) of modules and drones, as pyfa Module.__calculateMining / Drone.__calculateMining
// and Fit.calculatemining ("Mining Yield" view, gui/builtinStatsViews/miningyieldViewFull.py). Ore, gas
// and ice all go through miningAmount: pyfa does not split them. Module cycle with factorReload off
// (pyfa's default). Twin: internal/derived/mining.go.

import type { FitContext } from '../fitContext'
import type { ItemState } from '../itemState'
import type { Fit, FittingDataset, MiningStats } from '../types'
import { attrOr, droneCycleMs, moduleAverageCycleMs } from './remoteReps'

const ATTR_MINING_AMOUNT = 77
const ATTR_MINING_WASTED_VOLUME_MULTIPLIER = 3153
const ATTR_MINING_WASTE_PROBABILITY = 3154
const ATTR_MINING_CRIT_CHANCE = 5967
const ATTR_MINING_CRIT_BONUS_YIELD = 5969

/** Yield + expected waste: yps · (1 + clamp(probability/100, 0, 1) · multiplier). */
function miningDrain(it: ItemState, dataset: FittingDataset | undefined, yps: number): number {
    const wasteChance = attrOr(it, dataset, ATTR_MINING_WASTE_PROBABILITY)
    const wasteMult = attrOr(it, dataset, ATTR_MINING_WASTED_VOLUME_MULTIPLIER)
    return yps * (1 + Math.max(0, Math.min(1, wasteChance / 100)) * wasteMult)
}

/** Per-second yield and asteroid drain of a module; 0 when it does not mine or is not active. The crit
 *  is added to the yield after the drain, as in pyfa. */
export function moduleMining(m: ItemState, dataset: FittingDataset | undefined): { yield: number; drain: number } {
    if (m.state !== 'ACTIVE' && m.state !== 'OVERLOAD') return { yield: 0, drain: 0 }
    let yps = 0
    const amount = attrOr(m, dataset, ATTR_MINING_AMOUNT)
    if (amount !== 0) {
        const avgMs = moduleAverageCycleMs(m, dataset)
        if (avgMs !== 0) yps = amount / (avgMs / 1000)
    }
    const drain = miningDrain(m, dataset, yps)
    const critChance = attrOr(m, dataset, ATTR_MINING_CRIT_CHANCE)
    const critBonus = attrOr(m, dataset, ATTR_MINING_CRIT_BONUS_YIELD)
    yps = yps + yps * critChance * critBonus
    return { yield: yps, drain }
}

/** Per-second yield and drain of a drone stack. pyfa needs at least one active drone but multiplies by
 *  ALL the drones of the stack (Drone.amount), without crit. */
export function droneMining(d: ItemState, dataset: FittingDataset | undefined, countTotal: number, countActive: number): { yield: number; drain: number } {
    if (countActive <= 0 || !d.hasAttr(ATTR_MINING_AMOUNT)) return { yield: 0, drain: 0 }
    let yps = 0
    const cycleMs = droneCycleMs(d, dataset)
    if (cycleMs !== 0) yps = attrOr(d, dataset, ATTR_MINING_AMOUNT) * countTotal / (cycleMs / 1000)
    return { yield: yps, drain: miningDrain(d, dataset, yps) }
}

/** pyfa Fit.calculatemining: modules and drones, and the totals. */
export function miningTotals(ctx: FitContext, fit: Fit): MiningStats {
    const out: MiningStats = { minerYield: 0, minerDrain: 0, droneYield: 0, droneDrain: 0, totalYield: 0, totalDrain: 0 }
    for (const m of ctx.modules) {
        const r = moduleMining(m, ctx.dataset)
        out.minerYield += r.yield
        out.minerDrain += r.drain
    }
    for (const dr of ctx.drones) {
        const stack = fit.drones.find(d => d.id === dr.id)
        const r = droneMining(dr, ctx.dataset, stack?.countTotal ?? 0, stack?.countActive ?? 0)
        out.droneYield += r.yield
        out.droneDrain += r.drain
    }
    out.totalYield = out.droneYield + out.minerYield
    out.totalDrain = out.droneDrain + out.minerDrain
    return out
}
