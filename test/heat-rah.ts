/**
 * Heat (time to burnout) and manual reactive hardener (SITE-230 PR-5), twin of the Go engine's
 * fitengine/heat_rah_test.go. Parity with pyfa lives in the parity-ext suite (heat-*, rah-manual-*);
 * here the cases pyfa cannot express: arbitrary manual vectors, invalid input, no damage profile,
 * inactive hardener. Runs inside `npm run test:drones` (gate of ci/release/sde-refresh).
 */
import { computeFit } from '../src/index'
import { buildAllVSkillProfile, loadBundledDataset } from '../src/node'
import type { DamageProfile, Fit, FitModule, ModuleState, Resistances } from '../src/types'

const VNI = 17843, RAH = 4403, MAR_II = 3530, AB_10MN = 12058, ARMOR_EM_RES = 267

const dataset = await loadBundledDataset()
const skillProfile = buildAllVSkillProfile(dataset)
const uniform = { name: 'Uniform', em: 25, thermal: 25, kinetic: 25, explosive: 25 } as DamageProfile
const compute = (dp: DamageProfile | null, ...modules: FitModule[]) => computeFit({
    name: 'heat/rah', shipTypeID: VNI, visibility: 'PRIVATE', tags: [], modules,
    subsystems: [], fighters: [], cargo: [], implants: [], boosters: [], drones: [],
} as Fit, dataset, { skillProfile, damageProfile: dp })
const rah = (state: ModuleState, r?: Resistances): FitModule =>
    ({ id: 'rah', slotType: 'LO', position: 0, typeID: RAH, state, ...(r ? { reactiveResists: r } : {}) })
const shipEm = (c: ReturnType<typeof compute>) => c.ship.get(ARMOR_EM_RES)!.final

let fails = 0
const check = (label: string, ok: boolean, val: unknown) => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label.padEnd(52)} ${JSON.stringify(val)}`)
    if (!ok) fails++
}

const bare = shipEm(compute(uniform))
// An arbitrary vector pyfa never reaches (24/12/12/12) applies as given, with or without a profile.
const manual = { em: 0.24, thermal: 0.12, kinetic: 0.12, explosive: 0.12 }
for (const dp of [uniform, null]) {
    const c = compute(dp, rah('ACTIVE', manual))
    const r = c.modules.get('rah')!.reactiveHardener
    check(`manual vector applied (profile ${dp ? 'on' : 'off'})`, !!r && r.manual && r.em === 0.24, r)
    check('ship armor EM resonance = bare x 0.76', Math.abs(shipEm(c) - bare * (1 - 0.24)) <= 1e-12, shipEm(c))
}
// Sum different from the module's 60 %: ignored, the hardener adapts as usual.
const auto = compute(uniform, rah('ACTIVE'))
const bad = compute(uniform, rah('ACTIVE', { em: 0.3, thermal: 0.3, kinetic: 0.3, explosive: 0 }))
check('wrong total ignored', !bad.modules.get('rah')!.reactiveHardener!.manual && shipEm(bad) === shipEm(auto), shipEm(bad))
const neg = compute(uniform, rah('ACTIVE', { em: 0.7, thermal: -0.1, kinetic: 0, explosive: 0 }))
check('out of range ignored', !neg.modules.get('rah')!.reactiveHardener!.manual, null)
// Online hardener: nothing applied, it keeps its own 15 % each.
const on = compute(uniform, rah('ONLINE', manual))
const onR = on.modules.get('rah')!.reactiveHardener!
check('online hardener keeps its own 15 %', !onR.manual && Math.abs(onR.em - 0.15) <= 1e-12 && shipEm(on) === bare, onR)

// Heat: no overheated module = no estimate anywhere; otherwise the first to burn is the smallest time.
const cold = compute(uniform, rah('ACTIVE'))
check('no estimate without overheating', cold.modules.get('rah')!.heatBurnoutCycles === null
    && cold.derived.heat.firstBurnoutModuleID === null, cold.derived.heat)
const hot = compute(uniform,
    { id: 'ab', slotType: 'MED', position: 0, typeID: AB_10MN, state: 'OVERLOAD' },
    { id: 'rep', slotType: 'LO', position: 1, typeID: MAR_II, state: 'OVERLOAD' },
    { id: 'rep2', slotType: 'LO', position: 2, typeID: MAR_II, state: 'ACTIVE' })
const ab = hot.modules.get('ab')!, rep = hot.modules.get('rep')!, rep2 = hot.modules.get('rep2')!
check('estimate only on overheated modules', ab.heatBurnoutCycles !== null && rep.heatBurnoutCycles !== null
    && rep2.heatBurnoutCycles === null, [ab.heatBurnoutCycles, rep.heatBurnoutCycles, rep2.heatBurnoutCycles])
const first = rep.heatBurnoutSeconds! < ab.heatBurnoutSeconds! ? 'rep' : 'ab'
check('first burnout = smallest time', hot.derived.heat.firstBurnoutModuleID === first, hot.derived.heat)

console.log(fails === 0 ? '\nOK — heat / reactive hardener' : `\n${fails} FAILURE(S)`)
process.exit(fails === 0 ? 0 : 1)
