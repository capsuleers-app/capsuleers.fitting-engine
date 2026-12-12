/**
 * Fit-tool graphs as sampled series (port of pyfa graphs/data/*: the graphs' getter.py and the limiters
 * of their graph.py). Twin of internal/graphs/graphs.go in capsuleers.fitting-engine-go. The client only
 * draws: everything that has a pyfa formula lives here (plan SITE-230 §B).
 */
import { ATTR } from '../constants'
import { runCapSimTrace, type CapSimTrace } from '../derived/capacitor'
import type { ComputeFitOptions, AppliedFit } from '../engine'
import type { ItemState } from '../itemState'
import type { Fit, FittingDataset } from '../types'
import { computeDamage } from './damage'
import type { GraphRequest, GraphResult } from './types'

/** AU_METERS of graphs/data/fitWarpTime/getter.py. */
export const AU_METERS = 149597870700

const ATTR_SCAN_SPEED = 79
const ATTR_BASE_WARP_SPEED = 1281
const ATTR_WARP_CAPACITOR_NEED = 153

/** Recomputes the modifiers of a changed fit (subwarp speed of the warp graph). */
export type Recompute = (fit: Fit, opts: ComputeFitOptions) => AppliedFit

/** pyfa FitGraph.getPlotPoints for one request: limiters, getter, curves and markers. */
export function computeGraphFromState(
    st: AppliedFit, fit: Fit, ds: FittingDataset, opts: ComputeFitOptions, req: GraphRequest, recompute: Recompute,
): GraphResult {
    const res: GraphResult = { graph: req.graph, x: req.x, y: req.y, series: [], markers: [], unsupported: [], dataGaps: [] }
    const ship = st.ctx.ship
    const params = req.params ?? {}
    let [lo, hi] = req.range
    const total = (xs: number[], ys: number[]) => {
        res.series.push({ key: 'total', kind: 'TOTAL', typeID: 0, chargeTypeID: null, count: 0, sourceIDs: [], xs, ys })
    }
    switch (req.graph) {
        case 'capacitor': {
            const capacity = ship.getFinal(ATTR.CAPACITOR_CAPACITY, 0)
            const regenTime = ship.getFinal(ATTR.CAPACITOR_RECHARGE_RATE, 0) / 1000
            const t0 = clamp(params.capAmountT0 ?? capacity, 0, capacity)
            const useCapsim = params.useCapsim ?? true
            let xLim: [number, number]
            if (req.x === 'time') xLim = [0, 3600]
            else if (req.x === 'capAmount') xLim = [0, capacity]
            else throw badAxis(req)
            lo = clamp(lo, xLim[0], xLim[1]); hi = clamp(hi, xLim[0], xLim[1])
            const amount = (t: number) => capAmount(capacity, regenTime, t0, t)
            if (req.x === 'time' && req.y === 'capAmount') {
                if (useCapsim) {
                    const trace = runCapSimTrace(st.ctx, ds, t0, 3600)
                    if (trace && trace.times.length > 0) {
                        const [xs, ys] = capSimRange(trace, lo, hi, capacity, regenTime, t0)
                        total(xs, ys)
                        // Cap empty: the simulation ends at 0 inside the range (pyfa stops drawing).
                        const n = trace.times.length
                        if (trace.caps[n - 1] === 0) res.markers.push({ key: 'capEmpty', series: '', x: trace.times[n - 1] })
                        return res
                    }
                }
                total(...smoothRange(lo, hi, 200, 0, amount))
            } else if (req.x === 'time' && req.y === 'capRegen') {
                total(...smoothRange(lo, hi, 200, 0, t => capRegen(capacity, regenTime, amount(t))))
            } else if (req.x === 'capAmount' && req.y === 'capAmount') {
                total(...smoothRange(lo, hi, 200, 0, c => c))
            } else if (req.x === 'capAmount' && req.y === 'capRegen') {
                total(...smoothRange(lo, hi, 200, 0, c => capRegen(capacity, regenTime, c)))
                res.markers.push({ key: 'peak', series: '', x: 0.25 * capacity })
            } else {
                throw badAxis(req)
            }
            break
        }
        case 'shieldRegen': {
            const shield = ship.getFinal(ATTR.SHIELD_CAPACITY, 0)
            const regenTime = ship.getFinal(ATTR.SHIELD_RECHARGE_RATE, 0) / 1000
            const t0 = clamp(params.shieldAmountT0 ?? 0, 0, shield)
            if (req.x === 'shieldAmount') { lo = clamp(lo, 0, shield); hi = clamp(hi, 0, shield) }
            const amount = (t: number) => capAmount(shield, regenTime, t0, t)
            if (req.x === 'time' && req.y === 'shieldAmount') {
                total(...smoothRange(lo, hi, 200, 0, amount))
            } else if (req.x === 'time' && req.y === 'shieldRegen') {
                total(...smoothRange(lo, hi, 200, 0, t => capRegen(shield, regenTime, amount(t))))
            } else if (req.x === 'shieldAmount' && req.y === 'shieldAmount') {
                total(...smoothRange(lo, hi, 200, 0, c => c))
            } else if (req.x === 'shieldAmount' && req.y === 'shieldRegen') {
                total(...smoothRange(lo, hi, 200, 0, c => capRegen(shield, regenTime, c)))
                res.markers.push({ key: 'peak', series: '', x: 0.25 * shield })
            } else {
                throw badAxis(req)
            }
            break
        }
        case 'lockTime': {
            if (req.x !== 'tgtSigRad' || req.y !== 'time') throw badAxis(req)
            lo = clamp(lo, 1, Infinity); hi = clamp(hi, 1, Infinity)
            const scanRes = ship.getFinal(ATTR.SCAN_RESOLUTION, 0)
            const scanSpeed = ship.getFinal(ATTR_SCAN_SPEED, 0)
            total(...smoothRange(lo, hi, 200, 0, sig => lockTime(scanRes, scanSpeed, sig)))
            break
        }
        case 'mobility': {
            if (req.x !== 'time') throw badAxis(req)
            const maxSpeed = ship.getFinal(ATTR.MAX_VELOCITY, 0)
            const mass = ship.getFinal(ATTR.MASS, 0)
            const agility = ship.getFinal(ATTR.AGILITY, 0)
            const tgtMass = params.tgtMass ?? 1300e6
            const tgtInertia = params.tgtInertia ?? 0.015
            const speed = (t: number) => maxSpeed * (1 - Math.exp((-t * 1000000) / (agility * mass)))
            const bumpSpeed = (t: number) => {
                const bumperMass = mass / 1e6
                return (2 * speed(t) * bumperMass) / (bumperMass + tgtMass / 1e6)
            }
            let f: (t: number) => number
            switch (req.y) {
                case 'speed': f = speed; break
                case 'distance': f = t => {
                    const dt = maxSpeed * t + maxSpeed * agility * mass * Math.exp((-t * 1000000) / (agility * mass)) / 1000000
                    const d0 = maxSpeed * 0 + maxSpeed * agility * mass * Math.exp((-0 * 1000000) / (agility * mass)) / 1000000
                    return dt - d0
                }; break
                case 'momentum': f = t => speed(t) * mass; break
                case 'bumpSpeed': f = bumpSpeed; break
                case 'bumpDistance': f = t => bumpSpeed(t) * (tgtMass / 1e6) * tgtInertia; break
                default: throw badAxis(req)
            }
            total(...smoothRange(lo, hi, 200, 0, f))
            // Align (pyfa Fit.alignTime): -ln(0.25) * agility * mass / 1e6.
            res.markers.push({ key: 'align', series: '', x: -Math.log(0.25) * agility * mass / 1000000 })
            break
        }
        case 'warpTime': {
            if (req.x !== 'distance' || req.y !== 'time') throw badAxis(req)
            const maxDist = maxWarpDistance(ship) * AU_METERS
            lo = clamp(lo, 0, maxDist); hi = clamp(hi, 0, maxDist)
            const subwarp = subwarpSpeed(fit, ds, opts, recompute)
            const warpSpeed = orElse(ship.getFinal(ATTR_BASE_WARP_SPEED, 0), 1) * orElse(ship.getFinal(ATTR.WARP_SPEED_MULTIPLIER, 0), 1)
            total(...smoothRange(lo, hi, 500, 0, d => timeInWarp(warpSpeed, subwarp, d)))
            break
        }
        case 'damage':
            computeDamage(res, st, fit, ds, req, lo, hi)
            break
        default:
            throw new Error(`graph: unknown graph "${req.graph}"`)
    }
    return res
}

