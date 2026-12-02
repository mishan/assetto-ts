import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { acdKey } from "ac-cardata"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { type Car, CarDataError, carFromFiles, lut, parseLut } from "../src/car.js"
import { loadCar } from "../src/load.js"
import { CAR, tire } from "./support/car-files.js"

// Plain byte arrays, as a browser holds them, not Node Buffers.
const files = (over: Record<string, string | undefined> = {}): Map<string, Uint8Array> =>
  new Map(
    Object.entries({ ...CAR, ...over })
      .filter((e): e is [string, string] => e[1] !== undefined)
      .map(([k, v]) => [k, Uint8Array.from(Buffer.from(v, "latin1"))]),
  )
const read = (over: Record<string, string | undefined> = {}) => carFromFiles("touring", files(over))
const fixed = (ratios: number[]) => ({
  kind: "each",
  gears: ratios.map((r) => ({
    choices: [{ label: "", ratio: r }],
    own: r,
    default: 0,
    snapped: false,
  })),
})
const SETS =
  "[GEARS]\nUSE_GEARSET=1\n[GEAR_SET_0]\nNAME=ZF\nGEAR_1=2.3\nGEAR_2=1.8\nGEAR_3=1.36\n" +
  "[GEAR_SET_1]\nNAME=Getrag\nGEAR_1=2.9\nGEAR_2=1.8\nGEAR_3=1.238\n"

describe("a car's gearing", () => {
  it("offers each gear's own choices, at the car's own ratio, and fixes a gear the setup can't change", () => {
    const car = read()
    expect(car.gears.kind).toBe("each")
    if (car.gears.kind !== "each") return
    expect(
      car.gears.gears.map((g) => [g.setting, g.choices.map((c) => c.ratio), g.default]),
    ).toEqual([
      ["GEAR_1", [2.923, 2.9], 1],
      [undefined, [1.8], 0],
      ["GEAR_3", [1.389, 1.238, 1.118], 1],
    ])
    expect(car.gears.gears[0]?.choices[0]?.label).toBe("13//38")
    expect([car.final.setting, car.final.choices.map((c) => c.ratio), car.final.default]).toEqual([
      "FINAL_GEAR_RATIO",
      [3.462, 3.385],
      0,
    ])
    expect(car.gears.gears.some((g) => g.snapped)).toBe(false)
  })

  it("keeps the car's own ratio when it isn't a choice, starting from the nearest", () => {
    const car = read({ "3rd.rto": "18//25|1.389\n17//19|1.118\n" })
    const third = car.gears.kind === "each" ? car.gears.gears[2] : undefined
    expect([third?.own, third?.default, third?.snapped]).toEqual([1.238, 1, true])
  })

  it.each([
    [
      "named gear sets, from the one the car runs",
      SETS,
      {
        kind: "sets",
        sets: [
          { name: "ZF", ratios: [2.3, 1.8, 1.36], setting: 0 },
          { name: "Getrag", ratios: [2.9, 1.8, 1.238], setting: 1 },
        ],
        own: [2.9, 1.8, 1.238],
        default: 1,
        snapped: false,
      },
    ],
    [
      "gear sets turned on with none listed, as a fixed gearbox",
      "[GEARS]\nUSE_GEARSET=1\n",
      fixed([2.9, 1.8, 1.238]),
    ],
    ["no setup.ini, as a fixed gearbox", undefined, fixed([2.9, 1.8, 1.238])],
    [
      "gear sets listed but not turned on, as the per-gear choices",
      `${CAR["setup.ini"]!.replace("USE_GEARSET=0", "")}\n` +
        SETS.replace("[GEARS]\nUSE_GEARSET=1\n", ""),
      expect.objectContaining({ kind: "each" }),
    ],
    [
      "two sets alike, from the first",
      `${SETS}[GEAR_SET_2]\nNAME=Copy\nGEAR_1=2.9\nGEAR_2=1.8\nGEAR_3=1.238\n`,
      expect.objectContaining({ kind: "sets", default: 1 }),
    ],
  ])("reads %s", (_, setup, expected) => {
    expect(read({ "setup.ini": setup }).gears).toEqual(expected)
  })

  it("says when the car's own gearbox is none of its sets", () => {
    const gears = read({ "setup.ini": SETS.replace("GEAR_3=1.238", "GEAR_3=1.25") }).gears
    expect(gears.kind === "sets" && [gears.default, gears.snapped]).toEqual([1, true])
  })

  it.each([
    [
      "leaves out a gear set with fewer gears than the car",
      "[GEAR_SET_0]\nGEAR_1=3\nGEAR_2=2\n",
      fixed([2.9, 1.8, 1.238]),
      "setup.ini GEAR_SET_0 has 2 gears and the car 3; left out",
    ],
    [
      "reads a gear set with more gears than the car up to the car's",
      "[GEAR_SET_0]\nGEAR_1=2.9\nGEAR_2=1.8\nGEAR_3=1.238\nGEAR_4=1\n",
      {
        kind: "sets",
        sets: [{ name: "GEAR_SET_0", ratios: [2.9, 1.8, 1.238], setting: 0 }],
        own: [2.9, 1.8, 1.238],
        default: 0,
        snapped: false,
      },
      "setup.ini GEAR_SET_0 has 4 gears and the car 3; read its first 3",
    ],
    [
      "offers no per-gear choices when gear sets are on and none are listed",
      "[GEAR_1]\nRATIOS=1st.rto\n",
      fixed([2.9, 1.8, 1.238]),
      "setup.ini turns gear sets on and lists none; its per-gear choices left out",
    ],
  ])("%s, and says so", (_, sections, gears, warning) => {
    const car = read({ "setup.ini": `[GEARS]\nUSE_GEARSET=1\n${sections}` })
    expect(car.gears).toEqual(gears)
    expect(car.warnings).toEqual([warning])
  })
})

