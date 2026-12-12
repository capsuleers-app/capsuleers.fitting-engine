/**
 * Damage graph (pyfa graphs/data/fitDamageStats): getter.py (distance, time, target speed and signature
 * axes; y = dps, volley, damage inflicted), calc/application.py (per-weapon application),
 * calc/projected.py + cache/projected.py (the source's webs and target painters on the target),
 * cache/time.py (cycles, reloads and spool over time). Target = a profile (pyfa TargetProfile), not a fit.
 * Covered: turrets, missile launchers (FoF too), smartbombs, drones. Fighters, breachers, bombs, doomsdays
 * and vorton are not ported: they land in GraphResult.unsupported and are NOT in the curves.
 * Twin of internal/graphs/damage.go in capsuleers.fitting-engine-go.
 */
import { ATTR } from '../constants'
import { droneContributionOf, legacyReloadMs, weaponContributionOf } from '../derived/offense'
import type { AppliedFit } from '../engine'
import type { ItemState } from '../itemState'
import { ModifiedAttribute } from '../modifiedAttribute'
import type { Fit, FittingDataset, SdeType, WeaponContribution } from '../types'
import { badAxis, clamp, smoothRange } from './graphs'
import type { GraphRequest, GraphResult } from './types'

/**
 * eos.utils.float.floatUnerr: Python's round(value, 7 - ceil(log10|value|)), i.e. the significant digits
 * left after that decimal rounding, correctly rounded on the binary value (toExponential is exact, and
 * keeps denormals). Python leaves the value untouched past 323 decimals (NDIGITS_MAX).
 */
export function floatUnerr(v: number): number {
    if (v === 0 || v === Infinity || Number.isNaN(v)) return v
    const nd = 7 - Math.ceil(Math.log10(Math.abs(v)))
    if (nd > 323) return v
    const sig = nd + Math.floor(Math.log10(Math.abs(v))) + 1
    if (sig <= 0) {
        // Python: nearest multiple of 10^-nd (0 or +-10^-nd).
        const p = Math.pow(10, -nd)
        return Math.abs(v) > p / 2 ? Math.sign(v) * p : Math.sign(v) * 0
    }
    return parseFloat(v.toExponential(sig - 1))
}

/** DmgTypes without breacher: em, thermal, kinetic, explosive. */
type Dmg = [number, number, number, number]
const ZERO: Dmg = [0, 0, 0, 0]
const dTotal = (d: Dmg) => d[0] + d[1] + d[2] + d[3]
const dScale = (d: Dmg, f: number): Dmg => [d[0] * f, d[1] * f, d[2] * f, d[3] * f]
const dAdd = (d: Dmg, o: Dmg): Dmg => [d[0] + o[0], d[1] + o[1], d[2] + o[2], d[3] + o[3]]
const dDiv = (d: Dmg, f: number): Dmg => [d[0] / f, d[1] / f, d[2] / f, d[3] / f]
/** DmgTypes.__eq__ (compared at floatUnerr). */
const dEq = (d: Dmg, o: Dmg) => d.every((v, i) => floatUnerr(v) === floatUnerr(o[i]))

const KIND_TURRET = 'TURRET'
const KIND_MISSILE = 'MISSILE'
const KIND_SMARTBOMB = 'SMARTBOMB'
const KIND_DRONE = 'DRONE'

/** A pyfa "key" (module or drone stack). */
interface Dealer {
    id: string
    kind: string
    group: string
    item: ItemState
    typeID: number
    chargeTypeID: number | null
    count: number
    volley: Dmg  // getVolley at the current stats (spool = engine option)
    dps: Dmg     // getDps at the current stats
    // Cycle for the time cache (getCycleParametersForDps(reloadOverride=True)).
    activeMs: number
    inactiveMs: number
    reloadMs: number
    numShots: number
    baseVolley: Dmg  // volley without spool
    spoolMax: number
    spoolStep: number
}

interface ProjData {
    boost: number
    optimal: number
    falloff: number
    speed: number
    radius: number
    radiusOK: boolean
}

/** Attributes by name (pyfa reads by name). Fixed table (CCP IDs, checked on pyfa's eve.db at the pin):
 *  the bundle's attributes.json is pruned and does not name every attribute types carry. */
const GRAPH_ATTR_IDS: Record<string, number> = {
    agility: 70, aoeCloudSize: 654, aoeDamageReductionFactor: 1353, aoeVelocity: 653, capacity: 38,
    cargoScanRange: 126, chargeRate: 56, crystalsGetDamaged: 786, crystalVolatilityChance: 783,
    crystalVolatilityDamage: 784, doomsdayAOERange: 2279, duration: 73, durationECMJammerBurstProjector: 2398,
    durationHighisGood: 3115, durationSensorDampeningBurstProjector: 2399,
    durationTargetIlluminationBurstProjector: 2400, durationWeaponDisruptionBurstProjector: 2397,
    ecmBurstRange: 142, ECMRangeOptimal: 936, empFieldRange: 99, explosionDelay: 281, falloff: 158,
    falloffEffectiveness: 2044, hp: 9, mass: 4, maxFOFTargetRange: 2700, maxRange: 54, maxVelocity: 37,
    moduleReactivationDelay: 669, optimalSigRadius: 620, powerTransferRange: 91, radius: 162,
    reloadTime: 1795, shieldTransferRange: 87, shipScanFalloff: 510, shipScanRange: 125,
    signatureRadiusBonus: 554, speed: 51, speedFactor: 20, surveyScanRange: 197, trackingSpeed: 160,
    volume: 161, warpScrambleRange: 103,
}

/** Effects by name (pyfa dgmeffects at the pin). */
const GRAPH_EFFECT_IDS: Record<string, number> = {
    ChainLightning: 8037, doomsdayAOEPaint: 6478, doomsdayAOEWeb: 6476, dotMissileLaunching: 12174,
    fofMissileLaunching: 104, launcherFitted: 40, remoteTargetPaintEntity: 6692, remoteTargetPaintFalloff: 6425,
    remoteWebifierEntity: 6690, remoteWebifierFalloff: 6426, structureModuleEffectStasisWebifier: 6682,
    structureModuleEffectTargetPainter: 6683,
}

