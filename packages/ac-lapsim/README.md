# ac-lapsim

Simulates a lap of an Assetto Corsa car from the car's own physics data and a
track's AI line, to choose the setup settings a lap simulation can judge.

Work in progress: so far it reads the car.

```ts
import { loadCar, lut } from "ac-lapsim"

const car = await loadCar("/path/to/assettocorsa/content/cars/ks_mazda_mx5_cup")
car.gears        // each gear's choices from setup.ini, or the named gear sets
car.final        // the final drive's choices, and which one the car runs
lut(car.engine.torque, 6000)
car.warnings     // where the game's own reading isn't known
```

`loadCar` reads `data.acd`, or `data/` when the car has no archive, and parses
only the files the car's own `.ini` files name. It reads leniently: each
number up to its first stray character, curve points sorted, file names in any
case. Where the game's reading of odd data isn't known (a curve a wing names
that isn't there, a key set twice), it reads one way and lists it in
`warnings`. It throws `CarDataError`, naming the car and the file, for data it
can't simulate, such as tires older than version 10.
