/**
 * Time to burnout of overheated modules, pyfa's "Heat" column (class Thermodynamics of
 * gui/builtinViewColumns/heat.py, GUI code the oracle runs from pyfa's own file: true parity). Twin of
 * internal/derived/heat.go. Damage chance per cycle from the rack heat (sum of the overheated
 * heatAbsorbtionRateModifier x the ship's heatGenerationMultiplier), attenuated by the slot distance to the
 * other overheated modules of the same rack (heatAttenuationLow/Med/Hi) and scaled by the occupied slots;
 * tolerance = ceil(hp / heatDamage) hits; expected cycles = floor(E). Seconds = cycles x (duration or
 * speed), as the GUI cell. Where heat.py raises (heatDamage 0, final chance 0, no cycle within 600 s) or
 * never ends (cycle 0) there is no result.
 */
import type { FitContext } from '../fitContext'
import type { ItemState } from '../itemState'
import type { Fit, FittingDataset, SlotType } from '../types'

const ATTR_HP = 9
const ATTR_SPEED = 51
const ATTR_DURATION = 73
const ATTR_LOW_SLOTS = 12
const ATTR_MED_SLOTS = 13
const ATTR_HI_SLOTS = 14
const ATTR_RIG_SLOTS = 1137
const ATTR_HEAT_ABSORBTION_RATE_MODIFIER = 1180
const ATTR_HEAT_DAMAGE = 1211
const ATTR_HEAT_GENERATION_MULTIPLIER = 1224
const ATTR_HEAT_ATTENUATION_HI = 1259
const ATTR_HEAT_ATTENUATION_MED = 1261
const ATTR_HEAT_ATTENUATION_LOW = 1262
const HEAT_SIM_TIME = 600
const OVERLOAD_EFFECT_CATEGORY = 5

export interface HeatBurnout {
    cycles: number
    seconds: number
}

interface HeatModule {
    item: ItemState
    rack: number // pyfa FittingSlot: 1 LO, 2 MED, 3 HI
    position: number
    overheated: boolean
}

/** pyfa getModifiedItemAttr for an absent attribute = the SDE default (1 for heatGenerationMultiplier and
 *  heatAttenuation*, which the bundle does not describe). */
function heatAttrOr(it: ItemState, dataset: FittingDataset, id: number, sdeDefault: number): number {
    return it.getFinal(id, dataset.attributes.get(id)?.defaultValue ?? sdeDefault)
}

function rackOf(slot: SlotType | null): number {
    switch (slot) {
        case 'LO': return 1
        case 'MED': return 2
        case 'HI': return 3
    }
    return 0
}

/** pyfa takes to OVERHEATED only modules with an overload effect (category 5). */
function canOverheat(m: ItemState, dataset: FittingDataset): boolean {
    for (const eid of m.effectIDs) {
        if (dataset.effects.get(eid)?.effectCategoryID === OVERLOAD_EFFECT_CATEGORY) return true
    }
    return false
}

/** Python f"{p:.5f}". */
const pyFormat5 = (p: number): string => p.toFixed(5)

