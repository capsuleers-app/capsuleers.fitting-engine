#!/usr/bin/env python3
"""
Headless pyfa-org/Pyfa stat oracle for the differential parity harness.

Reads a JSON array of fit-specs from stdin, computes each with pyfa's `eos`
engine (All-V character), and writes a JSON array of normalized stat blocks to
stdout — one schema shared with the JS side (test/diff/stat-schema.mjs).

Run via the oracle venv with the wx stub on PYTHONPATH (see scripts/
setup-pyfa-oracle.sh and test/diff/run-diff.mjs, which spawns this with the
right cwd/env). All eve.db loading happens once; the input is batched.

Fit-spec shape:
  { "id": "...", "shipTypeID": 587,
    "modules":   [ {"typeID":..,"state":"ACTIVE","chargeTypeID":..?} ],
    "drones":    [ {"typeID":..,"count":N,"active":N} ],
    "fighters":  [ {"typeID":..,"count":N,"active":true} ],
    "implants":  [ {"typeID":..} ],
    "boosters":  [ {"typeID":..,"sideEffects":[effectID,..]} ],
    "subsystems":[ {"typeID":..} ],
    "modeTypeID": ..? }

Optional extensions (parity-ext, see docs/claude/parity.md; every one of them is
ignored when absent, so the output of a spec that does not carry them is
byte-for-byte what it was before they existed):
    "systemEffectTypeID": ..        effect beacon, added as a projected module
                                    the way pyfa's GUI adds one
    "factorReload": false           Fit.factorReload (pyfa's default is False)
    "spoolPercent": 0.5             spool of the remote repairers (default 1)
    "skills": {"default": 5, "levels": {"<skillTypeID>": 0}}
                                    the pilot's skills (default: All V); nested
                                    fits read their own key, so they stay All V
    "commandLinks":  [ {"linkType": "shield_all", "strength": 5,
                        "mindlink": false, "active": true} ]
    "commandFits":   [ {"fit": <fit-spec>, "active": true} ]
    "projectedFits": [ {"fit": <fit-spec>, "amount": 1,
                        "projectionRange": null, "active": true} ]
    "projected":     [ {"typeID": .., "state": "ACTIVE", "chargeTypeID": ..?,
                        "projectionRange": null} ]
                                    single projected modules (pyfa's "Projected"
                                    list), added as the GUI adds them
  Module states: "OVERLOAD" (the engine's name) is "OVERHEATED" here.
  Nested fit-specs are built like a top-level one, but their own
  commandFits/projectedFits are NOT followed (pyfa skips command fits while it
  calculates a booster in CalcType.COMMAND; nested projection is out of scope).

Implants live on the FIT, never on the character: `Fit.appliedImplants` returns
`character.implants` when `implantLocation == CHARACTER`, and the All-V character
carries none — so a fit's implants would silently vanish. It is set explicitly
rather than relied upon (a fresh in-memory Fit leaves the column unset).

Booster SIDE EFFECTS default to inactive in pyfa (`BoosterSideEffect.active =
False`) and our engine models the same opt-in list, so the spec carries the
effectIDs to switch on and both sides start from "none".
"""
import sys
sys._called_from_test = True  # eos -> in-memory saveddata + auto-created schema

import json

from sqlalchemy import text

import eos.db
from eos.saveddata.fit import Fit
from eos.saveddata.ship import Ship
from eos.saveddata.module import Module
from eos.saveddata.drone import Drone
from eos.saveddata.fighter import Fighter
from eos.saveddata.implant import Implant
from eos.saveddata.booster import Booster
from eos.saveddata.character import Character
from eos.const import FittingModuleState, ImplantLocation
try:
    from eos.saveddata.damagePattern import DamagePattern
except Exception:
    DamagePattern = None

# Force FULL spool-up for Triglavian entropic disintegrators so pyfa matches
# our engine's default (disintegratorSpoolPercent = 1 = fully spooled). pyfa's
# default is unspooled (0 stacks) → ~3.1x lower disintegrator DPS otherwise.
try:
    from eos.utils.spoolSupport import SpoolOptions
    from eos.const import SpoolType
    _SPOOL = SpoolOptions(SpoolType.SPOOL_SCALE, 1.0, True)
except Exception:
    _SPOOL = None

_STATE = {"OFFLINE": -1, "ONLINE": 0, "ACTIVE": 1, "OVERHEATED": 2, "OVERLOAD": 2}
_CHAR = None
_UNIFORM = DamagePattern(25, 25, 25, 25) if DamagePattern else None


def _item(tid):
    return eos.db.getItem(int(tid))


def _known(tid):
    """True if the PINNED pyfa staticdata knows this typeID.

    A type present in OUR SDE bundle but absent here is pin drift, not an engine
    difference — and silently dropping it (the old behaviour) made the two sides
    compute DIFFERENT fits, manufacturing phantom stat diffs. Callers record the
    miss so run-diff can report it as drift and skip the incomparable fit.
    """
    try:
        return _item(tid) is not None
    except Exception:
        return False


def _character(skills):
    """A pilot with `default` in every skill except `levels`. Level 0 = not
    learned (None), what an ESI import leaves for a skill the pilot lacks."""
    default = skills.get("default", 5)
    char = Character("scenario pilot", default or None)
    for tid, level in (skills.get("levels") or {}).items():
        char.getSkill(int(tid)).setLevel(int(level) or None, ignoreRestrict=True)
    return char


