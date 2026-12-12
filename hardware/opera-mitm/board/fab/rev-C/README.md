# s660-pdb-mitm rev C — fabrication package (JLCPCB)

Generated 2026-12-06 from `../../s660-pdb-mitm.kicad_pcb` and `../../s660-pdb-mitm.kicad_sch`
as committed in `f35dc1c`, with KiCad 10.0.6 / Konnect. Board: 90 × 90 mm, 2 layers, 1.6 mm,
1 oz copper. Finish not specified (HASL is fine).

Rev C is described in [`../../REV-C.md`](../../REV-C.md): Micro-Fit harness connectors, an
on-board CAN interface, GPS, a real-time clock, one 40-pin ribbon to the TOFU, keyed fan
headers, and a chip-down RP2040 in place of the Pico module.

## What to upload

| JLCPCB step | Files |
|---|---|
| PCB order | The ten files in `gerbers/` as one zip: F/B copper, F/B mask, F/B silkscreen, Edge.Cuts, `PTH.drl`, `NPTH.drl`, `job.gbrjob`. Zip files are not kept in this repository (`.gitignore`), so make the zip from the folder. |
| SMT assembly (Economic, top side) | `BOM-s660-pdb-mitm-SMT.csv` + `CPL-s660-pdb-mitm-SMT.csv` (135 parts, 52 line items, every one with an LCSC number) |

Not for upload: `BOM-s660-pdb-mitm.csv` (full list, reference only),
`BOM-s660-pdb-mitm-handfit.csv` (parts you solder yourself), `CPL-s660-pdb-mitm.csv` (all 155
placed footprints, with the hand-fitted parts, the mounting holes and the test pads).

## Hand-fitted after delivery (not in the SMT files)

| Ref | Part |
|---|---|
| K1 | Omron G6K-2F-Y DC5 signal relay. SMD, but JLCPCB lists it as "Standard Only", so it is marked "Do not populate" in the design. Buy it separately (LCSC C2982926, or DigiKey/Mouser). |
| K101 | Omron G2RL-1A DC12 relay |
| J1 | Molex Micro-Fit 3.0, 43045-1000 (2×5, right-angle) |
| J101 | Molex Micro-Fit 3.0, 43045-0600 (2×3, right-angle) |
| J105 | 2×20, 2.54 mm, shrouded right-angle box header |
| J107 | SMA, right-angle, through-hole. The footprint is Amphenol 901-143: buy a part that matches it. |
| FAN_CPU1, FAN_CASE1, FAN_CASE2 | Molex KK 254 4-pin fan header, 47053-1000 type, **with the locating peg** |
| F101 | Keystone 3568 mini-blade fuse holder, with a 5 A fuse |
| BT401 | Keystone 103 CR2032 holder |
| JP101 | Phoenix MKDS 1/2-3,5 terminal |

J104 (ISP header) is "Do not populate": pads only. JP201 is a solder jumper, left open.

## Checks this package passed

- KiCad DRC: 0 errors, 0 warnings, 0 unconnected, 0 schematic-parity mismatches.
- KiCad ERC: 0 errors, 0 warnings.
- Drill files vs board: 362 PTH = 91 through-hole pads + 271 vias. 10 NPTH = four 3.2 mm M3
  holes, three 3.0 mm connector pegs and three 1.1 mm fan-header pegs.
- Footprint count: 157 = 135 SMT + 12 hand-fitted + J104 + JP201 + 4 mounting holes + 4 test pads.
- K1 and J104 are absent from the SMT BOM and the SMT placement file.
- All 135 SMT parts are on the top side.

## Still to do on the JLCPCB site (cannot be automated)

1. **Component Placements preview.** KiCad's rotation convention differs from JLCPCB's for
   several packages. The export tool corrected two parts by a built-in rule: **U202 and U401**
   (SOIC-8, 3.9 mm body) went from 180° to 90°. No other rotation was changed and none is
   proven. Check every part in the preview and rotate as needed. Pay particular attention to
   U1, U2, U3, U101, U102, U103, U201, U202, U301, U401, Y1, Y201, C103, C107, D101–D105,
   D1–D7, D201, D301, the SOT-23 transistors and the LEDs.
2. Confirm that Economic assembly accepts all 52 line items. Extended parts add a fee for each
   type.
3. Before the order, do the checks in `REV-C.md` §14 that need no board: the 1:1 print for
   J105 pin 1, and the fan label currents.