const ATTR_RADIUS = 162
const NATIVE_TYPE_FIELDS = new Set([ATTR.MASS, 161, 38])  // mass, volume, capacity: back-filled from the type

function typeHasAttr(t: SdeType | undefined, id: number): boolean {
    return !!t && t.attributes.some(a => a.id === id)
}

function hasEffect(item: ItemState | null | undefined, name: string): boolean {
    const id = GRAPH_EFFECT_IDS[name]
    if (id === undefined) throw new Error('graphs: unknown effect ' + name)
    return !!item && item.effectIDs.has(id)
}

function groupName(ds: FittingDataset, item: ItemState): string {
    return ds.groups.get(item.groupID)?.name ?? ''
}

/** _calcAngularSpeed's transversal speed. */
function transversal(atkSpeed: number, atkAngle: number, tgtSpeed: number, tgtAngle: number): number {
    const a = atkAngle * Math.PI / 180
    const t = tgtAngle * Math.PI / 180
    return Math.abs(atkSpeed * Math.sin(a) - tgtSpeed * Math.sin(t))
}

/** getModifiedItemAttr('radius'): in the bundle the radius is a type field (like mass), not a dogma
 *  attribute. ok=false when the dataset does not carry it (bundle older than the field). */
function radiusOf(item: ItemState | null | undefined): [number, boolean] {
    if (!item) return [0, false]
    if (item.hasAttr(ATTR_RADIUS)) return [item.getFinal(ATTR_RADIUS, 0), true]
    if (item.type.radius !== undefined) return [item.type.radius, true]
    return [0, false]
}

function angularSpeed(atkSpeed: number, atkAngle: number, atkRadius: number, distance: number | null, tgtSpeed: number, tgtAngle: number, tgtRadius: number): number {
    if (distance === null) return 0
    const ctc = atkRadius + distance + tgtRadius
    const trans = transversal(atkSpeed, atkAngle, tgtSpeed, tgtAngle)
    if (ctc === 0) return trans === 0 ? 0 : Infinity
    return trans / ctc
}

/** eos.calc.calculateRangeFactor (distance null = 1). */
export function rangeFactor(optimal: number, falloff: number, distance: number | null, restricted: boolean): number {
    if (distance === null) return 1
    const d = distance
    if (falloff > 0) {
        if (restricted && d > optimal + 3 * falloff) return 0
        const r = Math.max(0, d - optimal) / falloff
        return Math.pow(0.5, r * r)
    } else if (d <= optimal) {
        return 1
    }
    return 0
}

/** _calcTurretChanceToHit (unrestricted range: turrets fire at any distance). */
function turretChanceToHit(atkSpeed: number, atkAngle: number, atkRadius: number, optimal: number, falloff: number, tracking: number,
    optSig: number, distance: number | null, tgtSpeed: number, tgtAngle: number, tgtRadius: number, tgtSig: number): number {
    const ang = angularSpeed(atkSpeed, atkAngle, atkRadius, distance, tgtSpeed, tgtAngle, tgtRadius)
    const rf = rangeFactor(optimal, falloff, distance, false)
    const x = (ang * optSig) / (tracking * tgtSig)
    return rf * Math.pow(0.5, x * x)
}

/** _calcTurretMult. */
function turretMult(cth: number): number {
    const wrecking = Math.min(cth, 0.01)
    const wreckingPart = wrecking * 3
    const normal = cth - wrecking
    let normalPart = 0
    if (normal > 0) {
        const avg = (0.01 + cth) / 2 + 0.49
        normalPart = normal * avg
    }
    return normalPart + wreckingPart
}

/** _calcMissileFactor. */
function missileFactor(er: number, ev: number, drf: number, tgtSpeed: number, tgtSig: number): number {
    let m = 1
    if (er > 0) m = Math.min(m, tgtSig / er)
    if (tgtSpeed > 0) m = Math.min(m, Math.pow((ev * tgtSig) / (er * tgtSpeed), drf))
    return m
}

/** eos.calc.calculateMultiplier for a single stacking group ('default'). */
export function calculateMultiplier(mults: number[]): number {
    let val = 1
    const l1 = mults.filter(v => v > 1)
    const l2 = mults.filter(v => v < 1)
    for (const l of [l1, l2]) {
        l.sort((a, b) => -Math.abs(a - 1) - -Math.abs(b - 1))
        l.forEach((bonus, i) => { val *= 1 + (bonus - 1) * Math.exp(-(i * i) / 7.1289) })
    }
    return val
}

interface TimeCache {
    maxTime: number
    // Sorted instants and, for each, the value per dealer (index in dealers; present = has).
    dpsTimes: number[]
    dmgTimes: number[]
    dps: Dmg[][]
    volley: Dmg[][]
    dmgs: Dmg[][]
    has: boolean[][]
    hasDmg: boolean[][]
}

interface DmgMap { vals: Dmg[]; has: boolean[] }

class DamageCtx {
    shipRadius = 0
    shipRadOK = false
    radiusGap = false  // a radius the curve needed is missing from the dataset (read as 0)
    maxTarget = 0
    droneRange = 0
    ignoreLock = true
    ignoreDCR = false
    ignoreRes = true
    applyProj = true
    droneMode = 'auto'
    tgtMaxSpeed = 0
    tgtSig = Infinity
    tgtRadius = 0
    resists: [number, number, number, number] = [0, 0, 0, 0]
    dealers: Dealer[] = []
    webMods: ProjData[] = []
    tpMods: ProjData[] = []
    webDrones: ProjData[] = []
    tpDrones: ProjData[] = []
    timeCache: TimeCache | null = null

    constructor(readonly st: AppliedFit, readonly fit: Fit, readonly ds: FittingDataset) {}

