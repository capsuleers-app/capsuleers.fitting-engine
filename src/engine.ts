/**
 * Top-level fit calculation orchestrator.
 *
 * `computeFit(fit, dataset, options)` builds the runtime ItemState graph,
 * applies the canonical EVE modifier pipeline in order, and returns a
 * ComputedFit suitable for UI rendering.
 *
 * Phase 1 scope (this file as of the foundation cut):
 *   - Build ItemState graph from the persistent Fit + dataset
 *   - Apply skills via the modifier engine (LocationRequiredSkillModifier
 *     family) — full coverage for ~93% of skill-based bonuses
 *   - Apply ship intrinsic effects (LocationModifier on the ship type's
 *     own effects)
 *   - Apply module effects filtered by current state (offline excluded)
 *   - Apply implants / boosters / mode / subsystems via the same dispatcher
 *   - Snapshot a minimal DerivedStats (ship hp/cap/nav/targeting + slot
 *     usage). Advanced derived stats (DPS / cap stability / EHP against
 *     damage profile / projected EWAR) are STUBBED — they live in
 *     dedicated modules under `derived/` and `effects/` that the next
 *     phases will fill in.
 *
 * Out of scope (Phase 2+):
 *   - Capacitor stability simulation (cap drain vs recharge curve)
 *   - Weapon DPS calc (turret tracking + missile DRF)
 *   - Drone DPS aggregation
 *   - Damage-profile-aware EHP (requires a target damage distribution)
 *   - Projected EWAR / fleet command bursts
 *   - Mutaplasmid attribute application (handled at ItemState construction
 *     via attributeOverrides, but the UI sliders aren't wired yet)
 *
 * The returned `derived` block is intentionally partial in this phase;
 * downstream code MUST treat it as best-effort and not assume DPS/cap
 * fields are populated until Phase 2/3.
 */

import { defaultModeTypeIDFor } from './fitChecks'
import { capWarfareFromDrains, collectIncomingCapDrains, fighterSquadronAmount, type IncomingCapDrain } from './capWarfare'
import { ATTR } from './constants'
import { FitContext } from './fitContext'
import {
    ItemState,
    makeBoosterState,
    makeCharacterState,
    makeDroneState,
    makeFighterState,
    makeImplantState,
    makeModeState,
    makeModuleState,
    makeShipState,
    makeSubsystemState,
} from './itemState'
import {
    applyLegacyBastion,
    applyLegacyCapBoosterInjection,
    applyLegacyCapitalEhe,
    applyLegacyCommandBursts,
    collectBursts,
    type CommandFitBursts,
    applyLegacyDoomsdaySelfEffects,
    applyLegacyEntosisLink,
    applyLegacyFighterAbilities,
    applyLegacyHicBubble,
    applyLegacyMjdSigBloom,
    applyLegacyDisintegratorSpool,
    applyLegacyMutadaptiveSpool,
    applyLegacyRookieMiningDrone,
    applyLegacyMiningDrone,
    applyLegacyProjectionEwar,
    applyLegacyPropMods,
    applyLegacyRAH,
    applyLegacySubsystemAddPassive,
    applyLegacySubsystemSlots,
    applyLegacySystemEffect,
    applyLegacyFighterProjection,
    applySkills,
    applySourceItem,
    buildCapWarfareReport,
    buildEcmProjectionReport,
    buildRemoteRepReport,
    collectEffectStoppers,
    collectIncomingReps,
    type IncomingRep,
} from './modifierEngine'
import { computeLayerEhp, computeTotalEhp } from './derived/ehp'
import { computeCapacitor } from './derived/capacitor'
import { computeTank } from './derived/tank'
import { computeOffense, fighterAbilities } from './derived/offense'
import { computeStructureMeta } from './derived/structure'
import { droneCountActive, droneRemoteReps, incomingRemoteRepsTotals, moduleRemoteReps, remoteRepsTotals } from './derived/remoteReps'
import { miningTotals, moduleMining } from './derived/mining'
import { computeBombing } from './derived/bombing'
import { computeHeat, type HeatBurnout } from './derived/heat'
import { reactiveHardenerResult } from './reactiveHardener'
import type {
    ComputedAttribute,
    ComputedFit,
    DamageProfile,
    DerivedStats,
    HeatStats,
    Fit,
    FittingDataset,
    ProjectedEffectReport,
    ProjectedSource,
    ProjectedFit,
    CommandBonus,
    CommandFit,
    CommandLink,
    SkillProfile,
    SlotType,
    TargetProfile,
} from './types'
import { classifyEwar, combineJamChances, ecmJamChance } from './effects/ewar'

// Built-in synthetic character type used as the modifier target for skill
// effects. Real EVE has no such type — Pyfa synthesises one too. Carries no
// dogma attributes; skills LIVE on the character through the skillLevels
// map, not through real attributes here.
const SYNTHETIC_CHARACTER_TYPE = {
    id: -1,
    name: 'Character',
    groupID: -1,
    categoryID: -1,
    attributes: [],
    effects: [],
} as const

export interface ComputeFitOptions {
    /** Skill levels keyed by skill type id. Missing skills default to 0. */
    skillProfile: SkillProfile
    /** Damage profile for EHP-vs-profile computation. Omitted → omni 25%. */
    damageProfile?: DamageProfile | null
    /** Target profile for stats-vs-target (effective DPS at range,
     *  application drop-off vs sig/speed). Stored on the engine output
     *  for downstream consumers; the offense aggregator reads it
     *  directly from there. */
    targetProfile?: TargetProfile | null
    /** Hostile sources projecting onto this fit. Their effects apply with
     *  `domain: 'targetID'` resolved to the fit's own ship. */
    projected?: ProjectedSource[]
    /** Skill levels assumed for the projected attacker. Defaults to All V
     *  (matches how Pyfa renders projected effects "fed by All V skills"). */
    projectedSkillLevels?: Map<number, number>
    /** Mutadaptive Remote Armor Repairer spool fraction (0..1). 1.0 =
     *  fully spooled (max bonus); 0 = unspooled (no bonus). Defaults to 1
     *  if omitted, matching Pyfa's "always-spooled" sustained engagement
     *  assumption. */
    spoolPercent?: number
    /** Triglavian Entropic Disintegrator spool fraction (0..1). Same
     *  semantics as `spoolPercent` but applied to disintegrator weapons'
     *  damageMultiplier (effect 6995, attrs 2733/2734). Defaults to 1
     *  (full spool) for parity with Pyfa's default DPS column. */
    disintegratorSpoolPercent?: number
    /** System effect beacon typeID (Incursion/Triglavian/Drifter/Wormhole).
     *  When set, the engine reads the beacon's attrs from the dataset and
     *  applies the corresponding system-wide debuff/buff. */
    systemEffectTypeID?: number | null
    /** Generic command links (pyfa's "burst list"), applied after the command fits. */
    commandLinks?: CommandLink[]
    /** Whole command fits (computed first, their bursts enter before the links). */
    commandFits?: CommandFit[]
    /** Whole fits projected onto the fit (after the single `projected` sources). */
    projectedFits?: ProjectedFit[]
}

