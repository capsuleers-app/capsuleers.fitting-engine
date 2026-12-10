/**
 * Batteries-included smoke: prove `eve-fit-engine/node` computes
 * from an EFT string with ZERO setup (bundled SDE, default All-V skills).
 */
import { computeFromEft, loadBundledDataset, buildAllVSkillProfile } from '../dist/node.js'
import { computeFit, parseEft } from '../dist/index.js'

const EFT = `[Rifter, Smoke Test]

200mm AutoCannon II, Republic Fleet EMP S
200mm AutoCannon II, Republic Fleet EMP S
200mm AutoCannon II, Republic Fleet EMP S

1MN Afterburner II
Small Shield Extender II

Gyrostabilizer II
Gyrostabilizer II
`

let fails = 0
const check = (label, ok, val) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label.padEnd(30)} ${val}`); if (!ok) fails++ }

const { fit, warnings, computed } = await computeFromEft(EFT)
const d = computed.derived

check('parsed ship = Rifter (587)', fit.shipTypeID === 587, fit.shipTypeID)
check('module lines parsed', fit.modules.length >= 5, `${fit.modules.length} modules`)
check('EHP > 0', d.defense.ehpTotalAgainstProfile > 0, Math.round(d.defense.ehpTotalAgainstProfile))
check('capacitor > 0', d.capacitor.capacity > 0, Math.round(d.capacitor.capacity))
check('velocity > 0 (AB fitted)', d.navigation.maxVelocity > 0, d.navigation.maxVelocity.toFixed(1))
check('weapon DPS > 0 (ammo loaded)', d.offense.totalDps > 0, d.offense.totalDps.toFixed(1))
if (warnings.length) console.log(`   (parse warnings: ${warnings.length} — ${warnings.map(w => w.text).join('; ')})`)

// SDE 3693310 / pyfa b79cd90 regressions. Every expected number below is the
// pyfa oracle's at that pin (`.pyfa`, All-V) for the same fit — not ours.
{
    const ds = await loadBundledDataset()
    const allV = buildAllVSkillProfile(ds)
    const idOf = (name) => { for (const b of Object.values(ds.typesByBucket)) for (const t of b.values()) if (t.name === name) return t.id; throw new Error(`no type ${name}`) }
    const run = (ship, mods, implants = []) => computeFit({
        shipTypeID: idOf(ship), name: 'smoke', visibility: 'PRIVATE', tags: [],
        modules: mods.map(([n, state, charge], i) => ({ id: `m${i}`, slotType: 'LO', position: i, typeID: idOf(n), state, chargeTypeID: charge ? idOf(charge) : undefined })),
        drones: [], fighters: [], cargo: [], boosters: [], subsystems: [],
        implants: implants.map((n, i) => ({ id: `i${i}`, typeID: idOf(n), slot: i + 1 })),
    }, ds, { skillProfile: allV }).derived
    const near = (a, b) => Math.abs(a - b) < 0.01

    // Rig Synchronizer: the faction-module set count must not depend on module
    // order, and an OFFLINE set module still counts (pyfa `type = 'offline'`).
    const guns = [['720mm Howitzer Artillery II', 'ACTIVE', 'Republic Fleet EMP M'], ['720mm Howitzer Artillery II', 'ACTIVE', 'Republic Fleet EMP M']]
    const sync = ['Medium Republic Fleet Synchronizer', 'ONLINE']
    const setMods = [['Republic Fleet Gyrostabilizer', 'OFFLINE'], ['Republic Fleet 10MN Afterburner', 'ACTIVE']]
    for (const [label, mods] of [['synchronizer listed first', [sync, ...setMods, ...guns]], ['synchronizer listed last', [...setMods, ...guns, sync]]]) {
        const r = run('Stabber', mods)
        check(`Stabber DPS, ${label}`, near(r.offense.totalDps, 110.326), r.offense.totalDps.toFixed(3))
        check(`Stabber velocity, ${label}`, near(r.navigation.maxVelocity, 1030.884), r.navigation.maxVelocity.toFixed(3))
    }
    // An implant that trims a rig's drawback must land before the rig applies it.
    const vx = run('Vexor', [['Medium Federation Navy Synchronizer', 'ONLINE']], ["Vigilant Tyrannos 'Xyston' Synchronization Rigging SY-1020"])
    check('Vexor CPU, SY-1020 rigging implant', near(vx.fitting.cpuMax, 360), vx.fitting.cpuMax)
    // Herald / Penitence (pyfa's pre-release custom effects are now CCP dogma).
    const pen = run('Penitence', [])
    check('Penitence drone control range', near(pen.drones.controlRange / 1000, 97.5), pen.drones.controlRange / 1000)
    const her = run('Herald', [['Small Focused Pulse Laser II', 'ACTIVE', 'Imperial Navy Multifrequency S']])
    check('Herald DPS', near(her.offense.totalDps, 124.693), her.offense.totalDps.toFixed(3))

    // Command Bursts on the fit itself (pyfa Fit.addCommandBonus): only when
    // ACTIVE/OVERLOAD, one entry per warfareBuffID (largest |value|), applied
    // before AB/MWD (runTime 'late'). Twin of fitengine/bundle/command_burst_test.go.
    const mwd = ['50MN Microwarpdrive II', 'ACTIVE']
    const skirm = (state, charge, name = 'Presidential Skirmish Command Burst') => [name, state, charge]
    for (const [label, mods, vel] of [
        ['no burst', [mwd], 1697.1095641646486],
        ['Rapid Deployment active', [mwd, skirm('ACTIVE', 'Rapid Deployment Charge')], 2022.7092161016947],
        ['Rapid Deployment online', [mwd, skirm('ONLINE', 'Rapid Deployment Charge')], 1697.1095641646486],
        ['Rapid Deployment overheated', [mwd, skirm('OVERLOAD', 'Rapid Deployment Charge')], 2022.7092161016947],
        ['Rapid Deployment + AB', [['10MN Afterburner II', 'ACTIVE'], skirm('ACTIVE', 'Rapid Deployment Charge')], 719.2465572033899],
        ['two Rapid Deployment', [mwd, skirm('ACTIVE', 'Rapid Deployment Charge'), skirm('ACTIVE', 'Rapid Deployment Charge', 'Skirmish Command Burst II')], 2022.7092161016947],
    ]) {
        const r = run('Khizriel', mods)
        check(`Khizriel velocity, ${label}`, near(r.navigation.maxVelocity, vel), r.navigation.maxVelocity.toFixed(3))
    }
    const ev2 = run('Khizriel', [mwd, skirm('ACTIVE', 'Evasive Maneuvers Charge'), skirm('ACTIVE', 'Evasive Maneuvers Charge', 'Skirmish Command Burst I')])
    check('Khizriel agility, two Evasive', Math.abs(ev2.navigation.agility - 0.353446875) < 1e-6, ev2.navigation.agility)
    check('Khizriel signature, two Evasive', near(ev2.targeting.signatureRadius, 1148.203125), ev2.targeting.signatureRadius)
    const ev2r = run('Khizriel', [mwd, skirm('ACTIVE', 'Evasive Maneuvers Charge', 'Skirmish Command Burst I'), skirm('ACTIVE', 'Evasive Maneuvers Charge')])
    check('Khizriel agility, weaker Evasive first', Math.abs(ev2r.navigation.agility - 0.353446875) < 1e-6, ev2r.navigation.agility)
    const bif = run('Bifrost', [['5MN Microwarpdrive II', 'ACTIVE'], skirm('ACTIVE', 'Rapid Deployment Charge', 'Skirmish Command Burst II'), skirm('ACTIVE', 'Evasive Maneuvers Charge', 'Skirmish Command Burst II')])
    check('Bifrost velocity, two bursts', near(bif.navigation.maxVelocity, 3396.3656114913547), bif.navigation.maxVelocity.toFixed(3))
    const eos = run('Eos', [['Sensor Booster II', 'ACTIVE'], ['Presidential Information Command Burst', 'ACTIVE', 'Sensor Optimization Charge'], ['Information Command Burst II', 'ACTIVE', 'Sensor Optimization Charge']])
    check('Eos scan res, two Sensor Optimization', near(eos.targeting.scanResolution, 447.19895873642616), eos.targeting.scanResolution.toFixed(3))

    // Overload: the bonus comes ONLY from the category-5 dogma effects
    // (overloadSelfSpeedBonus 3175, overloadRofBonus 3001, ...) with pyfa's
    // stacking. A legacy handler used to apply it a second time unpenalised
    // (overheated MWD +50% +50%: Khizriel "Hyper" 6668 m/s instead of 4574).
    // Twin of fitengine/bundle/overload_test.go.
    const mwdOh = run('Khizriel', [['50MN Microwarpdrive II', 'OVERLOAD']])
    check('Khizriel velocity, MWD overheated', near(mwdOh.navigation.maxVelocity, 2420.6643462469733), mwdOh.navigation.maxVelocity.toFixed(3))
    const vulcan = (state) => ['220mm Vulcan AutoCannon II', state, 'Barrage M']
    const gunsOn = run('Khizriel', [vulcan('ACTIVE'), vulcan('ACTIVE')])
    check('Khizriel DPS, guns active', near(gunsOn.offense.weaponDps, 97.41208451523745), gunsOn.offense.weaponDps.toFixed(3))
    const gunsOh = run('Khizriel', [vulcan('OVERLOAD'), vulcan('OVERLOAD')])
    check('Khizriel DPS, guns overheated', near(gunsOh.offense.weaponDps, 112.02389719252307), gunsOh.offense.weaponDps.toFixed(3))
    const hyper = `[Khizriel, Hyper]