/** Estimate for every overheated module (key = module id); modules without one are absent. */
export function computeHeat(ctx: FitContext, fit: Fit, dataset: FittingDataset): Map<string, HeatBurnout> {
    const out = new Map<string, HeatBurnout>()
    const positions = new Map<string, number>()
    for (const fm of fit.modules) positions.set(fm.id, fm.position)
    // pyfa's fit.modules: racks in position order (empty slots are positions there too).
    const mods: HeatModule[] = []
    let anyOverheated = false
    for (const m of ctx.modules) {
        const rack = rackOf(m.slotType())
        const hm: HeatModule = { item: m, rack, position: positions.get(m.id) ?? 0, overheated: false }
        hm.overheated = rack !== 0 && m.state === 'OVERLOAD' && canOverheat(m, dataset)
        anyOverheated = anyOverheated || hm.overheated
        mods.push(hm)
    }
    if (!anyOverheated) return out
    mods.sort((a, b) => a.position - b.position)

    const ship = ctx.ship
    const hgm = heatAttrOr(ship, dataset, ATTR_HEAT_GENERATION_MULTIPLIER, 1)
    const harm = [0, 0, 0, 0]
    for (const hm of mods) {
        if (hm.overheated) harm[hm.rack]! += heatAttrOr(hm.item, dataset, ATTR_HEAT_ABSORBTION_RATE_MODIFIER, 0)
    }
    // calcSlotFactor: occupied (not offline) slots over all slots plus rigs.
    const slots = ship.getFinal(ATTR_HI_SLOTS, 0) + ship.getFinal(ATTR_MED_SLOTS, 0) + ship.getFinal(ATTR_LOW_SLOTS, 0)
    const used = [0, 0, 0, 0]
    let offline = 0
    for (const hm of mods) {
        if (hm.rack === 0) continue
        used[hm.rack]!++
        if (hm.item.state === 'OFFLINE') offline++
    }
    const empty = Math.trunc(ship.getFinal(ATTR_HI_SLOTS, 0) - used[3]!) + Math.trunc(ship.getFinal(ATTR_MED_SLOTS, 0) - used[2]!)
        + Math.trunc(ship.getFinal(ATTR_LOW_SLOTS, 0) - used[1]!)
    const rigSlots = ship.getFinal(ATTR_RIG_SLOTS, 0)
    const slotFactor = (slots - empty - offline) / (slots + rigSlots)
    const attKeys = [0, ATTR_HEAT_ATTENUATION_LOW, ATTR_HEAT_ATTENUATION_MED, ATTR_HEAT_ATTENUATION_HI]

    const damageProbability = (mod: HeatModule, t: number): number => {
        const att = heatAttrOr(ship, dataset, attKeys[mod.rack]!, 1)
        const rackHeat = 1 - Math.pow(Math.E, -t * hgm * harm[mod.rack]!)
        let p = 1
        for (const m of mods) {
            if (m.item === mod.item || m.rack !== mod.rack || !m.overheated) continue
            const pos = Math.abs(m.position - mod.position)
            p *= 1 - Math.pow(att, pos) * slotFactor * rackHeat
        }
        const selfProb = slotFactor * rackHeat
        return p === 1 ? selfProb : 1 - p * (1 - selfProb)
    }

    const burnCycles = (mod: HeatModule): number | null => {
        const speed = mod.item.getFinal(ATTR_SPEED, 0)
        const duration = mod.item.getFinal(ATTR_DURATION, 0)
        const inc = speed !== 0 ? speed / 1000 : duration / 1000
        if (!(inc > 0)) return null // heat.py never ends
        let t = inc
        const fp: number[] = []
        let lastp = 0
        while (t < HEAT_SIM_TIME) {
            const p = damageProbability(mod, t)
            fp.push(p)
            if (pyFormat5(p) === pyFormat5(lastp)) break
            t += inc
            lastp = p
        }
        const heatDamage = mod.item.getFinal(ATTR_HEAT_DAMAGE, 0)
        if (heatDamage === 0) return null
        const n = Math.ceil(mod.item.getFinal(ATTR_HP, 0) / heatDamage)
        if (fp.length === 0) return n > 0 ? null : 0 // fp[t] with t still the time: TypeError in heat.py
        const a = new Array<number>(n + 1).fill(0)
        a[0] = 1
        const last = n - 1 < 0 ? n - 1 + a.length : n - 1 // Python a[n - 1]: a[-1] = the last one when n = 0
        let e = 0
        for (let i = 0; i < fp.length; i++) {
            const f = fp[i]!
            e += (i + 1) * f * a[last]!
            for (let k = n - 1; k > 0; k--) a[k] = (1 - f) * a[k]! + f * a[k - 1]!
            a[0] = (1 - f) * a[0]!
        }
        const tl = fp.length - 1
        if (n > 0 && fp[tl] === 0) return null
        for (let k = 0; k < n; k++) e += (tl + 1 + (n - k) * (1 / fp[tl]!)) * a[k]!
        if (!Number.isFinite(e)) return null
        return Math.floor(e)
    }

    for (const hm of mods) {
        if (!hm.overheated) continue
        const cycles = burnCycles(hm)
        if (cycles === null) continue
        const cycle = hm.item.getFinal(ATTR_DURATION, 0) / 1000 || hm.item.getFinal(ATTR_SPEED, 0) / 1000
        out.set(hm.item.id, { cycles, seconds: cycles * cycle })
    }
    return out
}
