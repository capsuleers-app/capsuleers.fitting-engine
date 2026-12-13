/**
 * Shared stat schema + diff for the Pyfa-parity differential harness.
 *
 * Both engines emit the SAME nested stat object (same keys + units):
 *   - our `computeFit().derived`  -> oursToSchema()
 *   - pyfa eos (oracle/pyfa_oracle.py) -> already this shape
 * flatten() + diffStats() then compare leaf-by-leaf with a relative tolerance
 * (default 1%) plus an absolute epsilon (float-noise floor).
 *
 * Units are normalized so both sides match: resists in %, targeting/drone range
 * in km, cap stable in %, everything else in raw EVE units.
 */

const pct = (resonanceResist) => (resonanceResist == null ? null : resonanceResist * 100)

/** Map our engine's output (`computeFit()`) to the common schema (matches pyfa_oracle). */
export function oursToSchema(c) {
    const d = c.derived
    const def = d.defense, off = d.offense, cap = d.capacitor, nav = d.navigation, tgt = d.targeting, fit = d.fitting
    const R = (layer) => ({
        em: pct(layer.resistances.em), thermal: pct(layer.resistances.thermal),
        kinetic: pct(layer.resistances.kinetic), explosive: pct(layer.resistances.explosive),
    })
    return {
        fitting: {
            cpuUsed: fit.cpuUsed, cpuMax: fit.cpuMax,
            powerUsed: fit.powerUsed, powerMax: fit.powerMax,
            calibrationUsed: fit.calibrationUsed, calibrationMax: fit.calibrationMax,
        },
        defense: {
            shieldHp: def.shield.hp, armorHp: def.armor.hp, hullHp: def.hull.hp,
            shieldResist: R(def.shield), armorResist: R(def.armor), hullResist: R(def.hull),
            // oracle uses a uniform 25/25/25/25 damage pattern; our default profile
            // is uniform too, so ehpAgainstProfile is the comparable value.
            ehpShield: def.shield.ehpAgainstProfile, ehpArmor: def.armor.ehpAgainstProfile,
            ehpHull: def.hull.ehpAgainstProfile, ehpTotal: def.ehpTotalAgainstProfile,
        },
        offense: {
            // pyfa's getDroneDps() counts drones AND fighters.
            weaponDps: off.weaponDps, droneDps: off.droneDps + off.fighterDps,
            totalDps: off.totalDps,
            // pyfa's getWeaponVolley() counts every weapon EXCEPT drones/
            // fighters (which fire continuously, no synchronized volley) —
            // turrets, launchers AND smartbombs/doomsdays all contribute. Our
            // off.alphaStrike folds in drone+fighter alpha, so subtract only
            // those for parity.
            alphaStrike: (off.breakdown ?? [])
                .filter(b => b.kind !== 'DRONE' && b.kind !== 'FIGHTER')
                .reduce((s, b) => s + (b.alpha ?? 0), 0),
            // Per item (pyfa Drone.getDps, Fighter.getDpsPerEffect + FighterAbility.active), summed per
            // type so that the key does not depend on the order of the stacks: drones[id].dps,
            // fighters[id].abilities.
            ...perItemDps(c),
        },
        capacitor: {
            capacity: cap.capacity, stable: cap.stable,
            stablePercent: cap.stable ? cap.stablePercent * 100 : null,
            secondsToEmpty: cap.stable ? null : (cap.secondsToEmpty ?? null),
        },
        navigation: {
            maxVelocity: nav.maxVelocity, alignTime: nav.alignTimeSeconds, warpSpeed: nav.warpSpeed,
            mass: nav.mass, agility: nav.agility, signatureRadius: tgt.signatureRadius,
        },
        targeting: {
            maxTargetingRange: tgt.maxTargetingRange / 1000, scanResolution: tgt.scanResolution,
            sensorStrength: tgt.sensorStrength, maxLockedTargets: tgt.maxLockedTargets,
            droneControlRange: (d.drones?.controlRange ?? 0) / 1000 || null,
        },
        remoteReps: remoteRepsToSchema(c),
        mining: miningToSchema(c),
        bombing: bombingToSchema(c),
        incomingReps: incomingRepsToSchema(c),
        ...heatToSchema(c),
        ...reactiveToSchema(c),
    }
}

/** Remote repairs received from projected sources after pyfa's diminishing returns (Fit._getApplied*Rr),
 *  derived.incomingReps; a non-finite value is null. */
function incomingRepsToSchema(c) {
    const out = {}
    for (const k of ['shield', 'armor', 'hull', 'armorPreSpool', 'armorFullSpool']) {
        const v = c.derived.incomingReps[k]
        out[k] = Number.isFinite(v) ? v : null
    }
    return out
}

/** Time to burnout of each overheated module (pyfa heat.py, keyed by rack and rack position like the
 *  oracle: equal modules differ with their neighbours) and the first to burn. Only modules with an
 *  estimate emit keys, as on the oracle side. */
function heatToSchema(c) {
    const pos = new Map(c.fit.modules.map(m => [m.id, Math.trunc(m.position)]))
    const heat = {}
    for (const [id, m] of c.modules) {
        if (m.heatBurnoutCycles == null) continue
        const rack = heat[m.slotType] ??= {}
        rack[String(pos.get(id))] = { cycles: m.heatBurnoutCycles, seconds: m.heatBurnoutSeconds }
    }
    if (c.derived.heat.firstBurnoutSeconds != null) heat.firstBurnoutSeconds = c.derived.heat.firstBurnoutSeconds
    return Object.keys(heat).length ? { heat } : {}
}

/** Resists (%) a reactive hardener ends up with (modules[id].reactiveHardener), summed per type like the
 *  other per-item keys. */
