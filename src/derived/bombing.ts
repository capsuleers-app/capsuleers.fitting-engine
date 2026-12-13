// Bombs needed to kill the fit, as pyfa's "Bombing" view (gui/builtinStatsViews/bombingViewFull.py,
// refreshPanel; GUI code, copied as a formula in the oracle). Raw EHP per damage type = sum of the HP
// layers / resonance; bombs 27920 (EM), 27916 (thermal), 27912 (kinetic), 27918 (explosive) with their
// BASE attributes; × (1 + 0.05 × Covert Ops) × smartbombDamageMultiplier of the Red Giant beacons ×
// min(bomb sig, ship sig) / bomb sig. Twin: internal/derived/bombing.go.

import type { ItemState } from '../itemState'
import type { BombingStats, FittingDataset, SdeType } from '../types'
import { attrOr } from './remoteReps'

/** "Class 1..6 Red Giant Effects", the only system effects pyfa counts. */
const RED_GIANT_BEACONS: ReadonlySet<number> = new Set([30848, 30870, 30871, 30872, 30873, 30874])

const ATTR_SMARTBOMB_DAMAGE_MULTIPLIER = 1488

/** Base attribute of the type (pyfa item.attributes); 0 when absent. */
function typeBaseAttr(t: SdeType, id: number): number {
    for (const a of t.attributes) {
        if (a.id === id) return a.v
    }
    return 0
}

/** Bombs needed per damage type at Covert Ops levels 0..5. */
export function computeBombing(ship: ItemState, dataset: FittingDataset, systemEffectTypeID: number | null): BombingStats {
    let env = 1
    if (systemEffectTypeID != null && RED_GIANT_BEACONS.has(systemEffectTypeID)) {
        const t = dataset.getType(systemEffectTypeID)
        if (t) env = env * typeBaseAttr(t, ATTR_SMARTBOMB_DAMAGE_MULTIPLIER)
    }
    const at = (id: number) => attrOr(ship, dataset, id)
    const sig = at(552)
    const hull = at(9), armor = at(265), shield = at(263)
    const ehp = (hullRes: number, armorRes: number, shieldRes: number) =>
        hull / at(hullRes) + armor / at(armorRes) + shield / at(shieldRes)
    const rows: Array<{ ehp: number; bomb: number }> = [
        { ehp: ehp(113, 267, 271), bomb: 27920 }, // EM
        { ehp: ehp(110, 270, 274), bomb: 27916 }, // thermal
        { ehp: ehp(109, 269, 273), bomb: 27912 }, // kinetic
        { ehp: ehp(111, 268, 272), bomb: 27918 }, // explosive
    ]
    const cols = rows.map(r => {
        const col = [0, 0, 0, 0, 0, 0]
        const t = dataset.getType(r.bomb)
        if (!t) return col
        const base = typeBaseAttr(t, 114) + typeBaseAttr(t, 118) + typeBaseAttr(t, 117) + typeBaseAttr(t, 116)
        const bombSig = typeBaseAttr(t, 552)
        for (let level = 0; level < 6; level++) {
            const covert = 1 + 0.05 * level
            const applied = base * covert * env * (Math.min(bombSig, sig) / bombSig)
            col[level] = r.ehp / applied
        }
        return col
    })
    return { em: cols[0], thermal: cols[1], kinetic: cols[2], explosive: cols[3] }
}
