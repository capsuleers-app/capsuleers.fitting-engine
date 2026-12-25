# Parità con Pyfa — suite, known-diffs, pin

Leggi se tocchi `test/`, `test/diff/known-diffs.mjs`, l'oracle pyfa, `PYFA_REF`, `src/stackingPenalised.ts` o i workflow di parità. Dettagli harness: `test/diff/README.md`.

## Validation — two suites, one invariant

1. **`npm run test:pyfa`** (`test/parity/run-pyfa-parity.ts`) — 662 assertions
   across 23 hand-curated fits vs Pyfa screenshots, All-V, zero tolerance
   overrides. **This is correctness ground truth and the release gate.**
2. **`npm run diff`** (`test/diff/`) — diffs every stat against a headless
   **pyfa-org/Pyfa** oracle (`oracle/pyfa_oracle.py` via `.pyfa/`, built by
   `npm run diff:setup`) over THREE corpora, selected with `--source`
   (`generated` by default, or `workbench`, `implants`, `all`):

   | source | what it is | size |
   |---|---|---|
   | `generated` | 4 synthetic fits for every published ship (`fit-generator.mjs`) | 1 720 fits |
   | `workbench` | 2-3 REAL fits per hull, published by capsuleers on EVE Workbench | 913 fits / 328 hulls |
   | `implants` | every implant SET + every ship-affecting booster, drawbacks off AND on | 1 905 fits |

   The generated corpus is built by OUR OWN slot/charge predicates, so on its
   own it only exercises what we already believe fits. The other two exist
   because that blind spot was expensive: the real-fit corpus found **six**
   engine bugs on its first run (T3D modes, Polarized weapons, freighter role
   bonuses, an EFT importer dropping implants, …) and the implant corpus found
   three more that no module-only fit can reach.

   Corpus notes are printed and never swallowed — an unparseable fit or an item
   the pinned pyfa doesn't know is reported, because a shrinking corpus that
   still says "no differences" is the one failure this harness must not produce.

   Exits 0 iff there are no **unexpected** diffs. `test/diff/known-diffs.mjs`
   holds the accepted set (keyed by `(ship, fitType, statKey)`, each with its
   ROOT CAUSE); `--strict` treats every diff as a failure (use to re-audit).
   That list was 19 entries and is now **one** — the other 18 were bugs, not
   quirks. Don't grow it to turn a red run green.

   **The Workbench corpus is a gitignored cache** (`.workbench/`), harvested by
   `npm run corpus:fetch`: those are other capsuleers' published fits, read the
   way the site reads them and not redistributed. Their API rate-limits on
   BURST, so the fetch runs at concurrency 2 and resumes from what it already
   has; don't raise it.

### What "parity" currently measures

| suite | corpus | result |
|---|---|---|
| `test:pyfa` | 23 hand-curated fits vs pyfa screenshots | **662 / 0** |
| `diff --source=generated` | 1 720 synthetic fits, every published hull | **1 719 / 1 720** (1 skipped as SDE drift) |
| `diff --source=workbench` | 913 real published fits, 328 hulls | **913 / 913** |
| `diff --source=implants` | 1 905 implant-set / booster fits | **1 905 / 1 905** |

Table measured at SDE 3820848 / pyfa `42df937` (see below for the skipped fit).

Measured at SDE 3693310 / pyfa `b79cd90`: `known-diffs.mjs` is EMPTY. The last
entry (a Griffin Navy Issue held cap-stable at ~1.1 % by an amortised cap
booster, where our analytic equilibrium and pyfa's time-stepped minimum part by
0.04 pp) left with the corpus change, not with a fix: the boundary artefact can
come back on any fit that lands on the vertical part of the recharge curve.

