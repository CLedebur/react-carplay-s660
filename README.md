# S660 CarPlay

An open-source CarPlay head unit for the Honda S660, built on a Raspberry Pi Compute Module 4 (CM4) + Oratek TOFU carrier board. CarPlay runs as a web app ([`carplay-web-app`](hardware/path-b/node-CarPlay/), built on [node-CarPlay](https://github.com/rhysmorgan134/node-CarPlay)) in the Pi's own Chromium, full-screen under the `cage` kiosk compositor, customised for the S660's panel, controls, and boot environment.

Hardware assembly, wiring, and enclosure instructions are covered separately. This document is the software-side getting-started guide: how to provision a Pi into a working head unit, and how to develop on it.

## Current status

The Pi's system Chromium **composites on the GPU and decodes the CarPlay H.264 stream in hardware**. 

For the full build history, every non-obvious fix, and the reasoning behind each decision, read [`hardware/BUILD_NOTES.md`](hardware/BUILD_NOTES.md) — it is the source of truth for anything hardware-, boot-, or GPU-related.

For PCB design work with the KiCad MCP server in VS Code/Copilot, see
[`pdb-circuit/README.md`](pdb-circuit/README.md).

# Getting started

This is the fastest path to a working unit and is how the reference build is set up.

## Compute Hardware (Required)

- **A Raspberry Pi Compute Module 4** flashed with Raspberry Pi OS Lite (64-bit), currently Debian 13 "Trixie", with at least 4GB RAM.
- **Oratek TOFU Board** [(link)](https://store.oratek.com/products/tofu-electronic-board)
- **CM4 Heatsink/Fan**
Active cooling is essential, especially in a car environment where temperatures can rise quickly. [(link)](https://pt.aliexpress.com/item/1005002541607239.html)
- **Carlinkit CPC200-CCPA/CCPM dongle.**
This performs the Apple MFi handshake since an iPhone cannot be plugged directly into the Pi. [(link)](https://www.amazon.es/dp/B0H7GRL6YJ)
- **HDMI-e to HDMI cable 0.5m** 
This is needed to connect the TOFU board to the head unit itself. [(example)](https://pt.aliexpress.com/item/1005005903047904.html)
- **Honda S660 Option Coupler**
This is a pigtail adapter that plugs into the option port of the car, right behind the driver's side vent. A **Pikaichi TR-196** is ideal if you can find one. Otherwise, you will want a branching coupler so that you can accommodate more peripherals in the future. This is what I got, though I wasn't able to find a branching type coupler: [(example)](https://www.amazon.co.jp/-/en/Pikachi-Power-Supply-Optional-Coupler/dp/B0116HSI40)
- **MicroSD card** (at least 16GB) 
You will use this to flash the Pi OS Lite image onto the CM4. This is only needed for the initial setup, and can be removed later.
- **2.1mm barrel jack AC adapter** [(link)](https://www.amazon.es/dp/B09K59PGZ5)
This is used for setting up the CM4 initially.
- **Wi-Fi/Bluetooth Antenna.** [(example)](https://www.amazon.es/dp/B08RRX9H2Q)
- **3D-Printed case.**
A STL is provided in this repository that can accommodate both the TOFU and Buddy boards. I recommend printing it in PETG or ASA for better heat resistance and durability.

### Storage Options (Required, choose one)

#### Option 1 - NVMe M.2 SSD

- **NVMe M.2 SSD**
This is not required but highly recommended as it will greatly improve boot times and hold up better than an eMMC. Any NVMe M.2 SSD should work. I recommend 64GB as a minimum, but 32GB will work.
- **Oratek M.2 Adapter**
Enables you to insert a M.2 NVMe SSD into the TOFU board. [(link)](https://store.oratek.com/products/tofu-m-2-key-m-adapter)

#### Option 2 - eMMC

You can opt for a Compute Module 4 with onboard eMMC storage. This is a simpler solution as it does not require an additional NVMe SSD or adapter, but will double the boot times compared to an NVMe setup. It also does not hold up as well to intensive read/write operations over time.

### Power Options (Required, choose one)

You have two choices for powering the setup:

#### Option 1 - Voltage Converter/Stabilizer

The [voltage stabilizer (8V-40V to 12V 3A 36W)](https://www.amazon.es/dp/B0CPSLSH4J) can be used to provide the board with clean power. It's an easy way to get the equipment working with off-the-shelf components, but there are some drawbacks. 

For example, you can only connect the Accessory power feed of your car to it. When the S660 starts, the car interrupts ACC briefly so that it can dedicate the power to the starter motor. During this time, the power will be interrupted briefly, and you will need to wait for the bootup process to complete and the dongle to associate with your phone.

If you choose this approach, it is highly recommended that you enable Overlay File System (OverlayFS) on the Raspberry Pi OS Lite image to avoid data loss as a result of power interruptions. This is done by running `raspi-config`, navigating to `Performance` and then enabling `Overlay File System`, but taking care to not enable it for the `boot` directory.

#### Option 2 - CarPlay Buddy Board Rev. B

Included in this project are schematics and instructions for having a PCB fabricated; this PCB enables you to provide stable power to the TOFU board directly from the car's electrical system, bypassing the interruptions caused by the ACC line during engine start.

This is made possible by the fact that the car receives 12V power from three sources:

- CONSTANT
- ACC (Accessory)
- SWITCHED (Ignition)

The TOFU board is always powered via CONSTANT, and Buddy Board listens in on the ACC and IGN lines to determine whether the car is starting or running. Once it gets the signal, it turns on the TOFU board accordingly.

Once power is interrupted to either IGN or ACC, the Buddy Board will wait five minutes before shutting down the TOFU board. This gives the driver enough time for quick stops (i.e.: fueling, pit-stops, et cetera.) without needing to wait for the TOFU board to boot up again.

I personally used JLCPCB to fabricate the Buddy Board, including assembling the SMT components. Then, I soldered the through-hole components myself.

The TOFU board also gives you the benefit of enabling Man-in-the-Middle (MITM) interception for the physical controls for the head unit. This allows you to control CarPlay and the built-in functions of the head unit simultaneously.

### CAN BUS (optional)

To use the CAN BUS functionality, you will need a USB CAN adapter connected to the Pi and a CAN BUS cable connected to the car's OBD-II port. This allows the system to read vehicle data and integrate it into the web app.

1. An OBD-II extension cable. [(example)](https://www.amazon.es/-/en/dp/B07WRGD4PW)
2. A CANable 2.0 USB CAN adapter - ensure that it is **isolated**. [(example)](https://pt.aliexpress.com/item/1005009055861771.html)

You will need to cut the OBD-II extension cable and wire the following pins to the CAN BUS adapter:

- Pin 6 (CAN High) to CAN_H on the adapter
- Pin 14 (CAN Low) to CAN_L on the adapter
- Pin 5 (Signal Ground) to GND on the adapter

## Assembly

1. Using the standoffs provided by the heatsink/fan kit between the CM4 and the TOFU board, mount the CM4 to the TOFU board. This will allow the heatsink/fan to be mounted on top of the CM4 without bending the CM4.
2. Insert the MicroSD card into the CM4 and flash the Raspberry Pi OS Lite (64-bit) image onto it. You can use [Raspberry Pi Imager](https://www.raspberrypi.com/software/) to do this.
3. Insert the NVMe M.2 SSD into the M.2 adapter first, and then insert onto the TOFU board, and then mount.
4. Connect a monitor to the HDMI port, and a keyboard to the TOFU board. Power on the board and complete the initial setup of the Raspberry Pi OS Lite (64-bit) image. Make sure to enable SSH and set a username and password.
5. Connect the Carlinkit dongle to the USB port on the TOFU board.
6. Run the provisioning script (see below) to install the software and configure the system.

## Software

### CM4 Provisioning

**Run the provisioning script**, as your normal user (not root, not with `sudo` —
it calls `sudo` itself where needed):

```bash
git clone https://github.com/CLedebur/react-carplay-s660.git
cd react-carplay-s660/hardware
chmod +x provision.sh
./provision.sh
```

This installs the web app as `carplay.service`, enabled to start at boot. The script is safe to re-run after a failure. It ends with **a required reboot**. Starting the kiosk service live (`systemctl start`) does not reliably set up the VT/seat session on first setup. That reboot also runs the one-shot `/persist` repartition (BUILD_NOTES §31), so keep the Pi on stable power for it.

### Buddy Board/MITM Provisioning



# Physical Installation

## Modifying the head unit

Using plastic trim removal tools, remove the S660's interior parts in this order:

1. Glove box
2. AC vent behind glove box
3. Panels on both sides of the center console in the footwells
4. Remove the plastic shroud behind the center screen by squeezing it slightly with your fingers, and then unscrew the bolts. Unplug the proprietary HDMI-e cable (gray) and remove the screen.
5. The frame around the stick shift. No need to pull it off entirely, just enough to remove the frame around the center console. The frame is held in place by clips, so be careful not to break them.
6. The tray behind the gearshift. It is held in place with clips. Gently pry the tray up and pull it out. Be careful not to break the clips. Disconnect the cables for the buttons and set aside.
7. The center console itself. It is held in place with clips. Gently pry the front of the console up from the bottom and pull it out slowly, from bottom to top. Be careful not to break the clips. Disconnect the cables for the buttons and set aside.
8. Unscrew the two 10mm bolts securing the head unit to the dashboard. Do not remove, only loosen them.
9. Slide the head unit out sideways; it will slide out of the compartment where the glove box was. Disconnect the cables as you go. Try not to disconnect as many cables you can, as it's very difficult to reconnect them.
10. When you're able to reach it, unplug the HDMI-e cable on the far right side of the head unit (it is the black one) and set aside. Plug in the new HDMI-e cable and route it down to the cavity in the center console behind the shifter.
11. Re-insert the head unit, reconnecting the cables along the way, EXCEPT for the 24-pin harness at the far left. Pull out the harness as much as you can, and then strip away some of the electrical tape to expose around 5mm of the wire coming from pin 22. It will be the light green wire on the bottom left.
12. Cut the wire 5mm from the plug, and then solder the wire from the plug to a small length of wire that will reach a screw on the left side of the head unit. If done correctly, this will bypass the handbrake signal and allow the head unit to work while driving. Make sure to insulate the soldered connection with heat shrink or electrical tape.
13. Plug in the harness and test the head unit. If it works, reassemble the glove box and the AC vent behind it. If it doesn't work, check the soldered connection and make sure the wire is connected to the screw on the left side of the head unit.

## Powering the Pi

1. Install the 8v-40v to 12v converter in the cavity behind the stick shift. Ensure it is securely mounted and the wires are properly insulated.
2. Follow [these instructions](https://minkara.carview.co.jp/userid/135377/car/3279425/6972067/note.aspx) to install the option coupler behind the driver's side AC vent.
3. Route the wire behind the carpet. Make sure you secure the wire with zip ties to prevent them from getting caught up in the pedals.

#### 1 - Voltage Converter/Stabilizer Option

1. Wire the 8v-40v to 12v converter to **ACC** on the option coupler. You will want about 1.5m of wire to reach the center console. The converter can be kept in the cavity behind the stick shift.
2. Route the wire to the cavity under the center console, and connect to the red/black wire pair on the converter.
3. Connect the industrial connector provided by the TOFU board to the yellow/black wire pair on the converter.
4. Plug in the industrial connecetor to the Pi and start the car to test the power. The Pi should boot up.
5. Switch the input to HDMI via the button on the steering wheel if it isn't there already. The Pi should be running the CarPlay app.

#### 2 - Buddy Board Option

1. Wire the IG2, ACC and +B wires on the Option Coupler to the corresponding pins on the Buddy Board. Ensure that the connections are secure and properly insulated. Use ferrules to ensure solid connections.
2. Connect the industrial connectors between the TOFU and the Buddy Board.
3. Unplug the connector for the physical button controls on the center console and plug the cable into the female port on the MITM splitter.
4. Connect the male port on the MITM splitter to the center console button controls. 
5. Connect the 7-pin header to the Buddy Board. is allows the MITM board to intercept and process button inputs before passing them to the console.

## CAN-BUS (optional)

1. Connect the USB CAN adapter to the Pi.
2. Plug in the CAN BUS cable to the OBD-II port on the car.

## Connecting Accessories

1. Plug in the CarPlay dongle.
2. Plug in the USB CAN adapter.
3. Plug in the USB jumper from the Pi Zero W to the TOFU board.


# Works in Progress

1. (eventually) A replacement screen for the S660 with touchscreen capabilities and a higher resolution than the stock screen.

# Script Details

**What the script does**, in short (see the script's own comments and
`hardware/BUILD_NOTES.md` §4, §22, §24, and §29 for the full reasoning):

- Trims ~10s off boot by disabling cloud-init, unneeded timers/services, swap, and the
  firmware's own initramfs auto-detection, and by quieting the kernel console.
- Enables Overlay FS: the real root filesystem is mounted read-only underneath a writable
  tmpfs layer, so a hard power cut — this car's normal shutdown path, via ignition, on every
  drive — can't corrupt it. Needs an initramfs to actually run (that's what the auto-detection
  above skips; this one is loaded explicitly instead), which is installed and built during
  provisioning. `/boot/firmware` stays normally writable throughout — verified against a real
  hard power cut (`BUILD_NOTES.md` §29).
- Shrinks root to 64 GiB once and gives the rest of the disk to a `/persist` partition,
  which the overlay does not cover. The systemd journal and the last-known clock live there,
  so every drive's logs survive the ignition cutting power (`BUILD_NOTES.md` §31).
- Installs `cage` (Wayland kiosk compositor) + `seatd`, the udev rule that gives the
  Carlinkit dongle non-root USB/WebUSB access, and a Chromium managed policy that
  pre-grants the dongle to the kiosk page — no on-screen authorisation, ever, even after a
  browser-profile reset (BUILD_NOTES §28).
- Installs system Chromium and builds this repo's vendored `node-CarPlay`/`carplay-web-app`
  source.
- Writes and enables the systemd unit that launches the kiosk on boot.
- Preloads the HDMI component drivers and overlaps the web server and compositor startup.
  (An earlier version of this also shipped an auto-refreshed uncompressed kernel image for
  a further ~2s savings; reverted after a field failure — see `BUILD_NOTES.md` §26.)
- Starts host Bluetooth after 15 s for the trackpad, including when Chromium requests
  BlueZ through D-Bus. Pairing data and the Bluetooth radio remain available.

**By design, networking is requested 20 s after Linux starts**, and timer coalescing
can delay it further. Nothing on the boot-critical path depends on the network,
since Wi-Fi is never guaranteed inside the car. Don't "fix" this; it's intentional.
If the Pi seems unreachable right after a reboot, give it a minute.

## Developing the app

The app source is the `node-carplay` library plus `carplay-web-app`, modified from upstream
[`rhysmorgan134/node-CarPlay`](https://github.com/rhysmorgan134/node-CarPlay) (MIT). It is
vendored directly into this repo at
[`hardware/path-b/node-CarPlay/`](hardware/path-b/node-CarPlay/). It is not a separate
clone or an npm/git dependency. Edit it in place, rebuild, and redeploy by pulling this
repo onto the Pi; the kiosk serves
`~/react-carplay-s660/hardware/path-b/node-CarPlay/examples/carplay-web-app`. See that
directory's own `README.md` and `hardware/BUILD_NOTES.md` §11 and §23 for the exact
build/deploy commands and toolchain gotchas.

**Overlay FS is on in normal use**, so changes made on the Pi vanish at the next power-off.
Turn it off before you deploy (BUILD_NOTES §29), and turn it back on afterwards.

## Thanks

This project builds on [node-carplay](https://github.com/rhysmorgan134/node-CarPlay) and
began as a fork of [react-carplay](https://github.com/rhysmorgan134/react-carplay), both by
Rhys Morgan, with significant CarPlay improvements contributed upstream by @gozmanyoni and
@steelbrain.

If you'd like to show them appreciation, you can [buy gozmanyoni a coffee](https://www.buymeacoffee.com/ygoz) or [buy Rhys a coffee](https://www.buymeacoffee.com/rhysm).