def build_fit(spec):
    """Build the pyfa fit. Returns (fit, dropped) where `dropped` lists every
    typeID the pinned staticdata could not supply."""
    dropped = []

    def _miss(tid, kind):
        dropped.append({"typeID": int(tid), "kind": kind})

    fit = Fit()
    fit.ship = Ship(_item(spec["shipTypeID"]))
    fit.character = _character(spec["skills"]) if spec.get("skills") else _CHAR
    # Implants must be read off the FIT. `appliedImplants` returns
    # character.implants when implantLocation == CHARACTER, and the All-V
    # character has none — the fit's implants would silently do nothing.
    fit.implantLocation = ImplantLocation.FIT
    if _UNIFORM is not None:
        fit.damagePattern = _UNIFORM

    # Subsystems first so the hull's slot layout is correct before modules.
    for s in spec.get("subsystems", []):
        if not _known(s["typeID"]):
            _miss(s["typeID"], "subsystem")
            continue
        try:
            sm = Module(_item(s["typeID"]))
            fit.modules.append(sm)
            sm.owner = fit
        except Exception:
            pass

    if spec.get("modeTypeID"):
        if not _known(spec["modeTypeID"]):
            _miss(spec["modeTypeID"], "mode")
        else:
            try:
                fit.mode = fit.ship.checkModeItem(_item(spec["modeTypeID"]))
            except Exception:
                pass

    # Rack positions (parity-ext, heat): only when the spec sends `position`. The
    # GUI's fits are fill()ed, so an empty slot is a dummy that still counts as a
    # rack position in heat.py's getSlotPos; the gaps get Module.buildEmpty
    # fillers, and appendIgnoreEmpty keeps HandledModuleList.append from moving a
    # module into a filler. Without positions the list is exactly as before.
    positioned = any("position" in mod for mod in spec.get("modules", []))
    next_pos = {}
    for mod in spec.get("modules", []):
        if not _known(mod["typeID"]):
            _miss(mod["typeID"], "module")
            continue
        try:
            m = Module(_item(mod["typeID"]))
        except Exception:
            continue
        if positioned:
            pos = int(mod["position"])
            nxt = next_pos.get(m.slot, 0)
            if pos < nxt:
                raise ValueError("module positions must ascend within a rack (%s)" % mod)
            for _ in range(pos - nxt):
                filler = Module.buildEmpty(m.slot)
                fit.modules.appendIgnoreEmpty(filler)
                filler.owner = fit
            next_pos[m.slot] = pos + 1
            fit.modules.appendIgnoreEmpty(m)
        else:
            fit.modules.append(m)
        # Reactive hardener pattern override (pyfa Module.reactiveHardenerPatternOverride,
        # GUI menu "Reactive Hardener Damage Pattern"): "disable" (Do Not Adapt) or
        # [em, thermal, kinetic, explosive] for a damage pattern of its own.
        if "rahPattern" in mod:
            p = mod["rahPattern"]
            m.reactiveHardenerPatternOverride = p if p == "disable" else DamagePattern(*[float(x) for x in p])
        try:
            m.owner = fit  # wire backref the calc reads (no DB session needed)
        except Exception:
            pass
        try:
            st = _STATE.get(mod.get("state", "ACTIVE"), 1)
            # clamp to what the module supports, then set
            if hasattr(m, "getMaxState"):
                st = min(st, int(m.getMaxState()))
            m.state = FittingModuleState(st)
        except Exception:
            pass
        if mod.get("chargeTypeID"):
            if not _known(mod["chargeTypeID"]):
                _miss(mod["chargeTypeID"], "charge")
            else:
                try:
                    m.charge = _item(mod["chargeTypeID"])
                except Exception:
                    pass

    for d in spec.get("drones", []):
        if not _known(d["typeID"]):
            _miss(d["typeID"], "drone")
            continue
        try:
            dr = Drone(_item(d["typeID"]))
            dr.amount = int(d.get("count", 0))
            dr.amountActive = int(d.get("active", d.get("count", 0)))
            fit.drones.append(dr)
            dr.owner = fit
        except Exception:
            pass

    for f in spec.get("fighters", []):
        if not _known(f["typeID"]):
            _miss(f["typeID"], "fighter")
            continue
        try:
            fg = Fighter(_item(f["typeID"]))
            # `_amount = -1` means "max squadron size", which is what a fitted
            # squadron is; only override when the spec asks for fewer.
            if f.get("count"):
                fg.amount = int(f["count"])
            fg.active = bool(f.get("active", True))
            fit.fighters.append(fg)
            fg.owner = fit
        except Exception:
            pass

    # HandledImplantList.append REMOVES an implant whose slot is already taken
    # (one implant per slot, like the game). Feeding it a slot-colliding set
    # would leave the two engines fitting different implants, so the generator
    # emits one per slot and this only mirrors pyfa's own rule.
    for im in spec.get("implants", []):
        if not _known(im["typeID"]):
            _miss(im["typeID"], "implant")
            continue
        try:
            it = Implant(_item(im["typeID"]))
            fit.implants.append(it)
        except Exception:
            pass

    for b in spec.get("boosters", []):
        if not _known(b["typeID"]):
            _miss(b["typeID"], "booster")
            continue
        try:
            bo = Booster(_item(b["typeID"]))
            fit.boosters.append(bo)
        except Exception:
            continue
        # Side effects are opt-in on BOTH sides (pyfa defaults them off). Set
        # them explicitly rather than trusting the default, so a spec that asks
        # for one gets it and a spec that doesn't provably gets none.
        wanted = set(int(e) for e in (b.get("sideEffects") or []))
        try:
            for se in bo.sideEffects:
                se.active = se.effectID in wanted
        except Exception:
            pass

    # ---- parity-ext extensions: all optional, nothing below runs without them.
    if spec.get("systemEffectTypeID"):
        tid = spec["systemEffectTypeID"]
        if not _known(tid):
            _miss(tid, "systemEffect")
        else:
            # gui/fitCommands/calc/module/projectedAdd.py: Module(item) with
            # fallback state ACTIVE, clamped by canHaveState(projectedOnto=fit),
            # appended to fit.projectedModules. toModule takes the fallback only
            # when isValidState: system-slot beacons stay ONLINE (as in the GUI).
            beacon = Module(_item(tid))
            if beacon.isValidState(FittingModuleState.ACTIVE):
                beacon.state = FittingModuleState.ACTIVE
            can = beacon.canHaveState(beacon.state, projectedOnto=fit)
            if can is not True:
                beacon.state = can
            fit.projectedModules.append(beacon)
            if beacon not in fit.projectedModules:
                raise ValueError("system effect %s not projectable" % tid)

    for pm in spec.get("projected") or []:
        tid = pm["typeID"]
        if not _known(tid):
            _miss(tid, "projected")
            continue
        # gui/fitCommands/calc/module/projectedAdd.py: Module(item) in the
        # requested state, clamped by canHaveState(projectedOnto=fit), with its
        # charge if valid, appended to fit.projectedModules (HandledProjectedModList
        # drops a type that is not projectable).
        pmod = Module(_item(tid))
        st = _STATE.get(pm.get("state", "ACTIVE"), 1)
        st = min(st, int(pmod.getMaxState()))
        pmod.state = FittingModuleState(st)
        can = pmod.canHaveState(pmod.state, projectedOnto=fit)
        if can is not True:
            pmod.state = can
        if pm.get("chargeTypeID"):
            if not _known(pm["chargeTypeID"]):
                _miss(pm["chargeTypeID"], "projected-charge")
            else:
                ch = _item(pm["chargeTypeID"])
                if pmod.isValidCharge(ch):
                    pmod.charge = ch
        if pm.get("projectionRange") is not None:
            pmod.projectionRange = float(pm["projectionRange"])
        fit.projectedModules.append(pmod)
        if pmod not in fit.projectedModules:
            raise ValueError("projected module %s not projectable" % tid)

    if "factorReload" in spec:
        fit.factorReload = bool(spec["factorReload"])

    for link in spec.get("commandLinks") or []:
        from eos.saveddata.commandLink import CommandLink, COMMAND_LINK_DEFS
        if link["linkType"] not in COMMAND_LINK_DEFS:
            raise ValueError("unknown commandLinks linkType %r" % link["linkType"])
        fit.commandLinks.append(CommandLink(
            link["linkType"], int(link.get("strength", 0)),
            mindlink=bool(link.get("mindlink", False)), active=bool(link.get("active", True))))

    return fit, dropped


