/**
 * Fit-tool graphs (SITE-230 §B): request and sampled series. Twin of internal/types/graph.go in
 * capsuleers.fitting-engine-go. JSON shape and units in docs/claude/graphs.md. Every quantity is in base
 * units (s, m, m/s, GJ, HP, kg, degrees): the client converts (km, AU, %) and draws.
 */

/** Target resists, fractions 0..1. */
export interface GraphResists {
    em: number
    thermal: number
    kinetic: number
    explosive: number
}

/** Damage-graph target profile (pyfa TargetProfile). signatureRadius / hp null = infinite (as pyfa);
 *  maxVelocity and radius absent = 0. */
export interface GraphTarget {
    signatureRadius: number | null
    maxVelocity: number
    radius: number
    hp: number | null
    resists: GraphResists
}

/** pyfa GraphSettings (absent = pyfa's default). */
export interface GraphSettings {
    ignoreResists?: boolean      // default true
    applyProjected?: boolean     // default true
    ignoreLockRange?: boolean    // default true
    ignoreDCR?: boolean          // default false
    mobileDroneMode?: 'auto' | 'followAttacker' | 'followTarget'
}

/** Secondary graph parameters (the ones that are not the X axis). */
export interface GraphParams {
    capAmountT0?: number     // GJ, default = full capacity
    useCapsim?: boolean      // default true
    shieldAmountT0?: number  // HP, default 0
    tgtMass?: number         // kg, default 1.3e9
    tgtInertia?: number      // default 0.015
    time?: number            // s; absent = the fit's current stats
    distance?: number        // m surface to surface; absent = always hits
    tgtSpeed?: number        // m/s, default = the target's maxVelocity
    tgtSigRad?: number       // unused by the getters: the X axis replaces it
    tgtAngle?: number        // degrees
    atkSpeed?: number        // m/s
    atkAngle?: number        // degrees
}

/** One graph = (graph, x, y) + X-axis range + parameters. */
export interface GraphRequest {
    graph: 'capacitor' | 'shieldRegen' | 'lockTime' | 'mobility' | 'warpTime' | 'damage' | string
    x: string
    y: string
    range: [number, number]
    params?: GraphParams
    target?: GraphTarget | null
    settings?: GraphSettings
}

/** One curve. The first is always "total" (the one compared with pyfa); damage graphs then carry one
 *  curve per weapon group (same grouping as the offense breakdown). ys: NaN = point without a value
 *  (null in JSON). */
export interface GraphSeries {
    key: string
    kind: string
    typeID: number
    chargeTypeID: number | null
    count: number
    sourceIDs: string[]
    xs: number[]
    ys: number[]
}

/** Vertical line on the X axis (optimal, falloff, align, cap empty…). series = key of the curve it
 *  belongs to ("" = the whole graph). */
export interface GraphMarker {
    key: string
    series: string
    x: number
}

export interface GraphResult {
    graph: string
    x: string
    y: string
    series: GraphSeries[]
    markers: GraphMarker[]
    /** Active damage sources the graph does not port (fighters, breachers, bombs, doomsdays, vorton):
     *  NOT in the curves. Empty for the other graphs. */
    unsupported: string[]
    /** Data the dataset does not carry and the curve read as 0 ("radius": ship/drone radius, a type
     *  field added to the bundle after that dataset). Approximate curve, not at parity. */
    dataGaps: string[]
}
