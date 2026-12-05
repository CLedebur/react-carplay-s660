# S660 Buddy Board — Revision C specification

Status: **specification only** (2026-12-05). No schematic or PCB change has been made.
Base design: rev B, as recorded in [`COMBINED.md`](COMBINED.md) and [`DESIGN.md`](DESIGN.md).
This file records **only what changes**. Every circuit detail not listed here stays as in rev B.

Naming: the fab package is `fab/rev-B`, but the schematic title block says "Rev: E". Set the
title block to "C" when the schematic work starts.

## 1. Goals

1. Smaller harness connectors.
2. An on-board CAN interface that can read and write.
3. GPS, with the antenna connector on the front edge.
4. A real-time clock.
5. One 40-pin ribbon cable to the TOFU, in place of J103.
6. Straight, keyed, standard PWM fan headers.
7. No Pico module and no USB cable between the boards.
8. A hung CM4 is restarted from the panel through the main relay (the ATtiny85 opens K101).
   The separate reset circuit to the TOFU is removed. Decided 2026-12-05; `COMBINED.md`,
   next-revision table, item 9.

Constraints:

- JLCPCB **Economic** assembly: SMT parts on the top side only, all from the Economic list.
- Through-hole parts are fitted by hand.
- Hand-soldered SMT is kept to the one part that has no alternative: K1.
- Board stays 90 × 90 mm, 2 layers, with mounting holes H101–H104 where they are.
- The always-on rail (`+3V3_AON`) target stays below 100 µA from the car battery when parked.
- `+3V3` (from the CM4) and `+3V3_AON` (from the LM2936) are never joined.

## 2. Parts removed

| Ref | Part | Why |
|---|---|---|
| U1 | Pico 2 W module and its two 1×20 sockets | Replaced by a chip-down RP2040 (§8) |
| J2 | JST XH, TOFU reset cable | Goal 8 |
| Q4, R14, R18 | `RST` → `RUN_PG` driver | Goal 8 |
| J103 | 2×5 Pi link header | Replaced by J105, the 40-pin header (§7) |
| J1, J101, J102 | Phoenix MC 5.08 mm headers | Replaced by smaller connectors (§3) |
| FAN101–FAN103 | Right-angle 1×4 pin headers | Replaced by keyed fan headers (§9) |
| Z102, D8 | BZT52C3V6 clamps | Rev B findings 2 and 3: they leak and corrupt the readings |

The `RST` output (GP7) stays in the firmware, with a new job: see §10.1.

## 3. Connectors (front edge)

All plugs are on the front edge, where J1, J101 and J102 are now. They are in **two groups**,
because the wiring comes from two places in the car (decided 2026-12-05):

- **Power group:** J101 and J102, side by side at one end of the edge.
- **Signal group:** J1, one 10-position plug for OPERA and CAN together, at the other end.

J107 (GPS antenna) goes between or beside the groups, wherever U301 gets the quietest position.
Leave a clear gap between the two groups, and put the group name on the silkscreen.

**Family: Molex Micro-Fit 3.0**, 3.0 mm pitch, through-hole, right-angle, keyed and latching.
Each connector has a different number of positions, so no plug fits a wrong header.

| Ref | Function | Header | Positions | Pin assignment |
|---|---|---|---|---|
| J101 | Car supply | dual row 2×2 | 4 | 1 `GND`, 2 `ON_IN`, 3 `ACC_IN`, 4 `12V_IN` (rev B order) |
| J102 | Supply to TOFU | dual row 2×1 | 2 | 1 `12V_SW`, 2 `GND` |
| J1 | OPERA harness + CAN | dual row 2×5 | 10 | 1 `TXp`, 2 `TXh`, 3 `PWp`, 4 `PWh`, 5 `RX`, 6 `CONT`, 7 `GND`, 8 `CAN_H`, 9 `CAN_L`, 10 `GND` (CAN ground) |
| J107 | GPS antenna | SMA, right-angle, through-hole | — | centre `GPS_RF`, shell `GND` |

Rules:

- J1 is now one housing. This replaces the glued 3 + 4 split plug (rev B finding 5).
- `CAN_H` (pin 8) and `CAN_L` (pin 9) must be side by side in the same row, so the twisted
  pair stays twisted up to the housing. On a 2×5 Micro-Fit, pins 6–10 are normally one row.
  Check this against the chosen footprint's pin numbering before the schematic is frozen.
- Micro-Fit crimp terminals are made for 20–24 AWG and 26–30 AWG. **Use 20 AWG** for
  `12V_IN`, `12V_SW` and their `GND` wires, and 22–24 AWG for the signals.
  Decided 2026-12-05.
