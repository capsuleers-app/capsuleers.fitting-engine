/**
 * Outgoing remote repairs: shield / armor / hull HP/s and capacitor GJ/s that the fit's modules and
 * drones transfer, as pyfa `Module.getRepAmountParameters` / `getRemoteReps`,
 * `Drone.getRepAmountParameters` / `getRemoteReps` and `Fit.getRemoteReps` (the "Remote Reps" stats
 * view, gui/builtinStatsViews/outgoingViewFull.py). Cycle with factorReload off (pyfa's default):
 * activation + moduleReactivationDelay. Go twin: internal/derived/remote_reps.go.
 */
import type { FitContext } from '../fitContext'
import type { ItemState } from '../itemState'
import type { Fit, FittingDataset, IncomingRemoteReps, OutgoingRemoteReps, RemoteRepRates } from '../types'
import type { IncomingRep } from '../modifierEngine'

const ATTR_SHIELD_BONUS = 68
const ATTR_STRUCTURE_DAMAGE_AMOUNT = 83
const ATTR_ARMOR_DAMAGE_AMOUNT = 84
const ATTR_POWER_TRANSFER_AMOUNT = 90
const ATTR_REACTIVATION_DELAY = 669
const ATTR_CHARGED_ARMOR_DAMAGE_MULTIPLIER = 1886
const ATTR_REPAIR_MULTIPLIER_BONUS_PER_CYCLE = 2796
const ATTR_REPAIR_MULTIPLIER_BONUS_MAX = 2797

type RepLayer = 'SHIELD' | 'ARMOR' | 'HULL' | 'CAPACITOR'

/** The groups pyfa treats as remote repairers (`remoteModuleGroups`, by group name) and their layer. */
function remoteRepGroupLayer(groupID: number): RepLayer | null {
    switch (groupID) {
        case 325: case 1698: case 2018: return 'ARMOR' // Remote / Ancillary Remote / Mutadaptive Remote Armor Repairer
        case 585: return 'HULL' // Remote Hull Repairer
        case 41: case 1697: return 'SHIELD' // Remote / Ancillary Remote Shield Booster
        case 67: return 'CAPACITOR' // Remote Capacitor Transmitter
    }
    return null
}

const ANCILLARY_REMOTE_ARMOR_REPAIRER_GROUP = 1698

/** pyfa Module.rawCycleTime = the largest of these attributes. */
const RAW_CYCLE_ATTRS = [51, 73, 3115, 2399, 2400, 2398, 2397] as const

/** pyfa getModifiedItemAttr: an absent attribute falls back to the SDE default. */
export function attrOr(it: ItemState, dataset: FittingDataset | undefined, id: number): number {
    return it.getFinal(id, dataset?.attributes.get(id)?.defaultValue ?? 0)
}

function moduleRawCycleMs(m: ItemState, dataset: FittingDataset | undefined): number {
    let speed = 0
    for (const a of RAW_CYCLE_ATTRS) speed = Math.max(speed, attrOr(m, dataset, a))
    return speed
}

/** pyfa Module.getCycleParameters(factorReload=False).averageTime; 0 when the module does not cycle. */
export function moduleAverageCycleMs(m: ItemState, dataset: FittingDataset | undefined): number {
    const active = moduleRawCycleMs(m, dataset)
    if (active === 0) return 0
    return active + attrOr(m, dataset, ATTR_REACTIVATION_DELAY)
}

/** eos.utils.float.floatUnerr: keep 7 significant digits (Python round on the exact binary value). */
function floatUnerr(v: number): number {
    if (v === 0 || v === Infinity) return v
    const digits = 7 - Math.ceil(Math.log10(Math.abs(v)))
    if (digits < 0) {
        const p = Math.pow(10, -digits)
        return Math.round(v / p) * p
    }
    return Number(v.toFixed(Math.min(digits, 100)))
}

/**
 * calculateSpoolup(max, step, _, SPOOL_SCALE, spool)[0] of eos/utils/spoolSupport.py: the bonus grows in
 * whole cycles, so half scale is ceil(max·x/step)·step, not max·x.
 */
