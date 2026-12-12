/**
 * Projected capacitor warfare in the target's capacitor simulation, like pyfa's Fit.addDrain
 * (eos/saveddata/fit.py) called by the 'projected' handlers of eos/effects.py: 101 (Void bombs), 6184 (cap
 * transmitter), 6187/6216/6477 (neut, structure neut, burst projector), 6197 (nos), 6434 (fighter neut
 * ability), 6691 (EV neut drones). Twin of internal/engine/cap_warfare.go.
 */
import type { FitContext } from './fitContext'
import type { ItemState } from './itemState'
import { calculateProjectionRangeFactor } from './modifierEngine'

/** An entry of pyfa's Fit.__extraDrains: cycle in ms and GJ per cycle (negative = injection). It enters
 *  the capSim as a non-injector module, staggered, without reload. */
export interface IncomingCapDrain {
    cycleMs: number
    capNeed: number
}

const ATTR_DURATION_MS = 73
const ATTR_RANGE_OPTIMAL = 54
const ATTR_RANGE_FALLOFF = 2044
const ATTR_POWER_TRANSFER_AMOUNT = 90
const ATTR_NEUT_AMOUNT = 97
const ATTR_DISALLOW_ASSISTANCE = 854
const ATTR_SIGNATURE_RADIUS = 552
const ATTR_FIGHTER_NEUT_DURATION = 2208
const ATTR_FIGHTER_NEUT_AMOUNT = 2211
const ATTR_ENERGY_WARFARE_RESISTANCE = 2045
const ATTR_REMOTE_CAPACITOR_IMPEDANCE = 6463
const ATTR_NEUT_SIGNATURE_RESOLUTION = 2451
const ATTR_NEUT_RANGE_OPTIMAL = 98
const ATTR_NEUT_DURATION = 942
const ATTR_FIGHTER_NEUT_OPTIMAL = 2209
const ATTR_FIGHTER_NEUT_FALLOFF = 2210
const ATTR_FIGHTER_SQUADRON_MAX_SIZE = 2215
const ATTR_MODULE_REACTIVATION_DELAY = 669
const ATTR_SPEED_MS = 51
const GROUP_MISSILE_LAUNCHER_BOMB = 862
const EFFECT_USE_MISSILES = 101
const EFFECT_REMOTE_CAP_TRANSMITTER = 6184
const EFFECT_ENERGY_NEUTRALIZER_FALLOFF = 6187
const EFFECT_ENERGY_NOSFERATU_FALLOFF = 6197
const EFFECT_STRUCTURE_NEUTRALIZER = 6216
const EFFECT_FIGHTER_ENERGY_NEUTRALIZER = 6434
const EFFECT_DOOMSDAY_AOE_NEUT = 6477
const EFFECT_ENTITY_ENERGY_NEUTRALIZER = 6691
const EFFECT_MICROWARPDRIVE_SIG_BLOOM = 6730
const EFFECT_AFTERBURNER_SPEED_BOOST = 6731

/** ModifiedAttributeDict.getResistance: the target's resistance attribute (the effect's
 *  resistanceAttributeID; for 6477 the module's remoteResistanceID = 2045), `resist or 1`. */
function capWarfareResistance(ctx: FitContext, attrID: number): number {
    const resist = ctx.ship.getFinal(attrID, 1)
    if (resist === 0) return 1
    return resist
}

/** pyfa's Fighter.amount: int(count), and from fighterSquadronMaxSize up the (modified) maximum squadron
 *  size (like derived/offense fighterSquadronSize). */
export function fighterSquadronAmount(fighter: ItemState, count: number): number {
    let amount = Math.trunc(count)
    const maxSize = fighter.getFinal(ATTR_FIGHTER_SQUADRON_MAX_SIZE, 0)
    if (maxSize > 0 && amount >= maxSize) amount = Math.trunc(maxSize)
    return amount
}

/** The target's signature as a runTime 'normal' handler of a single projected module reads it. pyfa runs
 *  projectedModules in the same runTime loop as the fit, after the local modules: at 'normal' the MWD
 *  (6730, runTime 'late') has not bloomed the signature yet. pyfa's other 'late' signature effects belong
 *  to fighters (6439, 6441), not to the ship. */
function signatureBeforeLateEffects(ctx: FitContext): number {
    const propMods: string[] = []
    for (const m of ctx.modules) {
        if (m.effectIDs.has(EFFECT_MICROWARPDRIVE_SIG_BLOOM) || m.effectIDs.has(EFFECT_AFTERBURNER_SPEED_BOOST)) {
            propMods.push(m.id)
        }
    }
    return ctx.ship.getFinalExcluding(ATTR_SIGNATURE_RADIUS,
        a => a.sourceKind === 'module' && propMods.includes(a.sourceID), 0)
}

/** The Fit.addDrain entries the active projected source adds to the fit. `single` = a module of the
 *  Projected list (runTime 'normal' handlers read the signature before the MWD); `squadron` =
 *  Fighter.amount for fighters (0 for the others). */
