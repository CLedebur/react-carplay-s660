# S660 Buddy Board — Revision C specification

Status: **schematic and PCB done** (2026-12-06): ERC clean, DRC clean (0 errors, 0 warnings,
0 unconnected items), and the board agrees with the schematic. The fabrication files are not
made yet. §15 lists where the schematic differs from the first issue of this file, and §16
records the PCB layout.
Base design: rev B, as recorded in [`COMBINED.md`](COMBINED.md) and [`DESIGN.md`](DESIGN.md).
This file records **only what changes**. Every circuit detail not listed here stays as in rev B.

Naming: the schematic title block and the board silkscreen say "Rev. C". The only fab package
in the repository is still `fab/rev-B`; the rev C package goes in `fab/rev-C`.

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
| J1, J101, J102 | Phoenix MC 5.08 mm headers | Replaced by two smaller connectors, J1 and J101 (§3). J102 is removed. |
| FAN101–FAN103 | Right-angle 1×4 pin headers | Replaced by keyed fan headers (§9) |
| Z102, D8 | BZT52C3V6 clamps | Rev B findings 2 and 3: they leak and corrupt the readings |

The `RST` output (GP7) stays in the firmware, with a new job: see §10.1.

## 3. Connectors (front edge)

All plugs are on the front edge, where J1, J101 and J102 are now. They are in **two groups**,
because the wiring comes from two places in the car (decided 2026-12-05):

- **Power:** J101, one 6-position plug for the car supply and the supply to the TOFU, at one
  end of the edge.
- **Signal group:** J1, one 10-position plug for OPERA and CAN together, at the other end.

J107 (GPS antenna) goes between or beside the groups, wherever U301 gets the quietest position.
Leave a clear gap between the two groups, and put the group name on the silkscreen.

As built: J101 is at the left end of the front edge (pin 1 at X 24.25), J107 is between the
groups (X 53.5), and J1 is at the right end (pin 1 at X 66.79). The references `J1` and `J101`
are on the top silkscreen. The group names are on the **bottom** silkscreen, behind each
connector: `12V` (J101), `GPS` (J107), `MITM & CAN-BUS` (J1), and `PI GPIO` beside J105.

**Family: Molex Micro-Fit 3.0**, 3.0 mm pitch, through-hole, right-angle, keyed and latching.
Each connector has a different number of positions, so no plug fits a wrong header.

| Ref | Function | Header | Positions | Pin assignment |
|---|---|---|---|---|
| J101 | Car supply + supply to TOFU | dual row 2×3 (43045-0600) | 6 | Row 1: 1 `GND` (car), 2 `ON_RAW`, 3 `ACC_RAW`. Row 2: 4 `12V_RAW`, 5 `12V_SW` (to TOFU), 6 `GND` (to TOFU). The `_RAW` nets are before the fuses. |
| J1 | OPERA harness + CAN | dual row 2×5 | 10 | 1 `TXp`, 2 `TXh`, 3 `PWp`, 4 `PWh`, 5 `RX`, 6 `CONT`, 7 `GND`, 8 `CAN_H`, 9 `CAN_L`, 10 `GND` (CAN ground) |
| J107 | GPS antenna | SMA, right-angle, through-hole | — | centre `GPS_ANT` (C301 joins it to `GPS_RF`, §5), shell `GND` |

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

**Fuses (rev B finding 7).** F101 is a through-hole mini-blade holder (Keystone 3568),
hand-fitted. F102 and F103 are 1206 SMT fuses, 63 V (C151133), machine-fitted:

| Ref | Value | Net | Position |
|---|---|---|---|
| F101 | 5 A | `12V_RAW` → `12V_IN` | Between J101 pin 4 and D101 |
| F102 | 0.5 A | `ACC_RAW` → `ACC_IN` | Between J101 pin 3 and D102 |
| F103 | 0.5 A | `ON_RAW` → `ON_IN` | Between J101 pin 2 and D103 |

There is no fuse in `GND`.

## 4. CAN interface

Linux sees it as the SocketCAN interface `can0`, as it does the USB adapter today.