function reactiveToSchema(c) {
    const byType = {}
    for (const m of c.modules.values()) {
        const r = m.reactiveHardener
        if (!r) continue
        const e = byType[m.typeID] ??= { em: 0, thermal: 0, kinetic: 0, explosive: 0 }
        for (const k of ['em', 'thermal', 'kinetic', 'explosive']) e[k] += r[k] * 100
    }
    return Object.keys(byType).length ? { reactiveHardener: { byType } } : {}
}

/** Outgoing remote reps (pyfa Fit.getRemoteReps at the scenario's spool, 0 and 1) and, summed per type,
 *  the per-item values (modules[id].remoteReps, drones[id].remoteReps). */
function remoteRepsToSchema(c) {
    const rr = c.derived.remoteReps
    const out = {
        shield: rr.shield, armor: rr.armor, hull: rr.hull, capacitor: rr.capacitor,
        armorPreSpool: rr.armorPreSpool, armorFullSpool: rr.armorFullSpool,
    }
    const add = (acc, typeID, r) => {
        const e = acc[typeID] ??= { shield: 0, armor: 0, hull: 0, capacitor: 0 }
        for (const k of ['shield', 'armor', 'hull', 'capacitor']) e[k] += r[k]
    }
    const byModule = {}, byDrone = {}
    for (const m of c.modules.values()) if (m.remoteReps) add(byModule, m.typeID, m.remoteReps)
    for (const d of c.drones.values()) if (d.remoteReps) add(byDrone, d.typeID, d.remoteReps)
    if (Object.keys(byModule).length) out.moduleByType = byModule
    if (Object.keys(byDrone).length) out.droneByType = byDrone
    return out
}

/** pyfa Fit.calculatemining (m³/s) and, summed per type, modules[id].miningYield/Drain of the modules
 *  that mine. */
function miningToSchema(c) {
    const out = { ...c.derived.mining }
    const yld = {}, drn = {}
    for (const m of c.modules.values()) {
        if (m.miningYield === 0 && m.miningDrain === 0) continue
        yld[m.typeID] = (yld[m.typeID] ?? 0) + m.miningYield
        drn[m.typeID] = (drn[m.typeID] ?? 0) + m.miningDrain
    }
    if (Object.keys(yld).length) {
        out.moduleYieldByType = yld
        out.moduleDrainByType = drn
    }
    return out
}

/** Bombs to kill the fit per damage type and Covert Ops level (pyfa's Bombing view, without its ceil to
 *  0.1); keys "0".."5" because arrays are not flattened. A non-finite value is null, like the oracle's
 *  ZeroDivisionError. */
function bombingToSchema(c) {
    const out = {}
    for (const [k, col] of Object.entries(c.derived.bombing)) {
        out[k] = Object.fromEntries(col.map((v, i) => [String(i), Number.isFinite(v) ? v : null]))
    }
    return out
}

function perItemDps(c) {
    const droneDpsByType = {}, fighterAbilityDps = {}, fighterAbilityEnabled = {}
    for (const dr of c.drones.values()) {
        droneDpsByType[dr.typeID] = (droneDpsByType[dr.typeID] ?? 0) + dr.dps
    }
    for (const fg of c.fighters.values()) {
        for (const a of fg.abilities) {
            const k = `${fg.typeID}.${a.effectID}`
            fighterAbilityDps[k] = (fighterAbilityDps[k] ?? 0) + a.dps
            fighterAbilityEnabled[k] = a.enabled
        }
    }
    return { droneDpsByType, fighterAbilityDps, fighterAbilityEnabled }
}

/** Flatten nested schema to { 'group.path': value }. */
export function flatten(obj, prefix = '') {
    const out = {}
    for (const k in obj) {
        const v = obj[k]
        const key = prefix ? `${prefix}.${k}` : k
        if (v != null && typeof v === 'object' && !Array.isArray(v)) Object.assign(out, flatten(v, key))
        else out[key] = v
    }
    return out
}

/**
 * Diff two flattened stat maps. Returns [{ key, ours, pyfa, absDelta, pctDelta }]
 * for every leaf that differs beyond tolerance. Booleans must match exactly;
 * null on one side but a real number on the other is a difference.
 */
export function diffStats(ours, pyfa, { tol = 0.01, eps = 0.01 } = {}) {
    const diffs = []
    const keys = new Set([...Object.keys(ours), ...Object.keys(pyfa)])
    for (const key of keys) {
        const a = ours[key], b = pyfa[key]
        if (typeof a === 'boolean' || typeof b === 'boolean') {
            if (a !== b) diffs.push({ key, ours: a, pyfa: b, absDelta: null, pctDelta: null })
            continue
        }
        const an = a == null ? null : Number(a), bn = b == null ? null : Number(b)
        if (an == null && bn == null) continue
        if (an == null || bn == null || Number.isNaN(an) || Number.isNaN(bn)) {
            // one side missing/NaN — only flag if the present side is non-trivial
            const present = an ?? bn
            if (present != null && Math.abs(present) > eps) diffs.push({ key, ours: a ?? null, pyfa: b ?? null, absDelta: null, pctDelta: null })
            continue
        }
        const absDelta = Math.abs(an - bn)
        const threshold = Math.max(tol * Math.abs(bn), eps)
        // Burnout cycles are whole numbers (floor in heat.py): one cycle off is a real diff, even where the
        // relative tolerance would hide it (119 vs 118).
        const exact = key.startsWith('heat.') && key.endsWith('.cycles')
        if (exact ? an !== bn : absDelta > threshold) {
            diffs.push({ key, ours: an, pyfa: bn, absDelta, pctDelta: bn !== 0 ? (an - bn) / Math.abs(bn) * 100 : null })
        }
    }
    return diffs
}
