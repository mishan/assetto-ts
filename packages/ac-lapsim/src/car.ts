/**
 * A car as a lap simulation needs it, read from the car's own physics files:
 * mass, torque, the gear ratios its setup can choose from, aero, tires and
 * brakes. Only the files those name are parsed, so stray copies a car ships
 * (`tyres - Copy.ini`, `mysetup.ini`) never matter.
 *
 * Where the game's own reading of odd data isn't known, this reads one way and
 * says so in `warnings`, or refuses: a value silently wrong costs a wrong
 * setup nobody would question.
 */

import { readdir, readFile, stat } from "node:fs/promises"
import { basename, join } from "node:path"
import { parseIni, readAcd } from "ac-cardata"

/** A car whose data can't be simulated, named with the car and the file. */
export class CarDataError extends Error {
  override name = "CarDataError"
}

/** A curve from a `.lut`: x ascending, y at each. */
export interface Lut {
  x: number[]
  y: number[]
}

export interface RatioChoice {
  label: string
  ratio: number
}

/** One ratio and what the setup can change it to. */
export interface RatioSetting {
  /** The setup.ini section that chooses it; none when the setup can't change it. */
  setting?: string
  choices: RatioChoice[]
  /** The ratio the car runs with no setup loaded, from drivetrain.ini. */
  own: number
  /** The choice nearest `own`. */
  default: number
  /** `own` isn't one of the choices. */
  snapped: boolean
}

/** More steps than this, and a range is no setup's: left out. */
const MOST_STEPS = 10_000

/** A setup.ini setting chosen from MIN to MAX in steps of STEP. */
export interface Range {
  setting: string
  min: number
  max: number
  step: number
}

export interface GearSet {
  name: string
  ratios: number[]
}

/** Each gear chosen on its own, or a whole gearbox chosen from named sets. */
export type Gears =
  | { kind: "each"; gears: RatioSetting[] }
  | { kind: "sets"; sets: GearSet[]; own: number[]; default: number; snapped: boolean }

export interface Wing {
  name: string
  /** Meters from the center of gravity, x across, y up, z forward. */
  position: [number, number, number]
  chord: number
  span: number
  /** Degrees. */
  angle: number
  clGain: number
  cdGain: number
  /** By angle of attack; absent when aero.ini names none, or names a file that isn't there. */
  cl: Lut | undefined
  cd: Lut | undefined
  /** By ground height, meters; absent as above. */
  clHeight: Lut | undefined
  cdHeight: Lut | undefined
  /** The angles the setup offers, its `[WING_n]` setting `angle`'s degrees; none when it can't change. */
  setting?: Range
}

export interface Turbo {
  maxBoost: number
  wastegate: number
  referenceRpm: number
  gamma: number
}

export interface Tire {
  radius: number
  width: number
  dxRef: number
  dyRef: number
  /** The load, per tire, at which grip is `dxRef`/`dyRef`. */
  fz0: number
  lsExpX: number
  lsExpY: number
  rollingResistance0: number
  rollingResistance1: number
  /** Degrees of slip at peak grip. */
  frictionLimitAngle: number
  /** Of the wheel and tire, kg m^2. */
  angularInertia: number
  /** The tire's own vertical stiffness, N/m (`RATE`). */
  rate: number
  /** Share of its peak grip a tire keeps sliding well past it (`FALLOFF_LEVEL`), as a locked wheel does. */
  falloff: number
  /** Grip by load per tire, N, where the tire gives a table in place of the `*_REF` and `LS_EXP*` curve. */
  dxCurve?: Lut
  dyCurve?: Lut
}

/** What an axle's suspension gives against roll. */
export interface Suspension {
  /** Between the tires' centers, m (`TRACK`). */
  track: number
  /** Each wheel's, N/m: `SPRING_RATE` is at the wheel. */
  spring: number
  /** The anti-roll bar, N/m ([ARB]). */
  arb: number
  /** Each wheel's hub, kg, that rolls with the wheel and not the body (`HUB_MASS`). */
  hubMass: number
  /** m above the ground, at rest: from the arms' points, or a solid axle's links. */
  rollCenter: number
}