/** The modified item graph of a fit, before any derived stat (Go: engine.FitState, engine.ApplyModifiers).
 *  computeFit snapshots and derives from it; computeGraph (src/graphs) reads it directly. */
export interface FitState {
    ctx: FitContext
    ship: ItemState
    modules: ItemState[]
    drones: ItemState[]
    fighters: ItemState[]
    projectionReports: ProjectedEffectReport[]
    commandBonuses: CommandBonus[]
    /** Remote repairs received from the projected sources (derived.incomingReps). */
    incomingReps: IncomingRep[]
}

/** computeGraph's name for FitState. */
export type AppliedFit = FitState

/** An active projected fit, already computed. */
interface ProjectedFitState {
    index: number
    fit: Fit
    st: FitState
    amount: number
    projectionRange: number | undefined
}

/** The squadron's count in the fit (0 when absent). */
function fighterCount(fit: Fit, id: string): number {
    for (const f of fit.fighters) if (f.id === id) return f.count
    return 0
}

/** Active drones of the stack (0 when the stack is absent). */
function droneActiveCount(fit: Fit, id: string): number {
    const d = fit.drones.find(x => x.id === id)
    return d ? Math.trunc(d.countActive) : 0
}

/** Every skill of the dataset at V (the default character of a nested fit, like the oracle). */
function allVSkillProfile(dataset: FittingDataset): SkillProfile {
    const skills: Record<number, 0 | 1 | 2 | 3 | 4 | 5> = {}
    const bucket = dataset.typesByBucket.skills
    if (bucket) for (const id of bucket.keys()) skills[id] = 5
    return { name: 'All V', isDefault: true, source: 'preset', skills }
}

/** A nested fit (command or projected) computed alone: its own skills (default All V), none of the
 *  parent's other options, no further nesting (pyfa does not follow the command/projected fits of a fit
 *  calculated in CalcType.COMMAND/PROJECTED). */
function nestedState(fit: Fit, skillProfile: SkillProfile | undefined, dataset: FittingDataset): FitState {
    return applyModifiers(fit, dataset, { skillProfile: skillProfile ?? allVSkillProfile(dataset) })
}

export function computeFit(
    fit: Fit,
    dataset: FittingDataset,
    opts: ComputeFitOptions,
): ComputedFit {
    const { ctx, ship, modules, drones, fighters, projectionReports, commandBonuses, incomingReps } = applyModifiers(fit, dataset, opts)
    // ---------- Phase 4: derive stats ----------
    // Snapshots first (ship, modules, drones, fighters), then the derived stats.
    const computedShip = snapshotMap(ship)
    const spool = opts.spoolPercent ?? 1
    const computedModules: ComputedFit['modules'] = new Map(modules.map(m => {
        const mining = moduleMining(m, dataset)
        return [m.id, {
        fitModuleID: m.id,
        typeID: m.typeID,
        slotType: (m.slotType() ?? 'LO') as SlotType,
        state: m.state,
        attributes: snapshotMap(m),
        effectiveCpu: m.getFinal(ATTR.CPU_USED, 0),
        effectivePower: m.getFinal(ATTR.POWER_USED, 0),
        remoteReps: moduleRemoteReps(m, dataset, spool),
        miningYield: mining.yield,
        miningDrain: mining.drain,
        heatBurnoutCycles: null as number | null,
        heatBurnoutSeconds: null as number | null,
        reactiveHardener: reactiveHardenerResult(m),
    }]
    }))
    const computedDrones: ComputedFit['drones'] = new Map(drones.map(d => [d.id, {
        fitDroneID: d.id,
        typeID: d.typeID,
        attributes: snapshotMap(d),
        dps: 0,
        remoteReps: droneRemoteReps(d, dataset, droneCountActive(fit, d.id)),
    }]))
    const computedFighters: ComputedFit['fighters'] = new Map(fighters.map(f => [f.id, {
        fitFighterID: f.id,
        typeID: f.typeID,
        attributes: snapshotMap(f),
        abilities: [] as Array<{ effectID: number; enabled: boolean; dps: number }>,
    }]))
    const derived: DerivedStats = {
        ...deriveStats(ctx, dataset, opts.damageProfile ?? null, fit, projectionReports),
        remoteReps: remoteRepsTotals(ctx, fit, spool),
        mining: miningTotals(ctx, fit),
        bombing: computeBombing(ctx.ship, dataset, opts.systemEffectTypeID ?? null),
        commandBonuses,
        incomingReps: incomingRemoteRepsTotals(incomingReps),
        heat: applyHeat(computedModules, computeHeat(ctx, fit, dataset)),
    }
    // DPS per drone stack = its DRONE breakdown row (pyfa Drone.getDps, active drones).
    for (const b of derived.offense.breakdown) {
        const dr = computedDrones.get(b.sourceID)
        if (b.kind === 'DRONE' && dr && dr.typeID === b.typeID) dr.dps = b.dps
    }
    // Abilities per squadron (pyfa Fighter.getDpsPerEffect): default state and squadron DPS.
    for (const ff of fit.fighters ?? []) {
        const fc = computedFighters.get(ff.id)
        if (!fc) continue
        const f = fighters.find(x => x.id === ff.id)
        if (!f) continue
        for (const a of fighterAbilities(f, ff.count)) {
            fc.abilities.push({ effectID: a.effectID, enabled: a.enabled, dps: a.dps })
        }
    }
    return {
        fit,
        ship: computedShip,
        modules: computedModules,
        drones: computedDrones,
        fighters: computedFighters,
        derived,
    }
}