- A keyed plug does not catch a wire crimped into the wrong position. Do a continuity test of
  each new harness against this table before the first connection.

**Fuses (rev B finding 7).** Through-hole, hand-fitted:

| Ref | Value | Net | Position |
|---|---|---|---|
| F101 | 5 A | `12V_IN` | Between J101 pin 4 and D101 |
| F102 | 0.5 A | `ACC_IN` | Between J101 pin 3 and D102 |
| F103 | 0.5 A | `ON_IN` | Between J101 pin 2 and D103 |

There is no fuse in `GND`.

## 4. CAN interface

Linux sees it as the SocketCAN interface `can0`, as it does the USB adapter today.

| Ref | Part | LCSC | Package | Connections |
|---|---|---|---|---|
| U201 | MCP2518FDT-E/SL, CAN controller | C626758 | SOIC-14 | SPI0 from the CM4 (§7), `CAN_INT`, `CAN_TXD`, `CAN_RXD`, VDD `+3V3` |
| Y201 | 40 MHz crystal, 3225, with load capacitors | to select | 3225 | U201 OSC1/OSC2 |
| U202 | TJA1051T/3, CAN transceiver | C38695 | SOIC-8 | TXD `CAN_TXD`, RXD `CAN_RXD`, VCC `+5V`, VIO `+3V3`, S `CAN_SILENT`, `CAN_H`, `CAN_L` |
| R201 | 4.7k | — | 0603 | `+3V3` → `CAN_SILENT` (holds the transceiver silent) |
| D201 | CAN bus TVS (PESD2CAN type) | to select | SOT-23 | `CAN_H`, `CAN_L`, `GND`, at J1 pins 8 and 9 |
| JP201 + R202 | Solder jumper + 120 Ω | — | 0603 | Across `CAN_H`/`CAN_L`. **Open in the car.** For bench use only. |

Rules:

- **Silent by default.** The TJA1051's S pin has an internal pull-down, which means "normal
  mode". R201 overrides it. The CM4 pulls `CAN_SILENT` LOW (GPIO24) only while a diagnostic
  tool transmits, and releases it on exit and on failure.
- The controller also starts in listen-only mode. Both guards must be released to transmit.
- All of the section is powered from the CM4's rails. It draws nothing when parked. The
  TJA1051 does not load the bus when it has no power.
- No common-mode choke in this revision. Leave a 0 Ω-bridged footprint pair in `CAN_H`/`CAN_L`
  so one can be added.
- Config: `dtoverlay=mcp251xfd,spi0-0,oscillator=40000000,interrupt=25`. Classical CAN,
  500 kbit/s.

## 5. GPS

| Ref | Part | LCSC | Connections |
|---|---|---|---|
| U301 | Quectel L76KB-A58 GNSS module | C2916234 | VCC `+3V3`, `GPS_TX`, `GPS_RX`, `GPS_PPS`, `V_BCKP`, `GPS_RF` |
| J107 | SMA, right-angle, through-hole | hand-fitted | See §3 |
| L301, C301, D301 | Antenna bias choke, DC block, RF ESD diode | to select | Values from the Quectel L76K hardware design guide |
| R301 | 1k | — | `+3V3_AON` → `V_BCKP` |

Rules:

- U301 sits directly behind J107. The `GPS_RF` trace is at most 10 mm, over unbroken ground,
  with no other trace under it.
- Keep U301 and J107 away from K101, the `12V_IN`/`12V_SW` tracks and the RP2040 crystal.
- The antenna is an external active antenna. It gets its supply through L301.
- `V_BCKP` takes about 8 µA from `+3V3_AON`. This keeps the satellite data between drives,
  so the first fix after key-on takes seconds. It is part of the parked budget (§10).
- UART at 9600 baud on the CM4's `uart5`. `GPS_PPS` goes to GPIO22 (`dtoverlay=pps-gpio,gpiopin=22`).

## 6. Real-time clock

| Ref | Part | LCSC | Connections |
|---|---|---|---|
| U401 | DS3231MZ+TRL | C107410 | VCC `+3V3`, SDA/SCL on I2C1 (GPIO2/GPIO3), VBAT `RTC_BAT` |
| BT401 | CR2032 holder, through-hole | hand-fitted | + `RTC_BAT`, − `GND` |
| C401 | 100 nF | C14663 | U401 VCC – GND |

Rules:

