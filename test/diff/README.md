# Differential Pyfa-parity harness

## Corpora (`--source`)

Three, and the default is only one of them:

| `--source` | corpus | size | built by |
|---|---|---|---|
| `generated` (default) | 4 synthetic fits per published ship | 1 720 | `fit-generator.mjs` |
| `workbench` | 2-3 REAL fits per hull from EVE Workbench | 913 / 328 hulls | `fit-sources.mjs` + `npm run corpus:fetch` |
| `implants` | every implant SET + ship-affecting booster, drawbacks off AND on | 1 870 | `fit-sources.mjs` |
| `scenarios` | hand-written parity-ext scenarios (`test/parity-ext/scenarios.json`: overheat, system effects, …); `pending` ones skipped | 30 (+3 pending) | `test/parity-ext/scenarios.mjs` |
| `all` | `generated` + `workbench` + `implants` (not `scenarios` yet) | | |

The generated corpus is assembled by OUR OWN slot/charge predicates, so on its
own it can only exercise what the engine already believes is fittable. The other
two exist because that blind spot was expensive — real published fits surfaced
six engine bugs on their first run, and the implant corpus three more that no
module-only fit can reach.

Coverage is DECLARED, never silent: unparseable fits, an absent corpus and items
the pinned pyfa doesn't know are printed as notes. A corpus that quietly shrinks
while still reporting "no differences" is the one failure this harness exists to
prevent — which is also why the oracle answers a `{"op":"known"}` preflight, so a
corpus can drop what pyfa cannot supply instead of producing incomparable fits.



Automatically finds where `eve-fit-engine` disagrees with **pyfa-org/Pyfa**. For
every ship it generates 4 fits, computes the stats with both engines, and prints
every difference. No screenshots. Designed to drive a `/goal` verify-and-fix loop.

## One-time setup

```bash
npm run diff:setup        # clones pyfa-org/Pyfa into .pyfa, venv, builds eve.db
```

This builds a headless Pyfa oracle (`oracle/pyfa_oracle.py`) under `.pyfa/`
(gitignored, ~100 MB). `eos` runs wx-free; only sqlalchemy/logbook are needed.
Re-run with `npm run diff:setup -- --rebuild` to rebuild `eve.db` after a pyfa update.

## Run

```bash
npm run diff                          # all published ships × 4 fits
npm run diff -- --ships=587,29990     # specific ships (typeIDs)
npm run diff -- --group=Loki          # ship group name contains "Loki"
npm run diff -- --limit=20            # first N ships (fast iteration)
npm run diff -- --only=bonused        # one fit type only
npm run diff -- --stats=offense,defense   # only some stat groups
npm run diff -- --tol=0.02 --json     # custom tolerance / machine output
```

Exit code is **1** when any difference exceeds tolerance (default 1% relative +
0.01 absolute), **0** when everything matches — so a loop can detect "done".

### Known / accepted differences

A small set of residual diffs are **documented pyfa float / modelling / per-ship
quirks** that an independent engine cannot match without regressing the
662-fixture Pyfa-parity suite (`npm run test:pyfa`) or replicating a
pyfa-specific anomaly. They live in [`known-diffs.mjs`](known-diffs.mjs), each
annotated with its ROOT CAUSE, and are reported as **ACCEPTED** (they do not
fail the run). Anything NOT on that list is an **UNEXPECTED** diff and fails the
run — so the harness still catches every new/real divergence, including a
regression that changes one of the accepted values.

- `npm run diff` → exit 0 iff there are no *unexpected* diffs (accepted ones are
  printed for transparency).
- `npm run diff -- --strict` → treat **every** diff as a failure (ignore the
  known-diffs list); use this to re-audit the accepted set.

The hard invariant: the engine NEVER trades away `test:pyfa` 662/0 to satisfy
this harness. The accepted diffs persist precisely because the only "fixes" for
them regress that suite (see `known-diffs.mjs` for the per-entry rationale).

### Oracle SDE drift (a stale pin, NOT an engine diff)

