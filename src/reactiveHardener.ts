/**
 * Reactive hardeners set by hand (SITE-230 PR-5, twin of internal/engine/reactive_hardener.go).
 * pyfa has no manual distribution: Module.reactiveHardenerPatternOverride is None (the fit's profile),
 * 'disable' ("Do Not Adapt") or a damage pattern of the module's own (eos/utils/reactiveHardener.py). The
 * 'disable' branch applies the module's resonances to the ship as a penalised PreMul (penaltyGroup preMul),
 * the same final step as the adapted average: manual resists follow that step with resonances 1 - value.
 * They match pyfa wherever pyfa gets there (15x4 = 'disable', 60 on one type, 30/30 on two: rah-* scenarios
 * of the ext suite); other vectors only have the unit tests.
 */
import type { FitContext } from './fitContext'
import type { ItemState } from './itemState'
import { REACTIVE_HARDENER_LAYERS } from './modifierEngine'
import type { ReactiveHardenerState } from './types'

/** Allowed gap between the requested total and the module's own (0.01 percentage points). */
const REACTIVE_MANUAL_TOLERANCE = 1e-4

/** Applies the module's manual resists when present and valid; false = the module adapts as usual (or
 *  stays as it is without a profile). */
export function applyManualReactive(
    ctx: FitContext,
    mod: ItemState,
    res: readonly [number, number, number, number],
): boolean {
    const r = mod.reactiveResists
    if (!r) return false
    // A missing field is 0, as in the Go twin (a struct field there).
    const want = [r.em ?? 0, r.thermal ?? 0, r.kinetic ?? 0, r.explosive ?? 0]
    let pool = 0
    let sum = 0
    for (let i = 0; i < 4; i++) {
        const v = want[i]!
        if (typeof v !== 'number' || Number.isNaN(v) || v < 0 || v > 1) return false // NaN, out of range
        pool += 1 - mod.getFinal(res[i]!, 1)
        sum += v
    }
    if (Math.abs(sum - pool) > REACTIVE_MANUAL_TOLERANCE) return false
    for (let i = 0; i < 4; i++) {
        ctx.ship.addAffliction(res[i]!, {
            sourceKind: 'module',
            sourceID: mod.id,
            operation: 'PreMul',
            value: 1 - want[i]!,
            stackingGroup: `default:${res[i]!}`,
        })
    }
    mod.reactive = { em: want[0]!, thermal: want[1]!, kinetic: want[2]!, explosive: want[3]!, manual: true }
    return true
}

/** Resists a reactive hardener ends up with (null when the module is not one): those applyLegacyRAH
 *  applied or, when it did not adapt, its own (as pyfa's module). */
export function reactiveHardenerResult(mod: ItemState): ReactiveHardenerState | null {
    const layer = REACTIVE_HARDENER_LAYERS.find(l => mod.effectIDs.has(l.effectID))
    if (!layer) return null
    if (mod.reactive) return { ...mod.reactive }
    const res = layer.resonances
    return {
        em: 1 - mod.getFinal(res[0], 1), thermal: 1 - mod.getFinal(res[1], 1),
        kinetic: 1 - mod.getFinal(res[2], 1), explosive: 1 - mod.getFinal(res[3], 1),
        manual: false,
    }
}