    /**
     * pyfa getModifiedItemAttr(name, def): def when the item lacks the attribute and nothing modifies it;
     * when the type does not carry it but a modifier touches it, pyfa starts from the attribute's
     * defaultValue (getAttrDefault), while the engine starts from 0 for non-multiplicative operations
     * (disintegrators' +25 % falloff: pyfa 1.25 m, engine 0). Here we follow pyfa.
     */
    attr(item: ItemState | null | undefined, name: string, def: number): number {
        const id = GRAPH_ATTR_IDS[name]
        if (id === undefined || !item || !item.hasAttr(id)) return def
        if (!typeHasAttr(item.type, id) && !NATIVE_TYPE_FIELDS.has(id)) {
            const ma = item.attrs.get(id)
            if (!ma || ma.afflictions.length === 0) return def
            const a = this.ds.attributes.get(id)
            if (a && a.defaultValue !== ma.base) {
                const cp = new ModifiedAttribute(id, a.defaultValue)
                for (const af of ma.afflictions) cp.addAffliction(af)
                return cp.compute()
            }
        }
        return item.getFinal(id, def)
    }

    has(item: ItemState | null | undefined, name: string): boolean {
        const id = GRAPH_ATTR_IDS[name]
        return id !== undefined && !!item && item.hasAttr(id)
    }

    /** item.attributes[name].value (the type's value, no modifiers). */
    base(item: ItemState | null | undefined, name: string): number | undefined {
        const id = GRAPH_ATTR_IDS[name]
        if (id === undefined || !item) return undefined
        return item.getBase(id)
    }

    /** src.getRadius(): flags the gap when the ship radius is missing. */
    atkRadius(): number {
        if (!this.shipRadOK) this.radiusGap = true
        return this.shipRadius
    }

    radiusOf(item: ItemState): number {
        const [v, ok] = radiusOf(item)
        if (!ok) this.radiusGap = true
        return v
    }

    /** Radius of the projecting drone (flags the gap only when actually needed). */
    mwRadius(mw: ProjData): number {
        if (!mw.radiusOK) this.radiusGap = true
        return mw.radius
    }

    /** Module.maxRange. */
    moduleMaxRange(m: ItemState): number | null {
        for (const a of ['maxRange', 'shieldTransferRange', 'powerTransferRange', 'energyDestabilizationRange',
            'empFieldRange', 'ecmBurstRange', 'warpScrambleRange', 'cargoScanRange', 'shipScanRange', 'surveyScanRange']) {
            const v = this.attr(m, a, 0)
            if (v !== 0) return v
        }
        const r = this.missileMaxRangeData(m)
        if (!r) return null
        const [lo, hi, chance] = r
        return lo * (1 - chance) + hi * chance
    }

    /** Module.falloff. */
    moduleFalloff(m: ItemState): number {
        for (const a of ['falloffEffectiveness', 'falloff', 'shipScanFalloff']) {
            const v = this.attr(m, a, 0)
            if (v !== 0) return v
        }
        return 0
    }

    droneMaxRange(d: ItemState): number {
        for (const a of ['shieldTransferRange', 'powerTransferRange', 'energyDestabilizationRange', 'empFieldRange',
            'ecmBurstRange', 'maxRange', 'ECMRangeOptimal']) {
            const v = this.attr(d, a, 0)
            if (v !== 0) return v
        }
        return 0
    }

    droneFalloff(d: ItemState): number {
        for (const a of ['falloff', 'falloffEffectiveness']) {
            const v = this.attr(d, a, 0)
            if (v !== 0) return v
        }
        return 0
    }

    /** Module.missileMaxRangeData: [lowerRange, higherRange, higherChance]. */
    missileMaxRangeData(m: ItemState): [number, number, number] | null {
        const ch = m.charge
        if (!ch) return null
        const g = groupName(this.ds, ch)
        if (g === 'Scanner Probe' || g === 'Survey Probe') return null
        const maxVelocity = this.attr(ch, 'maxVelocity', 0)
        if (maxVelocity === 0) return null
        const atkRadius = this.atkRadius()
        const flightTime = floatUnerr(this.attr(ch, 'explosionDelay', 0) / 1000 + atkRadius / maxVelocity)
        const mass = this.attr(ch, 'mass', 0)
        const agility = this.attr(ch, 'agility', 0)
        const calcRange = (ft: number) => {
            const accel = Math.min(ft, mass * agility / 1000000)
            const during = maxVelocity / 2 * accel
            const full = maxVelocity * (ft - accel)
            return during + full
        }
        const lowerTime = Math.floor(flightTime)
        const higherTime = Math.ceil(flightTime)
        let lower = calcRange(lowerTime)
        let higher = calcRange(higherTime)
        if (hasEffect(ch, 'fofMissileLaunching')) {
            const limit = this.attr(ch, 'maxFOFTargetRange', 0)
            if (limit !== 0) { lower = Math.min(lower, limit); higher = Math.min(higher, limit) }
        }
        lower = Math.max(0, lower - atkRadius)
        higher = Math.max(0, higher - atkRadius)
        return [lower, higher, flightTime - lowerTime]
    }

    inLock(distance: number | null): boolean {
        return distance === null || this.ignoreLock || distance <= this.maxTarget
    }

    inDroneRange(distance: number | null): boolean {
        return distance === null || this.ignoreDCR || distance <= this.droneRange
    }