def link_fits(fit, spec, dropped):
    """Attach the spec's commandFits / projectedFits to `fit`.

    pyfa keeps both relations in the ORM (eos/db/saveddata/fit.py): the target's
    commandFitDict / projectedFitDict are association proxies keyed by the
    OTHER fit's ID, and calculateModifiedAttributes reads them back through
    booster.getCommandInfo(target.ID) / source.getProjectionInfo(target.ID)
    (boostedOnto / projectedOnto, keyed by the target's ID). So the fits need
    real IDs: they are added to the in-memory saveddata session and flushed,
    linked, flushed again, and only then is amount / projectionRange / active
    set on the association row. Returns the fits to expunge once the stats are
    read, so every spec starts from the same session state (unlinked specs never
    touch the session at all).
    """
    cmd = spec.get("commandFits") or []
    prj = spec.get("projectedFits") or []
    if not cmd and not prj:
        return []
    S = eos.db.saveddata_session
    built = []
    for kind, entries in (("commandFit", cmd), ("projectedFit", prj)):
        for e in entries:
            sub, sub_dropped = build_fit(e["fit"])
            for d in sub_dropped:
                dropped.append({"typeID": d["typeID"], "kind": kind + ":" + d["kind"]})
            built.append((kind, sub, e))
    S.add(fit)
    for _, sub, _ in built:
        S.add(sub)
    S.flush()
    # Insertion order = spec order: pyfa's addCommandBonus keeps the FIRST of
    # two equal boosts, so the order is part of the contract.
    for kind, sub, _ in built:
        if kind == "commandFit":
            fit.commandFitDict[sub.ID] = sub
        else:
            fit.projectedFitDict[sub.ID] = sub
    S.flush()
    for kind, sub, e in built:
        if kind == "commandFit":
            info = sub.getCommandInfo(fit.ID)
        else:
            info = sub.getProjectionInfo(fit.ID)
            info.amount = int(e.get("amount", 1))
            info.projectionRange = None if e.get("projectionRange") is None else float(e["projectionRange"])
        info.active = bool(e.get("active", True))
    S.flush()
    return [fit] + [sub for _, sub, _ in built]


def unlink_fits(fits):
    S = eos.db.saveddata_session
    for f in fits:
        if f in S:
            S.expunge(f)


def _num(v):
    try:
        return float(v)
    except Exception:
        return None


def stats(fit):
    fit.calculateModifiedAttributes()
    S = fit.ship.getModifiedItemAttr

    def resist(layer):
        # shield -> shield<Dmg>DamageResonance, armor -> armor<Dmg>DamageResonance,
        # hull/structure -> the BARE <dmg>DamageResonance attrs (that's where the
        # Damage Control etc. structure resists live; hullEm... is unused/1.0).
        def g(dmg):
            attr = (dmg[0].lower() + dmg[1:] + "DamageResonance") if layer == "hull" else (layer + dmg + "DamageResonance")
            r = S(attr)
            return None if r is None else (1.0 - r) * 100.0
        return {"em": g("Em"), "thermal": g("Thermal"), "kinetic": g("Kinetic"), "explosive": g("Explosive")}

    hp = fit.hp or {}
    ehp = fit.ehp or {}
    # Drone control range is a FIT-level extra attribute (base 20km on the ship,
    # increased by Drone Avionics / Advanced Drone Avionics skills), NOT a ship
    # hull attribute — read it from extraAttributes so All-V skills are applied.
    try:
        drone_ctrl = _num(fit.extraAttributes["droneControlRange"])
    except Exception:
        drone_ctrl = None
    drone_ctrl_km = (drone_ctrl / 1000.0) if drone_ctrl else None
    wdps = fit.getWeaponDps(spoolOptions=_SPOOL); ddps = fit.getDroneDps()
    tdps = fit.getTotalDps(spoolOptions=_SPOOL)
    wvol = fit.getWeaponVolley(spoolOptions=_SPOOL)
    # Per item, summed per type (engine: drones[id].dps, fighters[id].abilities).
    drone_by_type, ability_dps, ability_on = {}, {}, {}
    for d in fit.drones:
        k = str(d.item.ID)
        drone_by_type[k] = drone_by_type.get(k, 0.0) + (_num(d.getDps().total) or 0.0)
    for f in fit.fighters:
        per_effect = f.getDpsPerEffect()
        for a in f.abilities:
            k = "%d.%d" % (f.item.ID, a.effectID)
            dps = per_effect.get(a.effectID)
            ability_dps[k] = ability_dps.get(k, 0.0) + ((_num(dps.total) or 0.0) if dps is not None else 0.0)
            ability_on[k] = bool(a.active)

    return {
        "fitting": {
            "cpuUsed": _num(fit.cpuUsed), "cpuMax": _num(S("cpuOutput")),
            "powerUsed": _num(fit.pgUsed), "powerMax": _num(S("powerOutput")),
            "calibrationUsed": _num(fit.calibrationUsed), "calibrationMax": _num(S("upgradeCapacity")),
        },
        "defense": {
            "shieldHp": _num(hp.get("shield")), "armorHp": _num(hp.get("armor")), "hullHp": _num(hp.get("hull")),
            "shieldResist": resist("shield"), "armorResist": resist("armor"), "hullResist": resist("hull"),
            "ehpShield": _num(ehp.get("shield")), "ehpArmor": _num(ehp.get("armor")), "ehpHull": _num(ehp.get("hull")),
            "ehpTotal": _num((ehp.get("shield") or 0) + (ehp.get("armor") or 0) + (ehp.get("hull") or 0)),
        },
        "offense": {
            "weaponDps": _num(getattr(wdps, "total", 0)), "droneDps": _num(getattr(ddps, "total", 0)),
            "totalDps": _num(getattr(tdps, "total", 0)), "alphaStrike": _num(getattr(wvol, "total", 0)),
            "droneDpsByType": drone_by_type, "fighterAbilityDps": ability_dps, "fighterAbilityEnabled": ability_on,
        },
        "capacitor": {
            "capacity": _num(S("capacitorCapacity")),
            "stable": bool(fit.capStable),
            "stablePercent": _num(fit.capState) if fit.capStable else None,
            "secondsToEmpty": None if fit.capStable else _num(fit.capState),
        },
        "navigation": {
            "maxVelocity": _num(S("maxVelocity")), "alignTime": _num(fit.alignTime),
            "warpSpeed": _num(fit.warpSpeed), "mass": _num(S("mass")), "agility": _num(S("agility")),
            "signatureRadius": _num(S("signatureRadius")),
        },
        "targeting": {
            "maxTargetingRange": _num(S("maxTargetRange") and S("maxTargetRange") / 1000.0) if S("maxTargetRange") else None,
            "scanResolution": _num(S("scanResolution")),
            "sensorStrength": _num(fit.scanStrength),
            "maxLockedTargets": _num(fit.maxTargets),
            "droneControlRange": drone_ctrl_km,
        },
    }