/** First half of computeFit: builds the items and applies every modifier, up to the projection reports. */
export function applyModifiers(
    fit: Fit,
    dataset: FittingDataset,
    opts: ComputeFitOptions,
): FitState {
    // ---------- Phase 1: build ItemState graph ----------
    const shipType = dataset.getType(fit.shipTypeID)
    if (!shipType) {
        throw new Error(`computeFit: unknown ship typeID ${fit.shipTypeID}`)
    }

    // Command fits: pyfa calculates them BEFORE the fit (CalcType.COMMAND), each alone; their active,
    // loaded bursts enter commandBonuses in list order.
    const commandFitBursts: CommandFitBursts[] = []
    for (const [i, cf] of (opts.commandFits ?? []).entries()) {
        if (!cf.active) continue
        let bst: FitState
        try {
            bst = nestedState(cf.fit, cf.skillProfile, dataset)
        } catch (e) {
            throw new Error(`commandFits[${i}]: ${(e as Error).message}`)
        }
        commandFitBursts.push({ index: i, bursts: collectBursts(bst.ctx.modules) })
    }
    // Projected fits: computed alone too (in pyfa the projector's local calculation does not depend on
    // the target); applied at the projection pass.
    const projectedFits: ProjectedFitState[] = []
    for (const [i, pf] of (opts.projectedFits ?? []).entries()) {
        if (!pf.active || pf.amount < 1) continue
        let pst: FitState
        try {
            pst = nestedState(pf.fit, pf.skillProfile, dataset)
        } catch (e) {
            throw new Error(`projectedFits[${i}]: ${(e as Error).message}`)
        }
        const tag = `fit:${i}`
        for (const it of [...pst.modules, ...pst.drones, ...pst.fighters]) it.projectedFrom = tag
        projectedFits.push({ index: i, fit: pf.fit, st: pst, amount: pf.amount,
            projectionRange: pf.projectionRange ?? undefined })
    }
    const ship = makeShipState(shipType)
    const character = makeCharacterState(SYNTHETIC_CHARACTER_TYPE as any)

    const modules = fit.modules.flatMap(fm => {
        const t = dataset.getType(fm.typeID)
        if (!t) return []
        const charge = fm.chargeTypeID ? dataset.getType(fm.chargeTypeID) : undefined
        return [makeModuleState(fm, t, charge)]
    })

    const drones = fit.drones.flatMap(fd => {
        const t = dataset.getType(fd.typeID)
        return t ? [makeDroneState(fd, t)] : []
    })
    const fighters = fit.fighters.flatMap(ff => {
        const t = dataset.getType(ff.typeID)
        return t ? [makeFighterState(ff, t)] : []
    })
    // ONE implant per slot, one booster per slot, first one wins — the game's
    // rule, and pyfa's (`HandledImplantList.append` drops a newcomer whose slot
    // is taken). The slot is a property of the ITEM (`implantness` /
    // `boosterness`), not of the caller's bookkeeping, so it is read off the
    // type. Without this a published fit listing five slot-7 hardwirings — a
    // wishlist no pilot can actually wear — had all five applied, and a Gnosis
    // read +6% scan resolution that pyfa doesn't give it.
    const implants = dropSlotCollisions(
        fit.implants.flatMap(fi => {
            const t = dataset.getType(fi.typeID)
            return t ? [{ slot: t.attributes.find(a => a.id === ATTR_IMPLANTNESS)?.v ?? fi.slot, item: makeImplantState(fi, t) }] : []
        }),
    )
    const boosters = dropSlotCollisions(
        fit.boosters.flatMap(fb => {
            const t = dataset.getType(fb.typeID)
            return t ? [{ slot: t.attributes.find(a => a.id === ATTR_BOOSTERNESS)?.v ?? fb.slot, item: makeBoosterState(fb, t) }] : []
        }),
    )
    const subsystems = fit.subsystems.flatMap(fs => {
        const t = dataset.getType(fs.typeID)
        return t ? [makeSubsystemState(fs, t)] : []
    })
    // A Tactical Destroyer is ALWAYS in one of its modes; a fit that names none
    // (an EFT import, say) still gets the hull's default — see
    // defaultModeTypeIDFor. Without it a Svipul read eleven stats differently
    // from pyfa.
    let mode
    const modeTypeID = fit.modeTypeID ?? defaultModeTypeIDFor(shipType, dataset)
    if (modeTypeID !== undefined) {
        const t = dataset.getType(modeTypeID)
        if (t) mode = makeModeState(modeTypeID, t)
    }

    // Drone control range is seeded ON THE SHIP before any effect runs, exactly
    // as pyfa does (`ship.py`: `"droneControlRange": 20000`). A read-time
    // fallback isn't equivalent: the first skill ModAdd CREATES the attribute
    // with base 0, and from then on the fallback never fires — All-V then read
    // 40 km of skills with the 20 km base silently gone.
    ship.attr(ATTR.DRONE_CONTROL_RANGE,
              dataset.attributes.get(ATTR.DRONE_CONTROL_RANGE)?.defaultValue ?? 20_000)

    // Every item needs the attribute schema to honour the SDE's attribute caps
    // (see ItemState.clampToCaps). Wired here, once, so no construction site has
    // to remember: an item without it silently stops clamping, which is exactly
    // the class of bug the caps were added to fix.
    for (const it of [ship, character, mode, ...modules, ...drones, ...fighters,
                      ...implants, ...boosters, ...subsystems]) {
        if (!it) continue
        it.attrSchema = dataset.attributes
        if (it.charge) it.charge.attrSchema = dataset.attributes
    }

    // ---------- Phase 2: build FitContext ----------
    const skillLevels = new Map<number, number>()
    for (const [k, v] of Object.entries(opts.skillProfile.skills)) {
        skillLevels.set(Number(k), v)
    }

    const ctx = new FitContext({
        ship,
        character,
        skillLevels,
        modules,
        drones,
        fighters,
        implants,
        boosters,
        subsystems,
        mode,
        skillProfile: opts.skillProfile,
        dataset,
        disintegratorSpoolPercent: opts.disintegratorSpoolPercent ?? 1,
    })

    // ---------- Phase 3: apply effects ----------
    // Order matters: skills before ship before subsystems before implants/
    // boosters before modules before drones/fighters before mode. Each phase
    // commits its modifications; later phases see the partially-modified
    // state when reading source attribute values (intentional — implants
    // boosting CPU should boost a CPU value already augmented by skills).
    // System effects (beacon) first: pyfa runs them at runTime 'early', ahead
    // of the 'normal' skill/ship/module effects that read the attributes they
    // modify (e.g. Red Giant overload* bonuses read by the overheat effects).
    applyLegacySystemEffect(ctx, opts.systemEffectTypeID ?? null)
    applySkills(ctx, dataset)
    applySourceItem(ship, ctx, dataset)
    for (const s of subsystems) applySourceItem(s, ctx, dataset)
    // T3C subsystems grant high/med/low slot counts and turret/launcher
    // hardpoints via plain attributes (NOT modifierInfo), so the generic
    // dispatcher above misses them. Without this, T3C ships report 0
    // hi/med/lo and the editor renders no module slots at all.
    applyLegacySubsystemSlots(ctx)
    applyLegacySubsystemAddPassive(ctx)

    // Pyfa-parity: hostile projected scram/disruptor stops MWD (effect
    // 6441) / MJD (effect 6442) on the target. Pre-build the typed
    // ProjectedSource list as ItemState the same way the projection pass
    // does later, then walk for `func: EffectStopper` modifierInfo. The
    // resulting Set is read inside `applySourceItem` to skip ship-mounted
    // modules' suppressed effect IDs. Two-pass here so local modules
    // apply with the right stoppers before propmods compute thrust.
    if (opts.projected && opts.projected.length > 0) {
        const earlyProjected: ItemState[] = []
        for (const ps of opts.projected) {
            const t = dataset.getType(ps.typeID)
            if (!t) continue
            const chargeType = ps.chargeTypeID ? dataset.getType(ps.chargeTypeID) : undefined
            earlyProjected.push(makeModuleState({
                id: ps.id,
                typeID: ps.typeID,
                slotType: 'HI',
                position: 0,
                state: ps.state,
                chargeTypeID: ps.chargeTypeID,
                mutator: ps.mutator,
            }, t, chargeType))
        }
        ctx.stoppedLocalEffectIDs = collectEffectStoppers(earlyProjected, dataset)
    }

    // Charges BEFORE modules: a loaded charge carries effects that modify
    // its PARENT MODULE via domain='otherID' (sensor-booster / tracking-
    // computer scripts that double one bonus and zero another; faction
    // crystal range/falloff/damage shifts). The module's own outgoing
    // (module→ship) modifiers read those bonus attributes when computing
    // their value EAGERLY, so the charge's modification must already be on
    // the module before the module is processed — otherwise a Scan
    // Resolution Script's "× scanResolutionBonus, zero maxTargetRangeBonus"
    // lands too late and the ship sees the unscripted bonus. Charge value
    // reads only touch charge-side attributes (modifyingAttributeID lives on
    // the charge), so this ordering is safe for the charge's own modifiers.
    // Character side BEFORE the modules, in TWO passes. Implant sets bonus each
    // other (every member PreMuls the others' bonus attribute by its own attr
    // 802), so every implant-to-implant modifier must land before any implant
    // hands its — by then fully multiplied — bonus on. One pass makes the answer
    // depend on the order the implants happen to be listed in. See ApplyPass.
    // Before the modules because an implant can modify a module attribute the
    // module then forwards to the ship, and module reads are eager: the 'Xyston'
    // rigging implants cut a rig's `drawback`, which the rig then applies to the
    // ship (a Federation Navy Synchronizer with the SY-1020 read 356.25 CPU on a
    // Vexor where pyfa, whose attributes resolve lazily, reads 360). Nothing a
    // module does feeds back into an implant's or booster's own attributes, so
    // the reverse dependency does not exist.
    const charSide = [...implants, ...boosters]
    for (const it of charSide) applySourceItem(it, ctx, dataset, 'peer')
    for (const it of charSide) applySourceItem(it, ctx, dataset, 'outgoing')

    // pyfa's `earliest` runTime first: the Rig Synchronizer set count, which
    // must be complete before the synchronizer reads it — whatever the order
    // the modules are listed in (see RUNTIME_EARLIEST_EFFECT_IDS).
    for (const m of modules) applySourceItem(m, ctx, dataset, 'earliest')
    for (const m of modules) if (m.charge) applySourceItem(m.charge, ctx, dataset)
    for (const m of modules) applySourceItem(m, ctx, dataset)
    for (const d of drones) applySourceItem(d, ctx, dataset)
    for (const f of fighters) applySourceItem(f, ctx, dataset)
    if (mode) applySourceItem(mode, ctx, dataset)

    // No overload handler: OVERLOAD bonuses are the category-5 dogma
    // effects (overloadSelf*), already applied above with pyfa's stacking;
    // re-applying them here doubled them (overheated MWD at +50% +50%).

    // Command bursts BEFORE the propmods: pyfa applies command boosts at the
    // end of the 'normal' runTime, AB/MWD (6730/6731) are 'late' and read the
    // already-boosted speedFactor (Rapid Deployment).
    const commandBonuses = applyLegacyCommandBursts(ctx, commandFitBursts, opts.commandLinks ?? [])

    // Legacy AB/MWD propulsion bonus — runs AFTER all skills/modules
    // because the formula uses the FULLY-MODIFIED module thrust + ship
    // mass. Effects 6730/6731 are pre-expression in the SDE so the
    // generic dispatcher can't handle them.
    applyLegacyPropMods(ctx)

    // Other Pyfa-parity legacy handlers — each covers one effect family
    // whose `modifierInfo` is empty in the SDE. Order matters where
    // there's a dependency on prior pipeline output: Entosis sets
    // disallowAssistance which downstream handlers may need to read;
    // Cap Booster injection rewrites a module's capacitorNeed and must
    // run before the cap derive step. HIC bubble nerfs propulsion
    // modules and so should run BEFORE applyLegacyPropMods would
    // re-read them — we accept a one-tick lag here (the cycle would
    // need to be re-run for full convergence, but a single pass is
    // accurate to within ~1% for typical fits).
    applyLegacyEntosisLink(ctx)
    applyLegacyCapitalEhe(ctx)
    applyLegacyHicBubble(ctx)
    applyLegacyMjdSigBloom(ctx)
    applyLegacyCapBoosterInjection(ctx)
    applyLegacyDoomsdaySelfEffects(ctx)
    applyLegacyBastion(ctx)
    applyLegacyMutadaptiveSpool(ctx, opts.spoolPercent ?? 1)
    applyLegacyRookieMiningDrone(ctx)
    applyLegacyMiningDrone(ctx)
    applyLegacyDisintegratorSpool(ctx, opts.disintegratorSpoolPercent ?? 1)
    applyLegacyFighterAbilities(ctx)
    // RAH adaptation runs LAST (Pyfa uses runtime='late' for this) so its
    // damage-weighted resonance read sees the fully-modified ship state
    // (post-skills, post-modules, post-membranes). Without a damage
    // profile, the RAH stays at its base resonances and contributes
    // nothing — the caller must pass a profile for adaptation to occur.
    applyLegacyRAH(ctx, opts.damageProfile ?? null)

    // ---------- Projection pass ----------
    // Hostile modules apply their effects with `domain: targetID` redirecting
    // to the fit's own ship. We swap ctx.target to the ship for the duration
    // of the projection pass and restore after — this lets the unmodified
    // generic modifier engine handle EWAR mechanics that have modifierInfo
    // (sensor damp / tracking disrupt / web). ECM is stochastic and is
    // reported separately in `derived.projected[]`.
    //
    // Per-source gates:
    //   - If `disallowOffensiveModifiers` (attr 872) is set on the ship
    //     (e.g. Bastion Mode active), HOSTILE projections are skipped.
    //   - Friendly buff projections (Remote Sensor Booster effect 6427 +
    //     Remote Tracking Computer 6428) bypass that gate but are gated
    //     by `disallowAssistance` instead — applied per-handler.
    //
    // Single `projected` sources first (bare items), then `projectedFits` (items already computed with the
    // projector's skills and bonuses), like pyfa: projectedModules in the local loop, projectedFits after
    // the whole local calculation (CalcType.PROJECTED).
    const projectionReports: ProjectedEffectReport[] = []
    const incomingReps: IncomingRep[] = []
    const offensiveModifiersDisallowed = ctx.ship.getFinal(872, 0) > 0
    const FRIENDLY_PROJECTION_EFFECT_IDS = [6427, 6428]
    const isFriendly = (item: ItemState) => FRIENDLY_PROJECTION_EFFECT_IDS.some(eid => item.effectIDs.has(eid))
    if (opts.projected && opts.projected.length > 0) {
        const previousTarget = ctx.target
        ctx.target = ctx.ship
        for (const ps of opts.projected) {
            const t = dataset.getType(ps.typeID)
            if (!t) continue
            const chargeType = ps.chargeTypeID ? dataset.getType(ps.chargeTypeID) : undefined
            const projectedItem = makeModuleState({
                id: ps.id,
                typeID: ps.typeID,
                slotType: 'HI',
                position: 0,
                state: ps.state,
                chargeTypeID: ps.chargeTypeID,
                mutator: ps.mutator,
            }, t, chargeType)
            ctx.projectedSources.push(projectedItem)

            // Apply only when the projection is ACTIVE (or OVERLOAD) — an
            // ECM module sitting offline doesn't jam anything.
            if (projectedItem.state === 'ACTIVE' || projectedItem.state === 'OVERLOAD') {
                // Friendly RSB/RTC bypass the disallowOffensiveModifiers gate but get gated by
                // disallowAssistance inside their own handlers.
                if (!isFriendly(projectedItem) && offensiveModifiersDisallowed) continue
                applySourceItem(projectedItem, ctx, dataset)
                if (projectedItem.charge) applySourceItem(projectedItem.charge, ctx, dataset)
                // Legacy projection-falloff EWAR (web/damp/paint/track/guidance): empty modifierInfo in the
                // SDE, range falloff from `projectionRange`.
                applyLegacyProjectionEwar(projectedItem, ps.projectionRange, ctx)
                incomingReps.push(...collectIncomingReps(projectedItem, ps.projectionRange, ctx))
                const drains = collectIncomingCapDrains(projectedItem, ps.projectionRange, ctx, true, 0)
                ctx.incomingCapDrains.push(...drains)
                projectionReports.push(...projectionReportsFor(projectedItem, ps.projectionRange, ctx, null, drains))
            }
        }
        ctx.target = previousTarget
    }
    if (projectedFits.length > 0) {
        const previousTarget = ctx.target
        ctx.target = ctx.ship
        const apply = (src: ItemState, distance: number | undefined, idx: number, squadron: number) => {
            if (src.state !== 'ACTIVE' && src.state !== 'OVERLOAD') return
            if (!isFriendly(src) && offensiveModifiersDisallowed) return
            applySourceItem(src, ctx, dataset, 'projected')
            applyLegacyProjectionEwar(src, distance, ctx)
            incomingReps.push(...collectIncomingReps(src, distance, ctx))
            const drains = collectIncomingCapDrains(src, distance, ctx, false, squadron)
            ctx.incomingCapDrains.push(...drains)
            projectionReports.push(...projectionReportsFor(src, distance, ctx, idx, drains))
        }
        for (const pf of projectedFits) {
            // pyfa __runProjectionEffects: drones and fighters at range 0, then the modules at the
            // projection range, each repeated `amount` times.
            for (let c = 0; c < pf.amount; c++) {
                // Drones: every effect once per active drone (pyfa: amountActive times, non-'grouped').
                for (const d of pf.st.drones) {
                    const n = droneActiveCount(pf.fit, d.id)
                    for (let k = 0; k < n; k++) apply(d, 0, pf.index, 0)
                }
                for (const f of pf.st.fighters) apply(f, 0, pf.index, fighterSquadronAmount(f, fighterCount(pf.fit, f.id)))
                for (const m of pf.st.modules) apply(m, pf.projectionRange, pf.index, 0)
            }
        }
        ctx.target = previousTarget
    }

    return { ctx, ship, modules, drones, fighters, projectionReports, commandBonuses, incomingReps }
}