    /** getApplicationPerKey (values rounded with floatUnerr like pyfa). */
    application(atkSpeed: number, atkAngle: number, distance: number | null, tgtSpeed: number, tgtAngle: number, tgtSig: number): number[] {
        const inLock = this.inLock(distance)
        const inDrone = this.inDroneRange(distance)
        return this.dealers.map(d => {
            let v = 0
            switch (d.kind) {
                case KIND_TURRET:
                    if (inLock) {
                        const optimal = this.moduleMaxRange(d.item) ?? 0
                        // The radius only enters the angular speed: with no transversal it is not needed.
                        const r = transversal(atkSpeed, atkAngle, tgtSpeed, tgtAngle) !== 0 ? this.atkRadius() : 0
                        const cth = turretChanceToHit(atkSpeed, atkAngle, r, optimal, this.moduleFalloff(d.item),
                            this.attr(d.item, 'trackingSpeed', 0), this.attr(d.item, 'optimalSigRadius', 0),
                            distance, tgtSpeed, tgtAngle, this.tgtRadius, tgtSig)
                        v = turretMult(cth)
                    }
                    break
                case KIND_MISSILE:
                    if (inLock || (d.item.charge && hasEffect(d.item.charge, 'fofMissileLaunching'))) {
                        v = this.launcherMult(d.item, distance, tgtSpeed, tgtSig)
                    }
                    break
                case KIND_SMARTBOMB: {
                    const r = this.moduleMaxRange(d.item)
                    if (r !== null && (distance === null || distance <= r)) v = 1
                    break
                }
                case KIND_DRONE:
                    if (inLock && inDrone) v = this.droneMult(d.item, atkSpeed, atkAngle, distance, tgtSpeed, tgtAngle, tgtSig)
                    break
            }
            return floatUnerr(v)
        })
    }

    launcherMult(m: ItemState, distance: number | null, tgtSpeed: number, tgtSig: number): number {
        const r = this.missileMaxRangeData(m)
        if (!r) return 0
        const [lower, higher, chance] = r
        let df = 0
        if (distance === null || distance <= lower) df = 1
        else if (distance <= higher) df = chance
        const ch = m.charge
        return df * missileFactor(this.attr(ch, 'aoeCloudSize', 0), this.attr(ch, 'aoeVelocity', 0),
            this.attr(ch, 'aoeDamageReductionFactor', 0), tgtSpeed, tgtSig)
    }

    droneMult(d: ItemState, atkSpeed: number, atkAngle: number, distance: number | null, tgtSpeed: number, tgtAngle: number, tgtSig: number): number {
        if (distance !== null && ((!this.ignoreDCR && distance > this.droneRange) || (!this.ignoreLock && distance > this.maxTarget))) return 0
        const droneSpeed = this.attr(d, 'maxVelocity', 0)
        let cth: number
        if (droneSpeed > 1 && ((this.droneMode === 'auto' && droneSpeed >= tgtSpeed) || this.droneMode === 'followTarget')) {
            cth = 1
        } else {
            const droneRadius = this.radiusOf(d)
            const cd = distance !== null ? distance + this.atkRadius() - droneRadius : null
            cth = turretChanceToHit(Math.min(atkSpeed, droneSpeed), atkAngle, droneRadius, this.droneMaxRange(d), this.droneFalloff(d),
                this.attr(d, 'trackingSpeed', 0), this.attr(d, 'optimalSigRadius', 0), cd, tgtSpeed, tgtAngle, this.tgtRadius, tgtSig)
        }
        return turretMult(cth)
    }

    // -----------------------------------------------------------------------
    // The source's webs and target painters (calc/projected.py, cache/projected.py). The target is a
    // profile: no scram (empty getScrammables), no immunity.

    collectProjected(): void {
        for (const m of this.st.ctx.modules) {
            if (m.state !== 'ACTIVE' && m.state !== 'OVERLOAD') continue
            const optimal = this.moduleMaxRange(m) ?? 0
            const falloff = this.moduleFalloff(m)
            const pd = (boost: number, opt: number): ProjData => ({ boost, optimal: opt, falloff, speed: 0, radius: 0, radiusOK: true })
            for (const e of ['remoteWebifierFalloff', 'structureModuleEffectStasisWebifier']) {
                if (hasEffect(m, e)) this.webMods.push(pd(this.attr(m, 'speedFactor', 0), optimal))
            }
            if (hasEffect(m, 'doomsdayAOEWeb')) {
                this.webMods.push(pd(this.attr(m, 'speedFactor', 0), Math.max(0, optimal + this.attr(m, 'doomsdayAOERange', 0))))
            }
            for (const e of ['remoteTargetPaintFalloff', 'structureModuleEffectTargetPainter']) {
                if (hasEffect(m, e)) this.tpMods.push(pd(this.attr(m, 'signatureRadiusBonus', 0), optimal))
            }
            if (hasEffect(m, 'doomsdayAOEPaint')) {
                this.tpMods.push(pd(this.attr(m, 'signatureRadiusBonus', 0), Math.max(0, optimal + this.attr(m, 'doomsdayAOERange', 0))))
            }
        }
        for (const d of this.st.ctx.drones) {
            const active = this.droneActive(d)
            if (active <= 0) continue
            const [radius, radiusOK] = radiusOf(d)
            const pd = (boostAttr: string): ProjData => ({
                boost: this.attr(d, boostAttr, 0), optimal: this.droneMaxRange(d), falloff: this.droneFalloff(d),
                speed: this.attr(d, 'maxVelocity', 0), radius, radiusOK,
            })
            for (let i = 0; i < active; i++) {
                if (hasEffect(d, 'remoteWebifierEntity')) this.webDrones.push(pd('speedFactor'))
            }
            for (let i = 0; i < active; i++) {
                if (hasEffect(d, 'remoteTargetPaintEntity')) this.tpDrones.push(pd('signatureRadiusBonus'))
            }
        }
    }

    droneActive(d: ItemState): number {
        return this.fit.drones.find(fd => fd.id === d.id)?.countActive ?? 0
    }