At SDE 3720952 (2026-11-19, pin `b79cd90` = pyfa master that day) `--source=all`
read 4497/4503 with 4 unexpected diffs, identically in the Go twin. One root cause, SDE vs
pin, not the engine: CCP renamed type 97955 to "Compact Imperial Navy Stasis
Webifier" and cut its CPU from 25 to 16, and added a new 98845 "Imperial Navy
Stasis Webifier" (CPU 25). The pinned pyfa still has 97955 at 25 CPU and no
98845, hence 4 `fitting.cpuUsed` at exactly −9 (Vexor Navy Issue, Lachesis,
Osprey, Scythe Fleet Issue `mixed`, each fitting one 97955) and 2 fits skipped as
drift (98845). There is no newer pyfa to pin yet; it clears when pyfa updates its
staticdata. Not a `known-diffs` entry. Since then the harness also declares
**attribute drift** (below): the run reads 4497/4503 with 0 unexpected diffs and
6 fits skipped as SDE drift (97955: cpu, maxRange, speedFactor; 98845 absent).

At SDE 3820848 (2026-12-11) with pin `42df937` (= pyfa master, staticdata client
3798390, which carries 97955 at 16 CPU and 98845) `--source=all` reads 4537/4538,
0 unexpected, `known-diffs` still empty, the same in the Go twin. The one fit
skipped is real staticdata lag again: CCP added `rigSetTrueSanshaModule` (6373)
to 98828 True Sansha Large Shield Extender after pyfa's snapshot (Bustard `mixed`).
It clears when pyfa next refreshes its staticdata; not a `known-diffs` entry.
With the previous bundle (3787317) the same pin skipped 11 fits instead
(Perseverance rebalanced in 3798390). The pin also brought the Reactive Shield
Hardener (effect 13096, True Sansha 98817): pyfa runs it and the armor RAH (4928)
through one helper, `eos/utils/reactiveHardener.py`, ported as `applyLegacyRAH`
over both layers, including pyfa's `round(avg, 3)` of the averaged profile
(without it a looping profile, e.g. RSH + EM + Multispectrum hardeners, read
~0.02 pp of shield resist off the oracle). No generated fit carries 98817, so it
was checked ad hoc: 42 fits (6 hulls × 7 combinations with DCU, hardeners, two
RSH, offline, RAH) equal pyfa at 1e-4 in both repos.