export interface Car {
  name: string
  /** `TOTALMASS`: with the driver, without fuel. */
  mass: number
  /** Liters aboard by default and at most; CONSUMPTION, where given, burns rpm x throttle x it / 1000 liters a second. */
  fuel: { liters: number; max: number; consumption?: number }
  /** What the setup lets a driver choose of the brake balance (in percent at the front) and the fuel. */
  ranges: { frontBias?: Range; fuel?: Range }
  /** Share of the weight on the front axle. */
  frontWeight: number
  wheelbase: number
  /** Meters above the ground, from the wheels' radius and their offset below it (`BASEY`). */
  cgHeight: number
  drive: "FWD" | "RWD" | "AWD"
  /** Torque by rpm before any boost, the limiter, idle, and the turbos that boost it. */
  engine: { torque: Lut; limiter: number; idle: number; turbos: Turbo[]; inertia: number }
  /** Of the gearbox's turning parts, kg m^2; counted as turning with the engine. */
  gearboxInertia: number
  gears: Gears
  final: RatioSetting
  shiftUpMs: number
  wings: Wing[]
  /** The default compound. */
  tires: { front: Tire; rear: Tire }
  suspension: { front: Suspension; rear: Suspension }
  brakes: { maxTorque: number; frontShare: number }
  /** With ABS each axle brakes to its own grip; without, the driver presses until a tire locks, or past where locking the lighter pays. */
  abs: boolean
  /** What was read one way where the game's reading isn't known. */
  warnings: string[]
}

/**
 * A car from its `data.acd`, or from `<carDir>/data/` when it has no archive:
 * the game reads the archive when there is one, which is why unpacking a car
 * to edit it means deleting the archive.
 */
export async function loadCar(carDir: string): Promise<Car> {
  const name = basename(carDir)
  const refuse = (message: string, e?: unknown): never => {
    throw new CarDataError(`${name}: ${message}${e === undefined ? "" : `: ${reason(e)}`}`)
  }
  // Only a missing archive means read data/: one that can't be read is still
  // the one the game would use.
  const absent = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT"
  const acd = await readFile(join(carDir, "data.acd")).catch((e) =>
    absent(e) ? undefined : refuse("data.acd can't be read", e),
  )
  if (acd) {
    let files: Map<string, Buffer> = new Map()
    try {
      files = readAcd(acd, name)
    } catch (e) {
      refuse("data.acd", e)
    }
    // The archive's key is the folder's name; under another name every byte
    // decodes, wrongly, so check the result reads as an ini at all.
    const carIni = [...files].find(([n]) => n.toLowerCase() === "car.ini")?.[1]
    if (!carIni?.toString("latin1").includes("[BASIC]"))
      refuse(
        "data.acd has no car.ini, or doesn't open with this folder's name; the folder must be named as the game names the car",
      )
    return carFromFiles(name, files)
  }
  const dataDir = join(carDir, "data")
  const names = await readdir(dataDir).catch((e) =>
    absent(e) ? [] : refuse("data/ can't be read", e),
  )
  const files = new Map<string, Buffer>()
  for (const n of names) {
    const path = join(dataDir, n)
    try {
      if ((await stat(path)).isFile()) files.set(n, await readFile(path))
    } catch (e) {
      refuse(`data/${n} can't be read`, e)
    }
  }
  if (files.size === 0) refuse("no data.acd, and no files in data/")
  return carFromFiles(name, files)
}

