# Grafici del fit tool (SITE-230 §B)

Identico nei due repo. Il motore calcola le curve campionate e il client si limita a disegnarle; nel client
non c'è nessun porting di pyfa. Go: `fitengine.ComputeGraph(fit, ds, opts, req)`, in
`internal/graphs/{graphs,damage}.go` e `internal/types/graph.go`. TS: `computeGraph(fit, ds, opts, req)`, in
`src/graphs/`. Le opzioni sono quelle di `ComputeFit`. Le formule sono porting dei getter di pyfa
`graphs/data/*/getter.py` e dei limiter dei loro `graph.py`. `ComputedFit` non cambia.

## Grafici (graph, x → y)
| graph | x | y | note |
|---|---|---|---|
| `capacitor` | `time` (0–3600 s), `capAmount` (0–cap) | `capAmount`, `capRegen` | `params.capAmountT0` (default pieno), `useCapsim` (default true: simulatore di pyfa, marker `capEmpty`); `capAmount→capRegen` marker `peak` (25 %) |
| `shieldRegen` | `time`, `shieldAmount` | `shieldAmount`, `shieldRegen` | solo HP (niente EHP); `shieldAmountT0` default 0; marker `peak` |
| `lockTime` | `tgtSigRad` (≥ 1 m) | `time` | |
| `mobility` | `time` | `speed`, `distance`, `momentum`, `bumpSpeed`, `bumpDistance` | `tgtMass` (1,3e9), `tgtInertia` (0,015); marker `align` |
| `warpTime` | `distance` (0 – distanza massima del cap, m) | `time` | velocità subwarp con propulsori/cloak/… ONLINE e senza proiezioni, come pyfa |
| `damage` | `distance`, `time` (0–2500 s), `tgtSpeed`, `tgtSigRad` | `dps`, `volley`, `damage` (richiede `time`) | bersaglio = profilo; marker `optimal`/`falloff` (torrette), `range` (missili, smartbomb), `droneControl` |

Nel grafico del danno sono coperti: torrette, lanciamissili (anche FoF), smartbomb, droni, web e TP della
sorgente sul bersaglio, cicli, reload e spool nel tempo. Fighter, breacher, bombe, doomsday e vorton finiscono
in `unsupported` e non entrano nelle curve: mai contarli a DPS pieno o a zero. Con `time` assente valgono le
stat correnti del fit, con lo spool del disintegratore preso da `DisintegratorSpoolPercent` (default 1).

## Forma JSON (proposta per `POST /api/fit/graph` del sito)
Corpo: lo stesso di `/api/fit/compute` (fit, skill, profilo di danno, proiezioni, effetto di sistema) più
`graph`:
```json
{ "graph": "damage", "x": "distance", "y": "dps", "range": [0, 80000],
  "params": { "distance": null, "time": null, "tgtSpeed": null, "tgtAngle": 0, "atkSpeed": 0, "atkAngle": 0,
              "capAmountT0": null, "useCapsim": true, "shieldAmountT0": null, "tgtMass": null, "tgtInertia": null },
  "target": { "signatureRadius": 125, "maxVelocity": 300, "radius": 50, "hp": null,
              "resists": { "em": 0, "thermal": 0, "kinetic": 0, "explosive": 0 } },
  "settings": { "ignoreResists": true, "applyProjected": true, "ignoreLockRange": true, "ignoreDCR": false,
                "mobileDroneMode": "auto" } }
```
Risposta: `{ graph, x, y, series: [{ key, kind, typeID, chargeTypeID, count, sourceIDs, xs, ys }], markers:
[{ key, series, x }], unsupported: [id…], dataGaps: […] }`.
- Unità base: s, m, m/s, GJ, HP, kg, gradi. La conversione in km, AU o % la fa il client. Un `ys` non finito
  vale `null` (lockTime con firma 0; torrette con `tgtSigRad` 0, dove pyfa va in ZeroDivisionError).