Our `data/` bundle is refreshed automatically; the pyfa pin is not. So after a
CCP release our bundle can carry a type the pinned oracle has never heard of.
`eos.db.getItem` raises on it, and the oracle used to **silently drop the item** —
pyfa then computed a *different fit*, and every resulting stat delta was an
artefact. That is not hypothetical: one new Damage Control module (`Breach
Control`, 95414) manufactured **36 phantom diffs** across 19 stats, and an Aralez
rework added 10 more, while `oracle-fail 0` in the summary read as reassurance.

The oracle now reports each unsupplied typeID, and the runner:

- **skips** the affected fits (they are not comparable) and counts them as
  `oracle-skipped` in the summary,
- prints an `=== ORACLE SDE DRIFT ===` section naming each typeID, its name and
  the fits it hit,
- does the same for types pyfa knows but describes with different BASE
  attributes (`attr-drift.mjs`, oracle op `attrs`; same rule as the Go twin):
  each of our bundle's attributes plus mass/volume/capacity, drift if pyfa lacks
  it or differs by more than 1e-6 relative; 1367 maxSubSystems excluded (pyfa
  forces it to 4 on purpose). Each row lists attribute, our value and pyfa's,
- **exits non-zero** — a stale pin silently shrinks coverage, so it must be
  visible; CI titles that issue *"pinned pyfa staticdata is stale"* rather than
  *"unexpected differences"*.

The fix is a pin bump, never a `known-diffs.mjs` entry:

```bash
cd .pyfa && git fetch origin master && git checkout <new-sha> && cd ..
npm run diff:setup -- --rebuild     # rebuild eve.db at the new pin
npm run diff:recalibrate            # moves PYFA_REF + the registry together
npm run diff                        # must exit 0
```

## The 4 fits per ship

- **bonused** — weapons of the ship's primary hardpoint system (T2) + matching mods
- **non-bonused** — a different weapon system / off-bonus modules
- **t2** — every slot filled with T2 modules
- **mixed** — weapons + a spread of T1/T2/faction/deadspace/officer mods

Slot/hardpoint/drone capacities are read from our own engine (so T3Cs with their
4 subsystems work too). Generation is seeded by shipTypeID → reproducible diffs.

## Using with /goal

```
/goal make `npm run diff` pass — fix eve-fit-engine so its stats match pyfa
```

Workflow each iteration:
1. `npm run diff -- --limit=N` (or `--ships=` / `--group=`) to scope.
2. Read the grouped report; a stat that diverges on MANY ships is usually one
   engine bug (a missing/mis-scaled modifier). A one-off is often the fit itself.
3. Fix the handler in `src/`, `npm run build`, re-run the diff + `npm run test:pyfa`
   (must stay green), repeat.

## Components

- `scripts/setup-pyfa-oracle.sh` — builds the `.pyfa` oracle (clone + venv + eve.db).
- `oracle/pyfa_oracle.py` — batch driver: JSON fit-specs (stdin) → normalized stats (stdout).
- `test/diff/stat-schema.mjs` — common stat schema + units + `diffStats` (tolerance).
- `test/diff/fit-generator.mjs` — deterministic 4-fits-per-ship generator.
- `test/diff/run-diff.mjs` — orchestrator + report + exit code.

## Caveats (v1 fit generator)

The generator is best-effort: it can over-stack modules or pick odd combos, so a
*small fraction* of diffs reflect the generated fit rather than an engine bug.
Signal heuristic: **systematic** diffs (same stat, many ships, similar %) are real
engine bugs; isolated extreme values (e.g. a single sentinel) are usually the fit.
Refine `fit-generator.mjs` (module states, drone active counts, weapon sizing) to
reduce noise as needed.

## Oracle spec extensions (parity-ext)

The oracle spec accepts optional `systemEffectTypeID`, `factorReload`, `commandLinks`, `commandFits`,
`projectedFits` and the `OVERLOAD` state (= pyfa `OVERHEATED`); absent, its output is byte-identical to
before (checked on the full `--source=all` corpus). `npm run diff -- --write-ext` regenerates
`test/parity-ext/fixtures-ext.json`. See `docs/claude/parity.md`, "Parity-ext suite".