/** Writes the burnout estimate into the modules and picks the first to burn (on a tie the first in fit
 *  order). */
function applyHeat(modules: ComputedFit['modules'], heat: Map<string, HeatBurnout>): HeatStats {
    const out: HeatStats = { firstBurnoutModuleID: null, firstBurnoutSeconds: null }
    for (const [id, m] of modules) {
        const h = heat.get(id)
        if (!h) continue
        m.heatBurnoutCycles = h.cycles
        m.heatBurnoutSeconds = h.seconds
        if (out.firstBurnoutSeconds === null || h.seconds < out.firstBurnoutSeconds) {
            out.firstBurnoutModuleID = id
            out.firstBurnoutSeconds = h.seconds
        }
    }
    return out
}

function snapshotMap(item: ReturnType<typeof makeShipState>): Map<number, ComputedAttribute> {
    const map = new Map<number, ComputedAttribute>()
    for (const [id, ma] of item.attributesEntries()) {
        const final = ma.compute()
        map.set(id, {
            id,
            base: ma.base,
            final,
            afflictions: ma.afflictions,
        })
    }
    return map
}

/**
 * Derive the full DerivedStats block. Defense (EHP-vs-profile), capacitor
 * (peak rate + stable %) and tank (active reps + passive regen) are
 * populated from the dedicated derive modules. Offense, drones bay usage,
 * and projected EWAR are still placeholder zeros — Phase 3+.
 */