export function carFromFiles(name: string, given: ReadonlyMap<string, Buffer>): Car {
  const fail = (message: string): never => {
    throw new CarDataError(`${name}: ${message}`)
  }
  const warnings: string[] = []
  const warn = (message: string) => {
    if (!warnings.includes(message)) warnings.push(message)
  }
  // The game runs on Windows, where file names aren't case-sensitive.
  const files = new Map([...given].map(([k, v]) => [k.toLowerCase(), v]))
  const has = (file: string) => files.has(file.toLowerCase())
  const text = (file: string): string =>
    files
      .get(file.toLowerCase())
      ?.toString("latin1")
      .replace(/^\xef\xbb\xbf/, "") ?? fail(`${file} is missing`)
  const inis = new Map<string, { parsed: Map<string, Map<string, string>>; twice: Set<string> }>()
  const ini = (file: string) => {
    let read = inis.get(file)
    if (!read) {
      const body = has(file) || file !== "setup.ini" ? text(file) : ""
      read = { parsed: parseIni(body), twice: repeatedKeys(body) }
      inis.set(file, read)
    }
    return read
  }
  const str = (file: string, section: string, key: string): string | undefined => {
    const { parsed, twice } = ini(file)
    if (twice.has(`${section}.${key}`))
      warn(`${file} has ${section}.${key} more than once; read the last`)
    return parsed.get(section)?.get(key) || undefined
  }
  const num = (file: string, section: string, key: string): number => {
    const raw = str(file, section, key)
    const v = atof(raw)
    if (!Number.isFinite(v)) fail(`${file} has no usable ${section}.${key}`)
    if (!clean(raw!, v)) warn(`${file} ${section}.${key} is "${raw}"; read as ${v}`)
    return v
  }
  const point = (file: string, section: string, key: string): Point => {
    const raw = (str(file, section, key) ?? "").split(",")
    const v = raw.map(atof)
    if (v.length !== 3 || !v.every(Number.isFinite)) fail(`${file} has no usable ${section}.${key}`)
    if (!v.every((x, i) => clean(raw[i]!, x)))
      warn(`${file} ${section}.${key} is "${raw.join(",")}"; read as ${v.join(",")}`)
    return v as Point
  }
  const sections = (file: string, pattern: RegExp) =>
    [...ini(file).parsed.keys()].filter((s) => pattern.test(s))
  const curve = (file: string): Lut => {
    const body = text(file)
    try {
      return parseLut(body, file, warn)
    } catch (e) {
      return fail(reason(e))
    }
  }
  const choices = (file: string): RatioChoice[] => {
    const out: RatioChoice[] = []
    for (const raw of text(file).split(/\r?\n/)) {
      // "//" belongs to a label ("14//36"): only ";" starts a comment here.
      const line = raw.split(";")[0]!.trim()
      if (!line) continue
      const bar = line.indexOf("|")
      const ratio = atof(line.slice(bar + 1))
      if (bar < 0 || !(ratio > 0) || !Number.isFinite(ratio))
        fail(`${file} has a line that isn't a ratio: ${raw.trim()}`)
      if (!clean(line.slice(bar + 1), ratio)) warn(`${file} line ${line} read as ratio ${ratio}`)
      out.push({ label: line.slice(0, bar).trim(), ratio })
    }
    return out.length > 0 ? out : fail(`${file} has no ratios`)
  }
  /** A setting setup.ini offers from MIN to MAX; none when it doesn't, or names a range that runs nowhere. */
  const range = (section: string): Range | undefined => {
    if (!ini("setup.ini").parsed.has(section)) return undefined
    const missing = ["MIN", "MAX", "STEP"].filter((k) => str("setup.ini", section, k) === undefined)
    if (missing.length) {
      warn(`setup.ini ${section} has no ${missing.join(" or ")}; left out`)
      return undefined
    }
    // A setting the setup can't be read for is left out, not the car refused:
    // the car runs on as its files set it.
    const raw = ["MIN", "MAX", "STEP"].map((k) => str("setup.ini", section, k)!)
    const [min, max, step] = raw.map(atof) as [number, number, number]
    if (![min, max, step].every(Number.isFinite)) {
      warn(`setup.ini ${section} has a MIN, MAX or STEP that isn't a number; left out`)
      return undefined
    }
    for (const [i, k] of ["MIN", "MAX", "STEP"].entries())
      if (!clean(raw[i]!, [min, max, step][i]!))
        warn(`setup.ini ${section}.${k} is "${raw[i]}"; read as ${[min, max, step][i]}`)
    // A step too fine to count through is no setup's, and would never end.
    if (min <= max && step > 0 && (max - min) / step <= MOST_STEPS && min + step !== min)
      return { setting: section, min, max, step }
    warn(`setup.ini ${section} runs from ${min} to ${max} in steps of ${step}; left out`)
    return undefined
  }
  const setting = (section: string, own: number): RatioSetting => {
    const file = section ? str("setup.ini", section, "RATIOS") : undefined
    if (!file) return { choices: [{ label: "", ratio: own }], own, default: 0, snapped: false }
    const list = choices(file)
    const at = nearest(list.map((c) => Math.abs(c.ratio - own)))
    return { setting: section, choices: list, own, default: at, snapped: list[at]!.ratio !== own }
  }

  const count = num("drivetrain.ini", "GEARS", "COUNT")
  if (!Number.isInteger(count) || count < 1) fail(`drivetrain.ini has ${count} gears`)
  const own = Array.from({ length: count }, (_, i) =>
    num("drivetrain.ini", "GEARS", `GEAR_${i + 1}`),
  )
  const useSets =
    str("setup.ini", "GEARS", "USE_GEARSET") !== undefined &&
    num("setup.ini", "GEARS", "USE_GEARSET") === 1
  const sets: GearSet[] = []
  if (useSets) {
    for (const s of sections("setup.ini", /^GEAR_SET_\d+$/)) {
      const gearKeys = [...ini("setup.ini").parsed.get(s)!.keys()].filter((k) =>
        /^GEAR_\d+$/.test(k),
      )
      if (gearKeys.length < count) {
        warn(`setup.ini ${s} has ${gearKeys.length} gears and the car ${count}; left out`)
        continue
      }
      if (gearKeys.length > count)
        warn(
          `setup.ini ${s} has ${gearKeys.length} gears and the car ${count}; read its first ${count}`,
        )
      sets.push({
        name: str("setup.ini", s, "NAME") ?? s,
        ratios: own.map((_, g) => num("setup.ini", s, `GEAR_${g + 1}`)),
      })
    }
  }
  let gears: Gears
  if (sets.length > 0) {
    const at = nearest(sets.map((s) => s.ratios.reduce((d, r, i) => d + Math.abs(r - own[i]!), 0)))
    const snapped = sets[at]!.ratios.some((r, i) => r !== own[i])
    gears = { kind: "sets", sets, own, default: at, snapped }
  } else if (useSets) {
    if (own.some((_, i) => str("setup.ini", `GEAR_${i + 1}`, "RATIOS")))
      warn("setup.ini turns gear sets on and lists none; its per-gear choices left out")
    gears = { kind: "each", gears: own.map((r) => setting("", r)) }
  } else {
    gears = { kind: "each", gears: own.map((r, i) => setting(`GEAR_${i + 1}`, r)) }
  }

  const version = num("tyres.ini", "HEADER", "VERSION")
  if (version < 10) fail(`tyres.ini is version ${version}; only 10 and later are simulated`)
  const compound = str("tyres.ini", "COMPOUND_DEFAULT", "INDEX")
    ? num("tyres.ini", "COMPOUND_DEFAULT", "INDEX")
    : 0
  const tire = (axle: "FRONT" | "REAR"): Tire => {
    const s = compound === 0 ? axle : `${axle}_${compound}`
    const n = (key: string) => num("tyres.ini", s, key)
    // Inline as "(load=grip|load=grip)", or the name of a .lut file.
    const table = (key: string): Lut | undefined => {
      const raw = str("tyres.ini", s, key)
      if (!raw) return undefined
      const inline = /^\((.*)\)$/.exec(raw)
      if (!inline) {
        if (/\.lut$/i.test(raw) && has(raw)) return curve(raw)
        return fail(
          `tyres.ini ${s}.${key} is "${raw}": neither a table in parentheses nor a .lut file the car has`,
        )
      }
      const lines = inline[1]!.split("|").map((p) => p.replace("=", "|"))
      try {
        return parseLut(lines.join("\n"), `tyres.ini ${s}.${key}`, warn)
      } catch (e) {
        return fail(reason(e))
      }
    }
    const dx = table("DX_CURVE")
    const dy = table("DY_CURVE")
    return {
      radius: n("RADIUS"),
      width: n("WIDTH"),
      dxRef: n("DX_REF"),
      dyRef: n("DY_REF"),
      fz0: n("FZ0"),
      lsExpX: n("LS_EXPX"),
      lsExpY: n("LS_EXPY"),
      rollingResistance0: n("ROLLING_RESISTANCE_0"),
      rollingResistance1: n("ROLLING_RESISTANCE_1"),
      frictionLimitAngle: n("FRICTION_LIMIT_ANGLE"),
      angularInertia: n("ANGULAR_INERTIA"),
      rate: n("RATE"),
      falloff: n("FALLOFF_LEVEL"),
      ...(dx ? { dxCurve: dx } : {}),
      ...(dy ? { dyCurve: dy } : {}),
    }
  }

  const wings = sections("aero.ini", /^WING_\d+$/).map((s): Wing => {
    const named = (key: string): Lut | undefined => {
      const file = str("aero.ini", s, key)
      if (!file) return undefined
      const constant = Number(file)
      if (Number.isFinite(constant)) {
        warn(`aero.ini ${s}.${key} is ${file}, not a file; read as that value everywhere`)
        return { x: [0], y: [constant] }
      }
      if (has(file)) return curve(file)
      warn(`aero.ini ${s}.${key} names ${file}, which isn't there; read as no curve`)
      return undefined
    }
    const gain = (key: string): number => {
      if (str("aero.ini", s, key) === undefined) {
        warn(`aero.ini ${s} has no ${key}; read as 0`)
        return 0
      }
      return num("aero.ini", s, key)
    }
    const setting = range(s)
    const position = point("aero.ini", s, "POSITION")
    return {
      name: str("aero.ini", s, "NAME") ?? s,
      position,
      chord: num("aero.ini", s, "CHORD"),
      span: num("aero.ini", s, "SPAN"),
      angle: num("aero.ini", s, "ANGLE"),
      clGain: gain("CL_GAIN"),
      cdGain: gain("CD_GAIN"),
      cl: named("LUT_AOA_CL"),
      cd: named("LUT_AOA_CD"),
      clHeight: named("LUT_GH_CL"),
      cdHeight: named("LUT_GH_CD"),
      ...(setting ? { setting } : {}),
    }
  })
  const aeroWings = new Set(sections("aero.ini", /^WING_\d+$/))
  for (const s of sections("setup.ini", /^WING_\d+$/))
    if (!aeroWings.has(s)) warn(`setup.ini sets ${s}, which aero.ini doesn't have; left out`)
  if (sections("aero.ini", /^DYNAMIC_CONTROLLER_\d+$/).length > 0)
    warn(
      "aero.ini has dynamic controllers, which move wings as the car runs; read at their static angles",
    )

  const unread = [...files.keys()].filter((f) =>
    /^(ers|kers)\.ini$|^ctrl_(turbo|wastegate)\w*\.ini$/.test(f),
  )
  if (unread.length > 0)
    warn(`has ${unread.join(", ")}, which change power as the car runs; read without them`)

  const turbos = sections("engine.ini", /^TURBO_\d+$/).map((s) => ({
    maxBoost: num("engine.ini", s, "MAX_BOOST"),
    wastegate: num("engine.ini", s, "WASTEGATE"),
    referenceRpm: num("engine.ini", s, "REFERENCE_RPM"),
    gamma: num("engine.ini", s, "GAMMA"),
  }))

  // Points are from the wheel's center: x toward the car's middle, y up, z ahead.
  const at = (key: string, axle: string) => point("suspensions.ini", axle, key)
  // An arm in front view: from its pivots' axis, where it passes the outer joint, to that joint.
  const arm = (axle: string, which: "TOP" | "BOTTOM"): Line => {
    const outer = at(`WBTYRE_${which}`, axle)
    const [f, r] = [at(`WBCAR_${which}_FRONT`, axle), at(`WBCAR_${which}_REAR`, axle)]
    const t = f[2] === r[2] ? 0.5 : (outer[2] - f[2]) / (r[2] - f[2])
    const inner: Xy = [f[0] + t * (r[0] - f[0]), f[1] + t * (r[1] - f[1])]
    return { at: inner, dir: [outer[0] - inner[0], outer[1] - inner[1]] }
  }
  const rollCenterOf = (axle: "FRONT" | "REAR", radius: number, track: number): number => {
    const type = str("suspensions.ini", axle, "TYPE")
    let h: number
    if (type === "DWB") h = rollCenter(arm(axle, "BOTTOM"), arm(axle, "TOP"), radius, track)
    else if (type === "STRUT") {
      // The strut's top turns about its mount, across the strut.
      const [top, foot] = [at("STRUT_CAR", axle), at("STRUT_TYRE", axle)]
      const across: Line = { at: [top[0], top[1]], dir: [top[1] - foot[1], foot[0] - top[0]] }
      h = rollCenter(arm(axle, "BOTTOM"), across, radius, track)
    } else if (type === "AXLE" && axle === "REAR") {
      // Points from the axle's center, x across the car. A link angled in
      // locates it sideways (a Panhard rod, a Watt's link, an A-arm), at its
      // height in the middle; trailing links barely angle in. With none, leaf
      // springs do, at about the axle's own height.
      const count = num("suspensions.ini", "AXLE", "LINK_COUNT")
      if (!(Number.isInteger(count) && count >= 0))
        fail(`suspensions.ini has an AXLE.LINK_COUNT of ${count}`)
      const heights: number[] = []
      for (let i = 0; i < count; i++) {
        const [c, a] = [at(`J${i}_CAR`, "AXLE"), at(`J${i}_AXLE`, "AXLE")]
        if (2 * Math.abs(a[0] - c[0]) > Math.abs(a[2] - c[2]))
          heights.push(c[1] - (c[0] * (a[1] - c[1])) / (a[0] - c[0]))
      }
      h = radius + (heights.length ? heights.reduce((x, y) => x + y) / heights.length : 0)
    } else return fail(`suspensions.ini has a ${axle}.TYPE of ${type}`)
    // The library's run from -0.16 m to 0.27 m; past half the track, the points are wrong.
    if (!(Math.abs(h) <= track / 2))
      fail(`suspensions.ini ${axle} has arms that give no roll center within half its track`)
    return h
  }
  const suspension = (axle: "FRONT" | "REAR", radius: number): Suspension => {
    const track = num("suspensions.ini", axle, "TRACK")
    if (!(track > 0)) fail(`suspensions.ini has a ${axle}.TRACK of ${track}`)
    const s = {
      track,
      spring: num("suspensions.ini", axle, "SPRING_RATE"),
      arb: num("suspensions.ini", "ARB", axle),
      hubMass: num("suspensions.ini", axle, "HUB_MASS"),
      rollCenter: rollCenterOf(axle, radius, track),
    }
    if (!(s.spring >= 0 && s.arb >= 0 && s.hubMass >= 0))
      fail(`suspensions.ini has a ${axle} spring, bar or hub mass below none`)
    return s
  }
  const drive = str("drivetrain.ini", "TRACTION", "TYPE")
  const tires = { front: tire("FRONT"), rear: tire("REAR") }
  for (const [axle, t] of Object.entries(tires)) {
    if (!(t.rate > 0)) fail(`tyres.ini has a ${axle} tire with a RATE of ${t.rate}`)
    // Above 1 a locked wheel would out-brake its own brake, past the solver's bound.
    if (!(t.falloff > 0 && t.falloff <= 1))
      fail(`tyres.ini has a ${axle} tire with a FALLOFF_LEVEL of ${t.falloff}`)
  }
  const axles = {
    front: suspension("FRONT", tires.front.radius),
    rear: suspension("REAR", tires.rear.radius),
  }
  // Nothing then holds the body against roll, or nothing rolls.
  if (axles.front.spring + axles.front.arb + axles.rear.spring + axles.rear.arb === 0)
    fail("suspensions.ini has no spring or bar at either end")
  const mass = num("car.ini", "BASIC", "TOTALMASS")
  if (!(mass > 2 * (axles.front.hubMass + axles.rear.hubMass)))
    fail(`car.ini has a TOTALMASS of ${mass}, no more than its hubs'`)
  // Read as each wheel's center being BASEY below the center of gravity, as
  // the wheels' places in recorded replays bear out.
  const cgHeight =
    (tires.front.radius -
      num("suspensions.ini", "FRONT", "BASEY") +
      tires.rear.radius -
      num("suspensions.ini", "REAR", "BASEY")) /
    2
  const consumption = str("car.ini", "FUEL", "CONSUMPTION") && num("car.ini", "FUEL", "CONSUMPTION")
  if (typeof consumption === "number" && !(consumption >= 0))
    fail(`car.ini has a FUEL.CONSUMPTION of ${consumption}`)
  const brakes = {
    maxTorque: num("brakes.ini", "DATA", "MAX_TORQUE"),
    frontShare: num("brakes.ini", "DATA", "FRONT_SHARE"),
  }
  if (!(brakes.maxTorque >= 0)) fail(`brakes.ini has a MAX_TORQUE of ${brakes.maxTorque}`)
  if (!(brakes.frontShare >= 0 && brakes.frontShare <= 1))
    fail(`brakes.ini has a FRONT_SHARE of ${brakes.frontShare}; a share runs from 0 to 1`)
  const absPresent =
    has("electronics.ini") && str("electronics.ini", "ABS", "PRESENT") !== undefined
      ? num("electronics.ini", "ABS", "PRESENT")
      : 0
  if (absPresent !== 0 && absPresent !== 1)
    warn(`electronics.ini ABS.PRESENT is ${absPresent}; read as present`)
  return {
    name,
    mass,
    fuel: {
      liters: num("car.ini", "FUEL", "FUEL"),
      max: num("car.ini", "FUEL", "MAX_FUEL"),
      ...(typeof consumption === "number" ? { consumption } : {}),
    },
    ranges: {
      ...(range("FRONT_BIAS") ? { frontBias: range("FRONT_BIAS")! } : {}),
      ...(range("FUEL") ? { fuel: range("FUEL")! } : {}),
    },
    frontWeight: num("suspensions.ini", "BASIC", "CG_LOCATION"),
    wheelbase: num("suspensions.ini", "BASIC", "WHEELBASE"),
    cgHeight,
    drive:
      drive === "FWD" || drive === "RWD"
        ? drive
        : drive?.startsWith("AWD")
          ? "AWD"
          : fail(`drivetrain.ini has a drive type this doesn't know: ${drive}`),
    engine: {
      torque: curve(
        str("engine.ini", "HEADER", "POWER_CURVE") ?? fail("engine.ini names no POWER_CURVE"),
      ),
      limiter: num("engine.ini", "ENGINE_DATA", "LIMITER"),
      idle: num("engine.ini", "ENGINE_DATA", "MINIMUM"),
      inertia: num("engine.ini", "ENGINE_DATA", "INERTIA"),
      turbos,
    },
    gears,
    final: setting("FINAL_GEAR_RATIO", num("drivetrain.ini", "GEARS", "FINAL")),
    shiftUpMs: num("drivetrain.ini", "GEARBOX", "CHANGE_UP_TIME"),
    gearboxInertia: num("drivetrain.ini", "GEARBOX", "INERTIA"),
    wings,
    tires,
    suspension: axles,
    brakes,
    abs: absPresent !== 0,
    warnings,
  }
}