export function badAxis(req: GraphRequest): Error {
    return new Error(`graph ${req.graph}: unsupported axes x="${req.x}" y="${req.y}"`)
}

/** FitGraph.__limitToRange. */
export function clamp(v: number, lo: number, hi: number): number {
    return Math.min(Math.max(v, lo), hi)
}

/** Python's `x or d` on numbers. */
function orElse(x: number, d: number): number {
    return x === 0 || Number.isNaN(x) ? d : x
}

/**
 * SmoothPointGetter.getRange: res+1 evenly spaced points and, when extraDepth > 0, intermediate points where
 * y changes. Like pyfa, the left branch of the recursion restarts from the outer loop's PREVIOUS point
 * (the closure's prevX/prevY), not from x1: reproduced to get the same points.
 */
export function smoothRange(lo: number, hi: number, res: number, extraDepth: number, calc: (x: number) => number): [number[], number[]] {
    const xs: number[] = []
    const ys: number[] = []
    let prevX = 0
    let prevY = 0
    let hasPrev = false
    const addExtra = (x1: number, y1: number, x2: number, y2: number, depth: number): void => {
        if (depth <= 0 || y1 === y2) return
        const newX = (x1 + x2) / 2
        const newY = calc(newX)
        addExtra(prevX, prevY, newX, newY, depth - 1)
        xs.push(newX)
        ys.push(newY)
        addExtra(newX, newY, x2, y2, depth - 1)
    }
    for (const x of xIterLinear(lo, hi, res)) {
        const y = calc(x)
        if (hasPrev && !Number.isNaN(prevY)) addExtra(prevX, prevY, x, y, extraDepth)
        prevX = x; prevY = y; hasPrev = true
        xs.push(x)
        ys.push(y)
    }
    return [xs, ys]
}