/**
 * Summarise a single projected EWAR module into a one-row UI report.
 * Deterministic effects (sensor damp / tracking disrupt / web / scram) are
 * already baked into the modified attributes by the modifier engine; the
 * report is purely descriptive. ECM is stochastic — we compute the per-cycle
 * jam chance against the ship's sensor strength and surface it.
 */
/** The reports of an active projected source (fighter abilities first, then incoming remote rep, cap
 *  warfare, ECM, or the generic one). `sourceFitIndex` null = a single `projected` source. */
function projectionReportsFor(
    item: ItemState,
    distance: number | undefined,
    ctx: FitContext,
    sourceFitIndex: number | null,
    drains: readonly IncomingCapDrain[],
): ProjectedEffectReport[] {
    const out: ProjectedEffectReport[] = []
    for (const fr of applyLegacyFighterProjection(item, ctx)) out.push({ ...fr, sourceFitIndex })
    const repReport = buildRemoteRepReport(item, distance, ctx)
    if (repReport) {
        const kind = repReport.layer === 'SHIELD' ? 'REMOTE_REP_SHIELD' as const
            : repReport.layer === 'ARMOR' ? 'REMOTE_REP_ARMOR' as const
            : 'REMOTE_REP_HULL' as const
        out.push({
            typeID: item.typeID,
            kind,
            perSecond: repReport.perSecond,
            summary: `${repReport.layer} rep incoming: ${repReport.perSecond.toFixed(1)} HP/s`,
            sourceFitIndex,
        })
        return out
    }
    const capReport = buildCapWarfareReport(item, distance, ctx)
    if (capReport) {
        // The value is what enters the capSim (resistance, signature, range like pyfa).
        capReport.perSecond = capWarfareFromDrains(drains)
        const sign = capReport.perSecond >= 0 ? 'drain' : 'injection'
        out.push({
            typeID: item.typeID,
            kind: capReport.kind,
            perSecond: capReport.perSecond,
            summary: `Cap ${sign}: ${Math.abs(capReport.perSecond).toFixed(1)} GJ/s`,
            sourceFitIndex,
        })
        return out
    }
    const ecmReport = buildEcmProjectionReport(item, distance, ctx)
    if (ecmReport) {
        out.push({
            typeID: item.typeID,
            kind: 'ECM',
            jamChance: ecmReport.jamChance,
            summary: `Per-cycle jam chance ${(ecmReport.jamChance * 100).toFixed(1)}%`,
            sourceFitIndex,
        })
        return out
    }
    out.push({ ...buildProjectionReport(item, ctx), sourceFitIndex })
    return out
}