# ---------------------------------------------------------------------------
# Outgoing remote repairs (SITE-230 PR-1), eos: Fit.getRemoteReps (modules +
# drones, factorReload as the fit has it) at the spec's "spoolPercent" (default
# 1, the engine's), plus armor at spool 0 and 1 as outgoingViewFull's tooltip.
# Per item, summed per type: the remote-repair modules (pyfa's group list in
# Module.getRepAmountParameters) and the drones that carry a repair amount.
_RR_MODULE_GROUPS = ("Remote Armor Repairer", "Ancillary Remote Armor Repairer",
                     "Mutadaptive Remote Armor Repairer", "Remote Hull Repairer",
                     "Remote Shield Booster", "Ancillary Remote Shield Booster",
                     "Remote Capacitor Transmitter")


def remote_reps_stats(fit, spec):
    from eos.utils.spoolSupport import SpoolOptions
    from eos.const import SpoolType

    def opts(x):
        return SpoolOptions(SpoolType.SPOOL_SCALE, x, True)

    spool = float(spec.get("spoolPercent", 1.0))
    cur = fit.getRemoteReps(spoolOptions=opts(spool))
    out = {"shield": _num(cur.shield), "armor": _num(cur.armor), "hull": _num(cur.hull),
           "capacitor": _num(cur.capacitor),
           "armorPreSpool": _num(fit.getRemoteReps(spoolOptions=opts(0.0)).armor),
           "armorFullSpool": _num(fit.getRemoteReps(spoolOptions=opts(1.0)).armor)}
    by_mod, by_drone = {}, {}

    def add(acc, tid, rr):
        e = acc.setdefault(str(tid), {"shield": 0.0, "armor": 0.0, "hull": 0.0, "capacitor": 0.0})
        for k in e:
            e[k] += _num(getattr(rr, k)) or 0.0

    for m in fit.modules:
        if not m.isEmpty and m.item.group.name in _RR_MODULE_GROUPS:
            add(by_mod, m.item.ID, m.getRemoteReps(spoolOptions=opts(spool)))
    for d in fit.drones:
        # Read the attributes, not getRepAmountParameters(ignoreState=True): that
        # caches the amounts for d.amount instead of d.amountActive.
        if any(d.getModifiedItemAttr(a, 0) for a in ("shieldBonus", "armorDamageAmount", "structureDamageAmount")):
            add(by_drone, d.item.ID, d.getRemoteReps())
    if by_mod:
        out["moduleByType"] = by_mod
    if by_drone:
        out["droneByType"] = by_drone
    return {"remoteReps": out}


# ---------------------------------------------------------------------------
# Mining yield (SITE-230 PR-2), eos: Fit.calculatemining (minerYield/Drain,
# droneYield/Drain; m3/s) and, summed per type, Module.getMiningYPS/DPS of the
# modules that mine.
def mining_stats(fit):
    out = {"minerYield": _num(fit.minerYield), "minerDrain": _num(fit.minerDrain),
           "droneYield": _num(fit.droneYield), "droneDrain": _num(fit.droneDrain),
           "totalYield": _num(fit.totalYield), "totalDrain": _num(fit.totalDrain)}
    yld, drn = {}, {}
    for m in fit.modules:
        if m.isEmpty:
            continue
        y, d = _num(m.getMiningYPS()) or 0.0, _num(m.getMiningDPS()) or 0.0
        if y or d:
            k = str(m.item.ID)
            yld[k] = yld.get(k, 0.0) + y
            drn[k] = drn.get(k, 0.0) + d
    if yld:
        out["moduleYieldByType"] = yld
        out["moduleDrainByType"] = drn
    return {"mining": out}


# Bombing (SITE-230 PR-2): GUI code that cannot be imported
# (gui/builtinStatsViews/bombingViewFull.py, refreshPanel), formula COPIED: the
# number of bombs to kill the fit per damage type and Covert Ops level 0..5,
# without the GUI's ceil(x*10)/10. Parity of the inputs only.
_RED_GIANTS = tuple("Class %d Red Giant Effects" % i for i in range(1, 7))


def incoming_reps_stats(fit):
    # Remote repairs RECEIVED from projected sources (projected modules and
    # projected fits), after pyfa's diminishing returns: Fit._getApplied*Rr,
    # the values fit.tank adds to the fit's own repairs. HP/s; every fit emits
    # them (0 without projections). A sub-second cycle makes pyfa divide by
    # int(cycleTime) == 0: null, like the other ZeroDivisionErrors.
    out = {}
    for key, getter in (("shield", fit._getAppliedShieldRr), ("armor", fit._getAppliedArmorRr),
                        ("hull", fit._getAppliedHullRr), ("armorPreSpool", fit._getAppliedArmorPreSpoolRr),
                        ("armorFullSpool", fit._getAppliedArmorFullSpoolRr)):
        try:
            out[key] = _num(getter())
        except ZeroDivisionError:
            out[key] = None
    return {"incomingReps": out}