    /** getTackledSpeed with a profile as the target. */
    tackledSpeed(current: number, distance: number | null): number {
        const maxUntackled = this.tgtMaxSpeed
        if (maxUntackled === 0) return maxUntackled
        const inLock = this.inLock(distance)
        const inDrone = this.inDroneRange(distance)
        const ratio = current / maxUntackled
        const applied: number[] = []
        if (inLock) {
            for (const w of this.webMods) {
                const b = w.boost * rangeFactor(w.optimal, w.falloff, distance, true)
                if (b !== 0) applied.push(1 + b / 100)
            }
        }
        let maxTackled = maxUntackled * calculateMultiplier(applied)
        let currentTackled = maxTackled * ratio
        let mobile: ProjData[] = inLock && inDrone ? [...this.webDrones] : []
        const rest: ProjData[] = []
        let longEnough = false
        for (const mw of mobile) {
            if (distance === null || distance <= mw.optimal - this.atkRadius() + this.mwRadius(mw)) {
                applied.push(1 + mw.boost / 100)
                longEnough = true
            } else {
                rest.push(mw)
            }
        }
        if (longEnough) {
            maxTackled = maxUntackled * calculateMultiplier(applied)
            currentTackled = maxTackled * ratio
        }
        mobile = rest
        while (mobile.length > 0) {
            let fastest = mobile[0].speed
            for (const mw of mobile) if (mw.speed > fastest) fastest = mw.speed
            const keep: ProjData[] = []
            for (const mw of mobile) {
                if (mw.speed !== fastest) { keep.push(mw); continue }
                let b: number
                if ((this.droneMode === 'auto' && mw.speed >= currentTackled) || this.droneMode === 'followTarget') {
                    b = mw.boost
                } else {
                    const rd = distance !== null ? distance + this.atkRadius() - this.mwRadius(mw) : null
                    b = mw.boost * rangeFactor(mw.optimal, mw.falloff, rd, true)
                }
                applied.push(1 + b / 100)
            }
            mobile = keep
            maxTackled = maxUntackled * calculateMultiplier(applied)
            currentTackled = maxTackled * ratio
        }
        return floatUnerr(currentTackled)
    }

    /** getSigRadiusMult with a profile as the target. */
    sigRadiusMult(tgtSpeed: number, distance: number | null): number {
        const inLock = this.inLock(distance)
        const inDrone = this.inDroneRange(distance)
        const initSig = this.tgtSig
        const applied: number[] = []
        if (inLock) {
            for (const tp of this.tpMods) {
                const b = tp.boost * rangeFactor(tp.optimal, tp.falloff, distance, true)
                if (b !== 0) applied.push(1 + b / 100)
            }
        }
        const mobile = inLock && inDrone ? this.tpDrones : []
        for (const m of mobile) {
            let b: number
            if ((this.droneMode === 'auto' && m.speed >= tgtSpeed) || this.droneMode === 'followTarget') {
                b = m.boost
            } else {
                const rd = distance !== null ? distance + this.atkRadius() - this.mwRadius(m) : null
                b = m.boost * rangeFactor(m.optimal, m.falloff, rd, true)
            }
            applied.push(1 + b / 100)
        }
        const modified = initSig * calculateMultiplier(applied)
        if (modified === Infinity && initSig === Infinity) return 1
        return floatUnerr(modified / initSig)
    }

    // -----------------------------------------------------------------------
    // Damage sources.

    collectDealers(res: GraphResult): void {
        const ctx = this.st.ctx
        for (const m of ctx.modules) {
            if (m.state !== 'ACTIVE' && m.state !== 'OVERLOAD') continue
            const contrib = weaponContributionOf(m, ctx, this.ds)
            if (!contrib || contrib.alpha <= 0) continue
            let kind = ''
            const gname = groupName(this.ds, m)
            if (hasEffect(m, 'ChainLightning')) kind = ''
            else if (m.charge && hasEffect(m.charge, 'dotMissileLaunching')) kind = ''
            else if (hasTurretHardpoint(m)) kind = KIND_TURRET
            else if (hasEffect(m, 'launcherFitted') || m.typeID === 32461) kind = KIND_MISSILE
            else if (gname === 'Smart Bomb' || gname === 'Structure Area Denial Module') kind = KIND_SMARTBOMB
            if (kind === '') { res.unsupported.push(m.id); continue }
            const chargeTypeID = m.charge ? m.charge.typeID : null
            const split: Dmg = [contrib.damages.em, contrib.damages.thermal, contrib.damages.kinetic, contrib.damages.explosive]
            const d: Dealer = {
                id: m.id, kind, item: m, typeID: m.typeID, count: 1, chargeTypeID,
                group: `${m.typeID}|${chargeTypeID ?? ''}|${m.state}`,
                volley: split, dps: contrib.cycleSeconds > 0 ? dDiv(split, contrib.cycleSeconds) : ZERO,
                activeMs: 0, inactiveMs: 0, reloadMs: 0, numShots: 0, baseVolley: split, spoolMax: 0, spoolStep: 0,
            }
            this.cycleOf(d, contrib)
            this.dealers.push(d)
        }
        for (const it of ctx.drones) {
            const active = this.droneActive(it)
            if (active <= 0) continue
            const contrib = droneContributionOf(it, active, ctx, this.ds)
            if (!contrib || contrib.alpha <= 0) continue
            const split: Dmg = [contrib.damages.em, contrib.damages.thermal, contrib.damages.kinetic, contrib.damages.explosive]
            this.dealers.push({
                id: it.id, kind: KIND_DRONE, group: 'drone|' + it.id, item: it, typeID: it.typeID, chargeTypeID: null, count: active,
                volley: split, dps: dDiv(split, contrib.cycleSeconds), activeMs: contrib.cycleSeconds * 1000,
                inactiveMs: 0, reloadMs: 0, numShots: 0, baseVolley: split, spoolMax: 0, spoolStep: 0,
            })
        }
        for (const f of ctx.fighters) res.unsupported.push(f.id)
    }