function buildProjectionReport(source: ItemState, ctx: FitContext): Omit<ProjectedEffectReport, 'sourceFitIndex'> {
    const cls = classifyEwar(source)
    if (!cls) {
        return { typeID: source.typeID, kind: 'OTHER', summary: `${source.kind} module projected` }
    }
    if (cls.kind === 'ECM') {
        const chance = ecmJamChance(source, ctx.ship)
        return {
            typeID: source.typeID,
            kind: 'ECM',
            jamChance: chance,
            summary: `Per-cycle jam chance ${(chance * 100).toFixed(1)}%`,
        }
    }
    const labels: Record<string, string> = {
        SENSOR_DAMP: 'Sensor strength / lock range reduced',
        TRACKING_DISRUPT: 'Turret tracking / range reduced',
        WEB: 'Max velocity reduced',
        WARP_SCRAM: 'Warp ability disabled',
        WARP_DISRUPT: 'Warp disrupted (point)',
        NEUT: 'Capacitor drain incoming',
        NOS: 'Capacitor siphoned',
    }
    return {
        typeID: source.typeID,
        kind: cls.kind,
        summary: labels[cls.kind] ?? cls.kind,
    }
}

/** Base lockable-target count every capsuleer has before targeting skills —
 *  Pyfa seeds `maxTargetsLockedFromSkills` at 2 (eos/saveddata/ship.py). */
const CHAR_BASE_MAX_LOCKED_TARGETS = 2