export function collectIncomingCapDrains(
    src: ItemState,
    distance: number | undefined,
    ctx: FitContext,
    single: boolean,
    squadron: number,
): IncomingCapDrain[] {
    const out: IncomingCapDrain[] = []
    // Fit.addDrain: signature reduction (bomb formula, CCP Larrikin), entry only when capNeed != 0.
    const addDrain = (cycleMs: number, capNeed: number, lateRunTime: boolean) => {
        const res = src.getFinal(ATTR_NEUT_SIGNATURE_RESOLUTION, 0)
        if (res !== 0) {
            let sig = ctx.ship.getFinal(ATTR_SIGNATURE_RADIUS, 0)
            if (single && !lateRunTime) sig = signatureBeforeLateEffects(ctx)
            capNeed = capNeed * Math.min(1, sig / res)
        }
        if (capNeed !== 0) out.push({ cycleMs, capNeed })
    }
    const rangeFactor = (optimalAttr: number, falloffAttr: number) =>
        calculateProjectionRangeFactor(src.getFinal(optimalAttr, 0), src.getFinal(falloffAttr, 0), distance)
    const projDistance = distance ?? 0

    // Effect101 (useMissiles): Void bombs from the Bomb Launcher (Lockbreakers are ECM, not cap).
    if (src.effectIDs.has(EFFECT_USE_MISSILES) && src.groupID === GROUP_MISSILE_LAUNCHER_BOMB && src.charge) {
        const reactivation = src.getFinal(ATTR_MODULE_REACTIVATION_DELAY, 0)
        const speed = src.getFinal(ATTR_SPEED_MS, 0)
        const neut = src.charge.getFinal(ATTR_NEUT_AMOUNT, 0)
        if (reactivation !== 0 && neut !== 0 && speed !== 0) addDrain(speed + reactivation, neut, false)
    }
    // Effect6184 (runTime late): no falloff, hard cut at maxRange; a disallowAssistance target is excluded.
    if (src.effectIDs.has(EFFECT_REMOTE_CAP_TRANSMITTER) && ctx.ship.getFinal(ATTR_DISALLOW_ASSISTANCE, 0) === 0 &&
        !(src.getFinal(ATTR_RANGE_OPTIMAL, 0) < projDistance)) {
        const amount = src.getFinal(ATTR_POWER_TRANSFER_AMOUNT, 0) * capWarfareResistance(ctx, ATTR_REMOTE_CAPACITOR_IMPEDANCE)
        addDrain(src.getFinal(ATTR_DURATION_MS, 0), -amount, true)
    }
    // Effect6187 / Effect6216: neuts with range falloff.
    for (const eid of [EFFECT_ENERGY_NEUTRALIZER_FALLOFF, EFFECT_STRUCTURE_NEUTRALIZER]) {
        if (src.effectIDs.has(eid)) {
            let amount = src.getFinal(ATTR_NEUT_AMOUNT, 0) * rangeFactor(ATTR_RANGE_OPTIMAL, ATTR_RANGE_FALLOFF)
            amount *= capWarfareResistance(ctx, ATTR_ENERGY_WARFARE_RESISTANCE)
            addDrain(src.getFinal(ATTR_DURATION_MS, 0), amount, false)
        }
    }
    // Effect6197 (runTime late): nos, resistance before the falloff like pyfa.
    if (src.effectIDs.has(EFFECT_ENERGY_NOSFERATU_FALLOFF)) {
        let amount = src.getFinal(ATTR_POWER_TRANSFER_AMOUNT, 0) * capWarfareResistance(ctx, ATTR_ENERGY_WARFARE_RESISTANCE)
        amount *= rangeFactor(ATTR_RANGE_OPTIMAL, ATTR_RANGE_FALLOFF)
        addDrain(src.getFinal(ATTR_DURATION_MS, 0), amount, true)
    }
    // Effect6434: the squadron's neut ability (grouped: once, x Fighter.amount).
    if (src.effectIDs.has(EFFECT_FIGHTER_ENERGY_NEUTRALIZER)) {
        let amount = src.getFinal(ATTR_FIGHTER_NEUT_AMOUNT, 0) * squadron
        amount *= rangeFactor(ATTR_FIGHTER_NEUT_OPTIMAL, ATTR_FIGHTER_NEUT_FALLOFF)
        amount *= capWarfareResistance(ctx, ATTR_ENERGY_WARFARE_RESISTANCE)
        addDrain(src.getFinal(ATTR_FIGHTER_NEUT_DURATION, 0), amount, false)
    }
    // Effect6477: Energy Neutralization Burst Projector, no range.
    if (src.effectIDs.has(EFFECT_DOOMSDAY_AOE_NEUT)) {
        const amount = src.getFinal(ATTR_NEUT_AMOUNT, 0) * capWarfareResistance(ctx, ATTR_ENERGY_WARFARE_RESISTANCE)
        addDrain(src.getFinal(ATTR_DURATION_MS, 0), amount, false)
    }
    // Effect6691: EV neut drones, nothing when the optimal is below the distance (always 0 for drones).
    if (src.effectIDs.has(EFFECT_ENTITY_ENERGY_NEUTRALIZER) && !(src.getFinal(ATTR_NEUT_RANGE_OPTIMAL, 0) < projDistance)) {
        const amount = src.getFinal(ATTR_NEUT_AMOUNT, 0) * capWarfareResistance(ctx, ATTR_ENERGY_WARFARE_RESISTANCE)
        addDrain(src.getFinal(ATTR_NEUT_DURATION, 0), amount, false)
    }
    return out
}

/** The cap-warfare report (GJ/s, injection negative) from the entries already collected, so
 *  derived.projected and the simulation use the same number. */
export function capWarfareFromDrains(drains: readonly IncomingCapDrain[]): number {
    let per = 0
    for (const d of drains) {
        if (d.cycleMs > 0) per += d.capNeed / (d.cycleMs / 1000)
    }
    return per
}