| Ref | Part | LCSC | Package | Connections |
|---|---|---|---|---|
| U201 | MCP2518FDT-E/QBB, CAN controller | C621395 | VDFN-14 | SPI0 from the CM4 (§7), `CAN_INT`, `CAN_TXD`, `CAN_RXD`, VDD `+3V3` |
| Y201 | 40 MHz crystal, CL 15 pF, with C202/C203 22 pF | C9010 | 3225 | U201 OSC1/OSC2 |
| U202 | TJA1051T/3, CAN transceiver | C38695 | SOIC-8 | TXD `CAN_TXD`, RXD `CAN_RXD`, VCC `+5V`, VIO `+3V3`, S `CAN_SILENT`, `CAN_H`, `CAN_L` |
| R201 | 4.7k | C23162 | 0603 | `+3V3` → `CAN_SILENT` (holds the transceiver silent) |
| D201 | NUP2105LT1G, CAN bus TVS | C14486 | SOT-23 | Pin 1 `CAN_L`, pin 2 `CAN_H`, pin 3 `GND`, at J1 pins 8 and 9. The two channels are identical; pins 1 and 2 were exchanged on 2026-12-06 for a shorter route. |
| JP201 + R202 | Solder jumper + 120 Ω | C22787 | 0603 | Across `CAN_H`/`CAN_L`. **Open in the car.** For bench use only. |

Rules:

- **Silent by default.** The TJA1051's S pin has an internal pull-down, which means "normal
  mode". R201 overrides it. The CM4 pulls `CAN_SILENT` LOW (GPIO24) only while a diagnostic
  tool transmits, and releases it on exit and on failure.
- The controller also starts in listen-only mode. Both guards must be released to transmit.
- All of the section is powered from the CM4's rails. It draws nothing when parked. The
  TJA1051 does not load the bus when it has no power.
- No common-mode choke in this revision. R204 and R205 (0 Ω) are in `CAN_H` and `CAN_L`
  between U202 and J1, so one can be added in their place.
- R203 (10k) pulls `CAN_CS` to `+3V3`, so the controller stays deselected until Linux drives it.
- Config: `dtoverlay=mcp251xfd,spi0-0,oscillator=40000000,interrupt=25`. Classical CAN,
  500 kbit/s.

## 5. GPS

| Ref | Part | LCSC | Connections |
|---|---|---|---|
| U301 | Quectel L76KB-A58 GNSS module | C2916234 | VCC `+3V3`, `GPS_TX`, `GPS_RX`, `GPS_PPS`, `V_BCKP`, `GPS_RF`. Pin 7 is not connected. Footprint `RF_GPS:Quectel_L76`. |
| J107 | SMA, right-angle, through-hole | hand-fitted | See §3 |
| R302, C303, L301, C301 | 10 Ω, 10 nF, 68 nH, 100 pF | C22859, C57112, C86135, C14858 | Antenna supply: `VCC_RF` → R302 → `GPS_BIAS` (C303 to `GND`) → L301 → `GPS_ANT` (J107). C301 is the DC block from `GPS_ANT` to `GPS_RF`. |
| D301 | PESD5V0F1BL, 0.4 pF TVS diode, SOD-882 | C45961 | `GPS_ANT` to `GND`, at J107 |
| R301 | 1k | — | `+3V3_AON` → `V_BCKP` |

Rules:

- U301 sits directly behind J107. The `GPS_RF` trace is at most 10 mm, over unbroken ground,
  with no other trace under it.
- Keep U301 and J107 away from K101, the `12V_IN`/`12V_SW` tracks and the RP2040 crystal.
- The antenna is an external active antenna. It gets its supply through L301.
- `V_BCKP` takes about 8 µA from `+3V3_AON`. This keeps the satellite data between drives,
  so the first fix after key-on takes seconds. It is part of the parked budget (§10).