def bombing_stats(fit):
    from eos.const import FittingModuleState
    env = 1.0
    for effect in fit.projectedModules:
        if effect.state == FittingModuleState.ONLINE and effect.fullName in _RED_GIANTS:
            env = env * effect.item.attributes['smartbombDamageMultiplier'].value
    S = fit.ship.getModifiedItemAttr
    sig = S('signatureRadius')
    hull, armor, shield = S('hp'), S('armorHP'), S('shieldCapacity')
    out = {}
    for name, dmg, bomb_id in (("em", "Em", 27920), ("thermal", "Thermal", 27916),
                               ("kinetic", "Kinetic", 27912), ("explosive", "Explosive", 27918)):
        bomb = _item(bomb_id)
        base = (bomb.attributes['emDamage'].value + bomb.attributes['thermalDamage'].value +
                bomb.attributes['kineticDamage'].value + bomb.attributes['explosiveDamage'].value)
        bsig = bomb.attributes['signatureRadius'].value
        col = {}
        for lvl in range(6):
            try:  # a zero resonance or sig makes the GUI raise: no value (the engine emits null)
                ehp = (hull / S(dmg[0].lower() + dmg[1:] + 'DamageResonance') +
                       armor / S('armor' + dmg + 'DamageResonance') +
                       shield / S('shield' + dmg + 'DamageResonance'))
                col[str(lvl)] = _num(ehp / (base * (1 + 0.05 * lvl) * env * (min(bsig, sig) / bsig)))
            except ZeroDivisionError:
                col[str(lvl)] = None
        out[name] = col
    return {"bombing": out}


_RACK = {1: "LO", 2: "MED", 3: "HI"}


def heat_stats(fit):
    """Time to burnout of every overheated module: `Thermodynamics.calcBurnCycles`
    of gui/builtinViewColumns/heat.py, run from pyfa's own file (GUI importable),
    and the seconds the Heat column shows (cycles x (duration or speed)). Keyed by
    rack and rack position (fit.modules order, empty-slot fillers included, as in
    getSlotPos), because neighbours make equal modules differ. A module pyfa cannot
    evaluate (heat.py raises: heatDamage 0, zero damage chance) has no key;
    `firstBurnoutSeconds` is the smallest of them (our UI aggregate)."""
    over = [m for m in fit.modules
            if not m.isEmpty and m.state == FittingModuleState.OVERHEATED and m.slot in _RACK]
    if not over:
        return {}
    th = gui_thermodynamics()(fit)
    racks = {}
    first = None
    for m in over:
        pos = [x for x in fit.modules if x.slot == m.slot].index(m)
        try:
            cycles = th.calcBurnCycles(m)
        except Exception:
            continue
        cycle = (m.getModifiedItemAttr("duration") / 1000) or (m.getModifiedItemAttr("speed") / 1000)
        seconds = cycles * cycle
        racks.setdefault(_RACK[m.slot], {})[str(pos)] = {"cycles": cycles, "seconds": seconds}
        if first is None or seconds < first:
            first = seconds
    out = {"heat": racks}
    if first is not None:
        out["heat"]["firstBurnoutSeconds"] = first
    return out


def reactive_stats(fit):
    """Resistances a reactive hardener ends up with (eos/utils/reactiveHardener.py
    writes the adapted profile onto the module; 'disable' leaves the module's own),
    in %, summed per type like the other per-item keys."""
    try:
        from eos.utils.reactiveHardener import REACTIVE_HARDENER_GROUPS
    except Exception:
        return {}
    by = {}
    for m in fit.modules:
        if m.isEmpty or m.item is None or m.item.group.name not in REACTIVE_HARDENER_GROUPS:
            continue
        layer = REACTIVE_HARDENER_GROUPS[m.item.group.name]
        acc = by.setdefault(str(m.item.ID), {"em": 0.0, "thermal": 0.0, "kinetic": 0.0, "explosive": 0.0})
        for k, dmg in (("em", "Em"), ("thermal", "Thermal"), ("kinetic", "Kinetic"), ("explosive", "Explosive")):
            acc[k] += (1 - m.getModifiedItemAttr("%s%sDamageResonance" % (layer, dmg))) * 100
    return {"reactiveHardener": {"byType": by}} if by else {}


def main():
    global _CHAR
    _CHAR = Character.getAll5()
    payload = json.load(sys.stdin)

    # PREFLIGHT: `{"op": "known", "typeIDs": [...]}` answers which of those types
    # the pinned staticdata can actually supply. pyfa's own SDE snapshot trails
    # CCP's by weeks, so a corpus built from OUR bundle can name items this
    # oracle has never heard of (66 event/expired boosters, at the time of
    # writing). Asking FIRST lets the caller leave them out and say so, instead
    # of building fits that come back incomparable — the same reason the
    # `dropped` reporting exists, moved one step earlier.
    if isinstance(payload, dict) and payload.get("op") == "known":
        json.dump({"known": [t for t in payload.get("typeIDs", []) if _known(t)]}, sys.stdout)
        return

    # `{"op": "attrs", "typeIDs": [...]}` returns the BASE attribute values the
    # pinned staticdata holds for those types (eve.db, after pyfa's own
    # db_update post-processing): {"attrs": {"<typeID>": {"<attributeID>": v}}}.
    # The harness compares them with OUR bundle: a type pyfa knows but describes
    # differently (CCP changed it after the pin) is staticdata drift exactly like
    # an absent type, and the fits using it are skipped, not diffed.
    if isinstance(payload, dict) and payload.get("op") == "attrs":
        wanted = {int(t) for t in payload.get("typeIDs", [])}
        attrs = {}
        rows = eos.db.gamedata_session.execute(
            text("SELECT typeID, attributeID, value FROM dgmtypeattribs"))
        for tid, aid, value in rows:
            if tid in wanted and value is not None:
                attrs.setdefault(str(tid), {})[str(aid)] = float(value)
        json.dump({"attrs": attrs}, sys.stdout)
        return

    if isinstance(payload, dict) and payload.get("op") == "ext-fixtures":
        ext_fixtures(payload)
        return

    if isinstance(payload, dict) and payload.get("op") == "graph-fixtures":
        graph_fixtures(payload)
        return

    # `{"op": "graph", "scenarios": [...]}`: the same series as graph-fixtures,
    # as a JSON array, errors reported per request instead of aborting.
    if isinstance(payload, dict) and payload.get("op") == "graph":
        json.dump([graph_spec(sc, req) for sc in payload["scenarios"] for req in sc["requests"]], sys.stdout)
        return

    if isinstance(payload, dict) and payload.get("op") == "selftest":
        json.dump(selftest(), sys.stdout)
        return

    json.dump([compute_spec(spec) for spec in payload], sys.stdout)