/** SmoothPointGetter._xIterLinear. */
function xIterLinear(a: number, b: number, res: number): number[] {
    const xLow = Math.min(a, b)
    const xHigh = Math.max(a, b)
    const step = (xHigh - xLow) / res
    if (step === 0 || Number.isNaN(step)) return [xLow]
    const out: number[] = []
    for (let i = 0; i <= res; i++) out.push(xLow + step * i)
    return out
}

/** calculateCapAmount (fitCapacitor) = calculateShieldAmount (fitShieldRegen). */
export function capAmount(maxAmount: number, regenTime: number, t0: number, t: number): number {
    const b = 1 + Math.exp(5 * -t / regenTime) * (Math.sqrt(t0 / maxAmount) - 1)
    return maxAmount * (b * b)
}

/** calculateCapRegen = calculateShieldRegen. */
export function capRegen(maxAmount: number, regenTime: number, current: number): number {
    return 10 * maxAmount / regenTime * (Math.sqrt(current / maxAmount) - current / maxAmount)
}

/** Fit.calculateLockTime + eos.calc.calculateLockTime. */
export function lockTime(scanRes: number, scanSpeed: number, sig: number): number {
    if (scanRes > 0) {
        if (sig === 0) return NaN
        const a = Math.asinh(sig)
        return Math.min(40000 / scanRes / (a * a), 30 * 60)
    }
    return scanSpeed / 1000.0
}

/** Fit.maxWarpDistance (AU). */
export function maxWarpDistance(ship: ItemState): number {
    const capacity = ship.getFinal(ATTR.CAPACITOR_CAPACITY, 0)
    const mass = ship.getFinal(ATTR.MASS, 0)
    const need = ship.getFinal(ATTR_WARP_CAPACITOR_NEED, 0)
    if (need === 0) return 0
    return capacity / (mass * need)
}