- **Module choice: Quectel L76K** (decided 2026-12-05). KiCad has no L76K symbol, so U301
  uses the MAX-M10S symbol: the pin numbers are correct, but some pin names on the drawing are
  the u-blox names. The L76K was checked against the MAX-M10S from
  Quectel's *L76K Hardware Design V1.0* and u-blox's data sheet UBX-20035208 R08:

  | Item | MAX-M10S | L76K | Result |
  |---|---|---|---|
  | Pads | 18, 1.1 mm pitch, 9.7 × 10.1 mm body | the same | One footprint fits both |
  | Pins 1–4, 6, 8–12, 14 | GND, TXD, RXD, time pulse, `V_BCKP`, VCC, reset, RF, antenna supply | the same functions | Same |
  | **Pin 7** | `V_IO`, must have 3.3 V | RESERVED, **must float** | **Conflict.** Pin 7 is not connected in the schematic. |
  | Pins 5, 13, 15–18 | not connected here | not connected, or reserved | Same |
  | Backup current on `V_BCKP` | 28 µA | 8 µA | L76K is better |
  | Antenna supply inductor | 27 nH | 68 nH or more | 68 nH is correct for both |
  | DC block at `RF_IN` | built in | external 100 pF (C301) | C301 does no harm on the MAX |
  | TVS on the antenna line | only if the antenna can be touched | in the reference circuit | D301 |
  | VCC range | 1.76–3.6 V | 2.7–3.4 V | Both correct on `+3V3` |

  A MAX-M10S does not work on this board, because pin 7 is open. To use one, connect pin 7 to
  `+3V3`. `RESET_N` (pin 9) has an internal pull-up and must have no external one.
  On the L76K, pin 18 (`SET`) left open selects GPS + BeiDou; low selects GPS + GLONASS.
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

J105 is a 2×20, 2.54 mm, **shrouded, right-angle box header** on the **right-hand edge**
(seen from the top, with the front edge at the top, as KiCad shows the board; pin 1 at
X 88.7, Y 27.3, the rows run toward the rear). The first issue of this file put it on the rear edge. A standard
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
| 40 | GPIO21 | `RUN` | out | RP2040 reset, driven low only |
| 15 | GPIO22 | `GPS_PPS` | in | |
| 16 | GPIO23 | `PI_TACH` | in | Tach of `FAN_CPU1`. Same pin as the rev B wiring. |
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
- A 100 Ω series resistor (R130–R143) in each new signal line at J105, except the two I2C
  lines. R139, in the `RUN` line, is 1k. The lines kept from rev B keep their rev B resistors.
  Between J105 and its resistor, a net has the name `PI_GPIOn` (for example `PI_GPIO4`).
- `PI_SHDN`, R108 and TP101 are removed: nothing used them.
- The TOFU's header has no shroud, so the ribbon can still be fitted wrongly at that end. The
  owner handles the keying at that end (decided 2026-12-05).

## 8. MITM microcontroller

A chip-down **RP2040** replaces the Pico 2 W. The circuit is `DESIGN.md`'s rev A circuit,
without the USB-C connector.

| Ref | Part | LCSC | Note |
|---|---|---|---|
| U1 | RP2040 | C2040 | QFN-56 |
| U3 | W25Q128JVSIQ, 128 Mbit flash | C97521 | SOIC-8. A basic part, so no extended-part fee. |
| Y1 | 12 MHz crystal, 3225 | C9002 | CL 20 pF. C14/C15 stay 15 pF and R24 stays 1k, as in `DESIGN.md` (§14 check 9) |
| R9 | 4.7k | C23162 | `+5V` → `TXp_PU` (K1 pin 5). **Was 10k.** See the rule below. |
| U2 | ME6211C33M5G-N, 3.3 V LDO, 5 V in | C82942 | Output `+3V3_MCU`. Not joined to `+3V3` or `+3V3_AON`. |
| SW1 | BOOTSEL button | C318884 | |
| TP1–TP4 | Test pads | — | `USB_DP`, `USB_DM`, `+5V`, `GND`: rescue by USB if SWD fails |

Pin use: as rev B, with these changes.