def compute_spec(spec):
    rec = {"id": spec.get("id")}
    linked = []
    try:
        fit, dropped = build_fit(spec)
        linked = link_fits(fit, spec, dropped)
        rec["stats"] = stats(fit)
        rec["stats"].update(remote_reps_stats(fit, spec))
        rec["stats"].update(mining_stats(fit))
        rec["stats"].update(bombing_stats(fit))
        rec["stats"].update(incoming_reps_stats(fit))
        rec["stats"].update(heat_stats(fit))
        rec["stats"].update(reactive_stats(fit))
        rec["ok"] = True
        if dropped:
            rec["dropped"] = dropped
    except Exception as e:
        rec["ok"] = False
        rec["error"] = repr(e)
    finally:
        unlink_fits(linked)
    return rec


def _flatten(obj, prefix=""):
    out = {}
    for k, v in obj.items():
        key = prefix + "." + k if prefix else k
        if isinstance(v, dict):
            out.update(_flatten(v, key))
        else:
            out[key] = v
    return out


def ext_fixtures(payload):
    """`{"op": "ext-fixtures", "pyfaRef": "...", "scenarios": [...]}` writes the
    parity-ext expected values (test/parity-ext/fixtures-ext.json) to stdout.

    The bytes come from HERE, not from the Go or TS caller, so the file is
    identical in the two repos by construction. Every scenario is computed,
    `pending` ones included (their values document what the oracle answers for
    an input the engines do not take yet). A scenario the pinned pyfa cannot
    build exactly as written (error or dropped type) aborts the run: a fixture
    must never encode a different fit."""
    fixtures = []
    for sc in payload["scenarios"]:
        rec = compute_spec(sc)
        if not rec.get("ok") or rec.get("dropped"):
            sys.stderr.write("[oracle] scenario %s not computable at this pin: %s\n"
                             % (sc.get("id"), rec.get("error") or rec.get("dropped")))
            sys.exit(3)
        fixtures.append({"id": sc["id"], "expected": _flatten(rec["stats"])})
    doc = {
        "generatedBy": "oracle/pyfa_oracle.py op ext-fixtures (go run ./tools/diff -write-ext | npm run diff -- --write-ext); do not edit",
        "pyfaRef": payload.get("pyfaRef"),
        "fixtures": fixtures,
    }
    sys.stdout.write(json.dumps(doc, indent=1) + "\n")


# ---------------------------------------------------------------------------
# GUI code pyfa does not keep in eos. Loaded lazily (only `selftest` and the
# later parity-ext PRs that need it): importing it the normal way drags in
# gui.mainFrame and wx.adv, which the headless stub cannot satisfy.
_GUI = {}


def _stub_module(name, **attrs):
    import types
    if name not in sys.modules:
        m = types.ModuleType(name)
        m.__dict__.update(attrs)
        sys.modules[name] = m
    return sys.modules[name]


def gui_thermodynamics():
    """`Thermodynamics` from gui/builtinViewColumns/heat.py (time to burnout),
    executed from pyfa's own file. Only its three GUI-side imports are stubbed
    (bitmap loader, ViewColumn base, service.fit which needs `requests`); the
    class itself uses none of them."""
    if "heat" not in _GUI:
        import importlib.util
        import os

        class _ViewColumn:
            @classmethod
            def register(cls):
                pass

        try:
            import service.fit  # noqa: F401
        except Exception:
            _stub_module("service.fit", Fit=object)
        _stub_module("gui")
        _stub_module("gui.bitmap_loader", BitmapLoader=object)
        _stub_module("gui.viewColumn", ViewColumn=_ViewColumn)
        spec = importlib.util.spec_from_file_location(
            "pyfa_gui_heat", os.path.join("gui", "builtinViewColumns", "heat.py"))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _GUI["heat"] = mod.Thermodynamics
    return _GUI["heat"]


def gui_graph_getter(graph):
    """graphs/data/<graph>/getter.py without graphs/data/__init__.py (which
    imports every graph's GUI half). Returns the module."""
    import importlib
    import os
    _stub_module("graphs.data").__path__ = [os.path.abspath(os.path.join("graphs", "data"))]
    _stub_module("graphs.data." + graph).__path__ = [os.path.abspath(os.path.join("graphs", "data", graph))]
    return importlib.import_module("graphs.data.%s.getter" % graph)