/** calculate_time_in_warp (warp in AU/s, subwarp in m/s, distance in m). */
export function timeInWarp(maxWarpSpeed: number, maxSubwarpSpeed: number, warpDist: number): number {
    if (warpDist === 0) return 0
    const kAccel = maxWarpSpeed
    const kDecel = Math.min(maxWarpSpeed / 3, 2)
    const dropout = Math.min(maxSubwarpSpeed / 2, 100)
    let maxMs = maxWarpSpeed * AU_METERS
    const accelDist = AU_METERS
    const decelDist = maxMs / kDecel
    const minimumDist = accelDist + decelDist
    let cruise = 0
    if (minimumDist > warpDist) {
        maxMs = warpDist * kAccel * kDecel / (kAccel + kDecel)
    } else {
        cruise = (warpDist - minimumDist) / maxMs
    }
    const accel = Math.log(maxMs / kAccel) / kAccel
    const decel = Math.log(maxMs / dropout) / kDecel
    return cruise + accel + decel
}

/** SubwarpSpeedCache.getSubwarpSpeed (fitWarpTime/cache.py). */
const WARP_DISALLOWED_GROUPS = new Set(['Propulsion Module', 'Mass Entanglers', 'Cloaking Device', 'Siege Module',
    'Super Weapon', 'Cynosural Field Generator', 'Clone Vat Bay', 'Jump Portal Generator'])

/** Max speed with the active modules of those groups ONLINE and without hostile projections (pyfa turns
 *  off projected fits/modules/drones/fighters, save the exclusive system effects). */
function subwarpSpeed(fit: Fit, ds: FittingDataset, opts: ComputeFitOptions, recompute: Recompute): number {
    const f: Fit = {
        ...fit,
        modules: fit.modules.map(m => {
            if (m.state !== 'ACTIVE' && m.state !== 'OVERLOAD') return m
            const t = ds.getType(m.typeID)
            const g = t ? ds.groups.get(t.groupID) : undefined
            return g?.name !== undefined && WARP_DISALLOWED_GROUPS.has(g.name) ? { ...m, state: 'ONLINE' as const } : m
        }),
    }
    const st = recompute(f, { ...opts, projected: undefined })
    return st.ctx.ship.getFinal(ATTR.MAX_VELOCITY, 0)
}

/** Time2CapAmountGetter.getRange with the simulator (data of Fit.getCapSimData). */
function capSimRange(trace: CapSimTrace, minTime: number, maxTime: number, maxCap: number, regenTime: number, t0: number): [number[], number[]] {
    const xs: number[] = []
    const ys: number[] = []
    const n = trace.times.length
    const simMax = trace.times[n - 1]
    maxTime = Math.min(maxTime, simMax)
    const maxPointXDistance = (maxTime - minTime) / 200
    // Last point before the range.
    let beforeIdx = -1
    for (let i = 0; i < n && trace.times[i] < minTime; i++) beforeIdx = i
    if (beforeIdx >= 0 && trace.times[beforeIdx] === simMax) return [xs, ys]
    const plotRegen = (prevTime: number, prevCap: number, currentTime: number): void => {
        if (!(maxPointXDistance > 0)) return
        const amount = Math.ceil((currentTime - prevTime) / maxPointXDistance)
        const length = (currentTime - prevTime) / amount
        for (let i = 1; i <= amount; i++) {
            const t = prevTime + length * i
            xs.push(t)
            ys.push(capAmount(maxCap, regenTime, prevCap, t - prevTime))
        }
    }
    let prevTime = minTime
    let prevCap = beforeIdx >= 0
        ? capAmount(maxCap, regenTime, trace.caps[beforeIdx], prevTime - trace.times[beforeIdx])
        : capAmount(maxCap, regenTime, t0, prevTime)
    xs.push(prevTime)
    ys.push(prevCap)
    for (let i = 0; i < n; i++) {
        const t = trace.times[i]
        if (t < minTime || t > maxTime) continue
        if (t > prevTime) plotRegen(prevTime, prevCap, t)
        xs.push(t)
        ys.push(trace.caps[i])
        prevTime = t; prevCap = trace.caps[i]
    }
    if (maxTime > prevTime) plotRegen(prevTime, prevCap, maxTime)
    return [xs, ys]
}