| RP2040 pin | Net | Change |
|---|---|---|
| GPIO7 | `RST` | Now drives D105 → `HALT_IN` (§10.1), not Q4 |
| GPIO8 | `MCU_TXD` | New. PIO UART to the CM4. |
| GPIO9 | `MCU_RXD` | New. PIO UART from the CM4. |
| GPIO25 | `LED` | Back from GPIO22: there is no wireless chip on GPIO25 now. |
| SWCLK, SWDIO, RUN | `MCU_SWCLK`, `MCU_SWDIO`, `RUN` | To J105. SW2 stays on `RUN`. |

Rules:

- Both hardware UARTs stay with OPERA. The link to the CM4 is a PIO UART.
- RP2350 erratum E9 does not apply to the RP2040. R4 can stay at its rev B value (finding 4).
- With the RP2040 unpowered, K1 is released and the panel talks to the audio unit directly.
  This is unchanged.
- **R9 is 4.7k (changed 2026-12-06).** With K1 energised, R9 is the only pull-up on `TXp`, and
  it is in series with the input divider R1/R2 (10k/15k). With 10k, `TX_IN` (U1 pin 7) idles at
  2.14 V, against the RP2040's 2.0 V input-high level. With 4.7k it idles at 2.53 V. `TXp` at
  J1 pin 1 then reads about 4.2 V (it read 3.6 V on rev B). R10 (`PWp_PU`) stays 10k: that
  line goes to Q5's gate, not to a divider. The firmware must not enable a pull-down on GPIO5.

## 9. Fans

The three fan headers become straight **Molex KK 254 4-pin PWM fan headers**
(KiCad footprint `Connector:FanPinHeader_1x04_P2.54mm_Vertical`) (47053-1000 type, the PC
standard, with the polarising tab). Through-hole, hand-fitted.

| Pin | Net |
|---|---|
| 1 | `GND` |
| 2 | `12V_SW` |
| 3 | `FAN1_TACH` on `FAN_CPU1`; not connected on `FAN_CASE1` and `FAN_CASE2` |
| 4 | `FAN_PWM_BUS` |

The references on the board are `FAN_CPU1` (FAN1), `FAN_CASE1` (FAN2) and `FAN_CASE2` (FAN3),
on the rear edge. The footprint includes the header's locating hole (1.1 mm, not plated), so buy
a header that has the peg. Q103, R104, R105 and R109 are unchanged.

**Fan current.** The `12V_SW` branch to the fans is 1.5 mm wide on the bottom layer, 107 mm
long: about 3.2 A for a 10 °C rise, and about 0.04 V lost for each ampere. The limit is F101
(5 A), which the fans share with the TOFU. Keep the **sum of the three fan label currents
below 2.0 A**. All fans share one PWM line, so they start together; fans near 0.8 A each bring
the start current to about 150 % of the fuse rating.

## 10. Power supervisor (ATtiny85) changes

**10.1 Restart of a hung CM4 (goal 8).** One new part, and no change to the ATtiny firmware.

| Ref | Part | Connections |
|---|---|---|
| D105 | B5819W Schottky diode, SOD-123 (C8598) | Anode `RST` (RP2040 GPIO7), cathode `HALT_IN` (U101 pin 7) |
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
| GPS `V_BCKP` | 8 µA (L76K datasheet) |
| **Total** | **about 40–45 µA** |

## 11. Assembly

Economic status was checked against JLCPCB's parts API on 2026-12-05.

| Part | LCSC | Class | Economic |
|---|---|---|---|
| MCP2518FDT-E/QBB | C621395 | extended | yes |
| TJA1051T/3 | C38695 | extended | yes |
| L76KB-A58 | C2916234 | extended | yes |
| DS3231MZ+TRL | C107410 | extended | yes |
| RP2040 | C2040 | extended | yes |
| W25Q128JVSIQ | C97521 | basic | yes |
| 12 MHz crystal X322512MSB4SI | C9002 | basic | yes |
| G6K-2F-Y DC5 (K1) | C2982926 | extended | **no: Standard only** |