    /** Module.getCycleParameters(reloadOverride=True) parameters and spool (for the time cache). */
    cycleOf(d: Dealer, contrib: WeaponContribution): void {
        const m = d.item
        let active = 0
        for (const a of ['speed', 'duration', 'durationHighisGood', 'durationSensorDampeningBurstProjector',
            'durationTargetIlluminationBurstProjector', 'durationECMJammerBurstProjector', 'durationWeaponDisruptionBurstProjector']) {
            active = Math.max(active, this.attr(m, a, 0))
        }
        d.activeMs = active
        d.inactiveMs = this.attr(m, 'moduleReactivationDelay', 0)
        let reload = this.attr(m, 'reloadTime', 0)
        if (!this.has(m, 'reloadTime') || reload === 0) reload = legacyReloadMs(m)
        d.reloadMs = reload
        d.numShots = this.numShots(m)
        d.baseVolley = d.volley
        if (contrib.disintegrator) {
            d.spoolMax = contrib.disintegrator.maxBonus
            d.spoolStep = contrib.disintegrator.bonusPerCycle
            d.baseVolley = dDiv(d.volley, 1 + this.st.ctx.disintegratorSpoolPercent * d.spoolMax)
        }
    }

    /** Module.numShots. */
    numShots(m: ItemState): number {
        const ch = m.charge
        if (!ch) return 0
        const vol = this.base(ch, 'volume')
        const capy = this.base(m, 'capacity')
        let numCharges = 0
        if (vol !== undefined && capy !== undefined && vol !== 0) numCharges = Math.trunc(floatUnerr(capy / vol))
        if (numCharges > 0 && this.has(m, 'chargeRate')) return Math.floor(numCharges / this.attr(m, 'chargeRate', 0))
        if (numCharges > 0 && this.has(ch, 'crystalsGetDamaged')) {
            if (this.attr(ch, 'crystalsGetDamaged', 0) === 1) {
                const hp = this.attr(ch, 'hp', 0)
                const chance = this.attr(ch, 'crystalVolatilityChance', 0)
                const dmgV = this.attr(ch, 'crystalVolatilityDamage', 0)
                return Math.floor((numCharges * hp) / (dmgV * chance))
            }
            return 0
        }
        return 0
    }

    // -----------------------------------------------------------------------
    // Time cache (cache/time.py).

    prepareTime(maxTime: number): void {
        const n = this.dealers.length
        const segs: Array<Array<{ start: number; finish: number; dps: Dmg; volley: Dmg }>> = this.dealers.map(() => [])
        const dmgPts: Array<Map<number, Dmg>> = this.dealers.map(() => new Map())
        this.dealers.forEach((d, i) => {
            const addDmg = (t: number, v: Dmg) => { if (dTotal(v) !== 0) dmgPts[i].set(t, v) }
            const addDpsVolley = (start: number, finish: number, volleys: Dmg[]) => {
                if (volleys.length === 0) return
                let sum: Dmg = ZERO
                for (const v of volleys) sum = dAdd(sum, v)
                if (dTotal(sum) > 0) {
                    let best = volleys[0]
                    for (const v of volleys.slice(1)) if (dTotal(v) > dTotal(best)) best = v
                    segs[i].push({ start, finish, dps: dDiv(sum, finish - start), volley: best })
                }
            }
            if (d.activeMs === 0) return
            let current = 0
            let nonstop = 0
            const next = cycleIter(d)
            for (;;) {
                const [cycleMs, inactiveMs] = next()
                let volley = d.baseVolley
                if (d.spoolMax !== 0 && d.spoolStep !== 0) {
                    const cycles = Math.min(Math.floor(nonstop), Math.ceil(floatUnerr(d.spoolMax / d.spoolStep)))
                    volley = dScale(d.baseVolley, 1 + Math.min(d.spoolMax, cycles * d.spoolStep))
                }
                addDmg(current, volley)
                addDpsVolley(current, current + cycleMs / 1000, [volley])
                if (inactiveMs > 0) nonstop = 0
                else nonstop++
                if (current > maxTime) break
                current += cycleMs / 1000 + inactiveMs / 1000
            }
        })
        const tc: TimeCache = { maxTime, dpsTimes: [], dmgTimes: [], dps: [], volley: [], dmgs: [], has: [], hasDmg: [] }
        // Change points per dealer (_prepareDpsVolleyData).
        const points: Array<Array<{ t: number; dps: Dmg; volley: Dmg }>> = segs.map(() => [])
        segs.forEach((list, i) => {
            let prevDps: Dmg = ZERO
            let prevVol: Dmg = ZERO
            let prevEnd = 0
            list.forEach((s, k) => {
                if (k === 0) {
                    points[i].push({ t: s.start, dps: s.dps, volley: s.volley })
                } else if (floatUnerr(prevEnd) < floatUnerr(s.start)) {
                    points[i].push({ t: prevEnd, dps: ZERO, volley: ZERO }, { t: s.start, dps: s.dps, volley: s.volley })
                } else if (!dEq(s.dps, prevDps) || !dEq(s.volley, prevVol)) {
                    points[i].push({ t: s.start, dps: s.dps, volley: s.volley })
                }
                prevDps = s.dps; prevVol = s.volley; prevEnd = s.finish
            })
        })
        const timesOf = (get: (i: number) => number[]): number[] => {
            const seen = new Set<number>()
            const ts: number[] = []
            for (let i = 0; i < n; i++) {
                for (const t of get(i)) if (!seen.has(t)) { seen.add(t); ts.push(t) }
            }
            return ts.sort((a, b) => a - b)
        }
        tc.dpsTimes = timesOf(i => points[i].map(p => p.t))
        const curD: Dmg[] = new Array(n).fill(ZERO)
        const curV: Dmg[] = new Array(n).fill(ZERO)
        const curH: boolean[] = new Array(n).fill(false)
        for (const t of tc.dpsTimes) {
            for (let i = 0; i < n; i++) {
                for (const p of points[i]) {
                    if (p.t === t) { curD[i] = p.dps; curV[i] = p.volley; curH[i] = true }
                }
            }
            tc.dps.push(curD.slice())
            tc.volley.push(curV.slice())
            tc.has.push(curH.slice())
        }
        tc.dmgTimes = timesOf(i => [...dmgPts[i].keys()])
        const acc: Dmg[] = new Array(n).fill(ZERO)
        const accH: boolean[] = new Array(n).fill(false)
        for (const t of tc.dmgTimes) {
            for (let i = 0; i < n; i++) {
                const v = dmgPts[i].get(t)
                if (v) { acc[i] = dAdd(acc[i], v); accH[i] = true }
            }
            tc.dmgs.push(acc.slice())
            tc.hasDmg.push(accH.slice())
        }
        this.timeCache = tc
    }