function deriveStats(
    ctx: FitContext,
    dataset: FittingDataset,
    damageProfile: DamageProfile | null,
    fit: Fit,
    projectionReports: ProjectedEffectReport[],
): Omit<DerivedStats, 'remoteReps' | 'mining' | 'bombing' | 'commandBonuses' | 'incomingReps' | 'heat'> {
    const ship = ctx.ship

    const slotUsed: Record<SlotType, number> = { HI: 0, MED: 0, LO: 0, RIG: 0, SUBSYSTEM: 0, SERVICE: 0 }
    let cpuUsed = 0
    let powerUsed = 0
    let calibUsed = 0
    let turretHardpointsUsed = 0
    let launcherHardpointsUsed = 0

    // Effect IDs that consume a turret / launcher hardpoint. Mirrors the
    // WEAPON_EFFECT_KIND['TURRET' | 'MISSILE'] entries — kept inline as a
    // small Set to avoid pulling fitChecks.ts into the engine import
    // graph (and to skip a property lookup per effect).
    const TURRET_EFFECTS:   ReadonlySet<number> = new Set([10, 34, 6995, 8037])
    const LAUNCHER_EFFECTS: ReadonlySet<number> = new Set([9, 101])

    for (const m of ctx.modules) {
        if (m.state === 'OFFLINE') continue  // offline modules don't count for fitting
        const slot = m.slotType()
        if (slot) slotUsed[slot]++
        cpuUsed += m.getFinal(ATTR.CPU_USED, 0)
        powerUsed += m.getFinal(ATTR.POWER_USED, 0)
        if (slot === 'RIG') calibUsed += m.getFinal(ATTR.UPGRADE_COST, 0)
        // Hardpoint accounting (HI modules only, but checking effect IDs
        // is cheaper than testing slot first since the sets are tiny).
        for (const eid of m.effectIDs) {
            if (TURRET_EFFECTS.has(eid))   { turretHardpointsUsed   += 1; break }
            if (LAUNCHER_EFFECTS.has(eid)) { launcherHardpointsUsed += 1; break }
        }
    }

    // Drone bay / bandwidth usage. Drone packaged volume isn't a dogma
    // attribute — it's the type's `volume` field on the SDE row. The Fit's
    // FitDrone records carry the per-group counts (total in bay vs active
    // out flying); bay accounts the full count, bandwidth only the active.
    let droneBayUsed = 0
    let droneBwUsed = 0
    const fitDronesById = new Map(fit.drones.map(d => [d.id, d]))
    for (const droneItem of ctx.drones) {
        const fd = fitDronesById.get(droneItem.id)
        if (!fd) continue
        const t = dataset.getType(droneItem.typeID)
        if (!t) continue
        const volume = t.volume ?? 0
        // 1272 (`droneBandwidthUsed`), NOT 1271. 1271 is `droneBandwidth`, the
        // SHIP's cap — no drone carries it, so reading it here missed on every
        // type and fell back to 0: bandwidth used was always 0, on every fit.
        // Measured in the bundle: Hobgoblin II / Warrior II 1272=5, Ogre II /
        // Garde II 1272=25, none of them has 1271; ships are the mirror image
        // (Dominix 1271=125, Paladin 25, Retribution 0).
        const bandwidth = droneItem.getBase(ATTR.DRONE_BANDWIDTH_USED) ?? 0
        droneBayUsed += volume * fd.countTotal
        droneBwUsed += bandwidth * fd.countActive
    }

    const shieldEhp = computeLayerEhp(ship, 'SHIELD', damageProfile)
    const armorEhp  = computeLayerEhp(ship, 'ARMOR',  damageProfile)
    const hullEhp   = computeLayerEhp(ship, 'HULL',   damageProfile)

    const cap = computeCapacitor(ctx, dataset)
    const tank = computeTank(ctx)
    const offense = computeOffense(ctx, dataset, fit)
    const sensor = pickSensorStrength(ship)

    return {
        fitting: {
            cpuUsed,
            cpuMax: ship.getFinal(ATTR.CPU_OUTPUT, 0),
            powerUsed,
            powerMax: ship.getFinal(ATTR.POWER_OUTPUT, 0),
            calibrationUsed: calibUsed,
            calibrationMax: ship.getFinal(ATTR.UPGRADE_CAPACITY, 0),
            droneBandwidthUsed: droneBwUsed,
            droneBandwidthMax: ship.getFinal(ATTR.DRONE_BANDWIDTH, 0),
            droneBayUsed,
            droneBayMax: ship.getFinal(ATTR.DRONE_CAPACITY, 0),
            slots: {
                HI: { used: slotUsed.HI, max: ship.getFinal(ATTR.HI_SLOTS, 0) },
                MED: { used: slotUsed.MED, max: ship.getFinal(ATTR.MED_SLOTS, 0) },
                LO: { used: slotUsed.LO, max: ship.getFinal(ATTR.LOW_SLOTS, 0) },
                RIG: { used: slotUsed.RIG, max: ship.getFinal(ATTR.RIG_SLOTS, 0) },
                SUBSYSTEM: { used: slotUsed.SUBSYSTEM, max: ship.getFinal(ATTR.SUBSYSTEM_SLOTS, 0) },
                SERVICE: { used: slotUsed.SERVICE, max: ship.getFinal(ATTR.SERVICE_SLOTS, 0) },
            },
            hardpoints: {
                turret:   { used: turretHardpointsUsed,   max: ship.getFinal(ATTR.TURRET_HARDPOINTS, 0)   },
                launcher: { used: launcherHardpointsUsed, max: ship.getFinal(ATTR.LAUNCHER_HARDPOINTS, 0) },
            },
        },
        defense: {
            shield: shieldEhp,
            armor: armorEhp,
            hull: hullEhp,
            ehpTotalAgainstProfile: computeTotalEhp(shieldEhp, armorEhp, hullEhp, damageProfile != null),
        },
        offense: {
            weaponDps: offense.weaponDps,
            weaponSustainedDps: offense.weaponSustainedDps,
            droneDps: offense.droneDps,
            fighterDps: offense.fighterDps,
            totalDps: offense.totalDps,
            totalSustainedDps: offense.totalSustainedDps,
            alphaStrike: offense.alphaStrike,
            weaponOptimal: offense.weaponOptimal,
            weaponFalloff: offense.weaponFalloff,
            weaponTracking: offense.weaponTracking,
            explosionVelocity: offense.explosionVelocity,
            explosionRadius: offense.explosionRadius,
            missileRange: offense.missileRange,
            breakdown: offense.breakdown,
        },
        capacitor: {
            capacity: cap.capacity,
            rechargeMs: cap.rechargeMs,
            peakRechargeRate: cap.peakRechargeRate,
            usagePerSecond: cap.usagePerSecond,
            stable: cap.stable,
            stablePercent: cap.stablePercent,
            secondsToEmpty: cap.secondsToEmpty,
        },
        tank,
        navigation: {
            maxVelocity: ship.getFinal(ATTR.MAX_VELOCITY, 0),
            mass: ship.getFinal(ATTR.MASS, 0),
            agility: ship.getFinal(ATTR.AGILITY, 0),
            alignTimeSeconds: computeAlignTime(ship),
            warpSpeed: ship.getFinal(ATTR.WARP_SPEED_MULTIPLIER, 1),
        },
        targeting: {
            // Apply SDE `maxAttributeID=797` (maximumRangeCap, default 300 km)
            // clamp to attr 76. Pyfa-parity: Avatar (base 250 km) with
            // Long Range Targeting V (+25 %) computes 312.5 km but is
            // clamped to 300 km by the cap; Sensor Arrays / Sensor Boosters
            // raise the cap via PreAssign on attr 797 to lift the clamp.
            maxTargetingRange: Math.min(
                ship.getFinal(ATTR.MAX_TARGET_RANGE, 0),
                ship.getFinal(ATTR.MAX_TARGET_RANGE_CAP, 300_000),
            ),
            // In-game lockable-target count is the LOWER of the ship's
            // maxLockedTargets and the pilot's skill-derived cap. Pyfa:
            // ceil(min(maxTargetsLockedFromSkills, ship maxLockedTargets)),
            // where maxTargetsLockedFromSkills seeds at a base of 2 (every
            // capsuleer locks 2 without skills) + Target Management / Advanced
            // Target Management (+1/level each) → 2 + 5 + 5 = 12 at All-V. The
            // character item carries only the skill ModAdds (10), so add the
            // base 2. Without the char cap, high-slot capitals reported 14-20.
            maxLockedTargets: Math.ceil(Math.min(
                CHAR_BASE_MAX_LOCKED_TARGETS + ctx.character.getFinal(ATTR.MAX_LOCKED_TARGETS, 0),
                ship.getFinal(ATTR.MAX_LOCKED_TARGETS, 0),
            )),
            signatureRadius: ship.getFinal(ATTR.SIGNATURE_RADIUS, 0),
            scanResolution: ship.getFinal(ATTR.SCAN_RESOLUTION, 0),
            sensorStrength: sensor.value,
            sensorType: sensor.type,
        },
        drones: {
            bayUsed: droneBayUsed,
            bayMax: ship.getFinal(ATTR.DRONE_CAPACITY, 0),
            bandwidthUsed: droneBwUsed,
            bandwidthMax: ship.getFinal(ATTR.DRONE_BANDWIDTH, 0),
            // Drones in space, not drone GROUPS in space. `ctx.drones` holds one
            // ItemState per FitDrone stack, so filtering by state counted five
            // active Ogre IIs as 1 — and this is the number bandwidth gates.
            active: fit.drones.reduce((n, d) => n + d.countActive, 0),
            // ONE accumulator, on the ship (attr 458, SDE default 20 km) — the
            // charID-domain modifiers that carry the skills and the hull bonus
            // are re-routed there, see FitContext.targetsForModifier. Summing a
            // ship half and a character half instead let a percentage bonus
            // apply to only one of them.
            controlRange: ship.getFinal(ATTR.DRONE_CONTROL_RANGE, 20_000),
        },
        projected: projectionReports,
        structure: computeStructureMeta(ctx),
        moduleSnapshots: snapshotModules(ctx),
    }
}