/**
 * `x|y` lines and `;` comments. Where the game's reading of a line isn't
 * known, it reads one way and tells `note`: a line without a `|` is skipped, a
 * number runs to the first character that can't continue it (`0.0.91` is 0),
 * and points out of order are sorted. Throws naming `file` when a line has no
 * number or no point reads.
 */
export function parseLut(
  text: string,
  file: string,
  note: (message: string) => void = () => {},
): Lut {
  const points: [number, number][] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.split(";")[0]!.trim()
    if (!line) continue
    const bar = line.indexOf("|")
    if (bar < 0) {
      note(`${file} line ${line} has no |; skipped`)
      continue
    }
    const a = atof(line.slice(0, bar))
    const b = atof(line.slice(bar + 1))
    if (!Number.isFinite(a) || !Number.isFinite(b))
      throw new Error(`${file} has a line that isn't a point: ${raw.trim()}`)
    if (!clean(line.slice(0, bar), a) || !clean(line.slice(bar + 1), b))
      note(`${file} line ${line} read as ${a}|${b}`)
    points.push([a, b])
  }
  if (points.length === 0) throw new Error(`${file} has no points`)
  if (points.some((p, i) => i > 0 && p[0] <= points[i - 1]![0])) {
    note(`${file} has points out of order; sorted`)
    points.sort((p, q) => p[0] - q[0])
  }
  return { x: points.map((p) => p[0]), y: points.map((p) => p[1]) }
}