**Attribute drift** (same rule in the Go twin, `tools/diff/drift.go`;
here `test/diff/attr-drift.mjs`, oracle op `attrs`): for every type of a compared
fit that the pinned pyfa knows, every attribute of OUR bundle's type (what the
engine reads) plus mass/volume/capacity (pyfa attributes 4/161/38) is compared
with pyfa's eve.db; drift if pyfa lacks it or `|ours - pyfa| > 1e-6 * max(1,
|pyfa|)`. Not compared: attributes only pyfa has (e.g. cloneGradeRestriction) and
1367 maxSubSystems, which pyfa's `db_update.py` forces from 5 to 4 on purpose.
Over the whole bundle that flags 9 of 10 970 types (97955, four 'Vigilant' Vital
modules, and the four T3Cs only through the excluded 1367). A fit using a drifted
type is skipped and listed under `=== ORACLE SDE DRIFT` with type, attribute, our
value and pyfa's, exactly like an absent type (and, like it, fails the run).

The same run found one real engine diff, fixed in both repos: pyfa skips the cap
stagger for every module with the `turretFitted` effect (42), mining lasers
included (`Module.__calculateHardpoint`), while the engine only did it for turret
weapons (Deacon with two Citizen Miners: 42.30 % vs pyfa's 41.88 %).

> **HARD INVARIANT: never regress `test:pyfa` 662/0 to make `npm run diff` pass,
> and never silently widen the known-diffs list.** The accepted diffs persist
> only because their proper fixes regress the fixture suite. When changing engine
> logic, run BOTH suites; if a fix legitimately resolves an accepted diff, delete
> its `known-diffs.mjs` entry in the same commit. New/real divergences MUST fail
> the harness.

### Parity-ext suite (`test/parity-ext/`, identical in the Go twin)

A third check, for what the random corpora never reach (overheat, system effects; next fleet boosts,
fit projection, remote reps, mining: SITE-230 plan in `../../docs/claude/pyfa-parity-plan.md`).

- `scenarios.json`: hand-written scenarios = oracle fit-spec + id/slotType/position for the engine;
  optional keys `systemEffectTypeID`, `factorReload`, `commandLinks`, `commandFits`, `projectedFits`, `projected`;
  `pending` = an input the engine does not take yet (skipped by the comparisons, still computed by the oracle).
- `fixtures-ext.json`: pyfa values at the pin, GENERATED by `npm run diff -- --write-ext` (the bytes are
  written by the oracle, so they are identical to the Go twin's by construction; it refuses when a type
  drifts). Never by hand.
- `npm run test:pyfa` runs it after the 662 suite and prints its own gate line
  `Summary ext: N passed, 0 failed.` (6624 today: 74 scenarios, 0 pending); the Go twin runs it as
  `TestParityExt`. Every schema key is one assertion, harness tolerance (1 % / 0.01).
- `npm run diff -- --source=scenarios`: the same scenarios against pyfa live; NOT in `--source=all` yet.
- Graphs (`docs/claude/graphs.md`): `graph-scenarios.json` (fit + `requests` = GraphRequest) and
  `fixtures-graphs.json` (series of pyfa's own getters, oracle op `graph-fixtures`, `npm run diff --
  --write-graphs`, same bytes as the Go twin). `test/parity-ext/graphs.mjs`, run by `npm run test:pyfa`,
  compares the "total" curve point by point (same point count, abs 1e-6 + rel 1e-9):
  `Summary ext-graphs: N passed, 0 failed, M pending-data.` (gate; Go: `TestParityGraphs`). pending-data =
  the result has `dataGaps` (bundle without type `radius`): allowed ONLY while the dataset lacks the field.
- A diverging scenario does not go in (neither `pending` nor known-diffs): fix the engine in both repos,
  then add it. The three system effects that diverged in PR-0 (C6 Black Hole, Magnetar, Red Giant) are back
  in since fix/system-effects-parity. Throwaway sweep of that fix (36 WH beacons × 17 fits + 37 others × 8
  fits, 925 cases): 727 equal to pyfa; the rest does not depend on the beacon (already off without one:
  Manticore bomb DPS, Thanatos fighters, Vexor neut/nos/smartbomb cap) plus the Punisher cap under a C4
  Pulsar (cycle times rounded here, int()-truncated in pyfa) and 29193/30391, which pyfa cannot project.
  Bomb and fighters fixed in fix/fighter-bomb-dps (`dps-*` scenarios): weapon cycle + `moduleReactivationDelay`,
  per-ability fighter duration, squadron clamped to `fighterSquadronMaxSize`, abilities switched on like pyfa.
- Pilot skills (`skl-*` scenarios): key `skills` `{"default": 0..5, "levels": {"<typeID>": n}}`, to oracle and
  engine, absent = All V. The other corpora are All V only and never saw skill filters gated on the level: the
  skill of a Location/OwnerRequiredSkillModifier SELECTS the targets, it need not be trained (bug report 110,
  siege). After the fix the `generated` corpus at skill 0 and III equals pyfa (before, at 0, 408 of 1720 differed;
  measured on the Go twin).
- Schema: `offense.droneDps` = drones + fighters (like pyfa's `getDroneDps`); per item, summed per type,
  `offense.droneDpsByType.<typeID>`, `offense.fighterAbilityDps.<typeID>.<effectID>` and
  `offense.fighterAbilityEnabled.<typeID>.<effectID>` (= `drones[id].dps`, `fighters[id].abilities`).
- Outgoing RR (PR-1, `rr-*` scenarios): `remoteReps.{shield,armor,hull,capacitor,armorPreSpool,armorFullSpool}`
  (Fit.getRemoteReps at the scenario's spool — optional `spoolPercent` key, sent to the oracle and to the
  engine, default 1 — and at 0/1) and per type `remoteReps.moduleByType.<typeID>.<layer>` / `droneByType`
  (= `modules[id].remoteReps`, `drones[id].remoteReps`). The oracle emits them for every fit, so
  `--source=all` compares them too (workbench carries logi and repair drones). Found there: the ship's
  Location* modifiers reached the drones that require the same skill (hull RR bonus on logistics drones);
  pyfa applies them to `fit.modules` only, except 7 effects (`locationTargets` in `fitContext.ts`).
- Mining and bombing (PR-2, `mine-*` scenarios, bombing on every fit): `mining.{minerYield,minerDrain,
  droneYield,droneDrain,totalYield,totalDrain}`, per type `mining.moduleYieldByType/moduleDrainByType.<typeID>`;
  `bombing.<em|thermal|kinetic|explosive>.<0..5>` (GUI formula copied into the oracle, string keys because
  arrays are not flattened; division by zero = null). The oracle now puts beacons ONLINE like the GUI
  (toModule takes the ACTIVE fallback only when `isValidState`): no existing fixture changes.
- Fleet (PR-3a/3b/4, `cmd-*` and `prj-*` scenarios): scenario keys `commandLinks`, `commandFits`,
  `projectedFits` sent to oracle and engine; `incomingReps.{shield,armor,hull,armorPreSpool,armorFullSpool}`
  (Fit._getApplied*Rr, emitted for every fit, 0 without projections). Found live: projected ewar stacks in the
  `default:<attr>` group like pyfa's handlers; drone effects 6687-6690/6692-6694 ported (were out of scope).
- Projected cap warfare (PR-4b, `prj-*` scenarios with neut/nos/transmitter, `cap-vexor-local-neut-nos`): new
  scenario key `projected` (single projected modules `{typeID, state, chargeTypeID?, projectionRange?}`, added
  the way pyfa's GUI adds them) to oracle and engine. Neuts/nos/cap transmitters/Void bombs/EV drones (6691)/
  Cenobite fighters enter the target's cap simulation like `Fit.addDrain` (resistance, signature reduction,
  range). Found live: a runTime 'normal' single reads the signature BEFORE the MWD (6730 is 'late'), a
  projected fit after it; a LOCAL nos fills the fit's own cap (pyfa forces capacitorNeed = -powerTransferAmount).
  Projected scram (single or fit): the MWD stays on in the values like pyfa (`prj-scram-mwd-stiletto`,
  `prj-fit-scram-mwd-stiletto`); the SDE EffectStoppers never touch 6730.
- Heat and manual RAH (PR-5, `heat-*`, `rah-manual-*` scenarios, heat on the `ovl-*` too):
  `heat.<HI|MED|LO>.<position>.cycles|seconds` (cycles compared EXACTLY: heat.py floors, 1 % would hide
  119 vs 118), `heat.firstBurnoutSeconds`, `reactiveHardener.byType.<typeID>.<type>` (%, summed per type, also
  in `--source=all`). The oracle gets `position` from scenario modules (`Module.buildEmpty` fillers in empty
  slots, `appendIgnoreEmpty`) and a per-module `rahPattern` (pyfa's override); `reactiveResists` goes to the
  engine only. Found: ship LocationModifiers (heatDamage: Thermodynamics, T3) landed on the hull.
- The oracle spike stays runnable: `echo '{"op":"selftest"}' | (cd .pyfa && PYTHONPATH=.:_oracle_stubs
  .venv/bin/python ../oracle/pyfa_oracle.py)` (multi-fit command/projected/links, batch isolation,
  heat.py `Thermodynamics` and the graph getters imported headless).
- `$PYFA_DIR` points `npm run diff` at another oracle checkout (e.g. from a git worktree).

### RULE — bumping the pyfa pin (always do this together)

The diff oracle is pinned: `PYFA_REF` in `.github/workflows/diff-parity.yml`,
`known-diffs.mjs` and the GENERATED `generated/stacking-penalised.json` +
`src/stackingPenalised.ts` are calibrated against ONE pyfa commit (the Go twin
capsuleers.fitting-engine-go follows this pin and generates the same JSON). **Whenever you bump
pyfa deliberately, recalibrate both in the same change** — never move the pin
without re-running the registry, and never edit the registry by hand for a pin
change:

```bash
rm -rf .pyfa
PYFA_REF=<new-pyfa-commit> npm run diff:setup    # rebuild oracle at the new pin
npm run stacking:build                            # regen the stacking registry FROM that pyfa
npm run diff:recalibrate                          # regen known-diffs.mjs + bump PYFA_REF
# → classify every entry it marks "PENDING REVIEW":
#     real bug  → FIX the engine, re-run (don't accept it);
#     pyfa quirk → replace the reason with the real root cause.
npm run test:pyfa     # must stay 662/0
npm run diff          # must exit 0
npm run diff -- --write-ext   # fixtures-ext.json at the new pin (same bytes as the Go twin), then test:pyfa again
npm run diff -- --write-graphs  # fixtures-graphs.json at the new pin (same bytes as the Go twin), then test:pyfa again
```

`npm run diff:recalibrate` ([scripts/recalibrate-pyfa-pin.mjs](../../scripts/recalibrate-pyfa-pin.mjs))
does the mechanical half: reads the current `.pyfa` HEAD as the new pin, runs the
diff in `--strict` mode, carries forward reasons for kept entries, drops resolved
ones, marks genuinely-new diffs `PENDING REVIEW`, rewrites `known-diffs.mjs`, and
bumps `PYFA_REF`. It exits 1 while any entry is `PENDING REVIEW`. The human still
classifies the new diffs — auto-accepting them all would mask real regressions.

**The pin also advances on its own** — [`pyfa-pin-bump.yml`](../../.github/workflows/pyfa-pin-bump.yml),
Sundays 12:00 UTC, ahead of Monday's `pyfa-drift` (06:00) + `diff-parity` (07:00).
It moves the pin to pyfa master, recalibrates, and **auto-commits only when the
recalibration has nothing to classify**; the moment a genuinely-new stat diff
appears it opens a PR labelled `diff-parity` instead and fails the run, because a
robot must never write a `known-diffs.mjs` reason. It regenerates
`generated/stacking-penalised.json` + `src/stackingPenalised.ts` from the new pin before recalibrating and commits it
with the pin (until 2026-11 it moved only `PYFA_REF` + `known-diffs.mjs`). The
2026-10-25 run died at the push (master ruleset "solo via PR"), fixed by the
App-token push of `af90280`; the pin was then bumped by hand to `b79cd90`.

**The oracle's SQLAlchemy version is read from the pin's `pyproject.toml`**
(`scripts/setup-pyfa-oracle.sh`), never hardcoded. pyfa moved to SQLAlchemy 2.x
in September 2026; the script still forced 1.4.50, so `db_update.py` died on
`attribute_keyed_dict`, the 2026-09-27 bump went red, and the pin froze at
`8b04f3b` for three weeks. Meanwhile CCP shipped the hybrid-drone rework and
other balance changes: issues #37-#48 reported ~500 "engine" diffs (drone DPS
+15 %, Black Ops mass −25 %, …) that were ALL oracle staleness — against pyfa
`3b9ce39` the same corpora read 4505/4506 with zero unexpected diffs. A red
`pyfa-pin-bump` is therefore not a harmless skip: it is the start of a false
alarm cascade. Read its log before the Monday issues.

Why it exists: `data/` refreshed itself daily and the pin did not, so the oracle
fell behind CCP. Issue #34 was that asymmetry — a new module (`Breach Control`)
plus an Aralez rework produced 46 phantom "engine" diffs, and the oracle had been
dropping the unknown types *silently*, so `oracle-fail 0` read as reassurance
while two fits ran a module short. The oracle now declares what it cannot supply
and the runner skips those fits as `oracle-skipped` (see
[test/diff/README.md](../../test/diff/README.md)).