/** Per-module + per-charge final-attribute snapshot keyed by FitModule
 *  id. Built after the modifier pipeline runs so it reflects skills,
 *  hull bonuses, command bursts, system effects, charge crystals,
 *  etc. Only attribute IDs already populated on the ItemState are
 *  copied — keeps the snapshot proportional to the fit instead of
 *  bloating each module with the full ATTR enum. */
function snapshotModules(ctx: FitContext): Record<string, { module: Record<number, number>; charge: Record<number, number> | null }> {
    const out: Record<string, { module: Record<number, number>; charge: Record<number, number> | null }> = {}
    for (const m of ctx.modules) {
        const moduleSnap: Record<number, number> = {}
        for (const attrID of m.attrs.keys()) moduleSnap[attrID] = m.getFinal(attrID, 0)
        let chargeSnap: Record<number, number> | null = null
        if (m.charge) {
            chargeSnap = {}
            for (const attrID of m.charge.attrs.keys()) chargeSnap[attrID] = m.charge.getFinal(attrID, 0)
        }
        out[m.id] = { module: moduleSnap, charge: chargeSnap }
    }
    return out
}

function computeAlignTime(ship: ReturnType<typeof makeShipState>): number {
    const mass = ship.getFinal(ATTR.MASS, 0)
    const agility = ship.getFinal(ATTR.AGILITY, 0)
    if (!mass || !agility) return 0
    // EVE align-time formula: t = ln(4) × mass × inertia / 1e6.
    // ln(4) comes from solving v(t) = 0.75 × v_max in the linear-acceleration
    // model (warps at 75% velocity). ln(2) was wrong by a factor of 2 — Pyfa
    // and the in-game info show t = -ln(0.25) × ... = ln(4) × ...
    return Math.log(4) * mass * agility / 1_000_000
}

/** Implant slot attribute (`implantness`). */
const ATTR_IMPLANTNESS = 331
/** Booster slot attribute (`boosterness`). */
const ATTR_BOOSTERNESS = 1087

/** Keep the FIRST item in each slot and drop the rest — see the call site. */
function dropSlotCollisions<T>(entries: Array<{ slot: number; item: T }>): T[] {
    const taken = new Set<number>()
    const out: T[] = []
    for (const e of entries) {
        if (taken.has(e.slot)) continue
        taken.add(e.slot)
        out.push(e.item)
    }
    return out
}

/**
 * Sensor strength is the STRONGEST of the four sensor types, not the first
 * non-zero one — pyfa: `max(scan<Type>Strength for the four types)`.
 *
 * Taking the first non-zero (radar, then ladar, …) was a real bug, and one no
 * module-only corpus could expose: modules that add sensor strength add to the
 * ship's OWN type, so the first non-zero stayed the right answer. Implants do
 * not. A single Low-grade Grail Alpha, which adds +1 RADAR, took a Rifter's
 * reading from its native 9.6 ladar down to 1.2 — the implant didn't strengthen
 * the sensors, it hijacked which one was reported. Any hull whose sensor isn't
 * radar was affected by any radar-adding implant, and vice versa.
 *
 * `type` follows pyfa's `scanType`: same iteration order, and a tie reports
 * `multispectral` (which is also what a hull with four equal — or four zero —
 * sensor strengths gets).
 */
function pickSensorStrength(ship: ReturnType<typeof makeShipState>): {
    value: number
    type: 'radar' | 'ladar' | 'magnetometric' | 'gravimetric' | 'multispectral' | 'unknown'
} {
    // Order mirrors pyfa's so the tie-break lands on the same type.
    const candidates: Array<{ attr: number; type: 'radar' | 'ladar' | 'magnetometric' | 'gravimetric' }> = [
        { attr: ATTR.SCAN_MAGNETOMETRIC_STRENGTH, type: 'magnetometric' },
        { attr: ATTR.SCAN_LADAR_STRENGTH, type: 'ladar' },
        { attr: ATTR.SCAN_RADAR_STRENGTH, type: 'radar' },
        { attr: ATTR.SCAN_GRAVIMETRIC_STRENGTH, type: 'gravimetric' },
    ]
    let best = -1
    let type: ReturnType<typeof pickSensorStrength>['type'] = 'unknown'
    for (const c of candidates) {
        const v = ship.getFinal(c.attr, 0)
        if (v > best) { best = v; type = c.type }
        else if (v === best) type = 'multispectral'
    }
    if (best <= 0) return { value: Math.max(best, 0), type: best === 0 ? type : 'unknown' }
    return { value: best, type }
}