/** C's `atof`: the longest number at the start, ignoring what follows; NaN when there's none. */
function atof(text: string | undefined): number {
  return Number.parseFloat(text ?? "")
}

/** `text` is `value` and nothing else, so reading it took no guess. */
function clean(text: string, value: number): boolean {
  return Number(text.trim()) === value
}

type Point = [number, number, number]
type Xy = [number, number]
interface Line {
  at: Xy
  dir: Xy
}

/**
 * m above the ground: where the line from the contact patch through the arms'
 * instant center crosses the car's middle, in front view.
 */
function rollCenter(a: Line, b: Line, radius: number, track: number): number {
  const cross = a.dir[0] * b.dir[1] - a.dir[1] * b.dir[0]
  // Parallel arms meet at infinity, along them.
  if (Math.abs(cross) <= 1e-12 * Math.hypot(...a.dir) * Math.hypot(...b.dir))
    return (track / 2) * (a.dir[1] / a.dir[0])
  const s = ((b.at[0] - a.at[0]) * b.dir[1] - (b.at[1] - a.at[1]) * b.dir[0]) / cross
  const [x, y] = [a.at[0] + s * a.dir[0], a.at[1] + s * a.dir[1]]
  return ((track / 2) * (y + radius)) / x
}

function reason(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** Straight between points, flat past the ends. */
export function lut(l: Lut, at: number): number {
  const { x, y } = l
  if (at <= x[0]!) return y[0]!
  if (at >= x.at(-1)!) return y.at(-1)!
  let i = 1
  while (x[i]! < at) i++
  const t = (at - x[i - 1]!) / (x[i]! - x[i - 1]!)
  return y[i - 1]! + t * (y[i]! - y[i - 1]!)
}

/** The index of the smallest distance; the first on a tie. */
function nearest(distances: number[]): number {
  let best = 0
  for (const [i, d] of distances.entries()) if (d < distances[best]!) best = i
  return best
}

/** `SECTION.KEY` for each key an ini sets more than once in one section. */
function repeatedKeys(body: string): Set<string> {
  const seen = new Set<string>()
  const twice = new Set<string>()
  let section = ""
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.split(/;|\/\//)[0]!.trim()
    const head = /^\[(.+)\]$/.exec(line)
    if (head) section = head[1]!
    const eq = line.indexOf("=")
    if (head || eq <= 0) continue
    const key = `${section}.${line.slice(0, eq).trim()}`
    if (seen.has(key)) twice.add(key)
    seen.add(key)
  }
  return twice
}