Domination Gyrostabilizer
Domination Gyrostabilizer
Domination Tracking Enhancer
Domination Tracking Enhancer
Damage Control II
Nanofiber Internal Structure II

50MN Microwarpdrive II
Multispectrum Shield Hardener II
X-Large Ancillary Shield Booster, Navy Cap Booster 400
Small Capacitor Booster II, Navy Cap Booster 400
Dark Blood Warp Disruptor

220mm Vulcan AutoCannon II, Barrage M
220mm Vulcan AutoCannon II, Barrage M
220mm Vulcan AutoCannon II, Barrage M
Skirmish Command Burst II, Rapid Deployment Charge
220mm Vulcan AutoCannon II, Barrage M
220mm Vulcan AutoCannon II, Barrage M
220mm Vulcan AutoCannon II, Barrage M

Medium Processor Overclocking Unit I
Medium EM Shield Reinforcer I
Medium Polycarbon Engine Housing II


Acolyte II x5
Hornet II x5
Valkyrie II x5


Mid-grade Snake Alpha
Mid-grade Snake Beta
Mid-grade Snake Gamma
Mid-grade Snake Delta
Mid-grade Snake Epsilon
Mid-grade Snake Omega
Zor's Custom Navigation Hyper-Link

Starsi Blast! Classic
Agency 'Overclocker' SB9 Dose IV
`
    const hyperActive = new Set(['Skirmish Command Burst II', 'Multispectrum Shield Hardener II', 'Damage Control II', '220mm Vulcan AutoCannon II'])
    const nameOf = (id) => { for (const b of Object.values(ds.typesByBucket)) { const t = b.get(id); if (t) return t.name } return '' }
    for (const [mwdState, want] of [['ACTIVE', 3246.1039838852425], ['OVERLOAD', 4573.782877007512]]) {
        const { fit: hf } = parseEft(hyper, ds)
        for (const m of hf.modules) {
            const n = nameOf(m.typeID)
            m.state = n === '50MN Microwarpdrive II' ? mwdState : hyperActive.has(n) ? 'ACTIVE' : 'ONLINE'
        }
        const v = computeFit(hf, ds, { skillProfile: allV }).derived.navigation.maxVelocity
        check(`Khizriel Hyper velocity, MWD ${mwdState}`, hf.implants.length === 7 && hf.boosters.length === 2 && near(v, want), v.toFixed(3))
    }
}

console.log(`\nBatteries-included smoke: ${fails === 0 ? 'ALL PASS' : fails + ' FAILED'}`)
process.exit(fails === 0 ? 0 : 1)