def selftest():
    """`{"op": "selftest"}`: the PR-0 spikes, kept runnable. Each check builds
    fits through the same paths as a real spec and states what pyfa must do."""
    checks = []

    def check(name, ok, detail):
        checks.append({"name": name, "ok": bool(ok), "detail": detail})

    def calc(spec):
        rec = compute_spec(spec)
        if not rec.get("ok"):
            raise RuntimeError(rec.get("error"))
        return _flatten(rec["stats"])

    rifter = {"shipTypeID": 587, "modules": [{"typeID": 438, "state": "ACTIVE"}]}
    claymore = {"shipTypeID": 22468, "modules": [
        {"typeID": 43555, "state": "ACTIVE", "chargeTypeID": 42695},   # Shield Command Burst II, Harmonizing
        {"typeID": 43556, "state": "ACTIVE", "chargeTypeID": 42838}]}  # Skirmish Command Burst II, Evasive
    vexor_web = {"shipTypeID": 626, "modules": [{"typeID": 527, "state": "ACTIVE"}]}  # Stasis Webifier II
    try:
        base = calc(dict(rifter, id="base"))
        boosted = calc(dict(rifter, id="cmd", commandFits=[{"fit": claymore}]))
        check("commandFits applies the booster's bursts",
              boosted["defense.shieldResist.em"] > base["defense.shieldResist.em"] + 1
              and boosted["navigation.signatureRadius"] < base["navigation.signatureRadius"],
              {"shieldEm": [base["defense.shieldResist.em"], boosted["defense.shieldResist.em"]],
               "sig": [base["navigation.signatureRadius"], boosted["navigation.signatureRadius"]]})
        off = calc(dict(rifter, id="cmd-off", commandFits=[{"fit": claymore, "active": False}]))
        check("commandFits active=false is inert", off == base, None)
        link = calc(dict(rifter, id="link", commandLinks=[{"linkType": "shield_harmonizing", "strength": 5}]))
        check("commandLinks applies a generic link",
              link["defense.shieldResist.em"] > base["defense.shieldResist.em"] + 1,
              [base["defense.shieldResist.em"], link["defense.shieldResist.em"]])
        one = calc(dict(rifter, id="web1", projectedFits=[{"fit": vexor_web}]))
        two = calc(dict(rifter, id="web2", projectedFits=[{"fit": vexor_web, "amount": 2}]))
        far = calc(dict(rifter, id="webfar", projectedFits=[{"fit": vexor_web, "projectionRange": 50000}]))
        poff = calc(dict(rifter, id="weboff", projectedFits=[{"fit": vexor_web, "active": False}]))
        v = lambda r: r["navigation.maxVelocity"]
        check("projectedFits applies, amount stacks, range and active gate it",
              v(two) < v(one) < v(base) and v(far) == v(base) and v(poff) == v(base),
              {"base": v(base), "x1": v(one), "x2": v(two), "50km": v(far), "inactive": v(poff)})
        rich = {"shipTypeID": 29984,  # Tengu: subsystems, charge, drones, implant, booster
                "subsystems": [{"typeID": 45625}, {"typeID": 45590}, {"typeID": 45615}, {"typeID": 45601}],
                "modules": [{"typeID": 527, "state": "ACTIVE"}, {"typeID": 3841, "state": "ACTIVE"},
                            {"typeID": 43555, "state": "ACTIVE", "chargeTypeID": 42695}],
                "implants": [{"typeID": 19685}], "boosters": [{"typeID": 9950, "sideEffects": []}],
                "drones": [{"typeID": 2466, "count": 2, "active": 2}]}
        rich_base = calc(dict(rich, id="rich"))
        rich_proj = calc(dict(rifter, id="rich-proj", projectedFits=[{"fit": rich}]))
        rich_cmd = calc(dict(rich, id="rich-cmd", commandFits=[{"fit": claymore}]))
        check("rich fits (T3C subsystems, drones, implants, boosters) survive the flush",
              v(rich_proj) < v(base) and rich_cmd["defense.shieldResist.em"] > rich_base["defense.shieldResist.em"],
              {"rifterWebbedByTengu": v(rich_proj),
               "tenguShieldEm": [rich_base["defense.shieldResist.em"], rich_cmd["defense.shieldResist.em"]]})
        again = calc(dict(rifter, id="base-again"))
        check("an unlinked spec after linked ones is unchanged (batch isolation)", again == base, None)
    except Exception as e:  # noqa: BLE001
        check("multi-fit", False, repr(e))

    try:
        T = gui_thermodynamics()
        fit, _ = build_fit({"shipTypeID": 587, "modules": [
            {"typeID": 438, "state": "OVERLOAD"}, {"typeID": 2048, "state": "ACTIVE"}]})
        fit.calculateModifiedAttributes()
        th = T(fit)
        cycles = [th.calcBurnCycles(m) for m in fit.modules if m.state == FittingModuleState.OVERHEATED]
        check("gui heat.py Thermodynamics runs headless", len(cycles) == 1 and cycles[0] > 0, cycles)
    except Exception as e:  # noqa: BLE001
        check("gui heat.py Thermodynamics runs headless", False, repr(e))

    graphs = ["fitCapacitor", "fitDamageStats", "fitMobility", "fitWarpTime", "fitLockTime",
              "fitShieldRegen", "fitRemoteReps", "fitEwarStats", "fitEcmBurstScanresDamps",
              "fitApplicationProfile"]
    failed = []
    for g in graphs:
        try:
            gui_graph_getter(g)
        except Exception as e:  # noqa: BLE001
            failed.append("%s: %r" % (g, e))
    check("graphs/data/*/getter.py import headless", not failed, failed or graphs)
    return {"ok": all(c["ok"] for c in checks), "checks": checks}


# ---------------------------------------------------------------------------
# Graphs (SITE-230 §B): pyfa's own graphs/data/*/getter.py, run headless.
#
# A request is the engine's GraphRequest (docs/claude/graphs.md), in BASE units
# (s, m, m/s, GJ, HP, kg): exactly the values pyfa's FitGraph hands its getters
# AFTER `_normalizeMain/_normalizeMisc` and `_limitMain/_limitMisc`. The getter
# classes are instantiated directly with a minimal stand-in for the FitGraph
# (the caches the getters read); graph.py itself is never imported (wx, GUI).
# Copied from graph.py, as declared there: the limiters (clamps of the x range
# and of a few params) and the GUI defaults of the optional params.
_GRAPH_GETTERS = {
    ("capacitor", "time", "capAmount"): ("fitCapacitor", "Time2CapAmountGetter"),
    ("capacitor", "time", "capRegen"): ("fitCapacitor", "Time2CapRegenGetter"),
    ("capacitor", "capAmount", "capAmount"): ("fitCapacitor", "CapAmount2CapAmountGetter"),
    ("capacitor", "capAmount", "capRegen"): ("fitCapacitor", "CapAmount2CapRegenGetter"),
    ("shieldRegen", "time", "shieldAmount"): ("fitShieldRegen", "Time2ShieldAmountGetter"),
    ("shieldRegen", "time", "shieldRegen"): ("fitShieldRegen", "Time2ShieldRegenGetter"),
    ("shieldRegen", "shieldAmount", "shieldAmount"): ("fitShieldRegen", "ShieldAmount2ShieldAmountGetter"),
    ("shieldRegen", "shieldAmount", "shieldRegen"): ("fitShieldRegen", "ShieldAmount2ShieldRegenGetter"),
    ("lockTime", "tgtSigRad", "time"): ("fitLockTime", "TgtSigRadius2LockTimeGetter"),
    ("mobility", "time", "speed"): ("fitMobility", "Time2SpeedGetter"),
    ("mobility", "time", "distance"): ("fitMobility", "Time2DistanceGetter"),
    ("mobility", "time", "momentum"): ("fitMobility", "Time2MomentumGetter"),
    ("mobility", "time", "bumpSpeed"): ("fitMobility", "Time2BumpSpeedGetter"),
    ("mobility", "time", "bumpDistance"): ("fitMobility", "Time2BumpDistanceGetter"),
    ("warpTime", "distance", "time"): ("fitWarpTime", "Distance2TimeGetter"),
}
for _x, _xn in (("distance", "Distance"), ("time", "Time"), ("tgtSpeed", "TgtSpeed"), ("tgtSigRad", "TgtSigRadius")):
    for _y, _yn in (("dps", "Dps"), ("volley", "Volley"), ("damage", "InflictedDamage")):
        _GRAPH_GETTERS[("damage", _x, _y)] = ("fitDamageStats", "%s2%sGetter" % (_xn, _yn))

_GRAPH_SETTINGS_DEFAULT = {"mobileDroneMode": "auto", "ignoreDCR": False, "ignoreResists": True,
                           "ignoreLockRange": True, "applyProjected": True}


class _GraphStandIn:
    """What a getter reads from its FitGraph: the per-graph caches (fresh per request)."""

    def __init__(self, graph):
        if graph == "warpTime":
            from graphs.data.fitWarpTime.cache import SubwarpSpeedCache
            self._subspeedCache = SubwarpSpeedCache()
        if graph == "damage":
            from graphs.data.fitDamageStats.cache import ProjectedDataCache, TimeCache
            self._timeCache = TimeCache()
            self._projectedCache = ProjectedDataCache()