export function spoolupScale(maxValue: number, stepValue: number, spool: number): number {
    if (maxValue === 0 || stepValue === 0) return 0
    const cycles = Math.ceil(floatUnerr(maxValue * spool / stepValue))
    return Math.min(maxValue, cycles * stepValue)
}

function clampSpool(spool: number): number {
    return Math.max(0, Math.min(1, spool))
}

/** Remote repair per second of a module at the given spool (0..1); null if it is not a remote repairer,
 *  zero when it is not active. */
export function moduleRemoteReps(m: ItemState, dataset: FittingDataset | undefined, spool: number): RemoteRepRates | null {
    const layer = remoteRepGroupLayer(m.groupID)
    if (layer === null) return null
    const out: RemoteRepRates = { shield: 0, armor: 0, hull: 0, capacitor: 0 }
    if (m.state !== 'ACTIVE' && m.state !== 'OVERLOAD') return out
    const avgMs = moduleAverageCycleMs(m, dataset)
    if (avgMs === 0) return out
    let amount = 0
    switch (layer) {
        case 'HULL':
            amount = attrOr(m, dataset, ATTR_STRUCTURE_DAMAGE_AMOUNT)
            break
        case 'ARMOR': {
            let mult = 1
            if (m.groupID === ANCILLARY_REMOTE_ARMOR_REPAIRER_GROUP && m.charge) {
                mult = attrOr(m, dataset, ATTR_CHARGED_ARMOR_DAMAGE_MULTIPLIER)
            }
            amount = attrOr(m, dataset, ATTR_ARMOR_DAMAGE_AMOUNT) * mult
            break
        }
        case 'SHIELD':
            amount = attrOr(m, dataset, ATTR_SHIELD_BONUS)
            break
        case 'CAPACITOR':
            amount = attrOr(m, dataset, ATTR_POWER_TRANSFER_AMOUNT)
            break
    }
    const boost = spoolupScale(attrOr(m, dataset, ATTR_REPAIR_MULTIPLIER_BONUS_MAX),
        attrOr(m, dataset, ATTR_REPAIR_MULTIPLIER_BONUS_PER_CYCLE), clampSpool(spool))
    const perSecond = amount * (1 + boost) / (avgMs / 1000)
    switch (layer) {
        case 'HULL': out.hull = perSecond; break
        case 'ARMOR': out.armor = perSecond; break
        case 'SHIELD': out.shield = perSecond; break
        case 'CAPACITOR': out.capacitor = perSecond; break
    }
    return out
}

/** pyfa Drone.cycleTime without ammo: the first non-zero of speed, duration, durationHighisGood. */
export function droneCycleMs(d: ItemState, dataset: FittingDataset | undefined): number {
    for (const a of [51, 73, 3115]) {
        const v = attrOr(d, dataset, a)
        if (v !== 0) return Math.max(v, 0)
    }
    return 0
}

/** Remote repair per second of a drone stack (pyfa: per ACTIVE drone); null if the drone does not repair. */
export function droneRemoteReps(d: ItemState, dataset: FittingDataset | undefined, countActive: number): RemoteRepRates | null {
    const shield = attrOr(d, dataset, ATTR_SHIELD_BONUS)
    const armor = attrOr(d, dataset, ATTR_ARMOR_DAMAGE_AMOUNT)
    const hull = attrOr(d, dataset, ATTR_STRUCTURE_DAMAGE_AMOUNT)
    if (shield === 0 && armor === 0 && hull === 0) return null
    const out: RemoteRepRates = { shield: 0, armor: 0, hull: 0, capacitor: 0 }
    const cycleMs = droneCycleMs(d, dataset)
    if (countActive <= 0 || cycleMs === 0) return out
    const cycleSeconds = cycleMs / 1000
    out.shield = shield * countActive / cycleSeconds
    out.armor = armor * countActive / cycleSeconds
    out.hull = hull * countActive / cycleSeconds
    return out
}

/** Active drones of the fit's stack (0 when absent). */
export function droneCountActive(fit: Fit, id: string): number {
    return fit.drones.find(d => d.id === id)?.countActive ?? 0
}