describe("a car's data", () => {
  it("reads each wing with its gains, position and the curves it names, the default compound, and the rest", () => {
    const car = read()
    expect(
      car.wings.map((w) => [w.name, w.position, w.clGain, w.cdGain, w.clHeight === undefined]),
    ).toEqual([
      ["BODY", [0, 0, 0], 0, 0.318, true],
      ["FRONT", [0, -0.367, 1.67], 0.397, 0.005, false],
    ])
    expect(lut(car.wings[1]!.clHeight!, 0.02)).toBeCloseTo(0.6)
    expect([car.tires.front.dyRef, car.tires.rear.dyRef]).toEqual([1.585, 1.57])
    expect([
      car.mass,
      car.fuel,
      car.frontWeight,
      car.drive,
      car.engine.limiter,
      car.engine.turbos,
    ]).toEqual([1050, { liters: 30, max: 60, consumption: 0.0031 }, 0.582, "FWD", 8500, []])
    expect(car.cgHeight).toBeCloseTo(0.325 + 0.137, 6)
    expect([car.engine.inertia, car.gearboxInertia, car.tires.front.angularInertia]).toEqual([
      0.05, 0.014, 1.45,
    ])
    expect([car.suspension, car.tires.rear.rate, car.tires.rear.falloff]).toEqual([
      {
        // 0.74 m x 0.225 m / 1.6 m, and 0.73 m x 0.225 m / 3.8 m.
        front: {
          track: 1.48,
          spring: 90000,
          arb: 25000,
          hubMass: 24,
          rollCenter: expect.closeTo(0.1040625, 9),
        },
        rear: {
          track: 1.46,
          spring: 70000,
          arb: 8000,
          hubMass: 22,
          rollCenter: expect.closeTo(0.0432237, 6),
        },
      },
      244669,
      0.85,
    ])
    expect(car.warnings).toEqual([])
  })

  /** The rear's TYPE and points swapped for `rear`, and an [AXLE] section added. */
  const rearAs = (rear: string, axle = "") => ({
    "suspensions.ini": `${CAR["suspensions.ini"]!.replace(/\[REAR\][\s\S]*$/, "")}[REAR]\nBASEY=-0.130\nTRACK=1.46\nSPRING_RATE=70000\nHUB_MASS=22\n${rear}\n${axle ? `[AXLE]\n${axle}\n` : ""}`,
  })
  it.each([
    [
      "parallel arms, a tenth down toward the middle, below the ground by half the track's tenth",
      rearAs(
        "TYPE=DWB\nWBCAR_TOP_FRONT=0.5,0.16,0.2\nWBCAR_TOP_REAR=0.5,0.16,-0.2\nWBTYRE_TOP=0.1,0.2,0\n" +
          "WBCAR_BOTTOM_FRONT=0.5,-0.14,0.2\nWBCAR_BOTTOM_REAR=0.5,-0.14,-0.2\nWBTYRE_BOTTOM=0.1,-0.1,0",
      ),
      -0.073,
    ],
    [
      "a solid axle on a Panhard rod, at the rod's height in the middle",
      rearAs(
        "TYPE=AXLE",
        "LINK_COUNT=2\nJ0_CAR=0.5,-0.1,0.5\nJ0_AXLE=0.5,-0.1,0\nJ1_CAR=-0.5,0,0\nJ1_AXLE=0.3,0.1,0",
      ),
      0.325 + 0.0625,
    ],
    [
      "a solid axle on a narrow A-arm, at its apex",
      rearAs(
        "TYPE=AXLE",
        "LINK_COUNT=2\nJ0_CAR=0.4,0.3,0.5\nJ0_AXLE=0,0.3,0\nJ1_CAR=-0.4,0.3,0.5\nJ1_AXLE=0,0.3,0",
      ),
      0.325 + 0.3,
    ],
    [
      "a solid axle on leaf springs, at the axle",
      rearAs(
        "TYPE=AXLE",
        "LINK_COUNT=1\nJ0_CAR=0.5,-0.1,0.5\nJ0_AXLE=0.5,-0.1,0\nJ1_CAR=-0.5,0,0\nJ1_AXLE=0.5,0.1,0",
      ),
      0.325,
    ],
  ])("puts the roll center of %s", (_, over, height) => {
    expect(read(over).suspension.rear.rollCenter).toBeCloseTo(height, 9)
  })

  it.each([
    [
      "no default compound, as the first",
      { "tyres.ini": CAR["tyres.ini"]!.replace("[COMPOUND_DEFAULT]\nINDEX=1", "") },
      1.5,
    ],
    [
      "a byte-order mark before the first section",
      { "tyres.ini": `\xef\xbb\xbf${CAR["tyres.ini"]}` },
      1.585,
    ],
    [
      "a file named in another case",
      { "tyres.ini": undefined, "TYRES.INI": CAR["tyres.ini"] },
      1.585,
    ],
  ])("reads tires with %s", (_, over, grip) => {
    expect(read(over).tires.front.dyRef).toBe(grip)
  })

  it.each([
    ["written inline", "DY_CURVE=(0=2|5000=1)", {}],
    ["in the file it names", "DY_CURVE=grip.lut", { "grip.lut": "0|2\n5000|1\n" }],
  ])("reads a tire's grip by load from a table %s", (_, line, more) => {
    const car = read({
      "tyres.ini": CAR["tyres.ini"]!.replace("[FRONT_1]", `[FRONT_1]\n${line}`),
      ...more,
    })
    expect(lut(car.tires.front.dyCurve!, 2500)).toBeCloseTo(1.5)
    expect([car.tires.front.dxCurve, car.tires.rear.dyCurve, car.warnings]).toEqual([
      undefined,
      undefined,
      [],
    ])
  })

  it("reads the angles the setup offers each wing, by the aero.ini wing its section names", () => {
    expect(read().wings.map((w) => w.setting)).toEqual([
      undefined,
      { setting: "WING_1", min: 0, max: 10, step: 1 },
    ])
  })

  it("says when the setup sets a wing aero.ini doesn't have", () => {
    const car = read({ "setup.ini": `${CAR["setup.ini"]}\n[WING_7]\nMIN=0\nMAX=5\nSTEP=1` })
    expect(car.warnings).toEqual(["setup.ini sets WING_7, which aero.ini doesn't have; left out"])
  })

  it("reads the brake balance and fuel the setup offers", () => {
    expect(read().ranges).toEqual({
      frontBias: { setting: "FRONT_BIAS", min: 70, max: 85, step: 1 },
      fuel: { setting: "FUEL", min: 1, max: 60, step: 1 },
    })
  })

  it.each([
    ["a setup that offers neither", "[GEARS]\nUSE_GEARSET=0", {}, []],
    [
      "a range that runs nowhere",
      "[FRONT_BIAS]\nMIN=85\nMAX=70\nSTEP=1",
      {},
      ["setup.ini FRONT_BIAS runs from 85 to 70 in steps of 1; left out"],
    ],
    [
      "a range with a value that isn't a number",
      "[FUEL]\nMIN=5\nMAX=unknown\nSTEP=1",
      {},
      ["setup.ini FUEL has a MIN, MAX or STEP that isn't a number; left out"],
    ],
    [
      "a range of steps too fine to count",
      "[FUEL]\nMIN=10\nMAX=11\nSTEP=1e-16",
      {},
      ["setup.ini FUEL runs from 10 to 11 in steps of 1e-16; left out"],
    ],
    [
      "a range missing its step",
      "[FUEL]\nMIN=5\nMAX=60",
      {},
      ["setup.ini FUEL has no STEP; left out"],
    ],
  ])("reads no ranges from %s", (_, setup, ranges, warnings) => {
    const car = read({ "setup.ini": setup })
    expect([car.ranges, car.warnings]).toEqual([ranges, warnings])
  })

  it.each([
    ["no electronics.ini", undefined, false],
    ["ABS not present", "[ABS]\nPRESENT=0\n", false],
    ["ABS present", "[ABS]\nPRESENT=1\n", true],
    ["no [ABS]", "[TC]\nPRESENT=1\n", false],
  ])("reads ABS from %s", (_, electronics, abs) => {
    const car = read({ "electronics.ini": electronics })
    expect([car.abs, car.warnings]).toEqual([abs, []])
  })

  it("reads an ABS value other than 0 or 1 as present, and says so", () => {
    const car = read({ "electronics.ini": "[ABS]\nPRESENT=2\n" })
    expect([car.abs, car.warnings]).toEqual([
      true,
      ["electronics.ini ABS.PRESENT is 2; read as present"],
    ])
  })

  it.each([
    ["AWD2", "AWD"],
    ["RWD", "RWD"],
  ])("reads drive type %s as %s", (type, drive) => {
    expect(
      read({ "drivetrain.ini": CAR["drivetrain.ini"]!.replace("TYPE=FWD", `TYPE=${type}`) }).drive,
    ).toBe(drive)
  })

  it("reads each turbo", () => {
    const engine = `${CAR["engine.ini"]}[TURBO_0]\nMAX_BOOST=1.2\nWASTEGATE=1.18\nREFERENCE_RPM=4000\nGAMMA=2.5\n`
    expect(read({ "engine.ini": engine }).engine.turbos).toEqual([
      { maxBoost: 1.2, wastegate: 1.18, referenceRpm: 4000, gamma: 2.5 },
    ])
  })

  it.each([
    [
      "numbers with stray bytes after them",
      { "drivetrain.ini": CAR["drivetrain.ini"]!.replace("GEAR_1=2.9", "GEAR_1=2.9Â ") },
      (car: Car) => car.gears.kind === "each" && car.gears.gears[0]!.own,
      2.9,
      ['drivetrain.ini GEARS.GEAR_1 is "2.9\u00c2"; read as 2.9'],
    ],
    [
      "a key set twice, as the last",
      { "car.ini": CAR["car.ini"]!.replace("TOTALMASS=1050", "TOTALMASS=885\nTOTALMASS=955") },
      (car: Car) => car.mass,
      955,
      ["car.ini has BASIC.TOTALMASS more than once; read the last"],
    ],
    [
      "a key set once and commented out once, without a warning",
      { "car.ini": CAR["car.ini"]!.replace("TOTALMASS=1050", "//TOTALMASS=885\nTOTALMASS=1050") },
      (car: Car) => car.mass,
      1050,
      [],
    ],
    [
      "a blank gain, as none",
      { "aero.ini": CAR["aero.ini"]!.replace("CD_GAIN=0.005", "CD_GAIN= ; to do") },
      (car: Car) => car.wings[1]!.cdGain,
      0,
      ["aero.ini WING_1 has no CD_GAIN; read as 0"],
    ],
    [
      "power-changing systems it doesn't model, without them",
      { "ers.ini": "[HEADER]\n", "ctrl_turbo0.ini": "[HEADER]\n" },
      (car: Car) => car.engine.turbos,
      [],
      ["has ers.ini, ctrl_turbo0.ini, which change power as the car runs; read without them"],
    ],
    [
      "a curve a wing names that isn't there, as none",
      { "front_gh.lut": undefined },
      (car: Car) => car.wings[1]!.clHeight,
      undefined,
      ["aero.ini WING_1.LUT_GH_CL names front_gh.lut, which isn't there; read as no curve"],
    ],
    [
      "a number where a wing's curve belongs, as that value",
      { "aero.ini": CAR["aero.ini"]!.replace("LUT_GH_CL=front_gh.lut", "LUT_GH_CL=1.00") },
      (car: Car) => lut(car.wings[1]!.clHeight!, 0.05),
      1,
      ["aero.ini WING_1.LUT_GH_CL is 1.00, not a file; read as that value everywhere"],
    ],
    [
      "a wing with no drag gain, as 0",
      { "aero.ini": CAR["aero.ini"]!.replace("CD_GAIN=0.005", "") },
      (car: Car) => car.wings[1]!.cdGain,
      0,
      ["aero.ini WING_1 has no CD_GAIN; read as 0"],
    ],
    [
      "wings numbered with a gap, all of them",
      { "aero.ini": CAR["aero.ini"]!.replace("[WING_1]", "[WING_3]") },
      (car: Car) => car.wings.map((w) => w.name),
      ["BODY", "FRONT"],
      ["setup.ini sets WING_1, which aero.ini doesn't have; left out"],
    ],
    [
      "wings a controller moves, at their static angles",
      { "aero.ini": `${CAR["aero.ini"]}\n[DYNAMIC_CONTROLLER_0]\nWING=1\n` },
      (car: Car) => car.wings[1]!.angle,
      0,
      [
        "aero.ini has dynamic controllers, which move wings as the car runs; read at their static angles",
      ],
    ],
  ])("reads %s, and says so where it's a guess", (_, over, pick, value, warnings) => {
    const car = read(over)
    expect(pick(car)).toEqual(value)
    expect(car.warnings).toEqual(warnings)
  })

  it.each<[string, Record<string, string | undefined>, RegExp]>([
    [
      "tires older than version 10",
      { "tyres.ini": "[HEADER]\nVERSION=7\n" },
      /tyres\.ini is version 7/,
    ],
    [
      "a torque curve engine.ini names but the car lacks",
      { "power.lut": undefined },
      /power\.lut is missing/,
    ],
    ["a torque curve with no points", { "power.lut": "; nothing\n" }, /power\.lut has no points/],
    [
      "a curve line that isn't a number",
      { "power.lut": "abc|1\n" },
      /power\.lut has a line that isn't a point: abc\|1/,
    ],
    [
      "a malformed line in a ratio file the setup uses",
      { "3rd.rto": "18//25|fast\n" },
      /3rd\.rto has a line that isn't a ratio: 18\/\/25\|fast/,
    ],
    [
      "a ratio too large to be a number",
      { "3rd.rto": "18//25|1e999\n" },
      /3rd\.rto has a line that isn't a ratio: 18\/\/25\|1e999/,
    ],
    [
      "a ratio file the setup names but the car lacks",
      { "3rd.rto": undefined },
      /3rd\.rto is missing/,
    ],
    [
      "no gears",
      { "drivetrain.ini": CAR["drivetrain.ini"]!.replace("COUNT=3", "COUNT=0") },
      /drivetrain\.ini has 0 gears/,
    ],
    [
      "a drive type it doesn't know",
      { "drivetrain.ini": CAR["drivetrain.ini"]!.replace("TYPE=FWD", "TYPE=HOVER") },
      /drivetrain\.ini has a drive type this doesn't know: HOVER/,
    ],
    [
      "a number missing",
      { "car.ini": "[BASIC]\n[FUEL]\nFUEL=30\nMAX_FUEL=60\n" },
      /car\.ini has no usable BASIC\.TOTALMASS/,
    ],
    [
      "a fuel consumption below none",
      { "car.ini": CAR["car.ini"]!.replace("CONSUMPTION=0.0031", "CONSUMPTION=-0.003") },
      /car\.ini has a FUEL\.CONSUMPTION of -0\.003/,
    ],
    [
      "a brake share past 1",
      { "brakes.ini": CAR["brakes.ini"]!.replace("FRONT_SHARE=0.78", "FRONT_SHARE=1.2") },
      /brakes\.ini has a FRONT_SHARE of 1\.2; a share runs from 0 to 1/,
    ],
    [
      "a brake torque below none",
      { "brakes.ini": CAR["brakes.ini"]!.replace("MAX_TORQUE=2250", "MAX_TORQUE=-5") },
      /brakes\.ini has a MAX_TORQUE of -5/,
    ],
    [
      "a suspension it doesn't know",
      rearAs("TYPE=MAGIC"),
      /suspensions\.ini has a REAR\.TYPE of MAGIC/,
    ],
    [
      "a solid axle at the front",
      {
        "suspensions.ini": `${CAR["suspensions.ini"]!.replace("[FRONT]\nTYPE=DWB", "[FRONT]\nTYPE=AXLE")}[AXLE]\nLINK_COUNT=0\n`,
      },
      /suspensions\.ini has a FRONT\.TYPE of AXLE/,
    ],
    [
      "a count of links that isn't one",
      rearAs("TYPE=AXLE", "LINK_COUNT=2.5"),
      /suspensions\.ini has an AXLE\.LINK_COUNT of 2\.5/,
    ],
    [
      "arms meeting just inside the wheel",
      rearAs(
        "TYPE=DWB\nWBCAR_TOP_FRONT=0.11,0.1,0.2\nWBCAR_TOP_REAR=0.11,0.1,-0.2\nWBTYRE_TOP=0.1,0.2,0\n" +
          "WBCAR_BOTTOM_FRONT=0.5,-0.1,0.2\nWBCAR_BOTTOM_REAR=0.5,-0.1,-0.2\nWBTYRE_BOTTOM=0.1,-0.1,0",
      ),
      /suspensions\.ini REAR has arms that give no roll center within half its track/,
    ],
    [
      "a strut without its top",
      { "suspensions.ini": CAR["suspensions.ini"]!.replace("STRUT_CAR=0.2,0.5,0", "") },
      /suspensions\.ini has no usable REAR\.STRUT_CAR/,
    ],
    [
      "upright arms, that meet nowhere a roll center can be",
      rearAs(
        "TYPE=DWB\nWBCAR_TOP_FRONT=0.1,0.3,0.2\nWBCAR_TOP_REAR=0.1,0.3,-0.2\nWBTYRE_TOP=0.1,0.2,0\n" +
          "WBCAR_BOTTOM_FRONT=0.1,-0.2,0.2\nWBCAR_BOTTOM_REAR=0.1,-0.2,-0.2\nWBTYRE_BOTTOM=0.1,-0.1,0",
      ),
      /suspensions\.ini REAR has arms that give no roll center within half its track/,
    ],
    [
      "a track of none",
      { "suspensions.ini": CAR["suspensions.ini"]!.replace("TRACK=1.48", "TRACK=0") },
      /suspensions\.ini has a FRONT\.TRACK of 0/,
    ],
    [
      "a bar below none",
      { "suspensions.ini": CAR["suspensions.ini"]!.replace("REAR=8000", "REAR=-1") },
      /suspensions\.ini has a REAR spring, bar or hub mass below none/,
    ],
    [
      "no spring or bar at either end",
      {
        "suspensions.ini": CAR["suspensions.ini"]!.replace(
          /SPRING_RATE=\d+/g,
          "SPRING_RATE=0",
        ).replace(/(FRONT|REAR)=\d+\n/g, "$1=0\n"),
      },
      /suspensions\.ini has no spring or bar at either end/,
    ],
    [
      "hubs as heavy as the car",
      { "suspensions.ini": CAR["suspensions.ini"]!.replace("HUB_MASS=24", "HUB_MASS=600") },
      /car\.ini has a TOTALMASS of 1050, no more than its hubs'/,
    ],
    [
      "a tire with no vertical stiffness",
      { "tyres.ini": CAR["tyres.ini"]!.replace(/(\[REAR_1\][^[]*)RATE=244669/, "$1RATE=0") },
      /tyres\.ini has a rear tire with a RATE of 0/,
    ],
    ...[
      ["no grip", "0"],
      ["more grip than its peak", "1.2"],
    ].map(
      ([what, level]) =>
        [
          `a tire that keeps ${what} sliding`,
          {
            "tyres.ini": CAR["tyres.ini"]!.replace(
              /(\[FRONT_1\][^[]*)FALLOFF_LEVEL=0\.85/,
              `$1FALLOFF_LEVEL=${level}`,
            ),
          },
          new RegExp(`tyres\\.ini has a front tire with a FALLOFF_LEVEL of ${level}`),
        ] satisfies [string, Record<string, string | undefined>, RegExp],
    ),
    ...["1.7", "(0=2|5000=1", "grip.lut"].map(
      (value) =>
        [
          `a grip table that is ${value}`,
          { "tyres.ini": CAR["tyres.ini"]!.replace("[FRONT_1]", `[FRONT_1]\nDY_CURVE=${value}`) },
          /tyres\.ini FRONT_1\.DY_CURVE is .*: neither a table in parentheses nor a \.lut file the car has/,
        ] satisfies [string, Record<string, string | undefined>, RegExp],
    ),
  ])("refuses %s, naming the car and the file", (_, over, message) => {
    expect(() => read(over)).toThrow(CarDataError)
    expect(() => read(over)).toThrow(new RegExp(`^touring: ${message.source}`))
  })
})

describe("curves", () => {
  it.each([
    [-5, 82],
    [2000, 146],
    [8500, 238],
    [9000, 238],
  ])("at %d reads %d, straight between points and flat past the ends", (x, y) => {
    expect(lut(parseLut("0|82\n4000|210\n8500|238\n", "power.lut"), x)).toBeCloseTo(y)
  })

  it("skips lines without a point, reads numbers to their first stray character, and sorts points, telling each", () => {
    const notes: string[] = []
    expect(
      parseLut("0\n8|0.0.91\n0.075|0.95 ; note\n0.07|0.9\n", "wing.lut", (m) => notes.push(m)),
    ).toEqual({
      x: [0.07, 0.075, 8],
      y: [0.9, 0.95, 0],
    })
    expect(notes).toEqual([
      "wing.lut line 0 has no |; skipped",
      "wing.lut line 8|0.0.91 read as 8|0",
      "wing.lut has points out of order; sorted",
    ])
  })
})

describe("every reading the game might not share", () => {
  // Damage the files one value or line at a time, in ways that leave the
  // reader a guess. The car must then name that file in a warning, or be
  // refused: never guess in silence. One at a time, so a warning about one
  // value can't stand in for another. The tires here are one compound, so
  // every number in them is read.
  const used: Record<string, string> = {
    ...CAR,
    "tyres.ini": [
      "[HEADER]\nVERSION=10",
      `${tire("FRONT", 1.585)}\nDY_CURVE=(0=2|5000=1)`,
      tire("REAR", 1.57),
    ].join("\n"),
    "electronics.ini": "[ABS]\nPRESENT=1\n",
  }
  delete used["ratios.rto"]
  const damage = (file: string, body: string): [string, string][] => {
    const out: [string, string][] = []
    for (const m of body.matchAll(/(?<=[=|,])-?[0-9.]+/g)) {
      const at = m.index + m[0].length
      out.push([
        `a stray byte after ${m[0]} at ${m.index}`,
        `${body.slice(0, at)}x${body.slice(at)}`,
      ])
    }
    if (file.endsWith(".lut") || file.endsWith(".rto"))
      out.push(["a line with no |", `${body}\njunk\n`])
    if (file.endsWith(".lut"))
      out.push(["its lines reversed", body.split("\n").reverse().join("\n")])
    return out
  }
  const cases = Object.entries(used).flatMap(([file, body]) =>
    damage(file, body).map(([how, damaged]) => [file, how, damaged] as const),
  )
  it("reads the undamaged files without a warning", () => {
    expect(carFromFiles("touring", files(used)).warnings).toEqual([])
  })
  it.each(cases)("%s with %s", (file, _how, damaged) => {
    let car: Car
    try {
      car = carFromFiles("touring", files({ ...used, [file]: damaged }))
    } catch (e) {
      expect(e).toBeInstanceOf(CarDataError)
      return
    }
    expect(car.warnings.join("\n")).toContain(file)
  })
})

describe("loading a car's folder", () => {
  let dir: string
  beforeAll(async () => {
    dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "ac-lapsim-"))
  })
  afterAll(() => rm(dir, { recursive: true, force: true }))

  const unpack = async (car: string, contents: Map<string, Uint8Array>) => {
    await mkdir(join(car, "data"), { recursive: true })
    for (const [name, body] of contents) await writeFile(join(car, "data", name), body)
  }

  it("reads the archive, not an unpacked folder beside it", async () => {
    const car = join(dir, "both")
    await unpack(car, files({ "car.ini": "[BASIC]\nTOTALMASS=1\n[FUEL]\nFUEL=1\nMAX_FUEL=1\n" }))
    await writeFile(join(car, "data.acd"), pack("both", files()))
    expect((await loadCar(car)).mass).toBe(1050)
  })

  it("reads an archive whose file names are in another case", async () => {
    const car = join(dir, "shouting")
    await mkdir(car)
    const upper = new Map([...files()].map(([k, v]) => [k.toUpperCase(), v]))
    await writeFile(join(car, "data.acd"), pack("shouting", upper))
    expect((await loadCar(car)).mass).toBe(1050)
  })

  it("reads the unpacked folder when there's no archive, passing over folders in it", async () => {
    const car = join(dir, "unpacked")
    await unpack(car, files())
    await mkdir(join(car, "data", "old"))
    expect((await loadCar(car)).mass).toBe(1050)
  })

  it.each([
    [
      "neither",
      async (car: string) => mkdir(car),
      /^neither: no data\.acd, and no files in data\//,
    ],
    [
      "empty",
      async (car: string) => mkdir(join(car, "data"), { recursive: true }),
      /^empty: no data\.acd, and no files in data\//,
    ],
    [
      "renamed",
      async (car: string) => {
        await mkdir(car)
        await writeFile(join(car, "data.acd"), pack("original", files()))
      },
      /^renamed: data\.acd has no car\.ini, or doesn't open with this folder's name/,
    ],
    [
      "unreadable",
      async (car: string) => mkdir(join(car, "data.acd"), { recursive: true }),
      /^unreadable: data\.acd can't be read/,
    ],
    [
      "dangling",
      async (car: string) => {
        await unpack(car, files())
        await symlink(join(car, "nowhere"), join(car, "data", "gone.ini"))
      },
      /^dangling: data\/gone\.ini can't be read/,
    ],
  ])("refuses a folder with %s data, saying why", async (name, make, message) => {
    await make(join(dir, name))
    await expect(loadCar(join(dir, name))).rejects.toThrow(message)
  })
})