Hand-fitted: K1, K101, J1, J101, J105, J107, `FAN_CPU1`, `FAN_CASE1`, `FAN_CASE2`, F101,
BT401, JP101. J104 stays not fitted.

**K1 is marked "Do not populate"** in the schematic and on the board (2026-12-06), so the
assembly BOM and the placement file leave it out. Its pads stay on the board. Buy K1
separately and fit it by hand. J104 has the same mark, and stays empty.

Every machine-fitted part in the schematic has an `LCSC` field, and each number passed the
Economic filter on 2026-12-05.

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
| Connector grouping | Two plugs on the front edge: power (J101: car supply and TOFU supply in one 6-position plug), and signal (J1: OPERA and CAN in one 10-position plug) |
| Keying at the TOFU end of the ribbon | Handled by the owner, outside this board |
| Isolation of the ISP and halt lines | 1k series resistors as rev B, with a repeat of the parked test |
| Force-restart of a hung CM4 | Through K101, by D105 into `HALT_IN` (§10.1) |
| Vertical clearance | Not a constraint |

## 14. Checks before the fab order

1. The 58 mm J105 body on the right-hand edge, and its ribbon, clear of the three fan headers
   on the rear edge and of the case.
2. Pin 1 of J105: the right-angle footprint's row order, on a 1:1 print with a real ribbon.
3. Current on the TOFU's 5 V and 3.3 V header pins with K1, the RP2040, CAN and GPS active.
4. Bench bus test: `can0` up in listen-only with `CAN_SILENT` released by nothing; a second
   node must see no ACK from this board.
5. Parked current at J101, ribbon connected, relay open: below 100 µA.
6. ERC and DRC clean (done 2026-12-06, §16); every SMT line has an LCSC number that passes
   the Economic filter. R9's new number C23162 is the one R201 already uses.
7. GPS: on the PCB, U301 must use the `RF_GPS:Quectel_L76` footprint, with pin 1 checked
   against the module drawing.
8. J107: the footprint is Amphenol 901-143. Buy a part that matches it, or change the footprint.
9. Y1: the 12 MHz crystal C9002 has CL 20 pF, and C14/C15 are 15 pF, as in the rev A design.
   Decided 2026-12-06: keep 15 pF. The clock then runs an estimated 50–100 ppm fast, which no
   function on this board notices (the serial links allow about 2 %, USB rescue allows
   2500 ppm, CAN has Y201), and the smaller load gives the most start-up margin. On the first
   board, check that the RP2040 starts from cold every time.
10. `PI_IGN` has no pull-up on this board. The CM4 must enable its own (`gpio=17=ip,pu`).
11. Fabrication export: confirm that K1 and J104 are absent from the BOM and the placement
    file (both are marked "Do not populate", §11).
12. Bench, K1 energised: `TXp` at J1 pin 1 reads about 4.2 V, and the panel still pulls it
    to a clean LOW through the 4.7k R9 (§8).
13. Fan label currents: sum below 2.0 A (§9).
14. Ribbon path in the case (added 2026-12-12). The case holds the Buddy Board and the TOFU
    back to back. The pinout needs **no** change for this: a ribbon cable joins pin 1 to
    pin 1 in any position (only a rigid stack connector would exchange the rows). Do this
    paper test together with check 2: put a 1:1 print of the Buddy Board and the real TOFU
    back to back, in the position the case uses, and connect a real 40-way ribbon.
    - Pin 1 of J105 (`+3V3`) must meet pin 1 of the TOFU header (the header corner nearest
      the USB ports). Mark pin 1 on the TOFU. A socket turned 180° at the TOFU end puts TOFU
      pin 2 (`+5V`) on J105 pin 39 (`GND`): a short of the 5 V supply.
    - With the TOFU header on the J105 side, pin 1 is at the front end on both boards, so
      the ribbon needs no twist. But J105 pin 1 is 15.2 mm from the front corner, and the
      TOFU's pin 1 is about 30 mm from it (estimated from a photograph, not measured). The
      ribbon then needs a fold to move about 15 mm sideways. Measure the offset, the ribbon
      length for the fold, and the space in the case.
    - If the fold does not fit, change the ribbon. The board does not change.