- Serializzazione: Go solo con `fitengine.EncodeJSON` (NaN/Inf → null, nomi come JSON.stringify; il
  `encoding/json` rifiuta NaN), TS `JSON.stringify`. `TestGraphEncodeJSON` fissa la forma.
- `series[0]` è sempre `total`, l'unica curva confrontata con pyfa. Nel danno seguono le curve per gruppo
  di armi: `key` = id della prima sorgente, `kind` TURRET|MISSILE|SMARTBOMB|DRONE. Le curve per gruppo
  hanno gli stessi `xs` della totale, salvo l'asse `time`, dove ognuna ha i suoi scalini.
- `target` assente nel danno = firma infinita, bersaglio fermo, resistenze 0 (pyfa vuole sempre un
  bersaglio: fuori parità). `target.signatureRadius` null = infinito. `radius` e `hp` mancano nei preset `TARGET_PROFILE_PRESETS`:
  il sito li deve aggiungere (radius serve all'angolare e ai droni). Le resistenze contano solo con
  `ignoreResists: false`.
- `dataGaps: ["radius"]`: il bundle non porta ancora il raggio dei type, quindi la curva è approssimata
  (raggio letto come 0). Va mostrato all'utente o va nascosta la curva. Il sito carica il dataset dal
  bundle npm (`bundle.LoadBundledDataset` / `LoadDatasetDir`), quindi riceve `radius` con la versione che
  lo introduce.
- Non coperti (punti aperti rispetto alle tavole `.redesign/preview/ft_F3Grafico*`):
  - interruttore "Ricarica" del danno: il getter di pyfa usa sempre il reload. Le firme di riferimento del
    lock (frig 40 m, cruiser 130 m) sono costanti del client.
- Proiezioni: `computeGraph` prende le stesse opzioni di `computeFit` (`projected`, `projectedFits`, comandi).
  La curva del capacitore include i drain in arrivo (neut/nos/transmitter, `Fit.addDrain` di pyfa, come in
  `getCapSimData`): scenari `g-stiletto-prj-curse`, `g-vexor-neut-nos-capital-neut`.
- Limiti: un grafico per richiesta; il sito può fare cache per hash del corpo; errori = asse non supportato.

## Parità
Suite `test/parity-ext/graph-scenarios.json` + `fixtures-graphs.json`, byte identiche nei due repo.
L'oracolo esegue i getter veri di pyfa (op `graph-fixtures`) con GraphSettings esplicite.
- Go: `TestParityGraphs`. TS: dentro `npm run test:pyfa`. Gate: `Summary ext-graphs: N passed, 0 failed, M pending-data.`
- Il confronto è punto per punto sulla curva `total`: stesso numero di punti, x e y entro abs 1e-6 + rel 1e-9.
  Il numero di punti dipende dalla suddivisione adattiva di pyfa (risoluzione 50, profondità 2 per il danno),
  quindi una deriva di valore si vede anche come «N points».
- Rigenerazione: `go run ./tools/diff -write-graphs` | `npm run diff -- --write-graphs`. Va fatta anche a
  ogni spostamento del pin.
- `TestParityGraphsRadius` (solo Go) inietta il raggio dei tipi degli scenari e pretende 47/0 già oggi.
- `pending-data` = una risposta con `dataGaps`. È ammesso solo finché il dataset non ha `radius`; poi il
  test fallisce. Rilascio del 12/12: il TS porta `radius` nel bundle (47/47); il Go ne resta privo fino al
  `tools/syncdata` dalla versione npm che lo contiene (41 passati + 6 pending-data, tutti missili/angolo).
- Scostamenti da pyfa seguiti nei getter, non nel motore:
  - `getModifiedItemAttr` su attributi che il type non ha parte dal `defaultValue` (falloff del
    disintegratore: pyfa 1,25 m, motore 0);
  - `floatUnerr` replica `round()` di Python, denormali inclusi (vettori in `TestFloatUnerr` e nel TS).