- No pull-up resistors on this board: the CM4 has 1.8k pull-ups on GPIO2/GPIO3.
- Config: `dtoverlay=i2c-rtc,ds3231`.
- The DS3231M needs no crystal and switches to the coin cell by itself.

## 7. The 40-pin link (J105)

J105 is a 2×20, 2.54 mm, **shrouded, right-angle box header** on the rear edge. A standard
40-way IDC ribbon cable goes to the TOFU's 40-pin header. Pin 1 of J105 connects to pin 1 of
the TOFU header.

| Header pin | CM4 signal | Buddy Board net | Direction (seen from CM4) | Note |
|---|---|---|---|---|
| 1, 17 | 3.3 V | `+3V3` | supply | Behind the TOFU's 750 mA fuse F1 |
| 2, 4 | 5 V | `+5V` | supply | K1 coil, U202 VCC, RP2040 regulator |
| 6, 9, 14, 20, 25, 30, 34, 39 | GND | `GND` | — | All eight connected |
| 3 | GPIO2 | `I2C_SDA` | both | RTC |
| 5 | GPIO3 | `I2C_SCL` | out | RTC |
| 7 | GPIO4 | `MCU_RXD` | out | `uart3` TX → RP2040 |
| 29 | GPIO5 | `MCU_TXD` | in | `uart3` RX ← RP2040. **Was ISP MOSI in rev B.** |
| 31 | GPIO6 | `PI_MISO` | in | ATtiny ISP MISO (unchanged) |
| 24 | GPIO8 | `CAN_CS` | out | SPI0 CE0 |
| 21 | GPIO9 | `CAN_MISO` | in | SPI0 |
| 19 | GPIO10 | `CAN_MOSI` | out | SPI0 |
| 23 | GPIO11 | `CAN_SCK` | out | SPI0 |
| 32 | GPIO12 | `GPS_RX` | out | `uart5` TX → GPS |
| 33 | GPIO13 | `GPS_TX` | in | `uart5` RX ← GPS. **Was ISP reset in rev B.** |
| 36 | GPIO16 | `PI_MOSI` | out | ATtiny ISP MOSI. **Moved from GPIO5.** |
| 11 | GPIO17 | `PI_IGN` | in | Ignition state (§10) |
| 12 | GPIO18 | `PI_FAN_PWM` | out | Hardware PWM. Same pin as the rev B wiring. |
| 35 | GPIO19 | `MCU_SWDIO` | both | RP2040 SWD |
| 38 | GPIO20 | `PI_ISP_RST` | out | ATtiny ISP reset. **Moved from GPIO13.** |
| 40 | GPIO21 | `MCU_RUN` | out | RP2040 reset, driven low only |
| 15 | GPIO22 | `GPS_PPS` | in | |
| 16 | GPIO23 | `PI_TACH` | in | FAN101 tach. Same pin as the rev B wiring. |
| 18 | GPIO24 | `CAN_SILENT` | out | Low = transmitter enabled |
| 22 | GPIO25 | `CAN_INT` | in | |
| 37 | GPIO26 | `PI_HALT` | out | Halt signal and ISP SCK (unchanged) |
| 13 | GPIO27 | `MCU_SWCLK` | out | RP2040 SWD |
| 8, 10 | GPIO14, GPIO15 | not connected | — | Left for the CM4's own serial console |
| 26 | GPIO7 | not connected | — | Spare |
| 27, 28 | ID_SD, ID_SC | not connected | — | Must stay unconnected |

Rules:

- **Why two ISP pins moved.** `uart3` receives on GPIO5 and `uart5` receives on GPIO13. In
  rev B those pins are the ATtiny's ISP MOSI (which reaches the relay driver through R117) and
  ISP reset. Serial data on them would disturb the power supervisor.
- Bluetooth keeps the CM4's first UART. Do not use `disable-bt` or `miniuart-bt`.
- A 100 Ω series resistor in each signal line at J105, except the two I2C lines.
- `PI_SHDN`, R108 and TP101 are removed: nothing used them.
- The TOFU's header has no shroud, so the ribbon can still be fitted wrongly at that end. The
  owner handles the keying at that end (decided 2026-12-05).

## 8. MITM microcontroller

A chip-down **RP2040** replaces the Pico 2 W. The circuit is `DESIGN.md`'s rev A circuit,
without the USB-C connector.