## 15. Differences between the schematic and the first issue of this file

| Item | First issue | Schematic |
|---|---|---|
| CAN controller package | SOIC-14 (C626758) | VDFN-14 (C621395): KiCad has no SOIC-14 symbol for this part |
| GPS module | Quectel L76K | Quectel L76K, drawn with the MAX-M10S symbol (§5) |
| Flash | W25Q16, USON | W25Q128JVSIQ, SOIC-8, basic part |
| F102, F103 | Through-hole | 1206 SMT, machine-fitted |
| CAN crystal capacitors | not given | 22 pF, for the CL 15 pF crystal |
| Antenna inductor L301 | from the Quectel guide | 68 nH, wire-wound (C86135) |
| Series resistors at J105 | 100 Ω everywhere | 100 Ω on new lines, 1k on `RUN` |
| PWR_FLAG symbols | none | Five, for the ERC only. They are not parts. |
| Power connectors | J101 (4) + J102 (2) | One J101 (6); J102 removed |
| R9 (`TXp` pull-up with K1 energised) | 10k, from `DESIGN.md` | 4.7k (§8) |
| D201 pins | 1 `CAN_H`, 2 `CAN_L` | 1 `CAN_L`, 2 `CAN_H` (§4) |
| J105 position | Rear edge | Right-hand edge (§7) |

## 16. PCB layout record (2026-12-06)

Two copper layers, 1 oz, 90 × 90 mm, all SMT parts on the top side. Both layers have a `GND`
fill; the ground is one connected network. 271 vias.

**Net classes** (in `s660-pdb-mitm.kicad_pro`):

| Class | Nets | Track | Clearance | Via (pad / hole) |
|---|---|---|---|---|
| Default | all others | 0.2 mm | 0.2 mm | 0.6 / 0.3 mm |
| Ground | `GND` | 0.2 mm | 0.2 mm | 0.6 / 0.3 mm |
| Power12V | `12V_RAW`, `12V_IN`, `12V_SW` | 2.0 mm | 0.3 mm | 1.2 / 0.6 mm |
| Supply | `+5V`, `+3V3`, `+3V3_AON`, `+3V3_MCU`, `RLY_COIL`, `COIL_LOW` | 0.5 mm | 0.2 mm | 0.6 / 0.3 mm |
| SupplyLight | `+1V1`, `GPS_VCC_RF`, `GPS_BIAS` | 0.3 mm | 0.2 mm | 0.6 / 0.3 mm |
| RF | `GPS_RF`, `GPS_ANT` | 0.8 mm | 0.3 mm | 0.6 / 0.3 mm |

**What was verified** (KiCad DRC and ERC, and two independent reviews of the saved files):

- The 5 A path (`12V_RAW` → F101 → `12V_IN` → K101 → `12V_SW` → J101 pin 5) is 2.0 mm wide
  everywhere, with no via. Tracks narrower than the class width on these nets feed only the
  relay coil, the regulator, the sense divider, the lamp-test switch and the fans.
- `GPS_ANT` and `GPS_RF` are straight 0.8 mm top-layer tracks (8.3 mm and 5.3 mm), with no via
  and with unbroken bottom ground under them. D301 is 5.5 mm from the J107 pin.
- `CAN_H` and `CAN_L` reach D201 after 5.2 mm and 3.7 mm and pass through its pads. D6 (`RX`)
  has its own ground via.
- U1 and U201 each have two ground vias in the centre pad.

**Accepted as they are** (known, with small effect):

- U1 pin 44 to C9 is 10.4 mm of track, and pin 50 to C10 is 6.3 mm.
- `MCU_SWCLK` passes under Y1, and `+5V` under Y201, on the bottom layer.
- The `GPS_RF` track calculates as about 64 Ω, not 50 Ω, over its 5.3 mm.
- `PI_MOSI` reaches about 2.0 V at U101 pin 5 during ISP, because Q102's base loads it through
  R103. The rev B board read the signature 5 times out of 5.
