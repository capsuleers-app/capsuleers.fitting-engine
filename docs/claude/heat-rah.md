# Calore e hardener reattivi a mano: contratto per il sito (SITE-230 PR-5)

Leggi se tocchi il calore (tempo al burnout), la RAH regolata a mano o i campi che il sito ne legge.
Forma identica nei due motori (TS `src/types.ts`, Go `internal/types` + `fitengine/compute.go`, nomi JSON di
`EncodeJSON`). Campi di uscita sempre presenti (`null`, mai omessi); l'input e' facoltativo.

## Input: `FitModule.reactiveResists?` (va salvato col fit dal sito)
- `{ em, thermal, kinetic, explosive }` (campo assente = 0), resistenze in FRAZIONI 0..1 (0,3 = 30 %), solo su un Reactive Armor
  Hardener (effetto 4928) o Reactive Shield Hardener (13096). Assente = adattamento automatico al profilo
  danni del fit (come prima).
- Valida se ogni valore e' in [0,1] e la somma e' quella del modulo, Σ(1 - risonanza del modulo) entro 1e-4
  (0,60 per la RAH e la True Sansha RSH, 0,64 per la Xarasier). Altrimenti e' IGNORATA in silenzio (il modulo si
  adatta): la UI la riconosce da `reactiveHardener.manual = false`. I passi (6 % per ciclo, valori a multipli di
  3 come 15/27/30/60) sono un vincolo della UI, il motore non li impone.
- Vale solo con il modulo ACTIVE/OVERLOAD e anche senza profilo danni (pyfa legge prima l'override del modulo).
- Pyfa NON ha una distribuzione a mano: ha `Module.reactiveHardenerPatternOverride` = profilo del fit, "Do Not
  Adapt" (`'disable'`, il modulo resta 15×4) o un profilo di danno del modulo, simulato. La distribuzione a mano
  usa il passo finale di pyfa (`'disable'`: risonanze del modulo come PreMul penalizzato sulla nave); dove pyfa ci
  arriva coincide (scenari `rah-manual-*`: 15×4 = Do Not Adapt, 60 su un tipo, 30/30 su due, anche lo scudo).

## Uscita
- `modules[id].heatBurnoutCycles: number | null`, `modules[id].heatBurnoutSeconds: number | null`: cicli
  surriscaldati e secondi prima che il modulo bruci (colonna Heat di pyfa, `Thermodynamics.calcBurnCycles` di
  `gui/builtinViewColumns/heat.py`; secondi = cicli × (duration o speed) del modulo surriscaldato, la cella
  della GUI la tronca a mm:ss). Non null solo per moduli in OVERLOAD che hanno un effetto di surriscaldamento;
  null anche dove pyfa non da' una stima (heatDamage 0, probabilita' nulla).
- `derived.heat: { firstBurnoutModuleID: string | null, firstBurnoutSeconds: number | null }`: il primo a
  bruciare (minimo dei secondi; a parita' il primo in ordine di fit). Aggregato nostro per la UI.
- `modules[id].reactiveHardener: { em, thermal, kinetic, explosive, manual } | null`: resistenze (frazioni) con
  cui l'hardener reattivo resta: la media adattata, quella a mano (`manual: true`) o, se non adatta (spento,
  online, nessun profilo), le sue (15 % ciascuna). null per gli altri moduli.
- Dipendenze del calore: ORDINE NEL RACK (`FitModule.position`: distanza tra moduli surriscaldati dello stesso
  rack, gli slot vuoti contano), stato OFFLINE (riduce il fattore di slot), slot del rack e rig della nave,
  `heatDamage` modificato (Thermodynamics, subsystem T3, modalita' T3D, booster Wightstorm). La posizione deve
  essere quella reale nel rack (0..n-1), come la salva il sito.

## Parita'
Suite ext (`test/parity-ext/`): chiavi `heat.<HI|MED|LO>.<posizione>.cycles|seconds` (cicli ESATTI, non al
1 %), `heat.firstBurnoutSeconds`, `reactiveHardener.byType.<typeID>.<tipo>` (%, sommate per tipo; anche in
`-source=all`). L'oracolo riceve la posizione dei moduli degli scenari (filler `Module.buildEmpty` negli slot
vuoti, come i fit riempiti della GUI) e la chiave di modulo `rahPattern` ("disable" | [em,th,ki,ex]).
Scenari `heat-vni-board` (tavola approvata ft_F4Calore: blaster 119/117/119, AB 15, MAR 20),
`heat-vni-gap-offline`, `heat-tengu-t3c-subsystems`, `heat-confessor-t3d`, `heat-rifter-wightstorm-booster`
(i bonus heatDamage via LocationModifier); gli `ovl-*` esistenti ora confrontano anche il calore.

## Impatto sul sito
Golden `backend/internal/api/fit/testdata/compute.jsonl` da rigenerare (campi nuovi + `heatDamage` dei moduli
ora ridotto da Thermodynamics: prima andava sullo scafo), `frontend/src/lib/engine/fitting/types.ts`, e
decodifica/salvataggio di `reactiveResists` nei moduli del fit (formato fit salvato, cross-repo).