/** pyfa Fit.getRemoteReps over modules and drones, at the current spool, at 0 and at 1 (the view shows the
 *  current spool and, in its tooltip, pre/full spool). */
export function remoteRepsTotals(ctx: FitContext, fit: Fit, spool: number): OutgoingRemoteReps {
    const out: OutgoingRemoteReps = { shield: 0, armor: 0, hull: 0, capacitor: 0, armorPreSpool: 0, armorFullSpool: 0 }
    for (const m of ctx.modules) {
        const r = moduleRemoteReps(m, ctx.dataset, spool)
        if (r) {
            out.shield += r.shield
            out.armor += r.armor
            out.hull += r.hull
            out.capacitor += r.capacitor
        }
        const pre = moduleRemoteReps(m, ctx.dataset, 0)
        if (pre) out.armorPreSpool += pre.armor
        const full = moduleRemoteReps(m, ctx.dataset, 1)
        if (full) out.armorFullSpool += full.armor
    }
    for (const d of ctx.drones) {
        const r = droneRemoteReps(d, ctx.dataset, droneCountActive(fit, d.id))
        if (r) {
            out.shield += r.shield
            out.armor += r.armor
            out.hull += r.hull
            out.armorPreSpool += r.armor
            out.armorFullSpool += r.armor
        }
    }
    return out
}

/** eos.config.settings['globalDefaultSpoolupPercentage'] of pyfa, the spool the 7166 handler (projected
 *  Mutadaptive) fills fit._armorRr with. */
const PYFA_GLOBAL_DEFAULT_SPOOL = 1.0

/** pyfa Fit.__getAppliedRr: diminishing returns of the remote repairs received (the weight uses the cycle
 *  truncated to whole seconds, the value the real cycle). */
function appliedRr(list: ReadonlyArray<readonly [number, number]>): number {
    let totalRaw = 0
    for (const [amount, cycle] of list) totalRaw += amount / Math.trunc(cycle)
    const RR_ADDITION = 7000
    const RR_MULTIPLIER = 20
    let applied = 0
    for (const [amount, cycle] of list) {
        const rrps = amount / Math.trunc(cycle)
        const modifiedRrps = RR_ADDITION + rrps * RR_MULTIPLIER
        const x = (rrps + modifiedRrps) / (totalRaw + modifiedRrps) - 1
        const rrpsMult = 1 - x * x
        applied += (rrpsMult * amount) / cycle
    }
    return applied
}

/** derived.incomingReps from the entries collected by the projection pass (pyfa _getAppliedShieldRr /
 *  _getAppliedArmorRr / _getAppliedHullRr and the two armor values at spool 0 and 1). */
export function incomingRemoteRepsTotals(entries: ReadonlyArray<IncomingRep>): IncomingRemoteReps {
    const shield: Array<[number, number]> = []
    const armor: Array<[number, number]> = []
    const armorPre: Array<[number, number]> = []
    const armorFull: Array<[number, number]> = []
    const hull: Array<[number, number]> = []
    for (const e of entries) {
        if (e.layer === 'SHIELD') { shield.push([e.amount, e.cycleSec]); continue }
        if (e.layer === 'HULL') { hull.push([e.amount, e.cycleSec]); continue }
        if (!e.mutadapt) {
            armor.push([e.amount, e.cycleSec])
            armorPre.push([e.amount, e.cycleSec])
            armorFull.push([e.amount, e.cycleSec])
            continue
        }
        const at = (spool: number): [number, number] =>
            [e.amount * (1 + spoolupScale(e.spoolMax, e.spoolStep, spool)), e.cycleSec]
        armor.push(at(PYFA_GLOBAL_DEFAULT_SPOOL))
        armorPre.push(at(0))
        armorFull.push(at(1))
    }
    return {
        shield: appliedRr(shield), armor: appliedRr(armor), hull: appliedRr(hull),
        armorPreSpool: appliedRr(armorPre), armorFullSpool: appliedRr(armorFull),
    }
}