def _graph_settings(req):
    from service.settings import GraphSettings
    from service.const import GraphDpsDroneMode
    s = dict(_GRAPH_SETTINGS_DEFAULT)
    s.update(req.get("settings") or {})
    gs = GraphSettings.getInstance()
    for k in ("ignoreDCR", "ignoreResists", "ignoreLockRange", "applyProjected"):
        gs.set(k, bool(s[k]))
    gs.set("mobileDroneMode", getattr(GraphDpsDroneMode, s["mobileDroneMode"]))


def _clamp(v, lo, hi):
    if v is None:
        return None
    return min(max(v, lo), hi)


def _graph_json_num(v):
    import math
    if v is None:
        return None
    v = float(v)
    return v if math.isfinite(v) else None


def graph_points(fit, req):
    """Total series of one GraphRequest, as pyfa's getter returns it: {"xs", "ys"}."""
    import math
    import eos.config
    from eos.saveddata.targetProfile import TargetProfile
    from graphs.wrapper import SourceWrapper, TargetWrapper
    graph, xp, yp = req["graph"], req["x"], req["y"]
    key = (graph, xp, yp)
    if key not in _GRAPH_GETTERS:
        raise ValueError("no pyfa getter for %r" % (key,))
    for g in ("fitCapacitor", "fitShieldRegen", "fitLockTime", "fitMobility", "fitWarpTime", "fitDamageStats"):
        gui_graph_getter(g)
    pkg, cls = _GRAPH_GETTERS[key]
    getter = getattr(gui_graph_getter(pkg), cls)(graph=_GraphStandIn(graph))
    fit.calculateModifiedAttributes()
    S = fit.ship.getModifiedItemAttr
    p = req.get("params") or {}
    src = SourceWrapper(fit, None)
    tgt = None
    lo, hi = float(req["range"][0]), float(req["range"][1])
    misc = {}
    if graph == "capacitor":
        cap = S("capacitorCapacity")
        t0 = p.get("capAmountT0")
        misc = {"capAmountT0": _clamp(cap if t0 is None else t0, 0, cap),
                "useCapsim": p.get("useCapsim", True)}
        lims = (0, 3600) if xp == "time" else (0, cap)
    elif graph == "shieldRegen":
        shield = S("shieldCapacity")
        misc = {"shieldAmountT0": _clamp(p.get("shieldAmountT0") or 0, 0, shield)}
        lims = (-math.inf, math.inf) if xp == "time" else (0, shield)
    elif graph == "lockTime":
        lims = (1, math.inf)
    elif graph == "mobility":
        misc = {"tgtMass": p.get("tgtMass", 1300e6), "tgtInertia": p.get("tgtInertia", 0.015)}
        lims = (-math.inf, math.inf)
    elif graph == "warpTime":
        lims = (0, fit.maxWarpDistance * 149597870700)
    else:  # damage
        _graph_settings(req)
        eos.config.settings["globalDefaultSpoolupPercentage"] = 1.0  # = DisintegratorSpoolPercent default of the engines
        t = req.get("target") or {}
        res = t.get("resists") or {}
        prof = TargetProfile(
            emAmount=res.get("em", 0), thermalAmount=res.get("thermal", 0),
            kineticAmount=res.get("kinetic", 0), explosiveAmount=res.get("explosive", 0),
            maxVelocity=t.get("maxVelocity"), signatureRadius=t.get("signatureRadius"),
            radius=t.get("radius"), hp=t.get("hp"))
        tgt = TargetWrapper(prof, None, None)
        tm = p.get("time")
        misc = {"time": _clamp(tm, 0, 2500), "distance": p.get("distance"),
                "tgtSpeed": p.get("tgtSpeed", tgt.getMaxVelocity()),
                "tgtAngle": p.get("tgtAngle", 0), "atkSpeed": p.get("atkSpeed", 0),
                "atkAngle": p.get("atkAngle", 0)}
        if p.get("tgtSigRad") is not None:
            misc["tgtSigRad"] = p["tgtSigRad"]
        lims = (0, 2500) if xp == "time" else (-math.inf, math.inf)
    xr = (_clamp(lo, *lims), _clamp(hi, *lims))
    xs, ys = getter.getRange(xRange=xr, miscParams=misc, src=src, tgt=tgt)
    return {"xs": [_graph_json_num(x) for x in xs], "ys": [_graph_json_num(y) for y in ys]}


def graph_spec(sc, req):
    rec = {"id": sc.get("id"), "graph": req.get("id")}
    linked = []
    try:
        fit, dropped = build_fit(sc)
        linked = link_fits(fit, sc, dropped)
        rec.update(graph_points(fit, req["request"]))
        rec["ok"] = True
        if dropped:
            rec["dropped"] = dropped
    except Exception as e:  # noqa: BLE001
        import traceback
        rec["ok"] = False
        rec["error"] = repr(e)
        rec["trace"] = traceback.format_exc()
    finally:
        unlink_fits(linked)
    return rec


def graph_fixtures(payload):
    """`{"op": "graph-fixtures", "pyfaRef": "...", "scenarios": [...]}` writes
    test/parity-ext/fixtures-graphs.json: for every graph scenario (a fit-spec
    plus `requests: [{id, request}]`), the total series pyfa's getter returns.
    Like ext-fixtures, the bytes are written here (identical in the two repos)
    and a scenario pyfa cannot build or plot aborts the run."""
    fixtures = []
    for sc in payload["scenarios"]:
        for req in sc["requests"]:
            rec = graph_spec(sc, req)
            if not rec.get("ok") or rec.get("dropped"):
                sys.stderr.write("[oracle] graph %s/%s not computable at this pin: %s\n%s"
                                 % (sc.get("id"), req.get("id"), rec.get("error") or rec.get("dropped"),
                                    rec.get("trace", "")))
                sys.exit(3)
            fixtures.append({"id": sc["id"], "graph": req["id"], "xs": rec["xs"], "ys": rec["ys"]})
    doc = {
        "generatedBy": "oracle/pyfa_oracle.py op graph-fixtures (go run ./tools/diff -write-graphs | npm run diff -- --write-graphs); do not edit",
        "pyfaRef": payload.get("pyfaRef"),
        "fixtures": fixtures,
    }
    sys.stdout.write(json.dumps(doc, indent=1) + "\n")


if __name__ == "__main__":
    main()
