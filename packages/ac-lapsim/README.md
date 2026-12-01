# ac-lapsim

Simulates a lap of an Assetto Corsa car from the car's own physics data and a
track's AI line, and finds the gearing that laps fastest.

```sh
ac-lapsim --car content/cars/pm3dm_volvo_s40_btcc --track content/tracks/rt_daytona/tri-oval \
  --calibration volvo.json
```

prints the choice for each setting it searched, by its `setup.ini` section and
the index into that setting's ratio file, with the lap times and what it
assumed:

```json
{
  "car": "pm3dm_volvo_s40_btcc",
  "track": "tri-oval",
  "values": { "GEAR_6": 13, "FINAL_GEAR_RATIO": 11 },
  "ratios": { "gears": [2.933, 2.286, 1.867, 1.588, 1.4, 1.118], "final": 3.308 },
  "lapTime": 53.08,
  "towLapTime": 51.56,
  "baselineLapTime": 59.17,
  "assumptions": ["grip as the car's files state it"]
}
```

A gear the lap never uses isn't searched or named. `--calibration` takes the
JSON `calibrate` returns; with a tow in it, the search also weighs a lap
`--tow-gap` meters behind another car (15 by default), by `--tow-weight` (a
half). It exits 2 on a usage mistake and 1 when the car or track can't be read.

From code:

```ts
import { loadCar, optimize, simulate, trackFromLine } from "ac-lapsim"

const car = await loadCar(carDir)
const track = trackFromLine(fastLaneAi)
const calibration = { power: 0.9, drag: 0.88 }
const found = optimize(car, track, calibration)
found.lap.time // the same as simulate(car, found.setup, track, calibration).time
```

- `loadCar` reads `data.acd`, or `data/` when the car has no archive, and
  parses only the files the car's own `.ini` files name. Where the game's
  reading of odd data isn't known (a curve a wing names that isn't there, a
  key set twice), it reads one way and lists it in `warnings`; it throws
  `CarDataError` for data it can't simulate, such as tires older than version 10.
- `simulate` is a quasi-steady-state lap: the car as a point mass on the line,
  as fast as each corner allows, accelerating and braking as hard as engine,
  brakes and tires allow. The readings of AC's data it relies on are listed at
  the top of `sim.ts`.
- `splitLaps`, `matchGearing` and `gapsAhead` read real laps from positions
  over time; `calibrate` fits power, drag and the tow to them, and cornering
  grip by corner speed from the apexes drivers slow for.