| Ref | Part | LCSC | Note |
|---|---|---|---|
| U1 | RP2040 | C2040 | QFN-56 |
| U3 | W25Q16JVUXIQ, 16 Mbit flash | C2843335 | |
| Y1 | 12 MHz crystal, 3225 | C9002 | With load capacitors and series resistor from `DESIGN.md` |
| U2 | 3.3 V LDO, 5 V in | as `DESIGN.md` (ME6211) | Output `+3V3_MCU`. Not joined to `+3V3` or `+3V3_AON`. |
| SW1 | BOOTSEL button | C318884 | |
| TP1–TP4 | Test pads | — | `USB_DP`, `USB_DM`, `+5V`, `GND`: rescue by USB if SWD fails |

Pin use: as rev B, with these changes.

| RP2040 pin | Net | Change |
|---|---|---|
| GPIO7 | `RST` | Now drives D105 → `HALT_IN` (§10.1), not Q4 |
| GPIO8 | `MCU_TXD` | New. PIO UART to the CM4. |
| GPIO9 | `MCU_RXD` | New. PIO UART from the CM4. |
| GPIO25 | `LED` | Back from GPIO22: there is no wireless chip on GPIO25 now. |
| SWCLK, SWDIO, RUN | `MCU_SWCLK`, `MCU_SWDIO`, `MCU_RUN` | To J105. SW2 stays on `RUN`. |

Rules:

- Both hardware UARTs stay with OPERA. The link to the CM4 is a PIO UART.
- RP2350 erratum E9 does not apply to the RP2040. R4 can stay at its rev B value (finding 4).
- With the RP2040 unpowered, K1 is released and the panel talks to the audio unit directly.
  This is unchanged.

## 9. Fans

FAN101–FAN103 become straight **Molex KK 254 4-pin PWM fan headers** (47053-1000 type, the PC
standard, with the polarising tab). Through-hole, hand-fitted.

| Pin | Net |
|---|---|
| 1 | `GND` |
| 2 | `12V_SW` |
| 3 | `FAN1_TACH` on FAN101; not connected on FAN102 and FAN103 |
| 4 | `FAN_PWM_BUS` |

The footprint must include the header's locating hole. Q103, R104, R105 and R109 are unchanged.

## 10. Power supervisor (ATtiny85) changes

**10.1 Restart of a hung CM4 (goal 8).** One new part, and no change to the ATtiny firmware.

| Ref | Part | Connections |
|---|---|---|
| D105 | BAT54-class Schottky diode, SOD-123 or SOT-23 (to select) | Anode `RST` (RP2040 GPIO7), cathode `HALT_IN` (U101 pin 7) |
| R120 | 100k | `HALT_IN` → `GND` (rev B finding 1) |

Sequence:

1. The driver holds the panel's Power button for 3 s, with the car on.
2. The RP2040 drives `RST` HIGH and keeps it HIGH until its own power goes away.
3. `HALT_IN` is active HIGH. A running or hung CM4 holds it LOW through R107 (1k); the diode
   overrides that. The node sits at about 2.9 V, above the ATtiny's 2.0 V input-high level,
   with about 3 mA from the RP2040 pin.
4. The ATtiny sees `HALT_IN` HIGH for 10 s (`PDB_HALT_MS`) and goes to CYCLE: K101 opens for 5 s.
5. The CM4 and the RP2040 lose power, `RST` falls, and both start again when K101 closes.

About 13 s pass from the start of the press to the power drop.

- This is a hard power cut. It is accepted: root is on the overlay, and `/persist` was tested
  against power cuts (BUILD_NOTES §29).
- D105 also keeps the unpowered RP2040 from loading the always-on `HALT_IN` node.
- **Firmware rule.** The hold timer must start only on a valid press with the car on, and must
  be cancelled when the car goes off. The rev B code tests the hold against an old timestamp
  while the line reads "pressed" with the car off. On rev B that is harmless, because J2 is
  not connected. On this board it would raise `HALT_IN` during the shutdown grace period and
  cut the power early.

**10.2 Battery-sense divider.** R101/R102 (68k/15k) draw 145 µA from `12V_IN`, more than the
whole parked target. Change to **R101 680k, R102 150k** (same ratio, 14.5 µA). C106 (100 nF)
stays as the charge reservoir for the ADC. Z102 is removed (§2). The firmware must allow the
longer settling time; check the reading against a bench supply at 11.0 V and 12.6 V.

**10.3 Isolation from an unpowered CM4 (rev B finding 8).** With more lines on the ribbon, the
lines that reach always-on nodes need real isolation, not only series resistors.

- `IGN_STATE` → Q104 (2N7002): gate `IGN_STATE`, source `GND`, drain `PI_IGN`. The CM4's own
  pull-up on GPIO17 supplies the high level. **The polarity inverts:** `PI_IGN` is HIGH with
  the ignition on. `s660-ignition-watch` must change with it.
