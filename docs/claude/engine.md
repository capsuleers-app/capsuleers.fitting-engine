# Engine — eve-fit-engine

Leggi se tocchi `src/` (orchestratore, modificatori, stacking, stat derivate) o gli entry point del pacchetto.
Versione corrente: `package.json`. Percorsi relativi alla root del repo.

## Cosa è
A **Pyfa-parity** EVE Online ship & Upwell-structure fitting calculation engine,
extracted from capsuleers.app and published to npm as `eve-fit-engine`. Inject a
`FittingDataset` + a `Fit`, get the full derived stat block (offense, defense,
capacitor, navigation, targeting, fitting, projected, structure).

- **Licence: GPL-3.0-or-later.** It is a declared derivative of
  [pyfa-org/Pyfa](https://github.com/pyfa-org/Pyfa) (`eos`). Porting Pyfa handler
  code directly is permitted. capsuleers.app consumes it **server-side only** so
  the app's closed source isn't forced GPL (GPL triggers on client distribution,
  not server-side network use).
- **Two entry points** (`package.json#exports`):
  - `.` (base) — framework-free: no `fs`/`fetch`/`window`, no runtime deps. You
    inject the dataset. This is what capsuleers.app uses (always-fresh SDE).
  - `./node` — batteries-included: bundles an SDE snapshot in `data/` +
    `loadBundledDataset()`, `computeFromEft()`, `buildAllVSkillProfile()`.

## Source architecture (`src/`)

- `graphs/` — `computeGraph` (fit-tool graphs as sampled series, ports of pyfa's graph getters; shape,
  units and parity in `docs/claude/graphs.md`). Reads `applyModifiers` (the item graph `computeFit`
  snapshots); never changes `ComputedFit`.
- `engine.ts` — `computeFit` orchestrator: applies the system effect (beacon, pyfa runTime 'early': before
  whatever reads the attributes it touches, e.g. Red Giant overload*) → skills → ship → subsystems →
  implants/boosters (peer, then outgoing) → modules' `earliest` pass → charges
  (BEFORE their parent module, so scripts/crystals land first) → modules →
  drones → fighters → mode → legacy handlers → derive stats. Reads are EAGER
  (pyfa's are lazy), so a source must be applied after everything that modifies
  the attributes it forwards: implants precede modules (the 'Xyston' rigging
  implants trim a rig's `drawback`), and `RUNTIME_EARLIEST_EFFECT_IDS` (pyfa
  `runTime='earliest'`, the Rig Synchronizer set count) runs for all modules
  first, so module order cannot change a synchronizer's bonus. Command bursts run BEFORE the
  propmods (Rapid Deployment feeds velocity), one entry per warfareBuffID like pyfa's
  `addCommandBonus`, in order command fits (`commandFits`, computed first alone by `nestedState`, own skills
  or All V) → generic links (`commandLinks`, `COMMAND_LINK_DEFS`/`WARFARE_LINK_BASE_VALUES` from
  commandLink.py) → local bursts. Projection pass: single `projected` sources first (bare items), then
  `projectedFits` (items of the already-computed source fit, pass `'projected'` = targetID domain only; drones
  once per active drone and fighters at range 0, modules at `projectionRange`, all × `amount`).
  `collectIncomingReps` → `derived.incomingReps` (diminishing returns of `_getApplied*Rr`). Contract for the
  site: `../../docs/claude/fitting-fleet-contract.md`. Overload: ONLY the category-5 dogma effects (`appliesAtState`), no legacy
  handler (it doubled them: overheated MWD +50% +50%). Fixtures and the diff corpus never overheat:
  covered by the Overload cases of `test/smoke-node.mjs`.
- `modifierEngine.ts` — the dispatcher. `applySourceItem` + `applyOneModifier`
  for SDE `modifierInfo`, ~85 `applyLegacy*` hardcoded handlers, plus the
  scaling/stacking decision tables. Beacons: `SYSTEM_EFFECT_ROWS` = per-effectID port of pyfa's handlers
  (receiver, requiresSkill/group/has-attr filter, op, penaltyGroup; the Go twin tests it against the
  generated stacking registry). AB/MWD velocity: group `postMul:37` like pyfa 6730/6731 (penalised with
  the Black Hole ×2). Tables:
  - `SHIP_BONUS_SCALING_SKILL` (attr → racial/role skill; per-level hull bonuses
    scale by that skill at the ship-side reader).
  - `SHIP_ROLE_BONUS_ATTRS` (full-value FLAT role/AT/industrial/rookie bonuses —
    NOT per-level; the LRSM/ORSM skill is just a recipient selector). NB: all
    ship-source LRSM/ORSM bonuses reaching the generic path are treated FLAT;
    racial per-level ones are caught first by SHIP_BONUS_SCALING_SKILL.
  - `SEC_STATUS_SCALED_EFFECT_IDS` (AT-frigate effects pyfa scales by pilot
    security status; default pilot sec = 0 → skip, apply 0).
  - `computeStackingGroup` — stacking-penalty grouping (currently per-attribute
    `attr:<id>` + the cloak's own scanResolution group; see `stackingGroups.ts`).
  - **Owner-skill modifier targeting** (`fitContext.ts`, fixed in `dfe6427`):
    an `OwnerRequiredSkillModifier` (domain `charID`) reaches the character's
    own drones / fighters / loaded charges but must NOT self-target
    ship-domain modules. The combo damage modules that boost both turrets and
    drones require the Drones skill, so a naïve "any module requiring the
    skill" resolver made them self-match their own owner modifier and inflate
    `damageMultiplier` (symptom: phantom +50% turret DPS on Freki/Khizriel/
    etc.). Keep modules out of the owner-skill target set — mirrors pyfa's
    `Effect6556`, which only touches `fit.drones` / `fit.fighters`.
- `stackingPenalised.ts` — **GENERATED** (`npm run stacking:build`, from the
  PINNED pyfa under `.pyfa`): which `(effect, attribute, receiver)` triples pyfa
  stack-penalises, in which `penaltyGroup`, and which source kinds it exempts.
  A handler that calls a helper effects.py imports (`from eos.X import f`) is
  analysed with the helper's body appended: since pyfa 42df937 both reactive
  hardeners (4928 armor, 13096 shield) are a single `applyReactiveHardener(...)`
  call into `eos/utils/reactiveHardener.py`, and reading effects.py alone lost them.
  The penalty is a property of the CALL, not of the attribute: pyfa writes
  `stackingPenalties=True` one boost at a time, and only **403 of its 2 799**
  attribute-boosting calls penalise. This engine used to penalise every modifier
  sharing an attribute, which chained bonuses pyfa keeps independent (a Rokh
  with an MWD *and* an MJD read 6 335 m of signature radius against 6 875).
  Keyed by attribute **ID**, not name — the shipped bundle carries only
  PUBLISHED attributes, and keying on names silently missed
  `warpSpeedMultiplier` (600, unpublished) on 32 real fits. The generator
  cross-checks every key against the SDE and reports pairs where pyfa's handler
  body and the SDE effect have drifted apart (two today, one of which needs the
  `OVERRIDES` row it carries).
- `stackingGroups.ts` — `STACKING_PENALTY_GROUPS`: SDE-derived effectID → pyfa
  penaltyGroup. Superseded for the penalty decision by `stackingPenalised.ts`;
  the honoured-group set lives in `modifierEngine.ts` and honours everything
  EXCEPT `preMul`, which is measured (8 fixture assertions) rather than assumed.
- `derived/remoteReps.ts` — outgoing RR (pyfa Module/Drone/Fit.getRemoteReps): pyfa's group list, cycle
  `rawCycleTime` + `moduleReactivationDelay` (factorReload off), stepped spool `spoolupScale` (attrs
  2797/2796 — not the legacy `applyLegacyMutadaptiveSpool`, which reads 2767 and is inert), absent
  attribute = SDE default (`attrOr`). Ship Location* modifiers reach drones/fighters only for the effects
  pyfa extends to them (`locationTargets`), like `fit.modules.filtered*`.
- `derived/mining.ts` — mining yield m³/s (pyfa __calculateMining/Fit.calculatemining): yield, drain =
  yield × (1 + waste), crit on modules only; drones = the whole stack once one is active. Legacy handlers
  `applyLegacyMiningDrone` (effect 17, miningAmount × 428/100) and `applyLegacyRookieMiningDrone` (5030:
  in pyfa a boost to the drones' miningAmount, in the SDE to the character's attribute 428).
  `derived/bombing.ts` — pyfa's Bombing view (GUI code): bombs per damage type and Covert Ops 0..5,
  Red Giant beacons.
- `derived/heat.ts` — time to burnout of overheated modules (pyfa Thermodynamics, heat.py, GUI code): rack
  position from `FitModule.position`, `heatDamage` from the ship's LocationModifiers (they reach the
  modules, never the hull: Thermodynamics 3196 & co.). `reactiveHardener.ts`: manual RAH/RSH
  (`FitModule.reactiveResists`, final step of pyfa's 'disable' branch) and `reactiveHardenerResult`.
  Site contract: docs/claude/heat-rah.md.
- `derived/` — stat derivations: `offense.ts`, `ehp.ts`, `tank.ts`,
  `capacitor.ts`, `structure.ts`, `application.ts`. The capacitor sim is a
  faithful port of `eos/capSim.py` (integer cycle times → sane LCM/early-exit;
  turret drains volley `capNeed×N` while others stagger; cap-booster `clipSize=0`
  = infinite injector; `moduleReactivationDelay` in the drain cycle;
  per-module drain dedupe — a module pays its activation cap cost ONCE even when
  it carries multiple discharge-bearing effects, mirroring pyfa's per-module
  `capUse`; the lone SDE type that needs this is "Dual Afocal Light Laser I"
  (6633), the only one with two discharge effects 10+263); a local nos is a fill
  (pyfa's 6197 force), and the projected drains of `ctx.incomingCapDrains` come last.
- `capWarfare.ts` — projected cap warfare = pyfa's `Fit.addDrain` (101 Void bombs, 6184, 6187, 6197, 6216,
  6434 x squadron, 6477, 6691), collected at step 6 per source and copy; the same number goes to
  `derived.projected[].perSecond`. A runTime 'normal' single reads the signature without the MWD.
- `constants.ts` (`ATTR`, `OPERATION_BY_SDE_CODE`, `LEGACY_EFFECT_IDS`,
  `OUT_OF_SCOPE_EFFECT_IDS`), `fitContext.ts`, `itemState.ts`,
  `modifiedAttribute.ts`, `profiles.ts` (damage/target presets, All-V),
  `t3cVariant.ts`, `fitChecks.ts`, `eft/` (EFT parse/format), `effects/`.