    // -----------------------------------------------------------------------
    // Getter.

    /** The Y mixin's _getDamagePerKey. */
    damagePerKey(y: string, time: number | null): DmgMap {
        const n = this.dealers.length
        if (time === null) {
            if (y === 'damage') throw new Error('graph damage: y=damage needs params.time')
            return { vals: this.dealers.map(d => (y === 'dps' ? d.dps : d.volley)), has: new Array(n).fill(true) }
        }
        return this.timePoint(y, time)
    }

    timePoint(y: string, t: number): DmgMap {
        const tc = this.timeCache!
        const n = this.dealers.length
        if (y === 'damage') {
            const i = dataPoint(tc.dmgTimes, t)
            if (i >= 0) return { vals: tc.dmgs[i], has: tc.hasDmg[i] }
        } else {
            const i = dataPoint(tc.dpsTimes, t)
            if (i >= 0) return { vals: y === 'dps' ? tc.dps[i] : tc.volley[i], has: tc.has[i] }
        }
        return { vals: new Array(n).fill(ZERO), has: new Array(n).fill(false) }
    }

    /** applyDamage(...).total for the selected dealers (sel null = all). */
    applyDamage(m: DmgMap, app: number[], sel: boolean[] | null): number {
        let total: Dmg = ZERO
        this.dealers.forEach((_, i) => {
            if (!m.has[i] || (sel && !sel[i])) return
            total = dAdd(total, dScale(m.vals[i], app[i]))
        })
        const r = this.ignoreRes ? [0, 0, 0, 0] : this.resists
        return total[0] * (1 - r[0]) + total[1] * (1 - r[1]) + total[2] * (1 - r[2]) + total[3] * (1 - r[3])
    }

    /** XTimeMixin._prepareApplicationMap. */
    timeApplication(req: GraphRequest, tgtSpeed: number, distance: number | null): number[] {
        const p = req.params ?? {}
        let sig = this.tgtSig
        if (this.applyProj) {
            tgtSpeed = this.tackledSpeed(tgtSpeed, distance)
            sig = sig * this.sigRadiusMult(tgtSpeed, distance)
        }
        return this.application(p.atkSpeed ?? 0, p.atkAngle ?? 0, distance, tgtSpeed, p.tgtAngle ?? 0, sig)
    }

    /** XTimeMixin.getRange (a step at every change, last point at maxTime). */
    timeRange(y: string, minTime: number, maxTime: number, app: number[], sel: boolean[] | null): [number[], number[]] {
        const tc = this.timeCache!
        const times = y === 'damage' ? tc.dmgTimes : tc.dpsTimes
        const get = (i: number): DmgMap => {
            if (y === 'damage') return { vals: tc.dmgs[i], has: tc.hasDmg[i] }
            return { vals: y === 'dps' ? tc.dps[i] : tc.volley[i], has: tc.has[i] }
        }
        const xs: number[] = []
        const ys: number[] = []
        let curDmg = 0
        let prevDmg = 0
        let hasCur = false
        let hasPrev = false
        let curTime = 0
        let hasTime = false
        for (let i = 0; i < times.length; i++) {
            const t = times[i]
            prevDmg = curDmg; hasPrev = hasCur
            curDmg = this.applyDamage(get(i), app, sel); hasCur = true
            curTime = t; hasTime = true
            if (t < minTime) continue
            if (xs.length === 0) {
                const initial = hasPrev ? prevDmg : 0
                xs.push(minTime); ys.push(initial)
                if (t > minTime) { xs.push(t); ys.push(initial) }
                if (!hasPrev || curDmg !== prevDmg) { xs.push(t); ys.push(curDmg) }
                continue
            }
            if (t >= maxTime) { xs.push(maxTime); ys.push(prevDmg); break }
            if (curDmg !== prevDmg) {
                if (hasPrev) { xs.push(t); ys.push(prevDmg) }
                xs.push(t); ys.push(curDmg)
            }
        }
        if (!hasCur && !hasTime) { xs.push(minTime); ys.push(0) }
        if (maxTime > curTime) { xs.push(maxTime); ys.push(curDmg) }
        return [xs, ys]
    }
}

function hasTurretHardpoint(m: ItemState): boolean {
    return m.type.effects.some(e => e.id === 42)  // turretFitted
}

/** iterCycles of the CycleInfo/CycleSequence of getCycleParameters(reloadOverride=True): [cycleMs, inactiveMs]. */
function cycleIter(d: Dealer): () => [number, number] {
    if (d.kind === KIND_DRONE) return () => [d.activeMs, 0]
    const untilReload = d.numShots === 0 ? Infinity : d.numShots
    const forced = d.inactiveMs
    if (untilReload === Infinity || forced >= d.reloadMs) return () => [d.activeMs, forced]
    const early = untilReload - 1
    if (early === 0) return () => [d.activeMs, d.reloadMs]
    let k = 0
    return () => {
        k++
        if (k <= early) return [d.activeMs, forced]
        k = 0
        return [d.activeMs, d.reloadMs]
    }
}

/** TimeCache._getDataPoint: last instant <= t (floatUnerr), -1 = empty map. */
function dataPoint(times: number[], t: number): number {
    let idx = -1
    times.forEach((x, i) => { if (floatUnerr(x) <= floatUnerr(t)) idx = i })
    return idx
}