/** An archive as the game's tools write one: each byte shifted up by the folder's key. */
function pack(folder: string, contents: Map<string, Uint8Array>): Buffer {
  const key = acdKey(folder)
  const parts: Buffer[] = []
  for (const [name, body] of contents) {
    const head = Buffer.alloc(4)
    head.writeInt32LE(name.length)
    const len = Buffer.alloc(4)
    len.writeInt32LE(body.length)
    const slots = Buffer.alloc(body.length * 4)
    for (const [i, byte] of body.entries()) {
      slots.writeUInt32LE((byte + key.charCodeAt(i % key.length)) & 0xff, i * 4)
    }
    parts.push(head, Buffer.from(name, "latin1"), len, slots)
  }
  return Buffer.concat(parts)
}

// By hand, against a folder of real cars:
// AC_CARS=/path/to/content/cars npx vitest run packages/ac-lapsim -t "every car" --reporter=verbose
describe.runIf(process.env.AC_CARS)("every car in AC_CARS", () => {
  it("loads, or refuses with a CarDataError, and nearly all load", async () => {
    const root = process.env.AC_CARS as string
    const refused: string[] = []
    let loaded = 0
    for (const name of await readdir(root)) {
      try {
        await loadCar(join(root, name))
        loaded++
      } catch (e) {
        if (!(e instanceof CarDataError)) throw new Error(`${name} threw ${String(e)}`)
        refused.push(e.message)
      }
    }
    console.log(`${loaded} loaded; refused:\n${refused.join("\n")}`)
    expect(refused.length).toBeLessThan((loaded + refused.length) / 20)
  })
})