- `PI_HALT`, `PI_MOSI`, `PI_MISO`, `PI_ISP_RST`: keep the rev B 1k series
  resistors (decided 2026-12-05). Repeat the parked test of BUILD_NOTES §36.2 with the full
  ribbon fitted before the fab order.

**10.4 Parked budget** (estimates, to be measured at J101 with the relay open):

| Consumer | Current |
|---|---|
| LM2936 quiescent | about 15 µA |
| ATtiny85 asleep, R112 with ignition off | a few µA |
| R101 + R102 | 14.5 µA |
| GPS `V_BCKP` | about 8 µA |
| **Total** | **about 40–45 µA** |

## 11. Assembly

Economic status was checked against JLCPCB's parts API on 2026-12-05.

| Part | LCSC | Class | Economic |
|---|---|---|---|
| MCP2518FDT-E/SL | C626758 | extended | yes |
| TJA1051T/3 | C38695 | extended | yes |
| L76KB-A58 | C2916234 | extended | yes |
| DS3231MZ+TRL | C107410 | extended | yes |
| RP2040 | C2040 | extended | yes |
| W25Q16JVUXIQ | C2843335 | extended | yes |
| 12 MHz crystal X322512MSB4SI | C9002 | basic | yes |
| G6K-2F-Y DC5 (K1) | C2982926 | extended | **no: Standard only** |

Hand-fitted: K1, K101, J1, J101, J102, J105, J107, FAN101–FAN103, F101–F103, BT401,
JP101. J104 stays not fitted.

Parts marked "to select" (Y201, D201, L301, C301, D301) must be chosen from the Economic list
before the schematic is frozen.

## 12. Software and firmware work that this board needs

| Item | Change |
|---|---|
| MITM firmware | Target `pico` (RP2040). Remove USB. Power-hold: latch `RST` HIGH, with the timer rule in §10.1. Add the PIO UART link with non-blocking writes. LED on GPIO25. |
| Key input on the CM4 | New daemon: reads key events from `uart3`, injects them with `uinput`. Releases all keys when the link or the daemon restarts. Measure the panel-to-Chromium delay again (5 ms on USB). |
| MITM flashing | SWD from GPIO27/GPIO19 with OpenOCD. Check that Trixie's package has a GPIO driver; if not, build it, as was done for `avrdude`. |
| ATtiny firmware | Longer ADC settling (§10.2), with a host test. No change for the restart. |
| ATtiny programmer | `pdb_isp.conf`: `sdo = 16`, `reset = 20`. Boot pulls move with them: `gpio=16=ip,pd`, `gpio=6,20=ip,pn`. |
| `s660-ignition-watch` | Inverted `PI_IGN` (§10.3). |
| CAN | Replace the udev rule and the `slcand` steps in `s660-can.service`, `s660-can-check` and `s660-diag` with `ip link` on `can0`. `s660-diag` drives `CAN_SILENT`. `s660-can.js` is unchanged. |
| GPS and clock | `uart5`, `pps-gpio`, `i2c-rtc`; `gpsd` and `chrony`. All installed with the overlay off. |
| `provision.sh` | All of the above, so a new install matches. |

## 13. Decisions

None is open. Made on 2026-12-05:

| Decision | Result |
|---|---|
| Supply wire gauge and connector family | 20 AWG, Molex Micro-Fit 3.0 |
| Connector grouping | Two groups on the front edge: power (J101, J102), and signal (J1: OPERA and CAN in one 10-position plug) |
| Keying at the TOFU end of the ribbon | Handled by the owner, outside this board |
| Isolation of the ISP and halt lines | 1k series resistors as rev B, with a repeat of the parked test |
| Force-restart of a hung CM4 | Through K101, by D105 into `HALT_IN` (§10.1) |
| Vertical clearance | Not a constraint |

## 14. Checks before the fab order

1. The 58 mm J105 body on the rear edge beside the three fan headers.
2. Pin 1 of J105: the right-angle footprint's row order, on a 1:1 print with a real ribbon.
3. Current on the TOFU's 5 V and 3.3 V header pins with K1, the RP2040, CAN and GPS active.
4. Bench bus test: `can0` up in listen-only with `CAN_SILENT` released by nothing; a second
   node must see no ACK from this board.
5. Parked current at J101, ribbon connected, relay open: below 100 µA.
6. ERC and DRC clean; every SMT line has an LCSC number that passes the Economic filter.