export function computeDamage(res: GraphResult, st: AppliedFit, fit: Fit, ds: FittingDataset, req: GraphRequest, lo: number, hi: number): void {
    if (!['distance', 'time', 'tgtSpeed', 'tgtSigRad'].includes(req.x)) throw badAxis(req)
    if (!['dps', 'volley', 'damage'].includes(req.y)) throw badAxis(req)
    const ship = st.ctx.ship
    const c = new DamageCtx(st, fit, ds)
    ;[c.shipRadius, c.shipRadOK] = radiusOf(ship)
    c.maxTarget = ship.getFinal(ATTR.MAX_TARGET_RANGE, 0)
    c.droneRange = ship.getFinal(ATTR.DRONE_CONTROL_RANGE, 20000)
    const s = req.settings ?? {}
    c.ignoreRes = s.ignoreResists ?? true
    c.applyProj = s.applyProjected ?? true
    c.ignoreLock = s.ignoreLockRange ?? true
    c.ignoreDCR = s.ignoreDCR ?? false
    if (s.mobileDroneMode) c.droneMode = s.mobileDroneMode
    c.tgtSig = Infinity
    const t = req.target
    if (t) {
        if (t.signatureRadius !== null && t.signatureRadius !== undefined && t.signatureRadius !== -1) c.tgtSig = t.signatureRadius
        c.tgtMaxSpeed = t.maxVelocity ?? 0
        c.tgtRadius = t.radius ?? 0
        const r = t.resists
        c.resists = [r?.em ?? 0, r?.thermal ?? 0, r?.kinetic ?? 0, r?.explosive ?? 0]
    }
    c.collectDealers(res)
    if (c.applyProj) c.collectProjected()
    const p = req.params ?? {}
    const atkSpeed = p.atkSpeed ?? 0
    const atkAngle = p.atkAngle ?? 0
    const tgtAngle = p.tgtAngle ?? 0
    const timeParam = p.time !== undefined && p.time !== null ? clamp(p.time, 0, 2500) : null
    const tgtSpeedParam = p.tgtSpeed ?? c.tgtMaxSpeed
    const distParam = p.distance ?? null
    if (req.x === 'time') { lo = clamp(lo, 0, 2500); hi = clamp(hi, 0, 2500) }

    const groups = new Map<string, boolean[]>()
    const firstOf = new Map<string, Dealer>()
    const counts = new Map<string, number>()
    c.dealers.forEach((d, i) => {
        let sel = groups.get(d.group)
        if (!sel) {
            sel = new Array(c.dealers.length).fill(false)
            firstOf.set(d.group, d)
            groups.set(d.group, sel)
        }
        sel[i] = true
        counts.set(d.group, (counts.get(d.group) ?? 0) + d.count)
    })

    let totalXs: number[]
    let totalYs: number[]
    let perGroup: (sel: boolean[] | null) => [number[], number[]]
    if (req.x === 'time') {
        c.prepareTime(Math.max(lo, hi))
        const app = c.timeApplication(req, tgtSpeedParam, distParam)
        perGroup = sel => c.timeRange(req.y, lo, hi, app, sel)
        ;[totalXs, totalYs] = perGroup(null)
    } else {
        if (timeParam !== null) c.prepareTime(timeParam)
        const dm = c.damagePerKey(req.y, timeParam)
        let point: (x: number, sel: boolean[] | null) => number
        if (req.x === 'distance') {
            point = (x, sel) => {
                let tgtSpeed = tgtSpeedParam
                let sig = c.tgtSig
                if (c.applyProj) {
                    tgtSpeed = c.tackledSpeed(tgtSpeed, x)
                    sig = sig * c.sigRadiusMult(tgtSpeed, x)
                }
                return c.applyDamage(dm, c.application(atkSpeed, atkAngle, x, tgtSpeed, tgtAngle, sig), sel)
            }
        } else if (req.x === 'tgtSpeed') {
            point = (x, sel) => {
                let tgtSpeed = x
                let sig = c.tgtSig
                if (c.applyProj) {
                    tgtSpeed = c.tackledSpeed(tgtSpeed, distParam)
                    sig = sig * c.sigRadiusMult(tgtSpeed, distParam)
                }
                return c.applyDamage(dm, c.application(atkSpeed, atkAngle, distParam, tgtSpeed, tgtAngle, sig), sel)
            }
        } else {
            let tgtSpeed = tgtSpeedParam
            let sigMult = 1
            if (c.applyProj) {
                tgtSpeed = c.tackledSpeed(tgtSpeed, distParam)
                sigMult = c.sigRadiusMult(tgtSpeed, distParam)
            }
            point = (x, sel) => c.applyDamage(dm, c.application(atkSpeed, atkAngle, distParam, tgtSpeed, tgtAngle, x * sigMult), sel)
        }
        ;[totalXs, totalYs] = smoothRange(lo, hi, 50, 2, x => point(x, null))
        const xsRef = totalXs
        perGroup = sel => [xsRef, xsRef.map(x => point(x, sel))]
    }
    res.series.push({ key: 'total', kind: 'TOTAL', typeID: 0, chargeTypeID: null, count: 0, sourceIDs: [], xs: totalXs, ys: totalYs })
    for (const [key, sel] of groups) {
        const first = firstOf.get(key)!
        const ids = c.dealers.filter((_, i) => sel[i]).map(d => d.id)
        const [xs, ys] = perGroup(sel)
        res.series.push({ key: first.id, kind: first.kind, typeID: first.typeID, chargeTypeID: first.chargeTypeID,
            count: counts.get(key) ?? 0, sourceIDs: ids, xs, ys })
        if (req.x === 'distance') {
            switch (first.kind) {
                case KIND_TURRET: {
                    const opt = c.moduleMaxRange(first.item) ?? 0
                    res.markers.push({ key: 'optimal', series: first.id, x: opt },
                        { key: 'falloff', series: first.id, x: opt + c.moduleFalloff(first.item) })
                    break
                }
                case KIND_MISSILE:
                case KIND_SMARTBOMB: {
                    const r = c.moduleMaxRange(first.item)
                    if (r !== null) res.markers.push({ key: 'range', series: first.id, x: r })
                    break
                }
                case KIND_DRONE:
                    if (!c.ignoreDCR) res.markers.push({ key: 'droneControl', series: first.id, x: c.droneRange })
                    break
            }
        }
    }
    if (c.radiusGap) res.dataGaps.push('radius')
}
