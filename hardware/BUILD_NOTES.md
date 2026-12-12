# S660 CarPlay — Build Notes

Open-source CarPlay head unit for the Honda S660, built on a Raspberry Pi Compute
Module 4 (CM4) and an Oratek TOFU carrier board. This document records the build
process, every non-obvious fix, and the reasons behind each one. Read it before you
start, because several steps fail in ways that are hard to diagnose without the notes.

> **Writing style:** short, direct sentences, one instruction at a time. This is on
> purpose. It keeps the build steps easy to follow and easy to translate.

---

## 1. Current status

> **2026-10-07:** the "current status" text below is from August 2026 and is kept as history.
> Today the unit runs only the web app in system Chromium (Path B), with hardware decode
> (§27.1), the overlay (§29) and the `/persist` log partition (§31). Path A was retired (§32).
> The kiosk unit is `carplay.service` (§33). **Unit names in §5–§20:** `carplay.service` there
> means the old Path A Electron unit, and `carplay-dev-chromium.service` is today's
> `carplay.service`.
>
> **2026-10-18:** CAN-bus work has started with a USB discovery adapter; wiring and rules are in §34.
>
> **2026-10-24:** The Buddy Board rev B passed its bench test; results and open findings are in §35.
> The ATtiny85 power-supervisor firmware and the Pi-side programmer are in §36.

**What works now:**
- Raspberry Pi OS Lite (64-bit) boots on the CM4 + TOFU.
- Two working software paths exist (see below). Both start on their own at boot,
  full-screen, and are stable.

**Two paths — and a decision made:**
- **Path A (Electron AppImage):** `react-carplay` runs under `cage` with `--disable-gpu`
  (software rendering). Stable and renders correctly, but does NOT use the CM4 GPU. This
  was the working path through most of the build.
- **Path B (system Chromium — CHOSEN):** the browser-based `carplay-web-app` runs in the
  Pi's system Chromium, which **composites on the GPU** (hardware accelerated, confirmed
  via `chrome://gpu`). This is the path forward. See Section 8.5.

As of the latest session, Path B is validated up to the hardware boundary: the web app
builds, serves, loads in GPU-accelerated Chromium on the Pi, and reaches its
"Plug-In Dongle" ready state with zero GPU crashes and zero `dma_buf` errors.

**What is NOT yet tested:**
- A real CarPlay session. The Carlinkit dongle has not arrived yet.
- **Video decode** — hardware (V4L2) vs software. This is the last open question and
  needs the dongle streaming live H.264. Compositing is solved; decode is not yet.
- Boot from the M.2 NVMe SSD. The drive has not arrived yet.

---

## 2. Hardware

| Part | Choice | Note |
|------|--------|------|
| Compute | CM4, 8GB RAM, Lite (no eMMC), with WiFi | 8GB chosen for resale/reuse value; 4GB is enough for this build |
| Carrier | Oratek TOFU | Wide 12V input, onboard M.2, native 40-pin GPIO (standard Pi pinout; NO silkscreen pin numbers — pin 1 is at the corner nearest the USB ports) |
| Storage (now) | microSD (A2-rated) | Temporary, until the NVMe arrives |
| Storage (planned) | 2242 B-M key NVMe, via M.2 Key M adapter | Final boot device |
| CarPlay link | Carlinkit CPC200-CCPA dongle | **Required — see Section 7** |
| Cooling | Heatsink attached; fan not yet wired | Fan connector is a later stage |

**Test environment caveat:** All current testing is on an open desk, directly under
a mini-split AC unit. These thermal and boot-time numbers will NOT match the final
enclosed, in-car install. Re-test thermals after you build the enclosure and wire
the fan.

**Software baseline:**
- Raspberry Pi OS Lite 64-bit, Debian 13 (Trixie)
- Kernel `6.18.39+rpt-rpi-v8`, aarch64

> Package names and versions below are correct for this Trixie build. Other builders
> on a different OS release may see different names (for example, `libfuse2t64` versus
> `libfuse2`). Check before you assume.

---

## 3. Architecture decision — provisioning script, not a container

The goal is a build another S660 owner can reproduce. Two options were considered:

- **A container (Podman/Docker):** Rejected. `react-carplay` needs direct access to
  the GPU (`/dev/dri`), USB devices, and the display. A container hides these by
  default, so you must map each one by hand. A container also does not hold the
  system-level parts this build needs: `systemd` units, `udev` rules, and boot
  settings. Docker also adds a background service that slows boot.
- **A provisioning script:** Chosen. A single shell script sets up a fresh Raspberry
  Pi OS Lite install to the working state. It covers the system-level parts a
  container cannot, and it adds no runtime layer between the app and the hardware.

The script is built up step by step in `~/s660-provision/provision.sh`, capturing
each command only after it is confirmed to work on real hardware.

---

## 4. Boot-time optimization

Do this measurement-first. Change one thing, reboot, measure again.

**Use the right tool.** `systemd-analyze blame` lists slow units, but many run in
parallel and do not delay the finish. Use `systemd-analyze critical-chain` instead,
which shows the real chain of units that block startup.

**Measure the right target.** The default target (`multi-user.target` / `ssh.service`)
is not the goal. The goal is "the CarPlay screen is visible." Once the app service
exists, measure it directly:
```bash
systemd-analyze critical-chain carplay.service
```

**Measured result (microSD, before NVMe):**
- `multi-user.target`: 7.547s — the wrong number. It waits on `ssh.service`, which
  waits on the network stack.
- `carplay.service`: **4.465s** — the number that matters. Its critical chain contains
  NO `network.target` at all, which confirms the `After=local-fs.target` design works:
  the app starts fully independent of `NetworkManager` (which adds 2.478s in parallel,
  off the critical path, costing the screen nothing).

So the honest headline is ~4.5s from power-on to CarPlay service start, on the microSD,
before the NVMe. The `~355ms` `binfmt` pair is the only trimmable item left in the
chain, but it is minor and may matter for multi-arch container builds — leave it.

**Changes that helped (in order of impact):**
```bash
# cloud-init — first-boot setup tool, not needed on every boot. ~3s saved.
sudo systemctl disable cloud-init cloud-init-local cloud-config cloud-final
sudo touch /etc/cloud/cloud-init.disabled

# apt-daily — background update check. Disable the TIMER, not just the service.
# A .timer fires the .service on a schedule; disabling the service alone does nothing.
sudo systemctl disable --now apt-daily.timer apt-daily-upgrade.timer
sudo systemctl mask apt-daily.service apt-daily-upgrade.service

# Optional, if unused on your build:
sudo systemctl disable man-db.service bluetooth.service avahi-daemon.service
```

**In `/boot/firmware/config.txt`:**
```
disable_splash=1
boot_delay=0
```

**Two lessons worth keeping:**
- `NetworkManager-wait-online.service` looked like the biggest delay in `blame`, but
  `critical-chain` showed it was never on the critical path. Disabling it did not help
  boot time. This is exactly why `critical-chain` matters more than `blame`.
- The correct fix for "the app waits on the network" is not to fight `ssh.service`.
  It is to give the app's own service a narrow `After=local-fs.target` and no network
  line at all. The dongle link is USB, not network, so the app never needs to wait
  on WiFi.

**Reference:** <https://ohyaan.github.io/tips/raspberry_pi_boot_time_optimization__complete_performance_guide/>

**Open item:** An `ssh.service` override to clear its `After=network.target` did not
take effect (the dependency edge stayed, per `systemd-analyze dot ssh.service`). Cause
not found. Deferred, because it does not affect the app's real startup path.

---

## 5. The kiosk display — cage + seatd

`react-carplay` is an Electron app. On Raspberry Pi OS Lite (no desktop), it needs a
minimal way to draw full-screen. We use `cage`, a single-app Wayland kiosk compositor.

### 5.1 cage pulls in an X11 layer — this is expected

Electron renders through X11 by default, so `cage` needs `xwayland` underneath it.
Installing `cage` pulls in ~120MB of packages. An attempt to trim the extras with
`apt-mark auto` + `apt autoremove` removed **nothing** — confirming the packages are
genuinely required by `xwayland` / `xserver-common`, not optional bloat. This X11
footprint is the unavoidable cost of Electron's default X11 rendering path.

> A leaner "native Wayland" path (Path B: Electron's Ozone Wayland backend, no
> XWayland) exists but was not adopted. It carries a higher risk of a hard-to-debug
> rendering bug. Revisit only if the footprint becomes a real problem.

```bash
sudo apt install -y cage
```

### 5.2 seatd — the critical group-name gotcha

`cage` needs to claim the display and input devices with no user logged in. `seatd`
brokers this. Install it and enable it:
```bash
sudo apt install --no-install-recommends -y seatd
sudo systemctl enable --now seatd
```

**The gotcha:** the guides say to add your user to a `seat` group. On this build that
group **does not exist**. Check the service file:
```bash
systemctl cat seatd.service
# ExecStart=seatd -g video   <-- the allowed group is "video", NOT "seat"
```
So add your user to `video`, then **log out and back in** (group changes only apply on
a new login):
```bash
sudo usermod -aG video "$USER"
```
Confirm with `groups` after re-login. This name has varied across Debian releases;
always check `systemctl cat seatd.service` on a new board.

### 5.3 Confirm the display path works

```bash
sudo apt install -y --no-install-recommends xterm
cage -- xterm        # a full-screen terminal should appear on the HDMI monitor
```
Run this over SSH is fine, but the output appears on the Pi's physical monitor, not
in the SSH session. `cage` draws directly to the display hardware (DRM); it does not
travel back over SSH. Keep a monitor plugged in.

The `eglQueryDeviceStringEXT ... EGL_BAD_PARAMETER` messages are harmless noise on
the Pi's wlroots stack. Ignore them.

---

## 6. Installing react-carplay

### 6.1 udev rule for the dongle
```bash
FILE=/etc/udev/rules.d/52-nodecarplay.rules
echo 'SUBSYSTEM=="usb", ATTR{idVendor}=="1314", ATTR{idProduct}=="152*", MODE="0660", GROUP="plugdev"' | sudo tee $FILE
sudo udevadm control --reload-rules
sudo udevadm trigger
# Confirm your user is in plugdev (log out/in if you must add it):
sudo usermod -aG plugdev "$USER"
```

### 6.2 Download and extract the AppImage

> **Retired (§32, 2026-10-07):** Path A only. Path A has been removed; this section is kept as
> history. Do not follow it to set up a unit. Use `provision.sh` instead.

Download the 64-bit ARM build:
```bash
mkdir -p ~/react-carplay
curl -L https://github.com/rhysmorgan134/react-carplay/releases/download/v4.0.5/react-carplay-4.0.5-arm64.AppImage \
  --output ~/react-carplay/carplay.AppImage
chmod +x ~/react-carplay/carplay.AppImage
```

**Gotcha 1 — FUSE library.** AppImages mount through FUSE. Trixie ships a newer FUSE;
install the compatibility library:
```bash
sudo apt install -y libfuse2t64 || sudo apt install -y libfuse2
```

**Gotcha 2 — missing `libz.so`.** The AppImage launcher fails with
`libz.so: cannot open shared object file`. Note the name: `libz.so`, not `libz.so.1`.
The unversioned name normally ships only in the `-dev` package. Rather than install a
compiler package, create the one symlink it needs:
```bash
sudo ln -s /usr/lib/aarch64-linux-gnu/libz.so.1 /usr/lib/aarch64-linux-gnu/libz.so
sudo ldconfig
```
> This is an unusual line to bake into a script. A future Debian release could ship
> `libz.so` directly, or change the path. Keep the comment next to it in the script.

**Extract, do not mount.** Extract the AppImage once and run the real binary directly.
This removes the FUSE mount step from every launch (a small boot win) and sidesteps
the launcher entirely:
```bash
cd ~/react-carplay
./carplay.AppImage --appimage-extract    # creates squashfs-root/
```
The real executable is then at `~/react-carplay/squashfs-root/react-carplay`.

**Run flag — `--no-sandbox`.** The extracted `chrome-sandbox` does not have the
elevated permissions Electron expects, so the app needs `--no-sandbox`. This is
acceptable here: one trusted app, no untrusted web content ever loads in it.

---

## 7. IMPORTANT CORRECTION — the dongle is required

An earlier design idea was to drop the Carlinkit dongle and plug the iPhone straight
into a CM4 USB port ("wired CarPlay"). **This does not work with this software stack.**

- `react-carplay` (via `node-carplay`) only ever talks to a Carlinkit-class dongle.
  It never talks to the iPhone directly.
- The dongle performs the CarPlay handshake with the phone. That handshake needs
  Apple MFi authentication, which requires a licensed chip. A bare Pi USB port cannot
  do it.
- node-carplay's own README states plainly that wired-to-wireless adapters will not
  work; you need a dongle that converts a factory/Android system into CarPlay
  (CPC200-CCPA or similar).

**What "wired mode" actually means:** it is only about how the *phone* connects to the
*dongle* — by cable instead of over WiFi. The dongle is always in the chain either
way. Wired-to-dongle still gives the reliability win (instant, no wireless handshake),
so it is a good choice — you just keep the dongle.

**Action:** the BOM must keep the Carlinkit CPC200-CCPA. You also need a data-capable
Lightning/USB-C cable (a charge-only cable will not carry CarPlay).

---

## 7b. react-carplay vs node-carplay — the relationship (and a corrected assumption)

These two repos by the same maintainer are **layers, not competitors**:

- **`node-carplay`** = the **library** (npm package). Talks to the Carlinkit dongle over
  USB, handles the CarPlay protocol, forwards H.264 video + PCM audio. No UI. Runs in
  Node.js (native USB) OR the browser (WebUSB). Ships an example, `carplay-web-app`.
- **`react-carplay`** = a **full application** (Electron + React) built ON TOP of
  node-carplay: settings page, CAN bus integration, key bindings, MOST bus audio, camera
  support. node-carplay is a *dependency* of react-carplay.

Stack: dongle → **node-carplay** (protocol/USB) → **react-carplay** (UI/features) → screen.

**CORRECTED ASSUMPTION (important):** it looks like react-carplay is "untouched for four
years / abandoned in favour of node-carplay." That is **wrong**, and it nearly sent us
down a needless rewrite. What is stale is only the **published AppImage binary**
(v4.0.5, Nov 2024). The **source repo is current**:
- `package.json` pulls `"node-carplay": "github:rhysmorgan134/node-CarPlay"` — i.e. it
  already tracks node-carplay's **main branch**, not a pinned old version.
- Built with Vite + `@electron-toolkit`, `zustand`, MUI 5, react-router 6, and Web
  Workers for the CarPlay/video/audio pipeline — a modern 2023-era architecture.
- Structured source was last indexed (DeepWiki) as recently as Sept 2025.

**Consequence for this build:** "fork react-carplay and update it to the latest
node-carplay" is a much SMALLER job than feared, because the source already tracks
current node-carplay. The real work is: fork → build **from source** (not the stale
AppImage) → bump the bundled Electron to a version with working Pi GPU support → layer
S660-specific changes on top.

**Why this reopens Path A vs Path B (Section 8.5):** Path A's GPU failure may have been
purely the *stale bundled Electron 27 in the v4.0.5 binary*, not Electron itself.
Building react-carplay from source with a current Electron could give BOTH the GPU win
(Path B's advantage) AND react-carplay's full feature set (CAN, settings, camera —
which the minimal `carplay-web-app` lacks). That would be the true "do it right"
outcome: not choosing between them, but getting both. **To verify:** check what Electron
version react-carplay's current `main` targets, and whether that Electron reaches the
GPU on this board. See Section 15 (next session).

---

## 8. The GPU / rendering investigation

This is the biggest open technical item. Read it before changing any render flags.

### 8.1 There are TWO separate problems
1. **Compositing** — Chromium cannot hand its rendered buffers to `cage` cleanly.
   The error is `Failed to export buffer to dma_buf: No such file or directory (2)`.
2. **Video decode** — the H.264 stream from the dongle. This is the one that matters
   most for CarPlay, and it is a known Electron issue (electron/electron #34825): the
   bundled Electron uses software video decode, while the Pi's *system* Chromium uses
   V4L2 hardware decode.

### 8.2 Root cause of the dma_buf failure
The CM4 splits graphics across two DRM devices: `v3d` (the 3D render node,
`renderD128`) and `vc4` (the display/HDMI node). Chromium tries to allocate a scanout
buffer (GBM flag `GBM_BO_USE_SCANOUT`) on the render node, which cannot allocate
scanout buffers. This is a known, unresolved upstream Chromium bug that many other
projects hit on wlroots-based compositors.

### 8.3 The bundled browser
`react-carplay` bundles its own Electron 27 / Chrome 118.0.5993.129. Upstream Electron
does **not** carry the Raspberry Pi Foundation's downstream patches for hardware video
decode or correct GBM handling. So no flag can reach hardware paths that are not
compiled in.

> To read the bundled version (the app ignores `--version` and just prints `true`):
> ```bash
> strings ~/react-carplay/squashfs-root/react-carplay | grep -m1 "Chrome/[0-9]"
> ```

### 8.4 Flag combinations tested (all measured, not guessed)

| Flags | GPU crashes | dma_buf errors | Result |
|-------|:-----------:|:--------------:|--------|
| *(default, no GL flags)* | 0 | many, per-frame | Renders, but continuous per-frame fallback → poor framerate |
| `--ozone-platform=wayland --enable-features=UseOzonePlatform` | 3 | 6 | Crashes 3×, then full software fallback |
| `... --use-gl=angle --use-angle=gl --ignore-gpu-blocklist` | 3 | 6 | Still crashes 3× |
| `... --disable-gpu-compositing` | 0 | 0 | **Black screen** — stopped crashing by stopping rendering |
| `--disable-gpu` | 0 | 0 | **Software, stable, renders correctly ← CURRENT CONFIG** |

**Correct flag names for Chrome 118** (they changed across versions):
- `--use-gl=angle --use-angle=gl` (NOT `--use-gl=egl`; the `--use-gl=` → `--gl=`
  rename happened in Chrome 123, after 118).
- `--ignore-gpu-blocklist` (NOT the older `--ignore-gpu-blacklist`).

### 8.5 Conclusion — Option 2 chosen and validated
> **Update 2026-08-23:** a from-source **Electron 33** build was tested on the CM4 and
> hits this exact `dma_buf` failure too — and `--ozone-platform=drm` isn't compiled into
> stock Electron. So a newer Electron does NOT clear this wall. Full retest in §17.

Option 1 (finding the right flags for the bundled Electron) is exhausted. No flag
combination gives working, stable GPU acceleration with the bundled Electron 27 /
Chrome 118. Path A's shipped config is `--disable-gpu` — software rendering, stable,
renders correctly, but no GPU.

**Option 2 was tested and it works.** Running the browser-based `carplay-web-app` in the
Pi's **system Chromium** (installed as the `chromium` package on Trixie; binary at
`/usr/bin/chromium`) composites on the GPU. Confirmed via `chrome://gpu`:

| Feature | Status |
|---------|--------|
| Compositing | **Hardware accelerated** ✓ (the exact thing that crashed Electron) |
| OpenGL | Hardware accelerated ✓ |
| Rasterization | Hardware accelerated ✓ |
| WebGL / WebGL2 | Hardware accelerated ✓ |
| Canvas | Hardware accelerated ✓ |
| **Video Decode** | **Software only** — the last open item, needs the dongle to fix/test. **→ Superseded 2026-09-12: measured HARDWARE with the dongle streaming (Chromium's GPU process holds `/dev/video10`); see §27.1.** |

The system Chromium carries the Raspberry Pi Foundation's downstream GBM and V4L2
patches that upstream Electron lacks. Under `cage`, it renders with **zero `dma_buf`
export failures and zero GPU-process crashes** — the wall that stopped Path A is gone.
See Section 11 for the full Option 2 build steps.

**Status of the two problems from 8.1:**
- **Compositing (Problem 1): SOLVED** on Path B. Hardware accelerated. ✓
- **Video decode (Problem 2): open.** `chrome://gpu` shows "Software only." Fixing this
  likely needs an explicit V4L2 decode feature flag on Chromium's launch line, and can
  only be *tested* with the dongle streaming real H.264. This is the top task for the
  next session. **→ Resolved 2026-09-12 (§27.1): HARDWARE, with no extra flag.** The
  "Software only" reading above predates the dongle and was never re-tested; `fuser` on
  `/dev/video10` during a live stream shows the decoder held by Chromium's GPU process.

**Do not decide video performance from a static screen.** The web app currently reaches
its "Plug-In Dongle" state — proof the stack runs, but it tells us nothing about live
video. The real acceptance test is: *does live CarPlay video play smoothly, and is
decode hardware or software?* That needs the dongle.

---

## 9. The Settings crash — and the service that fixes it

> **Retired (§32, 2026-10-07):** Path A only. Path A has been removed; this section is kept as
> history. Do not follow it to set up a unit. Use `provision.sh` instead.

**Symptom:** clicking "Save" in Settings dropped the app back to the terminal.

**Two wrong theories (recorded so nobody re-chases them):**
- Not the `askForMediaAccess` TypeError. That warning fires at startup too, without
  crashing, and the camera/mic fields were empty.
- Not the Chromium GPU crash limit. The crash happened even with `--disable-gpu`, so
  no GPU process existed to crash.

**Actual cause:** the app calls `app.relaunch()` after Save — it deliberately exits,
expecting something to start it again. Run by hand, nothing does, so it just exits.
Confirmed with:
```bash
grep -a -o "relaunch" ~/react-carplay/squashfs-root/resources/app.asar   # prints: relaunch
```

**Fix:** run it under a `systemd` service with `Restart=always`. When the app exits to
relaunch, `systemd` starts it right back. Note: it must be `Restart=always`, not
`on-failure` — a relaunch is a *clean* exit, which `on-failure` would ignore.

### 9.1 The service file: `/etc/systemd/system/carplay.service`
```ini
[Unit]
Description=S660 CarPlay kiosk (cage + react-carplay)
After=local-fs.target seatd.service
Wants=seatd.service

[Service]
User=s660
PAMName=login
TTYPath=/dev/tty1
TTYReset=yes
TTYVHangup=yes
TTYVTDisallocate=yes
StandardInput=tty
StandardOutput=journal
StandardError=journal
# --disable-gpu is INTENTIONAL, not a placeholder. See Section 8: real GPU accel
# crashes on this board's v3d/vc4 split (dma_buf scanout export failure), then
# Chromium falls back to software anyway. This flag gets the same stable end state
# without the crashes, so Settings saves and other reloads never crash.
ExecStart=/usr/bin/cage -- /home/s660/react-carplay/squashfs-root/react-carplay --no-sandbox --disable-gpu
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
```

### 9.2 Enable it
```bash
sudo systemctl disable getty@tty1.service   # frees tty1; the service claims it
sudo systemctl daemon-reload
sudo systemctl enable carplay.service
```

**CRITICAL — you must reboot.** Starting/stopping the service live, inside an existing
boot session, does NOT reliably set up the VT/PAM session, and the service will loop
(start → exit → restart every ~2s). A clean reboot sets it up correctly.
```bash
sudo reboot
```

**Why `PAMName=login` and the `TTY*` lines:** a service with nobody logged in has no
VT and no `XDG_RUNTIME_DIR`. `PAMName=login` runs it through the same login machinery
a real console login uses, which sets up the pieces `cage`/`seatd` expect. The `TTY*`
lines give it a clean terminal to claim and release properly.

---

## 10. Measurement lessons (how not to fool yourself)

Testing render performance is full of traps. Every one of these bit us:

- **"Feels smoother" lied once.** After 3 GPU crashes, Chromium fell back to software
  and *felt* smoother — but that was the fallback, not acceleration. Always cross-check
  the log (`GPU process exited unexpectedly`, `dma_buf` counts) against what your eyes
  see.
- **0% CPU means the app did not launch, OR the screen is static.** A rendering app is
  never at 0%. Twice, "all zeros" looked like success but was really a non-launch.
- **Do not run the test script with `sudo`.** As root, `cage` fails
  (`XDG_RUNTIME_DIR is not set`) because root has no seat session. Pre-authenticate
  once and run as your user: `sudo -v && ~/gpu-test.sh ...`
- **`pgrep -x name` misses child processes.** Chromium spawns render/GPU children with
  different names. Match by path instead: `pgrep -f "squashfs-root/react-carplay"`.
- **A static screen is a useless render benchmark.** With no dongle, react-carplay
  shows a still image, which is near-idle no matter how it renders. Real video is the
  only valid test.

---

## 11. Option 2 build — system Chromium + carplay-web-app (the chosen path)

This is the GPU-accelerated path (see Section 8.5). It replaces the Electron AppImage
with the Pi's system Chromium running the browser-based `carplay-web-app`, which talks
to the dongle over **WebUSB**. Validated up to the hardware boundary; video decode is
the one remaining open item.

### 11.1 Install system Chromium
```bash
sudo apt install -y chromium      # on Trixie the package is "chromium", NOT "chromium-browser"
which chromium                    # confirm: /usr/bin/chromium
```
The udev rule from Section 6.1 (`52-nodecarplay.rules`) is what grants WebUSB access to
the dongle — that work carries straight over. No native USB bindings, no `libudev`
compile: the browser owns the USB device via WebUSB.

### 11.2 Node.js
A fresh Lite install has neither Node nor npm. Do NOT use `apt install nodejs` (too
old). Use NodeSource for a current LTS:
```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
node --version    # want v20.x
npm --version
```

### 11.3 Build node-CarPlay — WITH THE TOOLCHAIN GOTCHA

`carplay-web-app` lives inside the `node-CarPlay` repo and references the parent by
relative path (`file:../../`). As of the S660 error-status/reconnect work, this whole
repo is **vendored directly into `react-carplay-s660`** (MIT, modified from upstream
`rhysmorgan134/node-CarPlay`) at `hardware/path-b/node-CarPlay/` — it is no longer a
separate clone. Pull the whole `react-carplay-s660` repo onto the Pi (you need it there
anyway for Path A) and build in place:
```bash
cd ~/react-carplay-s660/hardware/path-b/node-CarPlay
npm install
```

**THE GOTCHA, for context.** The repo (v4.3.0) was originally written against older type
definitions than a fresh Node 20 provides — a plain `npm install` on a brand-new clone of
*upstream* throws TypeScript errors (`Timer` vs `Timeout`, `Buffer`/`SharedArrayBuffer`
mismatches) because its `package.json` declares `@types/node@^18.11.9` +
`typescript@^5.2.2` with carets that let npm drift to newer, incompatible patches. The
vendored copy here already carries a `package-lock.json` with the working pinned
versions resolved, so a plain `npm install` (which honors the lockfile) should just work.
If you ever regenerate the lockfile from scratch (e.g. `rm package-lock.json && npm
install`), you may hit this again — re-pin with
`npm install --save-dev --save-exact @types/node@18.11.9 typescript@5.2.2` if so.

Then build ONLY the web target (the Node target has errors we do not need — the web app
never uses the Node USB path):
```bash
npx tsc --build ./tsconfig.build.json       # rebuilds dist/modules (shared with the web target)
npx tsc --build ./src/web/tsconfig.json     # should complete silently, 0 errors
```
> Note: the `package.json` has `"prepare": "npm run build"`, which npm runs
> automatically after any install and triggers the FULL (failing) build. That is why the
> web app install below uses `--ignore-scripts`.

### 11.4 Install and run the web app
```bash
cd ~/react-carplay-s660/hardware/path-b/node-CarPlay/examples/carplay-web-app
npm install --ignore-scripts          # --ignore-scripts avoids re-triggering the parent's failing "prepare"
```
> The install reports many "vulnerabilities" and deprecation warnings. These are in
> build-time dev dependencies of an old create-react-app, not in code that runs on the
> dash. **DO NOT run `npm audit fix --force`** — it upgrades to breaking versions and
> destroys the working build. For a locked-down offline kiosk loading one local page,
> these dev-dependency CVEs are not a real attack surface. Leave them.

Run the dev server (faster than a production build for testing; leave it running):
```bash
npm start                             # serves http://localhost:3000
```

### 11.5 WebUSB rules — why it must run ON the Pi
WebUSB is only available on **`localhost` or HTTPS**, and needs a **user gesture** (a
click) plus a device present. **→ The gesture requirement no longer applies on this unit: a
`WebUsbAllowDevicesForUrls` managed policy pre-grants the dongle to `http://localhost:3000`
(§28), so `getDevices()` finds it on first load with nobody at the screen. The localhost/HTTPS
rule still holds.** Consequences:
- Viewing `http://<pi-ip>:3000` from another computer shows a **blank/non-working page** —
  remote HTTP disables WebUSB. This is correct behavior, not a bug.
- The app MUST run in Chromium **on the Pi**, pointed at the Pi's own `localhost:3000`,
  because only there is it (a) a localhost origin and (b) physically attached to the
  dongle.

### 11.6 Launch it in GPU-accelerated Chromium
Stop the Path-A service first so it is not holding the display (remember `Restart=always`
may have revived it):
```bash
sudo systemctl stop carplay.service
systemctl is-active carplay.service   # want: inactive
pgrep -x cage                         # want: empty
```
Then, with `npm start` still running in another session:
```bash
cage -- chromium --ozone-platform=wayland --kiosk --no-sandbox http://localhost:3000
```
Success = the "Plug-In Dongle" button appears on the Pi's monitor, with zero `dma_buf`
errors and zero GPU crashes in the log. That is the full stack proven, minus the dongle.

### 11.7 What changes when this becomes the shipped service
Once the dongle/video test passes, `carplay.service` (Section 9.1) changes: its
`ExecStart` swaps the Electron AppImage for Chromium, and the service also needs the
dev server (or a static production build served locally) running first. There is still
only ONE `cage`, one service, owning the display — Path B replaces the body of the
service, it does not run alongside Path A. (Exact unit file: TODO after the video test.)

---

## 12. Power safety — surviving an automotive power environment

A car is a hostile power environment: the engine can be switched off mid-write, the
battery can die, a fuse can blow, or a wiring fault can cut power with no warning. The
build must not corrupt its own filesystem when this happens. Two mechanisms cover this,
from two directions. They are complementary, not redundant.

### 12.1 Graceful shutdown — handles the EXPECTED power-off

This is the normal case: the driver turns the car off. Tap three wires:

- **ACC** — the *signal*. When it drops, the car just turned off → trigger a graceful
  shutdown. Sensed via an opto-isolator (PC817-class) into a GPIO pin (see BOM Phase 3).
- **CONSTANT** (12V always-on) — the *hold-up power*. This keeps the Pi alive for the
  few seconds it needs to finish shutting down AFTER ACC drops. This wire is the key
  one: if the Pi were powered only from ACC, it would lose power mid-shutdown — the
  exact ungraceful cut we are trying to avoid.
- **ON** — confirm what this actually switches on the S660 before relying on it; it may
  be redundant with ACC.

Shape of it: **ACC says when to shut down; CONSTANT keeps it alive long enough to do
so.** On ACC return, applied power boots the Pi automatically (the TOFU's wide input
handles this — no power-button logic needed).

> **Bench test:** drop ACC, confirm the shutdown script fires, and time that CONSTANT
> holds power until shutdown completes.

### 12.2 OverlayFS read-only root — handles the UNEXPECTED power-off

No shutdown sequence can run if power simply vanishes (battery disconnect, blown fuse,
wiring fault). OverlayFS makes that case harmless:

- The root filesystem becomes **read-only**. Nothing can ever write to it.
- A second layer, held **in RAM**, catches all writes. Apps behave normally; the writes
  land in memory, layered on the read-only base.
- On power loss, the RAM layer vanishes. Next boot is byte-for-byte identical. No
  corruption is possible, because the disk was never mid-write.

Raspberry Pi OS has first-class support: `raspi-config` → Performance → Overlay File
System. **Bonus:** with a read-only root there are no writes to the boot device during
normal running, which greatly reduces SD-card / NVMe wear.

**The design is NOT "read-only everything."** It is **read-only root + a deliberate
writable carve-out** for the few things that must survive a power cycle:
- **Dashcam footage** (BOM Phase 8) — writes to a real writable partition on the NVMe
  (dashcam writes ride PCIe, off the boot device).
- **Telemetry/CAN logs** (BOM Phase 7), if kept.
- **Settings changes** — decide per case: should an in-car config tweak survive the next
  shutdown, or be thrown away? (For a locked-down daily-driver image, throwing them away
  is often the safer default.)

### 12.3 Why no UPS / supercapacitor

A UPS buffer (BOM Phase 3.5) is **pinned/dropped**: automotive-grade modules that fit a
12V-native, wide-temperature use case are hard to source and oversized for the need. It
would only have added a third, marginal layer (keeping the unit *running* briefly through
a glitch) — the least important of the three for a dashboard that boots in ~4.5s anyway.
Graceful shutdown + OverlayFS cover both the expected and the catastrophic case without
it.

### 12.4 When to actually turn OverlayFS on

**Do this LAST**, on the NVMe, after the build is otherwise finished and proven. Two
reasons:
- Read-only root makes development painful — every change needs the overlay turned off,
  changed, then back on. Keep a normal writable system while still actively building.
- OverlayFS setup is tied to the specific boot device and partition layout. Setting it
  up on the microSD now, then re-imaging to NVMe, means doing it twice. Do it once, on
  the NVMe, as the final lock-down step.

---

## 13. Developer mode / contributor setup (provisioning-script flags)

For an open-source project, others need an easy way to get a working build environment.
This is handled by optional flags on `provision.sh`. **Design, to build after the fork
(needs the Pi to test the native-module compile).**

**VOCABULARY (keep these distinct — three "dev" concepts exist):**
- **dev toolchain** = the `--dev` / `--dev-claude` provisioning flags below.
- **dev channel** = the runtime A/B environment (Section 14) — a different thing.

### 13.1 The two-target rule (critical)
There are really two different machines, and dev tooling must NOT leak into the shipped
image:
1. **Production dashboard** — minimal, locked-down, OverlayFS read-only. NO compiler, NO
   Claude Code, NO dev tooling. Every extra package is attack surface, boot time, and wear.
2. **Developer/contributor box** — full toolchain, writable, for building and iterating.

**Rules baked into the script's help text:** never enable OverlayFS on a `--dev` machine;
never run a `--dev` install on the production unit. Mixing them defeats both goals.

### 13.2 The flag design (three tiers, additive)
```
./provision.sh              # production: builds the shippable dashboard only
./provision.sh --dev        # production baseline + assistant-agnostic dev toolchain
./provision.sh --dev-claude # everything --dev does, plus Claude Code optimizations
```
- **`--dev`** (assistant-agnostic — any contributor, any AI or none): Node/build toolchain,
  `build-essential`, the `electron-rebuild` deps for the native modules (`usb`,
  `socketcan`), git, clone the fork.
- **`--dev-claude`** (adds Claude Code, approach "(a)" — install + basic context only):
  - Install Claude Code via the **signed apt repo** (fits the controlled-update philosophy
    better than the background auto-updater; more auditable via signed-key verification).
  - Drop a `CLAUDE.md` in the repo root: project context (Electron CarPlay app for a CM4,
    build commands, the known gotchas — toolchain pins, Electron/GPU situation).
  - Keep it minimal. Do NOT pre-configure heavy permissions/agents/hooks (approach "(b)")
    — that imposes your workflow on contributors and rots as Claude Code's config evolves.

### 13.3 Caveats (decided, for when this is built)
- **Do not embed the Claude Code signing key/repo URL as an eternal copy.** Fetch the
  current key at run time from the official location (as the docs' commands do), or the
  flag breaks for everyone after Anthropic rotates the key. Pull the exact apt steps
  from `code.claude.com/docs/en/setup` at build time — they change.
- **The flag installs Claude Code; it cannot log you in.** Each contributor still needs
  their own paid account + `claude login`. Word the help text as "installs the tooling,"
  not "gives you a working assistant."
- **A committed `.claude/settings.json` with pre-approved permissions is a mild security
  consideration** for a public repo — you'd ship "these commands are auto-approved" to
  anyone who clones. If ever added, keep it conservative and documented. (Approach (a)
  omits it.)

---

## 14. Dual-environment / A/B deployment (stable + dev channels)

> **Retired (§32, 2026-10-07):** Path A only. Path A has been removed; this section is kept as
> history. Do not follow it to set up a unit. Use `provision.sh` instead.

Safety architecture so a broken dev build never leaves a non-working dashboard in the
car. Two complete react-carplay installs side by side; the CM4 always boots **stable**
by default, and you deliberately switch to **dev** to test. This is the software-layer
equivalent of keeping the microSD as a backup after moving to NVMe.

**Design, to build AFTER the fork exists** (there is no second build to hold yet, and it
wants NVMe space — two full installs each with their own `node_modules` + Electron).

### 14.1 Mechanism — two systemd services (chosen: Option 2)
- `carplay-stable.service` and `carplay-dev.service`, each launching `cage` at its own
  install. Enable exactly ONE at a time.
- Rationale: anyone deliberately switching to a dev channel is already comfortable with
  `systemctl`, and the toggle can be wrapped in a script for ergonomics anyway.
- **Mutual exclusion is mandatory** — both services want `cage`, the display, tty1, and
  the seat; two active at once collide (the same conflict as running a manual `cage`
  against the live service). Enforce it two ways:
  1. A toggle script that stops one before starting the other, never both:
     `carplay-channel dev` → `systemctl disable --now carplay-stable; systemctl enable --now carplay-dev`
  2. `Conflicts=` in each unit file naming the other, so systemd itself refuses to run
     both — belt and suspenders.
- **Reboot to switch** (same VT/PAM-session caveat as Section 9.2 — live hand-off is
  unreliable).

### 14.2 The switching mechanism must be independent of the switched thing
Do NOT bake the channel switch into the dev build itself — if the thing that switches you
back is inside the thing that's broken, you can get stuck. The services and toggle script
are stable infrastructure; only the app they launch varies.

### 14.3 Interaction with OverlayFS
On a read-only-root production unit, the channel choice (which service is enabled) is
persistent state. Ensure the enabled-service state lives in (or is re-applied from) the
**writable carve-out**, alongside the dashcam-footage carve-out (Section 12.2). This is a
point *for* the design — the channel is one of the few things you'd deliberately make
persistent-writable on a locked image.

---

## 15. Open questions / next session

> **Update 2026-08-24 (§18):** the **Carlinkit dongle** and the **M.2 NVMe SSD** have both
> arrived and are installed — the Pi now boots from NVMe and runs live CarPlay. Items 1 and
> 2 below are done or partly done (see §18); the rest of this plan still stands.

**PRIMARY TRACK — fork react-carplay and build from source (see Section 7b):**

0. **Fork react-carplay, build from source on the Pi.** The source already tracks
   current node-carplay, so this is modernize-not-rewrite. Steps:
   - Fork the repo; clone your fork on the Pi.
   - `npm install` and build from source (watch for the same toolchain-pin class of
     issue we hit with node-carplay — Section 11.3).
   - Check what Electron version `main` targets: `grep electron package.json`.
   - Run the built app under `cage` and open its GPU status — does a current Electron
     reach the GPU on this board? If YES, we get features + GPU together (the ideal).
   - If it's still on an old Electron, bump the Electron devDependency to a current
     version with Pi GPU support and rebuild.

1. **Video-decode test (with the dongle).** ⏳ PARTLY DONE 2026-08-24 (§18) — live CarPlay
   runs on **Path A** (Electron, `--disable-gpu`) at poor framerate (software compositing +
   decode, by design); a `chrome://gpu` reading awaits a Path B boot (no address bar under
   the kiosk Electron). Whichever app path, plug in the dongle,
   connect the phone by cable, watch live CarPlay, and check `chrome://gpu` (or the
   Electron equivalent) for **Video Decode**: hardware (V4L2) or software. If software,
   try a V4L2 decode feature flag on the launch line. This is the last piece of the GPU
   story. (Path B / `carplay-web-app` in system Chromium remains the proven fallback.)
2. **Re-image to NVMe.** ✅ DONE 2026-08-24 (§18) — done as a **fresh Pi OS Lite reinstall
   onto the NVMe** rather than an `rpi-clone`; boot order set to the NVMe and the microSD
   removed. (Original plan kept for reference: clone the working microSD to the NVMe with
   `rpi-clone`, set `rpi-eeprom-config` to prefer the NVMe, keep the microSD as a backup.)
   - Confirm the NVMe fits the TOFU: 2242 size, B-M key. (M.2 Key M adapter is on hand.)
   - A fresh NVMe install is also the right moment to test `provision.sh` end-to-end.
3. **Finalize the shipped service** for whichever app path wins (Section 9.1 / 11.7):
   the `ExecStart` and any local-server needs depend on the choice above.
4. **Re-test thermals** once the fan is wired and the enclosure exists. Current numbers
   are open-air under AC and will not carry over. Check `vcgencmd get_throttled` (`0x0`).
5. **Boot time** — already good: `carplay.service` ready at 4.465s on microSD (Section 4).
   Re-measure against the real service target on the NVMe.
6. **Power safety (see Section 12), sequenced correctly:**
   - Wire ACC/CONSTANT and the opto-isolator; bench-test graceful shutdown on ACC drop.
   - Turn on OverlayFS read-only root **last**, on the NVMe, after the build is stable.
   - Plan the writable carve-out (dashcam → NVMe partition; decide settings persistence).
7. **GPIO breakout** — cable-connected T-Cobbler chosen (standard Pi pinout, pin 1 at
   the USB-port corner). When it arrives: power up and measure the T-Cobbler's labeled
   3.3V / 5V / GND terminals BEFORE wiring components, to confirm the ribbon is not
   mirrored (the TOFU header has no silkscreen pin numbers).
8. **Minor/deferred:** the `ssh.service` `After=` override that did not take effect.

---

## 16. Quick reference — the working path, start to finish

> **Retired (§32, 2026-10-07):** Path A only. Path A has been removed; this section is kept as
> history. Do not follow it to set up a unit. Use `provision.sh` instead.

Assuming a fresh Raspberry Pi OS Lite (64-bit) install, user `s660`:

```bash
# 1. Kiosk compositor + seat broker
sudo apt install -y cage
sudo apt install --no-install-recommends -y seatd
sudo systemctl enable --now seatd
sudo usermod -aG video "$USER"      # NOT "seat" — check: systemctl cat seatd.service
sudo usermod -aG plugdev "$USER"
# --- log out and back in here ---

# 2. Dongle udev rule
echo 'SUBSYSTEM=="usb", ATTR{idVendor}=="1314", ATTR{idProduct}=="152*", MODE="0660", GROUP="plugdev"' \
  | sudo tee /etc/udev/rules.d/52-nodecarplay.rules
sudo udevadm control --reload-rules && sudo udevadm trigger

# 3. App: download, fix libs, extract
mkdir -p ~/react-carplay && cd ~/react-carplay
curl -L https://github.com/rhysmorgan134/react-carplay/releases/download/v4.0.5/react-carplay-4.0.5-arm64.AppImage \
  --output carplay.AppImage && chmod +x carplay.AppImage
sudo apt install -y libfuse2t64 || sudo apt install -y libfuse2
sudo ln -s /usr/lib/aarch64-linux-gnu/libz.so.1 /usr/lib/aarch64-linux-gnu/libz.so && sudo ldconfig
./carplay.AppImage --appimage-extract

# 4. Service (write /etc/systemd/system/carplay.service from Section 9.1)
sudo systemctl disable getty@tty1.service
sudo systemctl daemon-reload
sudo systemctl enable carplay.service

# 5. REBOOT (required)
sudo reboot
```

---

## 17. 2026-08-23 — Electron-33 fork built from source + GPU retest on the CM4

> **Retired (§32, 2026-10-07):** Path A only. Path A has been removed; this section is kept as
> history. Do not follow it to set up a unit. Use `provision.sh` instead.

Forked react-carplay (CLedebur/react-carplay-s660), bumped Electron 27→33, and built it
**from source on the CM4** (the §15 primary track). Then retested GPU under `cage`.

**Build-from-source gotchas (Trixie / Node 20 / Python 3.13):**
- The `github:` git-dependencies (`node-carplay`, `pcm-ringbuf-player`) fail their `tsc`
  `prepare` build on modern TypeScript (5.7 typed-array generics — the §11.3 class of
  bug, for real). **Fix: switched both to the prebuilt npm releases** —
  `node-carplay@^4.1.0` (same repo, ≥ the main branch's 4.0.0) and
  `pcm-ringbuf-player@^0.1.0` (gozmanyoni's canonical package, which rhys's was forked
  from). *This is committed, and supersedes §7b's "track main via github" choice: npm
  4.1.0 is newer than main's 4.0.0, so no regression, and the build stops depending on a
  fragile source build.*
- Native modules need node-gyp ≥10 (Python 3.13 removed `distutils`; the ancient bundled
  `node-gyp@9.4.1` dies with `No module named 'distutils'`). node-gyp 13 needs Node 22;
  **node-gyp 11 is the match for Node 20** (`overrides: {"node-gyp":"^11"}`).
- `electron-builder install-app-deps` / `@electron/rebuild` **HANGS** on this Pi
  (deadlocks in its own orchestration — node-gyp itself is fine). Workaround: rebuild each
  native module directly: `cd node_modules/<m> && node-gyp rebuild --runtime=electron
  --target=33.4.11 --arch=arm64 --dist-url=https://www.electronjs.org/headers`
  (`usb` is N-API and needs no rebuild).
- Bug: `src/main/index.ts` calls `systemPreferences.askForMediaAccess` unconditionally —
  it's a macOS-only API and throws an UnhandledPromiseRejection on Linux. Needs a
  `process.platform === 'darwin'` guard.

**GPU retest result — the version bump does NOT help.** The built app under `cage` throws
**16× the same `dma_buf` scanout failure** as Electron 27 (`gbm_wrapper.cc: Failed to
export buffer to dma_buf` / `Failed to get fd for plane`). No GPU-process crash, no
SwiftShader — but per-frame `dma_buf` fallback (the "renders, poor framerate" state).
Also tried `--ozone-platform=drm` (direct-KMS, no cage, to skip the compositor handoff) →
`FATAL: Invalid ozone platform: drm`: stock Electron ships only x11/wayland/headless
Ozone backends (`drm` needs `ozone_platform_drm=true` at build time).

**Conclusion (confirms §8.5, now for a modern Electron too):** stock Electron cannot
cleanly GPU-composite on the CM4 at **any** version — the missing pieces (GBM scanout
patch, `ozone_platform_drm`, V4L2 decode) live only in a **custom build** or in **system
Chromium / Path B**. A bare Electron bump gives react-carplay's features on a modern stack
but the same software-ish compositing as before.

**Committed for now:** the git-deps→npm switch + this section. **Deferred** (pending an
architecture decision — a move to Path B would run react-carplay's *renderer* in system
Chromium behind a headless Node backend, which retires the Electron shell and its native-
ABI machinery): the node-gyp override, the direct-rebuild script, and the
`askForMediaAccess` guard.

---

## 18. 2026-08-24 — NVMe SSD in service; first live CarPlay on the CM4

**Storage.** The M.2 NVMe SSD is installed on the TOFU. Raspberry Pi OS Lite was
reinstalled **fresh onto the NVMe**; the build now boots from NVMe and the microSD has
been removed. The system is stable and in normal working order. (This diverges from the
§15.2 `rpi-clone` plan — a clean reinstall instead — which also sets up the first real
end-to-end `provision.sh` run, still to be done with the reworked script.)

**First live CarPlay — on Path A (Electron).** With the Carlinkit dongle + phone (wired),
CarPlay comes up and renders on the dash — the first full end-to-end run of the stack. The
running app is **Path A**: the Electron AppImage launched with `--disable-gpu`, so **both
compositing and H.264 decode are in software by design**. **Framerate is poor**, which is
the EXPECTED Path A trade (§8.5) — the stable "software everything" state, *not* the
per-frame `dma_buf` fallback of §17 (the `--disable-gpu` flag exists precisely to avoid
those GPU errors) and *not* the Path B GPU-composite path. Hardware (V4L2) decode is still
unwired — that remains THE open item.

**`provision.sh` reworked this session** (same PR; not yet run against the fresh NVMe
install): a single script selected by `TARGET_PATH` (a = Electron/software, b = system
Chromium/GPU), common phases run once, `node-CarPlay` pinned to a fixed ref, a hardened
AppImage download, and an `ERR` trap. See the script header.

**Still open (focus unchanged):**
- Decode-mode measurement is **moot on Path A** (GPU is disabled, so it is software by
  construction), and `chrome://gpu` is not reachable under the kiosk Electron (no address
  bar). The meaningful readout comes when Path B is tried — `TARGET_PATH="b"` boots system
  Chromium, where `chrome://gpu` → Video Decode and GPU compositing are both visible.
- The HW-decode route (a V4L2 decode feature flag on the launch line, or the
  custom-patched Electron of §8.5) is what turns "renders, poor framerate" into smooth video.
- Then: finalize the shipped service (§11.7); re-test thermals in the enclosure; enable
  OverlayFS read-only root LAST (§12 / §14).

---

## 19. 2026-08-24 — Stable/dev channel toggle: `carplay.service` + `carplay-dev-chromium.service`

> **Retired (§32, 2026-10-07):** Path A only. Path A has been removed; this section is kept as
> history. Do not follow it to set up a unit. Use `provision.sh` instead.

Realises the §14 dual-environment idea and the §11.7 "Path B service" TODO **without ever
clobbering the working Electron install.** `provision.sh` now provisions two independent
channels; both can coexist and you toggle at runtime:

- **`carplay.service`** — Path A, Electron `--disable-gpu` (software). ENABLED, autostarts.
  The stable channel; unchanged.
- **`carplay-dev-chromium.service`** — Path B, system Chromium + carplay-web-app (GPU
  compositing). Installed **DISABLED** — start it by hand to experiment. A launch wrapper
  (`~/carplay-dev/run-chromium-kiosk.sh`) serves the web app (`npm start`, §11.4), waits for
  `localhost:3000`, then execs `cage -- chromium … --kiosk`.
- **`carplay-dev-electron.service`** — reserved name for a future custom-patched-Electron
  channel (§8.5), if that route is taken. Not built yet.

**Mutual exclusion.** Only one may own tty1 at a time. The dev unit declares
`Conflicts=carplay.service` (systemd `Conflicts=` is symmetric), so starting either stops
the other. `getty@tty1` stays disabled — SSH in for a shell.

**Toggling — enable ONE + reboot.** The live `systemctl start` hot-switch is **CONFIRMED
BROKEN** on the CM4 (the cage→cage handoff drops HDMI; screen blank until reboot — see §20):
```bash
# -> dev Chromium/GPU:
sudo systemctl disable carplay.service && sudo systemctl enable carplay-dev-chromium.service && sudo reboot
# -> stable Electron:
sudo systemctl disable carplay-dev-chromium.service && sudo systemctl enable carplay.service && sudo reboot
```

**`provision.sh` shape change.** The one-shot `TARGET_PATH="a|b"` selector is replaced by two
independent flags — `INSTALL_STABLE_A` and `INSTALL_DEV_CHROMIUM` (yes/no) — because a single
selector cannot express "both present, toggle between them." Common phases still run once. To
add the dev channel to the existing NVMe box **without touching the stable install**, set
`INSTALL_STABLE_A=no` + `INSTALL_DEV_CHROMIUM=yes`. Pin fix: node-CarPlay has **no git tags**,
so `NODE_CARPLAY_REF` now targets the commit SHA `670f19e` (= package.json 4.3.0, master HEAD
2025-06-08) — the earlier `"v4.3.0"` was only the package version and was not checkout-able.

**Verified on hardware 2026-08-24 (§20)** — provisioned and booted the dev channel on the CM4;
`cage` + system Chromium come up and load the web app. The live hot-switch does NOT work
(§20); switch via enable+reboot as above.

**Expectations (important).** Path B fixes *compositing* (GPU), not *decode* — the CarPlay
H.264 stream stays software-decoded until the V4L2 / custom-Electron work (§8.5). So the dev
channel should smooth the UI and give a real `chrome://gpu` readout, but may not by itself fix
the CarPlay video framerate. **→ This expectation was wrong: measured 2026-09-12, Path B
decodes in hardware (§27.1). It was an inference from §8's pre-dongle reading, not a test.**

---

## 20. 2026-08-24 — Dev Chromium channel VERIFIED on hardware; live hot-switch is not viable

Provisioned the dev channel on the CM4 (`INSTALL_STABLE_A=no INSTALL_DEV_CHROMIUM=yes`, over
SSH — note the Pi's sudo needs a password, so the run is done by hand and the log read back).
Result: **the Path B dev channel works.** After enabling `carplay-dev-chromium.service` and
rebooting, `cage` + system Chromium come up and load the web app. **Performance is still
limited** — GPU compositing is active but H.264 decode stays software (exactly the §19
expectation); smoothing the CarPlay video is deferred to the V4L2 / custom-Electron work.
**→ The decode half of this was never measured and is wrong (§27.1): decode is hardware. The
framerate limit seen here was later traced to the dongle being asked for bench-monitor
resolution (§21), not to decode.**

**Live hot-switch is BROKEN — use enable+reboot.** Starting the dev service while the stable
Electron kiosk was up (`systemctl start carplay-dev-chromium.service`) left a blank screen: the
service and Chromium ran fine (`Result=success`, web server 200, `cage`+`chromium` up), but the
**HDMI output went `disconnected`**. The journal showed the outgoing cage die with `failed to
read Wayland events: Broken pipe` at the switch, then `HDMI: Unknown ELD version 0`. The
cage→cage / DRM handoff does not re-modeset the display. The reliable switch is enable-one +
reboot (clean modeset), now the only documented method (§19); `Conflicts=` is retained purely
as a safety net. (WebUSB still needs a click to authorise the dongle — a USB keyboard/mouse on
the Pi is enough.)

**Deploy finding — the on-disk stable unit is stale.** The `carplay.service` currently on the
NVMe predates this fork's fixes: its first line is corrupted (`4[Unit]`, so the entire `[Unit]`
section — `After=`/`Wants=seatd`, `Description=` — is silently ignored), and its `ExecStart`
lacks `--disable-gpu` (so stable Electron does GPU work and throws the §17 `dma_buf` errors at
boot — the poor framerate seen in §18). `provision.sh` emits the correct unit; regenerate it
with `INSTALL_STABLE_A=yes` to fix both. **TODO on the box.**

---

## 21. 2026-08-24 — Dev-channel perf fix: DongleConfig was requesting bench-monitor resolution

**Root cause found.** `carplay-web-app`'s `App.tsx` builds its `DongleConfig` — the
resolution + framerate it asks the **dongle** to encode, which the CM4 then has to
software-decode (§17) — from `window.innerWidth` / `window.innerHeight`, at `fps: 60`. That
is the *attached display's* size, not the S660's. The bench monitor used for testing
negotiates up to **3840x2160** (§20), so the dev channel was silently asking for, and
software-decoding, **5-10x more pixels/sec** than the car's real 800x480 screen will ever
need. This — not just "decode is software" — was the dominant cause of the poor framerate
in §20's first test.

**Fix.** Hardcoded the `DongleConfig` to the S660's real screen: `width: 800, height: 480,
fps: 30` (30fps is standard for a dash and halves the decode load again on top of the
resolution cut). The `videoContainer` div's CSS box is resized to the same fixed 800x480
(centered) **in the same edit** — `useCarplayTouch` normalizes touch coordinates by dividing
the container's rendered pixel size by these same `width`/`height` constants, so the two
must change together or touch mapping breaks. In the car this whole patch is a no-op: the
kiosk window IS 800x480, so `innerWidth`/`innerHeight` already equal these values — it only
matters on an oversized bench display.

**Confirmed on hardware 2026-08-24:** visibly smoother at 800x480. 30fps "makes a lot of
sense because of the screen itself" (the user's words) — not a compromise, a match to what
the target hardware actually needs. Touch alignment was not meaningfully verifiable on this
bench rig (mouse pointer on a non-touch monitor, no ground truth to compare against) —
deferred to the real 800x480 touchscreen.

**Persisted into `provision.sh`, not a fork.** `node-CarPlay` is upstream, pinned by exact
commit SHA (§19) — no fork exists for it (unlike `react-carplay`, §7b/§17). Forking the whole
repo for a 3-block patch was judged disproportionate, so PHASE 3B applies the fix as an
**idempotent, assertion-guarded source patch** immediately after `npm install --ignore-scripts`
(a `grep` marker skips already-patched sources; each replacement asserts exactly one match, so
if `node-CarPlay` is ever re-pinned to a different SHA where this code has changed, the script
fails loudly via the `ERR` trap instead of silently no-op'ing or corrupting the file).
**Verified reproducible:** ran the exact embedded patch logic against a scratch copy of the
pinned pre-patch source and diffed the result against the tested-on-hardware live file — byte
identical.

**Still open, unaffected by this fix:** hardware video decode (V4L2 / custom Electron, §17)
remains the way to smooth CarPlay video further — this patch only removes a self-inflicted
bench-monitor resolution tax, it does not add hardware decode.

## 22. 2026-09-05 — Boot-time tuning for Path B (kiosk up in ~5.7 s instead of ~14.5 s)

Goal: get `carplay-dev-chromium.service` (cage + system Chromium) on screen as early as
possible after ACC-on, with **no network daemon anywhere on the boot path** (Wi-Fi is
never guaranteed in the car). All work was done on the CM4 over SSH; every original file
is backed up on the Pi in `/root/boot-tuning-backup-2026-09-05/`. The resulting files are
versioned in **`hardware/path-b/`** (unit, kiosk script, static server, drop-ins).

### 22.1 Where the time went (single-boot profile, times from kernel start)

| Milestone | Before | After |
|---|---|---|
| Kernel done, `/init` runs | 2.82 s | 1.03 s |
| initramfs | 1.1 s | none |
| systemd queues first job | 5.04 s | 2.08 s |
| `sysinit.target` | 7.31 s | 2.50 s |
| kiosk service started | 7.44 s | 2.53 s |
| cage launched (kiosk script done) | 11.20 s | 3.47 s |
| Chromium browser process alive | ~14.5 s | ~5.7 s |
| Web app claims + resets the Carlinkit dongle | 18.1 s | 11.5 s |
| Dongle re-enumerated, CarPlay possible | 21.3 s | ~14.7 s (est.) |
| `systemd-analyze` total | 4.09 + 5.95 = 10.05 s | 1.09 + 1.72 = 2.81 s |
| SSH reachable (Wi-Fi) | ~10 s | ~30 s — **deliberate**, see 22.3 |

Firmware time (before the kernel) is not visible from Linux and was not measured.

**The dongle sets the floor.** The Carlinkit enumerates ~11.3 s after kernel start
regardless of what the Pi does (it boots its own firmware), and `node-carplay` USB-resets
it on open (+3 s). Before, the web app was not ready until 18 s, so the reset happened
late. Now the app is waiting when the dongle appears and resets it at 11.5 s. Getting
Chromium up any earlier than ~11 s buys nothing more for CarPlay itself.

### 22.2 What changed on the Pi (and why)

Critical path:
- **Kiosk script polled once a second** for the local static server; Node is up in
  ~0.2 s, so the loop wasted most of a second plus cold-exec time. Now polls every 100 ms
  (`hardware/path-b/run-chromium-kiosk.sh`).
- **initramfs dropped** (`auto_initramfs=0` in config.txt). The RPi kernel has ext4,
  nvme, pcie-brcmstb and xhci built in (checked `modules.builtin`), so the 11.8 MB
  initramfs only added load + unpack time. Root fsck now runs via `systemd-fsck-root`.
- **Console quieted.** cmdline.txt had `console=serial0,115200` and no `quiet`; ~21 KB of
  kernel text went out a 115200-baud UART before systemd even started (~1.9 s of
  serial time, largely synchronous). Now `console=tty1 quiet loglevel=3
  vt.global_cursor_default=0`. Kernel phase went 2.82 s → 1.03 s (this plus the
  initramfs removal account for it; the 1.3 s "gap" seen before was the serial console).
  To debug over serial again, put `console=serial0,115200` back temporarily.
- **`systemd-binfmt` + `binfmt_misc` mount masked** — they sat on the kiosk's critical
  chain and only registered python3.13.
- **`/boot/firmware` is an automount** (`noauto,x-systemd.automount,nofail`, fsck pass 0)
  so `local-fs.target` no longer waits for udev to enumerate the vfat partition and fsck
  it. It mounts on first access (apt, `rpi-eeprom-update`, editing config.txt all work).
- **Swap removed** (`/etc/rpi/swap.conf.d/90-boot-tuning.conf` → `Mechanism=none`):
  8 GB RAM, a 2 GB loop-device swap file and a 2 GB zram both pointless for a kiosk.
- **`keyboard-setup`, `console-setup` disabled**; **cloud-init purged** (its generator and
  units still loaded every boot despite `cloud-init.disabled`). `apt autoremove` then
  dropped ~30 dependency packages (gdisk, netcat-openbsd, eatmydata, python babel…).
- **GPU modules loaded from `/etc/modules-load.d/carplay-gpu.conf`** (`vc4`, `v3d`).
  With the boot this fast, cage started before udev had loaded vc4, failed with
  `Found 0 GPUs` and — worse — **hung instead of exiting**, so `Restart=always` never
  fired. modules-load runs inside sysinit, before the kiosk. The script also waits for
  `/sys/class/drm/card*-HDMI-A-1` as a belt-and-braces guard.

Contention (not on the chain, but the four cores were saturated during early boot):
- **NetworkManager + wpa_supplicant no longer start at boot.** `network-late.timer`
  starts NetworkManager 20 s after boot (Chromium is long up by then); a drop-in makes NM
  `Wants=wpa_supplicant.service`. The D-Bus alias for wpa_supplicant and the
  NetworkManager-dispatcher alias were re-created (disabling NM removes them). Nothing on
  the boot path can wait for Wi-Fi.
- **bluetooth.service + user `mpris-proxy` disabled** — the Carlinkit does its own BT.
- **`rpi-eeprom-update.service` disabled.** It ran `rpi-eeprom-update -s -a` with
  `RPI_EEPROM_IMMEDIATE_UPDATE=1`, i.e. it could flash the bootloader at boot **in the
  car**; a power cut mid-flash means SD-card recovery. Update the EEPROM by hand on the
  bench.
- **Persistent timers** (`man-db`, `dpkg-db-backup`, `e2scrub_all`) disabled; `logrotate`
  and `fstrim` kept but `Persistent=false`, so a car that sat overnight no longer runs
  all of them in the first minute. `sshswitch`, `e2scrub_reap` disabled (the former also
  touched `/boot/firmware` every boot).
- **`upower.service` masked** (Chromium D-Bus-activated it); `NO_AT_BRIDGE=1` set.
- **Kiosk unit runs without `PAMName=login`** — no logind session, no `user@1000`, no
  session D-Bus. cage talks to seatd directly; `RuntimeDirectory=carplay-kiosk` provides
  `XDG_RUNTIME_DIR`. Chromium logs a burst of harmless `Failed to connect to the bus`
  errors at start (no session bus) — expected. **`carplay.service` (Path A) was left
  untouched** and still uses PAM.

Display:
- The car panel (EDID: "Car Audio", mfr FTL) advertises **720x480@59.94 as its preferred
  timing** and **CTA VIC 18 = 720x576@50 16:9** only as an alternative. `hdmi_group/hdmi_mode/
  hdmi_force_hotplug` are **ignored** under `vc4-kms-v3d` with `disable_fw_kms_setup=1`.
  `video=HDMI-A-1:720x576@50D` in cmdline.txt pins the **console** (fbcon) to 576p50 and
  forces the connector on — but **cage/wlroots ignores it** and takes the connector's
  EDID-preferred mode (measured 2026-09-06 with `grim`: cage was running the bench monitor at
  3840x2160 while `fb0` said 720x576; in the car it would have picked 720x480). Fix: an
  **EDID override** — the panel's own 256-byte EDID with the 576p50 DTD moved into the
  preferred slot (`hardware/path-b/s660-edid.bin`, checksum recomputed, built from
  `references/edid-hdmi.txt`), installed as `/lib/firmware/edid/s660.bin` and selected with
  `drm.edid_firmware=HDMI-A-1:edid/s660.bin`. Now every consumer, bench or car, sees one
  preferred mode: confirmed `mode: "720x576": 50` in the DRM state with cage running. VIC 17
  (4:3) has identical timings; this class of panel stretches to its glass anyway. If the panel
  is ever replaced, regenerate the override from the new EDID.
- `camera_auto_detect=0`, `display_auto_detect=0` (no CSI camera, no DSI panel).

### 22.3 Deliberately NOT done / gotchas
- **SSH now comes up ~30 s after power-on**, because NetworkManager waits 20 s. Do not
  "fix" this. If the Pi ever seems unreachable, wait a minute first.
- `netplan.io` cannot be purged: Raspberry Pi's `network-manager` package depends on it.
- The cpufreq governor is forced to `ondemand` by
  `/usr/lib/udev/rules.d/60-ondemand-governor.rules`; a kernel-parameter governor would
  be overridden, and `performance` at idle costs heat in a dashboard. Left alone.
- The Chromium profile (180 MB) was **not** wiped: there is no policy file granting the
  WebUSB device, so the grant lives in the profile. **→ Fixed 2026-09-12 (§28): a
  `WebUsbAllowDevicesForUrls` managed policy now grants it outside the profile, which is
  therefore disposable — verified by wiping it and reconnecting with no gesture.**
- `BOOT_UART=0` in the EEPROM config would save a few hundred ms of bootloader time but
  requires an EEPROM flash (`rpi-eeprom-config --apply`) — do it on the bench, on purpose.
- A one-off `initcall_debug` boot showed the two remaining kernel hogs:
  `init_kprobe_trace` (0.46 s, kernel-config, not tunable) and `bcmgenet_driver_init`
  (0.19 s — the Ethernet MAC). `initcall_blacklist=bcmgenet_driver_init` would save it
  at the cost of the TOFU's RJ45 port. Not applied.
- The `hdmi_enable_4kp60` warning from earlier boots was the 4K bench monitor; gone now.

### 22.4 Right-hand drive + panel resolution in the web app (2026-09-05, same day)
CarPlay supports RHD natively: the head unit sends a hand-drive value to the dongle at
init and iOS moves the sidebar to the right. node-carplay exposes it as
`DongleConfig.hand` (`HandDriveType.LHD = 0 | RHD = 1`, sent as `/tmp/hand_drive_mode`).
`carplay-web-app/src/App.tsx` on the Pi now sets `hand: HandDriveType.RHD`, and its
hardcoded canvas went **800x480 → 720x576** — the 800x480 "native S660 screen" was a
pre-EDID guess and would have been cropped on the pinned 720x576 mode. Both are applied by the idempotent embedded source patch in provision.sh PHASE 3B (the §21
mechanism, updated); **this supersedes §21's 800x480** — that figure was a pre-EDID guess.
The setting is read at dongle init, so a reboot/service restart plus one phone
reconnect is needed for it to show. **Not yet confirmed with a phone.**

### 22.5 Boot logo and a seamless start (2026-09-06)
Goal: S660 logo on screen while the unit boots, black page with the same logo as the web
app's background, no visible "Plug-In Carplay Dongle and Press" button, no flashes.

**What the screen actually does was measured with `grim` inside the cage session** (100 ms
captures across a kiosk restart; `sudo -u s660 XDG_RUNTIME_DIR=/run/carplay-kiosk
WAYLAND_DISPLAY=wayland-0 grim out.png`). Findings:
- Chromium presents a **pure white frame (~0.3 s)** when its window maps, then a black frame,
  then the page. On a black boot sequence that white flash is the single most visible defect.
  Fix: `--default-background-color=000000` (present in Debian's Chromium 151 — checked with
  `strings`), plus the logo inlined as a **data: URI** in `public/index.html` so the first page
  paint already contains it (a separate image request painted one black frame first).
  Result: black → logo, nothing in between (3.65 s after cage starts, ≈ 7 s after kernel start).
- `html, body { overflow: hidden }`: the 720x576 CarPlay canvas produced scrollbars otherwise.
- **A splash before/under cage cannot be seamless with this stack, so none was added.** Two
  variants were built and measured, both rejected: (a) a framebuffer logo when `/dev/fb0`
  appears — the kiosk unit's `TTYVTDisallocate` and cage's first (black) frame wipe it within
  ~0.1 s of it appearing (fb0 registers at ~3.45 s, cage starts at ~3.5 s); (b) `swayimg`
  showing the logo inside cage from 0.8 s, with Chromium started alongside — cage stacks the
  newest toplevel on top, so Chromium's blank frame *covers* the logo when it maps (logo →
  white/black blink → logo), and cage 0.2 has no layer-shell, so the splash cannot be kept
  above Chromium. The logo therefore appears when Chromium's page does, ~2.5 s later than a
  splash could show it, in exchange for zero flicker.
- Web app: the WebUSB button is now an invisible full-screen tap target (`opacity: 0`, kept
  because the first-time WebUSB authorisation needs a user gesture — tap anywhere on the logo);
  the 96 px grey spinner is a 28 px dim one at the bottom edge while waiting for the phone.
  **→ The tap target was removed 2026-09-12 (§28): the grant now comes from a managed policy,
  so there is no gesture to make and no button to make it with. The spinner change stands.**
- All of it is in provision.sh PHASE 3B (App.tsx + index.html patches) and the kiosk script.
  `grim` is left installed as a diagnostic; `swayimg` was removed again.

### 22.6 In-car result: 576p50 looked stretched → 720x480@59.94 16:9 (2026-09-06)
First test on the real panel: the picture was **horizontally stretched** at 720x576@50. The
glass is 800x480 (5:3) behind a TV-style scaler board that only advertises 720x480 and 720x576
(range limits: 49–61 Hz, 31–32 kHz, ≤30 MHz — no room for a real 800x480 timing, and the raw
EDID re-read over the DDC bus in the car confirmed nothing hidden). 576 lines squeezed onto 480
rows is a 1.2x vertical squash, which reads as a horizontal stretch. Switched to the panel's
own preferred **720x480@59.94** (1:1 vertically; 720→800 is an 11% horizontal stretch, the
usual anamorphic 16:9 SD look) and asked for the **16:9** flavour. Getting the kernel to tag
the mode 16:9 took two tries: a detailed-timing (DTD) mode carries no aspect, and the kernel
merges the CEA 16:9 twin *into* it, so with any 720x480 DTD present the AVI infoframe said 4:3
(VIC 2). The override therefore has **no detailed timings at all** (both DTD slots are dummy
descriptors) and a CTA video data block of just **VIC 3 (720x480 16:9, native) + VIC 1 (VGA)**.
Nothing is flagged preferred; wlroots then takes the first mode in the kernel's sorted list,
which is 720x480 — verified `mode: "720x480": 60 27027 ...` in the DRM state with cage up, and
the transmitted AVI infoframe decoded from `/sys/kernel/debug/dri/1/HDMI-A-1/infoframes/avi`
= `82 02 0d 2e 12 28 04 03 …` → PB2 M=2 (**16:9**), PB4 **VIC 3**. (The debugfs `mode:` line's
flags field does NOT show aspect — it lives in a separate `picture_aspect_ratio`; check the
infoframe, not the flags.) App canvas 720x480, cmdline `video=HDMI-A-1:720x480@60D` (console
only). If CarPlay's UI still looks wide,
the remaining 11% is the panel's pixel aspect and only a true 800x480 timing would remove it —
possible to try as a custom DTD (~29 MHz CVT-RB, 30 kHz H — just outside the advertised range),
at the risk of no picture.

**Pointer auto-hide:** no cursor over CarPlay unless a mouse actually moves; it hides again 2 s
after the last movement (small inline script in `public/index.html`; the invisible WebUSB
button inherits the page cursor). cage itself has no cursor-hiding option.

### 22.7 The cursor was Chromium's, not the page's — the Pi's HDMI-CEC receivers pose as pointers
The §22.6 script never had a chance. On the real unit a static arrow sat in the middle of the
screen (photo-confirmed on the glass) and it turned out to be **Chromium's default cursor**, set
through a genuine `wl_pointer`. The unit has no mouse and no touchscreen HID — but the Pi's
`vc4-hdmi` driver registers an HDMI-CEC remote-control receiver (`rc0`/`rc1`, one per HDMI
port, created by the driver whether or not the panel speaks CEC — it doesn't) as an input
device advertising `REL_X`/`REL_Y` and `INPUT_PROP_POINTING_STICK`. udev tags them
`ID_INPUT_POINTINGSTICK=1` (`udevadm info -q property -n /dev/input/eventN`), libinput hands
cage two "pointers", the Wayland seat gains pointer capability, Chromium binds a `wl_pointer`,
gets pointer focus and sets its arrow. Nothing can ever move that pointer, so Chromium never
re-evaluates the cursor against the page's `cursor: none` — and cage's own cursor theme is
irrelevant, because the image on screen is the client's.

Fix: `hardware/path-b/71-s660-libinput-ignore-cec.rules` sets `LIBINPUT_IGNORE_DEVICE=1` for
every `vc4-hdmi-*` input device (PHASE 2 of provision.sh; these ARE udev-managed, so the rule
applies at boot). No pointer → no `wl_pointer` → no cursor; cage draws none of its own without
a pointer device, so nothing is left to hide. Consequence: the unit now has **zero** input
devices, and wlroots' libinput backend refuses to start that way (`libinput initialization
failed, no input devices` → `Unable to start the wlroots backend` → black screen, restart
loop), so the wrapper exports `WLR_LIBINPUT_NO_DEVICES=1`. The Path A unit gets the same
`Environment=` line in provision.sh (not exercised on the CM4 — Path A is not the running
channel).

Also set, `WLR_NO_HARDWARE_CURSORS=1` — not part of the fix, but what makes verification
honest: a hardware cursor lives on the vc4 cursor plane, which `grim` cannot see, so a
screenshot shows a clean frame while an arrow sits on the glass — exactly how a first attempt
at this bug was "verified" and wrong. With software cursors, whatever is on the glass is in the
frame. To check for real: `grim -c` (forces any cursor wlroots believes is enabled into the
capture) plus `sudo grep -A6 '^plane\[' /sys/kernel/debug/dri/1/state` — only the primary
plane (`plane-3`) may have a `crtc=`; the cursor plane (`plane-57`) must stay `fb=0`.
**Confirmed on the glass 2026-09-06** after a cold reboot — the screenshot evidence above is what
the panel showed too.

Detours, so nobody repeats them: (1) a virtual `uinput` mouse "nudge" to hand Chromium one
real motion event — the theory (Chromium only re-evaluates the cursor on real input) was right,
but the nudge merely moved the cursor from software rendering onto the hardware plane, where
the screenshot lost it; (2) a fully transparent Xcursor theme for cage — it loaded (proved with
`inotifywait`; a magenta variant proved it was not what was on screen) but cage's theme was
never the source. The §22.6 index.html script stays: harmless, and correct if a real mouse is
ever attached.

### 22.8 Aspect ratio root cause: the glass is 1.875:1, the output is 1.5:1 (2026-09-06, verified in the car)
Second in-car look at 720x480 16:9: UI elements still **~20-25 % too wide** (Photoshop overlay
of the correct UI against a photo). Measured the panel: **glass 135 x 72 mm = 1.875:1**
(bezel 170 x 85). The picture fills the glass edge to edge. So the scaler board simply stretches
the 720x480 (1.5:1) frame across a 1.875:1 glass — a 25 % horizontal stretch — and no HDMI
aspect signalling changes that (§22.6 proved the AVI infoframe is ignored). The panel offers
no wider timing (raw EDID: 720x480/720x576 only, 31-32 kHz, ≤30 MHz).

**Fix (fix A, applied):** render wide and pre-squeeze. The web app displays the decoded frame
squeezed into the 720x480 output (canvas CSS 100 % x 100 %, GPU resample); the panel's stretch
then undoes the squeeze. The ideal width is the glass aspect, 480 x 1.875 = 900 → 896 — and it
looked right — **but Waze clips its speed-limit badge above 16:9**: at 896 and 864 the red
"50" moved from the top-right of the speedometer to the top-left, half off the frame (in the
signal, not on the glass — checked with `grim`); at 848 and 800 it is back on the right.
480 x 16/9 = 853, so Waze switches to an ultrawide layout past 16:9. **Chosen: 848x480**
(1.767:1, multiple of 16): residual stretch on the glass 1.875/1.767 = **6 %**, down from 25 %,
and every app's UI stays inside the frame. Confirmed in the car: "much, much better". Code: `DISPLAY_WIDTH/HEIGHT`
(720x480, container + touch normalisation — `useCarplayTouch` divides `offsetX/Y` by the
constants it is given, so it must get the display size) vs `width/height` (896x480, dongle
config). The boot logo is drawn 384x320 on the output for the same reason. Cost: +18 % pixels
to decode, a 0.85x horizontal resample. All in provision.sh PHASE 3B and applied to the CM4.

**Calibration page** `hardware/path-b/calib.html` → `/calib.html`: a white frame touching the
edges plus circles pre-squeezed by 0.74 … 1.00, each labelled with the render width it implies
(W = 720 / f). Show it with a drop-in on `carplay-dev-chromium.service`
(`Environment=KIOSK_URL=http://localhost:3000/calib.html`) and pick the round one; 0.80 (W 900)
is the ruler's ideal; the kiosk deliberately stops at 848 (f = 0.85) for Waze's sake.

**Fix B (not chosen):** a custom 800x480 timing (~29 MHz CVT-RB, 30 kHz H) is outside the
board's advertised range and would still be 1.875:1 glass vs a 1.667:1 frame — wrong aspect
anyway. The glass is not 800x480-square; whatever its pixel count, only its physical aspect
matters here.

### 22.9 Rollback
Originals of config.txt, cmdline.txt, fstab, the unit and the kiosk script are in
`/root/boot-tuning-backup-2026-09-05/` on the Pi, alongside the baseline
`systemd-analyze` output. `systemctl unmask` / `enable` reverses the unit changes;
`apt install cloud-init` if it is ever wanted again (it is not).

---

## 23. 2026-09-12 — On-screen connection status/error UI, USB reset/reconnect fixes, and vendoring the app source

**Error surfacing.** Path B's splash screen previously had zero visible failure indication —
every dongle/USB/decode/render error went to `console.error` in a kiosk with no devtools, so a
stuck unit gave no clue why. `carplay-web-app`'s `App.tsx` now renders a status/error line
(white, bold, sized for the low-res 6" panel) driven by:
- the dongle's own link-status `Command` codes (`scanningDevice`, `deviceFound`,
  `deviceNotFound`, `connectDeviceFailed`, Bluetooth/Wi-Fi connect/pair/disconnect) —
  previously received and silently discarded;
- the driver's `'failure'` event, now carrying the actual error message instead of firing bare;
- renderer-init and H.264 decode/render errors from the (previously unwatched) render Worker.

**Real bugs found via the now-visible errors (all fixed):**
1. `usbDevice.reset()` fails on this hardware (`"Unable to reset the device"` — the CM4's
   onboard USB hub does not support a port reset for this dongle). It was wrongly treated as
   fatal, aborting the whole connection sequence even though the dongle goes on to work fine.
   Now caught on its own and reported as a non-fatal warning; the connection proceeds normally.
2. The 30s reload-on-failure timer was never cancelled on a successful `'plugged'` — only on
   `'requestBuffer'`/`'audio'`. Combined with (1) firing on every boot, this produced a hard
   ~30s connect/reload loop: connects fine, then unconditionally reloads 30s after the earlier
   (already-resolved) failure. Fixed: `'plugged'` now clears the retry timer too.
3. The dongle's Wi-Fi handshake (`wifiConnect`, then `wifiPair` 15s later) was only ever sent
   once, right after the initial USB claim. If the phone's Wi-Fi dropped and came back, nothing
   re-triggered it — recovery required a physical USB unplug/replug of the dongle (impractical:
   the CM4 lives in a hidden compartment). `CarplayWeb` now re-runs the same handshake every
   time it sees `Unplugged`.

Mic init failures (`getUserMedia` — this Pi has zero capture hardware, confirmed via
`arecord -l`/`lsusb`) are deliberately left console-only: there is nothing actionable to show
on screen until a mic is actually wired up (`micType: 'os'` stays the config; switch to
`'box'` if the dongle itself ever gets a mic wired in).

**Vendored the app source into this repo (one-stop-shop).** Path B's actual `carplay-web-app`
+ `node-carplay` source previously lived ONLY in an untracked, uncommitted clone on the Pi
(`~/node-CarPlay`) — invisible to this repo and to anyone else building the S660 unit. It is
now vendored at `hardware/path-b/node-CarPlay/` (MIT, modified from upstream
`rhysmorgan134/node-CarPlay`; see that directory's `README.md`), with all of the above fixes
plus the existing RHD/geometry/logo patches already applied in place.

**`provision.sh` PHASE 3B simplified accordingly.** The old approach (§21) cloned upstream
node-CarPlay fresh, pinned it to a commit SHA (`NODE_CARPLAY_REF`), and reconstructed the S660
patches via an idempotent Python string-replace against that pristine clone — a reasonable
call at the time, when the S660-specific delta was three small blocks across two files. That
delta has since grown to span the `node-carplay` library itself (`DongleDriver.ts`,
`CarplayWeb.ts`), not just `App.tsx`/`index.html`, and the reconstruction script had no
knowledge of any of it — a fresh `provision.sh` run would have silently built an older,
incomplete Path B. With the source now vendored, PHASE 3B just builds
`hardware/path-b/node-CarPlay` directly: no separate clone, no SHA pin, no
patch-reconstruction. There is only one copy of the code, so there is nothing left to drift.

**On the Pi:** the standalone `~/node-CarPlay` clone that was actually running is superseded
by `~/react-carplay-s660/hardware/path-b/node-CarPlay` — the deployed kiosk script and static
server now point there (`hardware/path-b/run-chromium-kiosk.sh`, `serve-build.js`). The old
`~/node-CarPlay` clone was left in place, with its own local commit as a safety-net snapshot
of the pre-vendoring state, rather than deleted.

---

## 24. 2026-09-12 — Measured boot experiments on the CM4/TOFU/NVMe unit

**Result:** twelve software reboots reduced estimated firmware-start-to-`carplay-dev-chromium`
service launch from **9.96 s to 7.93 s (2.03 s, 20.4%)**. The service's Linux timestamp
alone improved from 2.50 s to 2.35 s. Chromium process creation also moved earlier, from
approximately 11.70 s to 9.05 s including firmware. These use the median of two baseline
and two final runs; intermediate changes generally have only one trial.

**Measurement limits:** firmware time comes from `vclog --msg`'s `Starting ARM` timestamp;
Linux service launch comes from the boot journal's monotonic timestamp. Adding these is an
estimate, not a physical ACC-on measurement. Cage readiness uses seatd's client connection
(the shell's PID survives `exec`, so its process start time cannot measure Cage readiness).
Chromium uses its process start time, **not first paint or usable CarPlay**. Cold power-on,
panel first paint, and phone/dongle connection latency need separate physical measurements.
The historical §22 timings used different milestones and are not the comparison baseline.
In particular, `enable_uart=0` was already on disk when these experiments began and was
preserved; the earlier audit had observed a boot with different UART settings.

| Trial (cumulative changes) | Firmware, s | Service after Linux, s | Estimated total, s | Cage seat after Linux, s | Chromium process after Linux, s |
| --- | ---: | ---: | ---: | ---: | ---: |
| Baseline 1 | 7.458 | 2.489 | 9.947 | 3.572 | 4.27 |
| Baseline 2 | 7.461 | 2.506 | 9.966 | 3.441 | 4.21 |
| Uncompressed kernel 1 | 5.660 | 2.538 | 8.198 | 3.372 | 4.15 |
| Uncompressed kernel 2 | 5.598 | 2.558 | 8.156 | 3.549 | 4.28 |
| Skip HAT EEPROM probe | 5.573 | 2.513 | 8.086 | 3.382 | 4.16 |
| Skip PoE fan probe | 5.574 | 2.495 | 8.069 | 3.644 | 4.33 |
| Bluetooth timer only | 5.574 | 2.510 | 8.083 | 3.459 | 4.17 |
| Bluetooth activation delay | 5.573 | 2.521 | 8.094 | 3.500 | 4.22 |
| HDMI component preloads | 5.574 | 2.541 | 8.115 | 3.308 | 4.08 |
| Suppress unused swap generators | 5.574 | 2.349 | 7.923 | 3.153 | 3.91 |
| Concurrent Node/Cage launch | 5.573 | 2.375 | 7.947 | 2.591 | 3.40 |
| Final repeat | 5.573 | 2.331 | 7.905 | 2.551 | 3.55 |

### 24.1 Retained changes

- **Uncompressed kernel — REVERTED, see §26.** `kernel=kernel8-uncompressed.img` in `/boot/firmware/config.txt`.
  This is the exact packaged ARM64 kernel decompressed from `kernel8.img`, with no driver
  or kernel build changes. Loading 24.2 MiB instead of the 9.8 MiB gzip file eliminates
  firmware decompression and accounts for most of the measured gain. The packaged image
  remains intact. `path-b/update-uncompressed-kernel`, installed as
  `/usr/local/sbin/s660-update-uncompressed-kernel`, validates the ARM64 header and replaces
  the sibling image atomically. `zz-s660-uncompressed` symlinks in both
  `/etc/kernel/postinst.d/` and `/etc/initramfs/post-update.d/` run after the distribution's
  `z50-raspi-firmware` hooks. Both hook lists and decompressed byte equality were checked.
  Initial trials used the one-boot `tryboot` mechanism; the temporary `tryboot.txt` is removed.
- **Hardware probes:** `force_eeprom_read=0` and `disable_poe_fan=1`. Their individual timing
  benefit is small/unproven in these trials. They express that this board has no automatically
  configured HAT or PoE fan. Ordinary GPIO remains usable. A future HAT that depends on its
  EEPROM for automatic configuration needs probing restored or its overlays configured
  explicitly; this is not a blanket GPIO disable.
- **Bluetooth remains REQUIRED for the trackpad.** `bluetooth-late.timer` requests BlueZ at
  15 seconds after Linux starts, without a kiosk dependency. The normal boot target link is
  disabled, but the D-Bus alias is retained. A timer alone did not work: Chromium requested
  BlueZ over D-Bus at ~5.4 s. `bluetooth.service.d/startup-delay.conf` therefore delays any
  activation until boot time 15 s; later restarts do not sleep. BlueZ became active at
  15.10–15.12 s in subsequent tests. No pairing data or radio configuration was erased.
- **Graphics:** preload `i2c_brcmstb` and `snd_soc_hdmi_codec` ahead of `vc4` and `v3d` via
  `modules-load.d-carplay-gpu.conf`. HDMI components are runtime dependencies that otherwise
  waited on general udev coldplug. DRM readiness moved from ~3.3–3.5 s to 2.26 s, then
  ~2.02 s after the swap change. The launcher's existing DRM readiness guard remains.
- **No-swap cleanup:** `Mechanism=none` already disabled swap, but unused generator/module
  work remained. Local `/dev/null` symlinks mask `zram-generator` and `rpi-swap-generator`
  under `/etc/systemd/system-generators/`, plus `/etc/modules-load.d/20-zram-generator.conf`.
  This reduced Linux launch time by about 0.19 s in the immediate comparison. Packages
  remain installed; there are no active swaps or zram block devices.
- **Concurrent launcher:** Node starts in the background, then Cage starts once DRM exists.
  Cage invokes the script's `--browser` branch, which waits for HTTP before executing
  Chromium. This overlaps server/compositor initialization and preserves the distribution's
  Chromium wrapper and existing graphics flags. HTTP timeout now fails explicitly after
  approximately 60 seconds. All processes remain in the service cgroup.
- **One kiosk at boot:** `carplay.service` (Electron) was disabled before the matched
  baselines; `carplay-dev-chromium.service` is enabled. Their conflicting units should not
  both be enabled. Disabling Electron is not counted as a gain in the table.

These changes are reproduced in `provision.sh`; it was syntax-checked but was **not** run
wholesale on the working unit. Only the relevant runtime files were deployed during trials.
The application build, USB handshake, Chromium profile, display geometry, CPU governor,
EEPROM configuration, and kernel command line were not changed by these experiments.

### 24.2 Validation and remaining measurements

All twelve boots reached an active/running kiosk with zero automatic restarts. Final checks
found zero failed systemd units, no swap, and `get_throttled=0x0`. Systemd unit verification
and shell/Python syntax checks passed. A final 720x480 compositor capture showed CarPlay
rendering Waze successfully. The paired HID device remained paired/bonded/trusted; it was
not connected when checked, including before the experiments. Physical trackpad wake and
pointer movement still require user confirmation; service health alone does not prove input.

The next useful measurement is a cold power cycle filmed from power application through
first visible page and usable CarPlay. Repeat with the phone in the same state. Do not
interpret process creation as picture availability or the dongle's historical ~11 s estimate
as a measured lower bound for this configuration.

EEPROM `BOOT_UART=1` and boot-order tuning remain possible follow-up experiments. They
were not changed: the installed CM4 flashing path requires SPI access/setup not currently
available as `/dev/spidev*`. That additional setup was deferred after the lower-risk gains.

### 24.3 Rollback

On the Pi, originals are in `/root/boot-experiments-2026-09-12/`:
`config.txt.initial`, `cmdline.txt.initial`, `carplay-gpu.conf.initial`,
`run-chromium-kiosk.sh.initial`, and `eeprom-config.initial`. No EEPROM flash was performed.
To reverse individual experiments (root commands; reboot after boot configuration changes):

```sh
# Return to the original boot settings and GPU preload list.
cp /root/boot-experiments-2026-09-12/config.txt.initial /boot/firmware/config.txt
cp /root/boot-experiments-2026-09-12/carplay-gpu.conf.initial /etc/modules-load.d/carplay-gpu.conf
# The original packaged kernel8.img was never overwritten.
# After reverting config.txt, the new kernel and its refresh hooks can be removed.
rm -f /etc/kernel/postinst.d/zz-s660-uncompressed /etc/initramfs/post-update.d/zz-s660-uncompressed
rm -f /usr/local/sbin/s660-update-uncompressed-kernel /boot/firmware/kernel8-uncompressed.img

# Restore sequential server/compositor startup.
cp /root/boot-experiments-2026-09-12/run-chromium-kiosk.sh.initial /home/s660/carplay-dev/run-chromium-kiosk.sh

# Restore normal early Bluetooth startup, retaining pairings.
systemctl disable --now bluetooth-late.timer
rm -f /etc/systemd/system/bluetooth-late.timer /etc/systemd/system/bluetooth.service.d/startup-delay.conf
systemctl daemon-reload
systemctl enable bluetooth.service

# Restore vendor generator/module-loading behavior; Mechanism=none remains as before.
rm -f /etc/systemd/system-generators/zram-generator /etc/systemd/system-generators/rpi-swap-generator
rm -f /etc/modules-load.d/20-zram-generator.conf
systemctl daemon-reload
```

Keep the Chromium kiosk enabled during rollback. To deliberately switch to Electron later,
stop/disable the Chromium unit first. Restoring both conflicting units is not recommended.
Revert the corresponding provision/source edits too before provisioning again.

Local raw measurements are in `/private/tmp/s660-experiments-2026-09-12/`; these are temporary
working files. The table above is the durable record. The original read-only audit is also
historical and predates the matched baseline.

Firmware reference: Raspberry Pi documents [kernel image configuration](https://www.raspberrypi.com/documentation/computers/config_txt.html#kernel),
[HAT EEPROM probing](https://www.raspberrypi.com/documentation/computers/config_txt.html#force_eeprom_read),
and [PoE fan probing](https://www.raspberrypi.com/documentation/computers/config_txt.html#disable_poe_fan).

---

## 25. 2026-09-12 — Code review of the §24 boot-optimization PR, and fixes

The §24 PR (uncompressed kernel, HDMI module preload, delayed Bluetooth, concurrent
Node/cage launch) was reviewed before merge. Two theorized risks were checked against the
PR's own data and **refuted**: the HDMI module preload does not shrink the margin against
the "Found 0 GPUs" hang (§22.2) -- §24's own trials show DRM readiness got *faster*
(~3.3-3.5s to ~2.0s), not closer to the 15s ceiling; and Chromium is cage's direct child
(via `exec`, not a fork), so environment variables including `KIOSK_URL` were never at risk
of not propagating through the re-exec chain. Twelve other findings were confirmed or
plausible and are fixed below.

**Fixed in `run-chromium-kiosk.sh`:**
- The `--browser` branch's HTTP-readiness timeout used to `exit 1`, which kills cage's only
  client, which exits cage, which -- via `Restart=always` -- restarted the *whole unit*
  (redoing the 15s DRM wait and Node startup) every ~62s for any persistently broken build.
  It now loads Chromium anyway on timeout (showing Chromium's own error page) instead of
  restart-looping the entire kiosk.
- The backgrounded Node/npm-start process's PID is now exported (`NODE_PID`) and checked
  each readiness-loop iteration, so a Node crash is detected immediately instead of only
  showing up indirectly once the 60s HTTP timeout expires.
- The readiness probe was hardcoded to `http://localhost:3000` while the final Chromium
  launch respects `${KIOSK_URL:-http://localhost:3000}` (used for the calibration page) --
  both now use the same variable.
- `SCRIPT_PATH` resolution (needed for cage's `"$SCRIPT_PATH" --browser` re-invocation) used
  a `$0`/`$PWD`-based fallback that's dead code today (ExecStart= always uses an absolute
  path) but silently wrong if that ever changes. Replaced with the standard
  `${BASH_SOURCE[0]}`-based absolute-path resolution, which needs no fallback branch.
- The HDMI-connector-status wait forked `ls` every 50ms; replaced with bash's own glob
  expansion (`shopt -s nullglob`), removing one process fork per tick from the boot-critical
  window this whole PR is about shrinking.

**Fixed in `carplay-dev-chromium.service`:** added `TimeoutStartSec=150` (comfortably above
the ~75s worst-case internal wait budget, so systemd's 90s default start-timeout can't race
the script's own timeout logic) and an explicit `KillMode=control-group` (already the
default; pinned so a future edit can't silently change it and leak the backgrounded Node
process across restarts).

**Fixed in `update-uncompressed-kernel`:** `gzip.decompress()` had no exception handling,
unlike the deliberate `SystemExit` for an invalid header a few lines later -- a truncated
or corrupt `kernel8.img` raised an uncaught exception instead of a clean diagnostic, and
(called from `provision.sh` with no error guard, under `set -e`) could abort the entire
provisioning run before the kiosk service was installed. Verified two distinct real
exception types needed catching: `gzip.BadGzipFile` (an `OSError` subclass, for a garbled
header) **and** `EOFError` (NOT an `OSError` subclass -- confirmed by direct test -- for a
truncated stream, which is the more realistic failure mode of the two). Both are now caught
cleanly, and every outcome (success or failure) is mirrored to syslog via `logger`, so a
failure during an unattended kernel-upgrade postinst hook is findable with
`journalctl -t s660-update-uncompressed-kernel` instead of vanishing into apt/dpkg output
nobody watches on a headless unit. Tested end-to-end against synthetic valid, corrupt,
truncated, and already-uncompressed images -- all five cases behave as intended.

**Added `kernel-refresh-late.timer`/`.service`:** nothing previously tied
`kernel8-uncompressed.img`'s freshness to the currently-installed kernel/modules other than
the postinst/initramfs hooks firing correctly. If either silently failed after a future
kernel upgrade, the Pi would keep booting a stale kernel image indefinitely -- a mismatch
against newer modules can hang cage on "Found 0 GPUs" with no display to diagnose it. This
timer re-runs the same idempotent refresh ~25s after boot (well after the kiosk is already
on screen -- no boot-critical cost), bounding any such staleness to at most one bad boot
instead of forever. The dual postinst.d/initramfs.d hook installation was reviewed and kept
as-is: both are cheap and each covers a different upgrade trigger path, and removing either
on a guess would reduce redundancy rather than remove dead weight -- especially now that a
third safety net (this timer) exists.

**Fixed in `provision.sh`'s Bluetooth block:**
- `apt-get install bluez python3` ran before `apt update` (every other install in the file
  runs after PHASE 1's `apt update`) -- could fail outright on a fresh image with a stale
  package index. `apt update` now runs first.
- `systemctl disable bluetooth.service` removes bluez's own `dbus-org.bluez.service`
  D-Bus-activation alias along with the boot-target want; the script manually recreated
  that exact symlink with a bare `ln -sfn` that would "succeed" even if a future bluez
  package renamed or dropped the alias, silently breaking D-Bus activation. The script now
  reads the *actual* declared `Alias=` from the installed unit file and uses that, falling
  back to the historical name with a loud warning if the unit ever stops declaring one.
- The Bluetooth disable/timer-enable calls had dropped the `2>/dev/null || true` guard
  every neighboring service/timer toggle in this phase uses -- restored for consistency.
- The 15s Bluetooth delay was a literal duplicated in two places (the timer's `OnBootSec=`
  and the `ExecStartPre` sleep script) with no shared source. Both files now reference a
  single `BLUETOOTH_DELAY_SEC` config value in `provision.sh`, substituted in with `sed`
  (the same templating pattern already used for `carplay-dev-chromium.service`).
- `bluetooth.service.d-startup-delay.conf` also gained `Restart=on-failure`/`RestartSec=2`:
  previously a single failure of the one-shot `ExecStartPre` sleep left Bluetooth -- and the
  trackpad, this unit's only input device -- dead for the rest of that boot with no retry.

**Not fixed, and why:** the §24 measurements and this review's fixes have still not been run
through `provision.sh` wholesale on a fresh machine -- only syntax-checked
(`bash -n`, `shellcheck`) and, for the kernel script, tested against synthetic inputs off-box.
A true end-to-end dry run needs a spare SD card/Pi; doing it against the working car unit
was judged too risky to script unattended. Test on spare hardware before relying on a fresh
`provision.sh` run for this channel, and watch `journalctl -t s660-update-uncompressed-kernel`
and `systemctl status bluetooth.service bluetooth-late.timer kernel-refresh-late.timer` after
the first real boot.

---

## 26. 2026-09-12 — Reverted the uncompressed-kernel optimization after a field failure

**What happened:** during unrelated Overlay FS testing, the CM4 was power-cycled via a hard
unplug/replug — deliberately simulating this car's actual shutdown path (ignition cut, not a
clean `shutdown`). The unit failed to boot afterward: no HDMI content beyond the firmware's
generic startup screen, no network, and — even once a UART adapter was wired up and the
console properly routed to serial — total silence. Filesystem checks on both partitions came
back clean (`e2fsck -fn` on root showed only the expected unclean-shutdown artifacts;
`fsck_msdos -n` on the boot partition reported no errors at all). The CM4's `rpiboot`/USB-mass-
storage-gadget mode was used to mount the NVMe directly from a Mac and inspect it without
pulling the SSD. The actual cause: `/boot/firmware/kernel8-uncompressed.img` — the file
`config.txt`'s `kernel=` directive points at — was truncated to **0 bytes**. The bootloader had
nothing valid to execute, and none of this is visible without exactly this kind of
out-of-band access (no serial output is possible before a valid kernel loads).

**Why the atomic-write design didn't save it:** `update-uncompressed-kernel` (§22, §24, §25)
writes to a temp file, `fsync`s it, then does an atomic `Path.replace()` onto the real name,
specifically to avoid ever leaving a truncated file in place. FAT32, unlike ext4, has no
journal, so a `rename()` on it is not crash-safe against a hard power cut the same way — the
directory-entry update for that rename can itself be interrupted. `fsck_msdos` has no way to
know a structurally-valid zero-length file is wrong; it only checks structure, not content.
Whether this happened during the initial write or a later `kernel-refresh-late.timer` run
isn't fully certain, but the failure mode is real and isn't something an atomic rename alone
protects against on this filesystem.

**Recovery applied:** regenerated `kernel8-uncompressed.img` from the still-intact
`kernel8.img` (same decompress + ARM64-header-validate logic as the script), via the `rpiboot`
NVMe mount from the Mac. Confirmed a clean boot into CarPlay afterward.

**Decision: reverted the whole feature, not just the immediate bug.** This car's normal
shutdown path *is* a hard power cut — not a rare edge case for this project, the routine one,
every single drive. A failure mode that can silently leave the unit permanently unbootable,
recoverable only via a UART adapter, a Mac, `rpiboot`, and an hours-long diagnostic session, is
not an acceptable trade for the roughly 2 s of boot time this feature was worth (it was the
single largest contributor to §24's measured gain — see the "Uncompressed kernel" rows in the
§24 table). Removed:
- `hardware/path-b/update-uncompressed-kernel`, `kernel-refresh-late.timer`, `.service`
  (deleted from the repo).
- `provision.sh`'s installation of the above, and the `kernel=kernel8-uncompressed.img` line
  from the `config.txt` settings loop.
- On the live Pi: the `zz-s660-uncompressed` hook symlinks, the installed script,
  `kernel-refresh-late.timer`/`.service`, `kernel8-uncompressed.img` itself, and the `kernel=`
  line in `config.txt` (reverts to the default: firmware decompresses `kernel8.img` itself,
  as before §24).

**What's retained.** Every other §24/§25 change stays: HDMI/graphics module preloading,
delayed Bluetooth activation, the concurrent Node/cage launcher, the no-swap generator
cleanup, and `auto_initramfs=0`/hardware-probe skips. None of those showed any failure mode in
this incident, and each is independently reversible via §24.3 if one ever does.

**Also reconsidered, not yet decided: Overlay FS.** The original trigger for this whole
incident was testing Raspberry Pi OS's Overlay FS (`raspi-config`'s root-overlay feature) —
enabling it, rebooting, then a hard power cut as a real-world "compartment unplug" test.
Overlay FS's actual purpose — protecting root from exactly this kind of routine power loss —
is arguably a better fit for a car computer than most Pi projects. But it depends on the
initramfs actually running (confirmed: the `overlayroot` package has no systemd unit, only
classic `initramfs-tools` hooks), which this build disables by default via `auto_initramfs=0`
— and this incident never produced a clean, isolated test of overlay plus initramfs together;
the kernel-image bug above confounded every attempt this session. `overlayroot=disabled` is
set on the live Pi and should stay that way until this gets a properly isolated test — rested,
ideally on spare hardware rather than the working car unit — with initramfs restored and a
maintenance-mode toggle (to let updates/the kernel hooks write to an overlaid, otherwise
read-only root) worked out. Not attempted here.

---

## 27. 2026-09-12 — Path C (SHELVED, NOT BUILT): native node-carplay, no browser — and the decode premise it was written on, refuted the same evening

**Status: shelved the same day it was written.** Nothing is implemented; Path B (Chromium)
remains the shipping channel. This section is kept as the record of the analysis — the
architecture, what carries over, and the real costs — so it never has to be re-derived if the
idea comes back. **Read 27.1 first: the reason this section was drafted turned out to be false,
and the recommendation at the end follows from that.** The one concrete pain that motivated it
(the WebUSB grant) was fixed *inside* Path B instead — see §28.

### 27.1 The premise — and its refutation

This section was first drafted on the belief, recorded since §8 and repeated in §19, §20,
CLAUDE.md and the README, that *neither* path uses the CM4's hardware H.264 decoder
(`/dev/video10`, `bcm2835-codec-decode`) — that Chromium bought GPU *compositing* only and
decode stayed on the CPU. **Measured the same evening, that is wrong for Path B.**

The test, 2026-09-12 21:39, with the dongle plugged in and Waze streaming live (screenshot
confirmed the same minute):

```
$ sudo fuser -v /dev/video10
                     USER  PID   ACCESS COMMAND
/dev/video10:        s660  1919  F...m  chromium        # F = open fd, m = mmap'd buffers
$ # every /dev/video* fd held by any Chromium process:
pid 1919 [type=gpu-process]: /dev/video10                # only the GPU process, only the decoder
```

That is the stateful V4L2 decoder in active use. Three supporting facts explain why:

- The installed Chromium is **Raspberry Pi's build**, not Debian's:
  `1:152.0.7977.82-1~deb13u1+rpt2` from `archive.raspberrypi.com`. Its changelog is about this
  exact hardware — "Cap concurrent V4L2 decoders on bcm2835-codec", "Keep polling the V4L2
  stateful decoder after POLLERR", "Count V4L2 stateful decoder instances exactly once" — and
  the binary contains `V4L2StatefulVideoDecoder`.
- The web app decodes through **WebCodecs `VideoDecoder`**
  (`examples/carplay-web-app/src/worker/render/Render.worker.ts:71`) and `getDecoderConfig`
  sets **no `hardwareAcceleration`**, so WebCodecs' default `no-preference` applies: use the
  platform decoder whenever the browser has one.
- The kiosk launch line carries no `--disable-accelerated-video-decode`.

Why the lore was wrong: §8's `chrome://gpu` "Software only" reading was taken **before the
dongle existed** — §8.5 itself says decode "can only be *tested* with the dongle streaming real
H.264" and lists it as the top task for the next session. That test was never run; §19 and §20
then restated the §8 reading as an *expectation* ("exactly the §19 expectation"), and CLAUDE.md
and the README inherited it as fact. Those four places are now annotated at source and
corrected. CPU while streaming with hardware decode active measured **~36% total across all
Chromium processes** — that is compositing, JS, and WebUSB buffer copying, not decode.

**Consequence: Path C is not a decode play.** The one thing this board's dedicated silicon can
do, Path B is already doing. Everything that follows has to be justified on other grounds.

### 27.2 What a browser-free path would actually buy — the honest list

- **The WebUSB grant.** `navigator.usb.getDevices()` only returns devices this origin was
  previously granted through a user-gesture `requestDevice()` chooser, which is why §23's
  invisible full-screen tap target exists. libusb has no such model (confirmed:
  `CarplayNode.findDevice()` is a chooser-free `requestDevice` retry loop). **But a far cheaper
  fix exists inside Chromium:** the `WebUsbAllowDevicesForUrls` policy pre-grants a
  vendor/product ID to a URL. §22.3 already notes "there is no policy file granting the WebUSB
  device" — the grant lives in the profile only because nobody wrote the policy. That is a
  one-file change, not a rewrite.
- **Disconnect latency.** A physical unplug is logged by the kernel instantly but took
  **12–30 s** to surface through `navigator.usb` — via `ondisconnect` *and* via polling
  `getDevices()` every 2 s, which returned the same stale answer (measured this session; the 2 s
  poll is kept as a backstop only). That floor is inside Chromium's USB layer. libusb hotplug,
  and `LIBUSB_ERROR_NO_DEVICE` on the already-open handle, would be near-instant. Real — but a
  dongle unplug mid-drive is not a routine event on a unit whose dongle lives in a compartment.
- **Chromium's start-up, memory and the `cage`/seatd session.** Much of §22/§24 exists to manage
  these (Chromium process ~3.5 s after kernel; kiosk on screen ~8 s from power). A single Node
  process plus a GStreamer pipeline could plausibly beat that. **Unmeasured.**

### 27.3 Architecture sketch

```
node-carplay (src/node/CarplayNode.ts — libusb via the `usb` package's WebUSB shim)
  │  Node parses the dongle's message framing and writes each H.264 Annex-B payload to a pipe
  ├─ video ─→ GStreamer: fdsrc ! h264parse ! v4l2h264dec ! kmssink   (V4L2 decode → DRM/KMS plane)
  ├─ audio ─→ one mixing sink (see 27.4 — this is not "ALSA directly")
  └─ input ─→ evdev, read by Node (see 27.4 — this does not exist today)
```

Node **is** in the video path — it is the demuxer, and every frame passes through V8 on its way
to the pipe. Fine at CarPlay's bitrate, but the earlier "no Node/V8 in the video path" wording
was false.

Two corrections to the original framing stand:
- **Vulkan is not the relevant API.** Vulkan 1.3 on the Pi is 3D/compositing; the Vulkan Video
  decode extensions are not implemented by the V3DV driver. Decode here is V4L2 stateful M2M via
  `bcm2835-codec`, reached through `v4l2h264dec`, ffmpeg's `h264_v4l2m2m`, or raw ioctls.
- **CM4-specific, in this board's favour.** The Pi 5 removed the hardware H.264 decoder. This
  approach does not port forward; it is a property of the silicon already fitted.

**GStreamer over mpv — for the right reason.** The earlier claim that adapting mpv "means forking
it" was overstated: mpv reads raw H.264 from a pipe (`--demuxer-lavf-format=h264 --untimed
--no-cache`) and has `--vo=drm` / `--hwdec=v4l2m2m`. GStreamer is preferred because video, the
status overlay, and mixed audio all have to be composed inside **one DRM-master process** — a
pipeline problem, not a playback problem. `gstreamer1.0-plugins-good 1.26.2` (Trixie) provides
`v4l2h264dec`; `gst-plugins-good`/`bad`/`tools` are one `apt install` away.

### 27.4 What carries over, and what has to be rebuilt — weighted honestly

**Carries over:**
- `src/modules/` — the entire dongle protocol layer, `DongleDriver.ts` included, is shared by
  the node and web variants; the §23/§25 driver fixes are already in it. `DongleConfig` work
  (RHD, geometry, fps) is protocol-level.
- **The node build target compiles clean today** (`tsc --noEmit -p tsconfig.build.json` exits 0;
  `dist/node/` is emitted on every `npm install`). An earlier draft of this section claimed it
  did not compile and called fixing it "step zero" — **that was wrong.** `tsconfig.build.json`
  excludes only `src/web/*`; §11.3's "errors" were the `@types/node` `Timer`/`Timeout` mismatch,
  already resolved by the pinned lockfile.

**Must be ported into `src/node/CarplayNode.ts`** (the §23 fixes were made to the *web* variant):
- Line 119: `await device.reset()` is **unguarded**. §23 established that `reset()` throws on
  this CM4's USB hub ("Unable to reset the device"), so `CarplayNode.start()` fails on this
  hardware exactly as it stands.
- `restartPairing()` on `Unplugged` (§23's Wi-Fi reconnect fix) — the node variant arms the
  15 s `wifiPair` fallback only once, in `start()`.
- Failure-reason plumbing — its `'failure'` message carries no reason.
- Upstream bug, line 174: `clearFrameInterval()` nulls `_pairTimeout` instead of `_frameInterval`.

**The three rebuilds — this is the bulk of Path C, not a footnote:**

1. **Input (the largest gap, absent from the first draft).** Today: Bluetooth trackpad →
   `cage`/libinput → Chromium pointer events → `useCarplayTouch` → `TouchAction` to the dongle.
   Remove the compositor and *none of that exists.* Node would read `/dev/input/event*` (four
   devices present) and synthesize an **absolute cursor from a trackpad's relative motion** —
   acceleration, clamping to 720×480, mapping into the dongle's 848×480 space, show/hide. The
   MITM knob/button input the first draft named is future hardware.
2. **Audio mixing.** `decodeTypeMap` defines **seven** PCM formats — 44.1 kHz stereo media,
   16/24 kHz mono navigation prompts, 8/16 kHz call audio — and they arrive **concurrently**
   (a prompt over music). Web Audio mixes and resamples them for free. The Pi has raw ALSA only
   (`vc4hdmi0`/`vc4hdmi1`); no PipeWire or PulseAudio runs, **by design** (§22: no user session).
   Path C needs either PipeWire back — reversing a boot-tuning decision — or an in-pipeline
   `audiomixer` with per-stream `audioconvert ! audioresample`.
3. **DRM master vs. the status overlay.** `kmssink` takes DRM master; a *separate* process cannot
   drive "a second plane" while it holds it (short of DRM leases). The §23 status line and the
   boot logo must live inside the same pipeline — gst overlay elements composite on the CPU,
   which breaks the zero-copy claim for that path — or in a custom libdrm program. `kmssink`
   also cannot coexist with `cage`: "compositor optional" means **compositor removed**, which is
   what creates gap 1. A middle path exists — keep `cage`, drop Chromium, `waylandsink` (dmabuf
   on wlroots) plus a tiny Wayland status client — but a sink surface forwards no pointer events
   to Node, so gap 1 remains.

Also unaccounted for in the first draft: §22.8's 848→720 horizontal squeeze must be reproduced
via `kmssink` plane scaling / `render-rectangle`; and "zero-copy" holds only if `v4l2h264dec`
and `kmssink` negotiate `memory:DMABuf` caps in a plane-accepted format (NV12/I420) — verify,
don't assume.

### 27.5 De-risking order — revised after 27.1

**Step 0 — done 2026-09-12: is Path B's decode software?** No. Premise gone.

That changes the recommendation. **Do not start Path C on decode grounds — there are none.**
Before any Path C work, take the two cheap fixes *inside* Path B:
- (a) Write the `WebUsbAllowDevicesForUrls` policy and delete the §23 tap-target hack.
- (b) Accept the disconnect latency; the 2 s poll backstop stays.

Only if Chromium's start-up/memory footprint becomes the *binding* constraint does the rest of
this section apply, and then in this order, each step abandonable, Path B enabled throughout:
1. `v4l2h264dec ! kmssink` standalone on a captured H.264 sample — CPU, DMABuf caps actually
   negotiated, and whether it can be brought up at all while `cage` owns the display.
2. `node-carplay/node` dumping raw H.264 to a file — after porting the line-119 `reset()` guard,
   or it will not get past `start()` on this hub.
3. Join them live and measure **glass-to-glass latency** against Path B. CarPlay is interactive;
   a start-up win that costs interactive latency is not a win.
4. Only then: input, audio mixing, overlay, `carplay-native.service` with `Conflicts=` (§14).

### 27.6 Bottom line

Path C is a **robustness and boot-time option with a large, now well-understood cost** (input,
audio mixing, the overlay), not a performance option — the performance was already there. It is
kept documented as an alternative and is **not recommended to build now**. The correct next
moves are the two Path-B fixes in 27.5, which cost hours, not a rewrite.

---

## 28. 2026-09-12 — WebUSB grant moved out of the browser profile: `WebUsbAllowDevicesForUrls` policy

**The problem, stated by the user:** "Chromium requires me to manually allowlist the dongle each
time something changes, which is difficult to do on an LCD screen without a touchscreen while
the car is moving." That was the strongest argument raised for leaving Chromium (§27), so it
deserved a direct fix rather than a rewrite.

**Why it happened.** WebUSB only exposes devices the origin was granted through a user-gesture
`navigator.usb.requestDevice()` chooser, and Chromium stores that grant in the **browser
profile**: `~/.config/chromium/Default/Preferences` →
`profile.content_settings.exceptions.usb_chooser_data`, keyed on vendor/product/serial. Anything
that recreates or resets the profile drops it, after which `getDevices()` returns nothing and
the only way back was the invisible full-screen "tap to authorise" button — a *gesture* — on a
dash with no touchscreen. §22.3 had recorded the root cause a week earlier ("there is no policy
file granting the WebUSB device, so the grant lives in the profile") without acting on it.

**The fix.** Chromium's managed-policy `WebUsbAllowDevicesForUrls` pre-grants devices to an
origin with no gesture and lives **outside the profile**. `provision.sh` PHASE 3B now installs
`hardware/path-b/chromium-policy-webusb-carlinkit.json` to
`/etc/chromium/policies/managed/s660-webusb-carlinkit.json`:

```json
{ "WebUsbAllowDevicesForUrls": [ { "devices": [ { "vendor_id": 4884, "product_id": 5408 },
                                                 { "vendor_id": 4884, "product_id": 5409 } ],
                                    "urls": [ "http://localhost:3000" ] } ] }
```
(4884/5408/5409 = `0x1314`/`0x1520`/`0x1521`, the same IDs as the §6 udev rule; the URL is the
kiosk's `KIOSK_URL`.) Policy JSON allows no comment keys — unknown keys show as policy errors —
so the explanation lives here and in `provision.sh`.

**Proof, deliberately the feared scenario — a brand-new profile:**
1. Installed the policy; stopped the kiosk; **moved the entire `~/.config/chromium` aside**
   (kept as `~/.config/chromium.bak-2026-09-12-policy-test`, deletable once comfortable).
2. Started the kiosk. No tap, no chooser, nobody at the screen.
3. 25 s later: `sudo fuser -v /dev/video10` → `s660 3274 F...m chromium` — the GPU process
   decoding a live stream; `grim` showed Waze at 22:09. Zero policy-related lines in the
   service journal.
4. The new profile's `usb_chooser_data` is `{}` — Chromium's empty default — versus the old
   profile's stored `chosen-objects` entry for "Auto Box". The grant came from the policy and
   nowhere else. **The profile is now disposable.**

**Then removed the hack.** `App.tsx` no longer imports `requestDevice`; `checkDevice()` takes no
`request` flag and only calls `findDevice()`; the `onClick` callback and the `opacity: 0`
full-screen `<button aria-label="Authorise CarPlay dongle">` are gone. With the dongle absent the
splash now shows the logo and the §23 "Dongle not connected" line, nothing else. Rebuilt,
redeployed, reconnects on restart with no gesture.

**Boundary — what this does NOT fix.** The 12–30 s it takes `navigator.usb` to notice a physical
unplug (§27.2) is unchanged; that is Chromium's device-tracking layer, and the 2 s poll backstop
stays. The policy only removes the *authorisation* step.

**If it ever stops working** (symptom: dongle present in `lsusb`, kiosk stuck on "Dongle not
connected" forever, and no way to authorise on-screen because the button is gone): recovery is
over SSH. Check `ls /etc/chromium/policies/managed/`, the service journal for "policy", and
`chrome://policy` via remote debugging. If a future `chromium` package moves the policy
directory, the historical alternative is `/etc/chromium-browser/policies/managed/`. Re-adding a
`requestDevice()` path to the app is the wrong fix — it puts the gesture back on the dash.

**Consequence for §27:** the one concrete pain that motivated a browser-free Path C is gone for
the cost of one JSON file. Path C is shelved (§27 header), not deleted.

---

## 29. 2026-09-12 — Overlay FS properly enabled: initramfs restored, isolated-tested, and it survived a real hard power cut

**Why revisit this tonight.** §26/§27 left `overlayroot=disabled` on the grounds that §22's
`auto_initramfs=0` starves `overlayroot`'s `initramfs-tools` hook of the initramfs it needs to
run at all, and that this session never produced a clean, isolated test of the two together —
every earlier attempt was confounded by the (now fully removed) `kernel8-uncompressed.img` bug.
The user's requirement is concrete and not going away: this CM4 loses power via the car's
ignition on every single drive, so root needs to survive that without corruption. §29 is that
isolated test, done properly this time.

### 29.1 Setup

1. **Regenerated the initramfs fresh** against the currently running kernel
   (`sudo update-initramfs -u -k $(uname -r)`) rather than trusting the stale one already on
   disk from the original raspi-config run — a mismatched initramfs/kernel pair is its own
   distinct way to fail to boot, and the goal here was to test *overlay*, not accidentally
   introduce a second unrelated bug.
2. **`config.txt`**: added an explicit load directive rather than reverting `auto_initramfs=0`
   itself (that flag is a real, unrelated boot-speed win — §22 — and the two aren't coupled):
   ```
   initramfs initramfs8 followkernel
   ```
3. **`cmdline.txt`**: `overlayroot=disabled` → `overlayroot=tmpfs`.
4. Backed up both files first (`*.bak-overlay-test-2026-09-12`, removed after the test passed).

### 29.2 Result: it works, and root is genuinely protected

- `mount` after reboot: `overlayroot on / type overlay
  (rw,relatime,lowerdir=/media/root-ro,upperdir=/media/root-rw/overlay,...)` — the overlay hook
  ran and is active. (One benign line in `dmesg`/journal: `systemd-remount-fs: mount: /:
  fsconfig() failed: overlay: No changes allowed in reconfigure` — systemd's routine root
  remount can't reconfigure an overlay mount; this is expected and harmless, not a failure.)
- **Write-persistence test, across two clean reboots:** a marker written to `/root` *before*
  overlay was ever active survived both. A second marker written *while the overlay was active*
  was gone after the very next reboot — proof writes land in the tmpfs upper layer, not the
  real disk.
- **The test that actually matters — a genuine hard power cut**, physically unplugging the CM4
  (not `reboot`) with the overlay active: it came back up in the same normal boot window, kiosk
  active, overlay still correctly mounted, **zero filesystem errors in `dmesg`, no `fsck` repair
  activity at all** — because with root overlaid, nothing had actually written to the real ext4
  filesystem during that uptime for a hard cut to corrupt. This is the literal failure mode that
  caused the §26 incident, deliberately reproduced, and root came through it clean.
- **`/boot/firmware` is unaffected — confirmed writable** after the overlay was active (a plain
  file write succeeded and was removed). `overlayroot.conf`'s `recurse` default (1) documents
  that it *would* make every mounted filesystem read-only, but `/boot/firmware` is
  `noauto,x-systemd.automount` (§22.2) — not yet mounted at the point the early-boot overlay
  hook runs — so it never gets swept in. **This means no maintenance-mode toggle is needed**:
  kernel updates, the WebUSB policy file (§28), and any other `/boot/firmware` write keep
  working exactly as before, with the overlay active the entire time. This was a real open
  question in §27.4 and §28's "what a browser-free path would buy" analysis; it's resolved.
- Boot came back up within the same wall-clock window as pre-overlay reboots this session; no
  precise before/after figure was taken (`systemd-analyze`'s own "kernel" timer starts after
  firmware hand-off, so it can't show the initramfs's true added cost the way §24's power-cycle
  methodology did). If a rigorous number is ever wanted, repeat §24's protocol.

### 29.3 Carried into `provision.sh`

The manual steps in 29.1 are now in PHASE 0 (COMMON, so every fresh install gets this
regardless of which app path is chosen): `apt install -y overlayroot`,
`update-initramfs -u -k "$(uname -r)"` against whatever kernel the fresh image is actually
running, the same `initramfs initramfs8 followkernel` line added to `config.txt`'s settings
block, and `overlayroot=tmpfs` prepended to the `cmdline.txt` line PHASE 0 already generates.
This is only re-run/re-verified on a fresh install, not re-tested against another hard power
cut — the live Pi's validation in 29.1/29.2 stands as the evidence this configuration works;
a fresh box gets the identical file contents.

---

*Last updated: 2026-09-12. Path B Chromium is the enabled kiosk. §24's uncompressed-kernel
optimization was reverted the same day after a field failure (§26) — see §26 for what's
retained. Remaining boot-tuning figures from §24 (HDMI preload, Bluetooth delay, concurrent
launcher) are no longer directly comparable to the table there, since the largest single
contributor (uncompressed kernel) is gone; a fresh baseline hasn't been measured post-revert.
§25 fixed twelve issues a review found in §24's changes; most no longer apply since their
subject (the kernel-refresh mechanism) was removed, except the Bluetooth/apt-ordering/timing
fixes, which remain in effect. Bluetooth is required for the trackpad and starts after 15 s of
Linux uptime. Network startup is requested after 20 s, with timer coalescing adding delay.
Display geometry remains §22.8; application and USB reconnect fixes remain §23. Overlay FS was
re-enabled and properly validated the same night (§29) — initramfs regenerated and explicitly
loaded, and it survived a genuine hard power cut with zero filesystem errors, which is the
whole reason it's needed on a car computer, and carried into `provision.sh` (§29.3) so a fresh
install gets the identical configuration.
Trackpad wake/reconnection needs physical confirmation. §27.1 established by measurement that
**Path B already decodes H.264 in
hardware** (`/dev/video10` held by Chromium's GPU process while streaming) — the long-standing
"software either way" note from §8/§19/§20 was a pre-dongle inference, now annotated at source.
§27 (a browser-free Path C) is **shelved**: with decode already in hardware, its case did not
cover the cost of rebuilding input, audio mixing, and the overlay. §28 then fixed the one pain
that had motivated it — the dongle's WebUSB grant now comes from a `WebUsbAllowDevicesForUrls`
managed policy, not the browser profile: no on-screen authorisation is ever needed, the profile
is disposable, and the invisible tap-target button is gone from the app. Path B remains the
shipping channel.*

## 30. 2026-09-25/26 — Physical controls: the audio switch panel's OPERA link, tapped and decoded

**Goal.** Replace the Bluetooth-trackpad stopgap (§23) with the car's own centre-console audio
switch panel, by sitting a Raspberry Pi Pico 2 (RP2350, SC1634) between the panel and the audio
unit (MITM). Phase 1, this section: *listen only* — tap the wires, capture what the panel
sends, decode it. Phase 2 (not started): cut in, forward/replace messages, present the
controls to the CM4 as a USB keyboard. The steering-wheel controls (resistor ladders) are
deliberately out of scope.

### 30.1 The link (schematics p.41 / p.47, `references/S660 Electrical schematics .pdf`)

The panel ↔ audio unit link is Honda's **OPERA** serial bus — a UART, not a resistor ladder.
Identical wiring on the centre-display and navi-package cars:

| Panel pin | Signal | Wire | Audio unit pin | Measured (vs pin 9) |
|---|---|---|---|---|
| 1 | OPERA TX | green (shielded pair) | B16 | 5 V idle, dips to 4.3–4.8 V on the meter while controls are used; 5 V with the car off |
| 2 | OPERA RX | yellow (shielded pair) | B3 | 4.98 V, no activity seen yet |
| — | shield | grey | B2 | grounded at the audio unit only |
| 12 | OPERA CONT | green | B1 | **10.2–11 V** (battery level; never straight into a Pico pin) |
| 3 | PWR SW | red | B13 | 5 V pulled up in the audio unit; ~0 V pressed; 0 V car off |
| 6 | +B BACK UP | white | fuse 33 | 12 V constant |
| 7 | ILLUMI+ | pink | — | 12 V lights on |
| 9 | GND | black | G503 | — |

Both TX and PWR SW are held high **by the audio unit**; the panel only pulls them low. RX is
presumably driven by the audio unit (not proven yet — nothing has been seen on it).

### 30.2 The tap hardware

A non-destructive Y-harness (male + female panel connectors into a screw terminal block) keeps
the panel wired straight to the audio unit; the taps hang off the block. Pico on a Pimoroni
Omnibus (PIM556), USB to the CM4 so everything is driven over SSH.

- **TX, RX** → 10k/15k divider → GP2, GP3 (5 V → 3.0 V). 10k∥15k = 6 kΩ source impedance,
  under the RP2350-**E9** limit (~8.2 kΩ) — this chip is an A2 and has the fault.
- **CONT** → 68k/15k divider + 1N5227B 3.6 V zener (band on the junction) → GP26/A0.
  10.2 V → ~1.5 V. The zener leaks a little below 3.6 V, so the divider reads lower than the
  pure ratio; fine, CONT is only being watched for state changes.
- **PWR SW** → **2N7000 gate buffer**, not a divider. *Lesson:* the audio unit senses **load**
  on this line — with the 25 kΩ divider attached it read 3.7 V and the head unit treated the
  switch as pressed / dead. Real pull-up is ~9 kΩ, not the 1 kΩ first inferred. Gate via 10k,
  drain to GP4 with a 10k pull-up to 3V3, source to GND. Zero load on the car; the signal is
  **inverted** (GP4 low idle, high pressed). This is the input stage the interceptor will keep.
- **GND** → terminal 9 → breadboard rail → Pico GND. One common ground.
- Things that cost an evening: a breadboard with internal shorts and loose rows (replaced), a
  zener that died after being reversed across 10 V (replaced), the 3V3 lead falling out, the
  GND lead falling out. **Phase 2 goes on soldered perfboard** — the combined phase-1+2 layout
  (7 × 9 cm board, G5V-2-H1 bypass relays, 2N7000 drivers, reset line) is in
  `hardware/opera-mitm/tap-board.md`.

### 30.3 Pi-side tooling (overlay FS was disabled for the installs)

- `picotool` 2.1.1 (Trixie package; its udev rules already cover the RP2350).
- `sigrok-cli` **0.8.0-git** built from source into `/usr/local` — Trixie's 0.7.2 does not speak
  to `sigrok-pico`. Build script: `~/src/build-sigrok.sh`.
- Pico firmware: `sigrok-pico` `pico2_baseline.uf2` (21 digital + 3 analog), at `~/pico-fw/`.
  Flashed with `picotool load -v -x`. Enumerates as `/dev/ttyACM0`, `2e8a:0009`.
- Driver quirks: channels must be enabled **contiguously from D2**; the **software trigger is
  unreliable** (never fired on a real burst; once "fired" at exactly 3.000 s on nothing) — use
  plain timed windows. With all three analog channels enabled the CSV columns come out in an
  order that fooled the first parse; check the header.

### 30.4 The protocol, decoded

**19200 baud, 8 data bits**, idle-high, on TX (panel → audio unit). Framing is DLE/STX …
DLE/ETX with an XOR checksum:

```
10 02  LEN  PAYLOAD…  10 03  CK        CK = XOR of (LEN PAYLOAD 10 03)
```

Every message captured so far (`hardware/opera-mitm/captures/`):

| Control | Message | Notes |
|---|---|---|
| Knob clockwise | `10 02 02 42 0A 10 03 59` | type 0x42, value 0x0A; no release message |
| Knob anticlockwise | `10 02 02 42 0B 10 03 58` | value 0x0B |
| Knob push | `10 02 07 41 00 6E 00 00 00 00 10 03 3B` | type 0x41 = key report, key 0x6E |
| Back | `… 41 00 6C 00 00 00 00 … 39` | key 0x6C |
| Mode | `… 41 00 6B 00 00 00 00 … 3E` | key 0x6B |
| Phone | `… 41 00 AA 00 00 00 00 … FF` | key 0xAA |
| any button released | `10 02 07 41 00 00 00 00 00 00 10 03 55` | ~150–190 ms after the press message |

The 0x41 report looks like a 6-slot "keys currently held" list (HID-style), so simultaneous
presses should show up as multiple non-zero slots — untested. **Press and release are separate
messages**, which is what the Back+Power mode-toggle idea needs. **PWR SW carries nothing on
OPERA** — it's a plain switch line, seen on GP4 only. **RX was silent** through all 60 s of
control use.

### 30.5 Second capture session — hold, multi-key, power-on, steering wheel (later the same evening)

Captures `2026-09-26-acc-on-hold-multikey-wheel.sr` (120 s, car off → ACC → scripted sequence)
and `2026-09-26-back-plus-power.sr` (30 s). Answers to the open questions:

1. **Press-and-hold repeats.** While a button is held the panel re-sends the *same* key report
   every **192 ms**; the all-zero release message follows the last repeat. (Back held 3 s = 19
   repeats.)
2. **Two buttons at once.** The report lists both: Back + knob push gave
   `41 00 6C 00 6E 00 00`, so the six payload bytes are **three 16-bit key slots**
   (`006C`, `006E`, `0000`). Releasing one key goes back to a single-slot report; releasing
   the last gives the zero report.
3. **Power-on.** At ACC-on the RX and PWR SW lines rise to 5 V together. **RX stayed silent
   even then** — in ~5 minutes of captures the head unit has never sent the panel a byte. One
   lone `55` byte appeared on TX 10 s after ACC-on, unframed; possibly a sync/heartbeat,
   harmless. **PWR SW sits at 0 V with the car off** (reads as "pressed" through the buffer):
   firmware must gate on ACC/CONT before trusting it.
4. **Steering-wheel Input / Mode / Vol+**: nothing on TX or RX. Resistor ladder into the audio
   unit, as expected — out of scope.
5. **Back + Power (the planned mode toggle)**: Back repeats stream on TX; the PWR line drops
   for ~200–250 ms in the middle of them; Back release follows. In listen-only mode the head
   unit toggled the HDMI input on the Power tap both with and without Back held, and holding
   Back alone does nothing in HDMI mode (user). In phase 2 the Pico owns the PWR wire, so it
   swallows the tap and the head unit only ever sees the harmless Back repeats.
6. **CONT**: sigrok-pico's analog channel reads ~**0.45×** actual (0.75 V shown for 1.66 V
   at the pin, meter-verified). Don't trust its analog values; CONT's real behaviour waits for
   the phase-2 firmware's own ADC.

Still open: DLE stuffing (no payload byte of `0x10` has occurred yet).

### 30.6 CM4 hard-reset line for the 3-second power hold (TOFU schematic, sheet 4)

`references/TOFU schematics.pdf` (rev 1.3) sheet 4, "Not Fitted headers": **J1**, a 1×3
2.54 mm footprint with no header soldered — **pin 1 GLOBAL_EN, pin 2 GND, pin 3 RUN_PG**.
`RUN_PG` is the CM4's RUN pin (open-drain, pulled up on the module): pulling it to GND resets
the CM4 exactly like a power cut, which Overlay FS (§29) already makes safe. `GLOBAL_EN` low
would power the whole module down instead — not what we want. So the Pico's reset output is a
2N7000 with drain on J1 pin 3 and source on J1 pin 2, gate via 1k from a Pico GPIO, plus a
pull-down so it can't fire while the Pico boots. Pulse ~200 ms. J1's position isn't dimensioned
on the mechanical drawing (`references/TOFU drawing.pdf`); find the "J1" silkscreen on the board.

### 30.7 Phase-2 firmware (started 2026-09-26)

`hardware/opera-mitm/firmware/` — Pico SDK 2.1.1, C, built on the Pi (`arm-none-eabi-gcc`
14.2, cmake, ninja, SDK in `~/src/pico-sdk` with the TinyUSB submodule). `build.sh` builds and
`build.sh flash` reflashes over USB via picotool. The Pico enumerates as a **USB keyboard +
CDC console**. Modes: CARPLAY at boot (panel → HID keys to the CM4, nothing to the head unit)
and HEADUNIT (transparent byte forwarding + PWR SW mirroring). Back-held + Power toggles the
mode and is never passed on; Power held 3 s pulses RUN_PG (§30.6). Watchdog 2 s. The parser
(`src/opera.c`) is SDK-free and unit-tested (`tests/`) against the captured frames. Pin map:
`src/config.h` = `tap-board.md`. **Do not flash it onto a board still wired for phase 1** —
GP4 becomes an output (TX_out) and would drive into the PWR SW buffer's pull-up.

## 31. 2026-10-07 — `/persist`: a log partition that survives the overlay and the ignition

**Why.** The overlay (§29) throws every write away at power-off. That is what protects root,
but it also means no logs from a drive survive the drive. A road trip was coming up, and the
only way to find out what the unit did on the road is to keep its logs.

**The constraint.** Root (`nvme0n1p2`) filled the whole 238 GB disk, with 11 GB used. ext4
cannot shrink while it is mounted. The usual answer is to boot something else, but this unit's
`BOOT_ORDER=0xf46` is NVMe then USB. The SD slot is not in it. So the shrink runs **in the
initramfs**: before root is mounted, in the same initramfs that already starts the overlay.

### 31.1 Layout

| Partition | Size | What |
|---|---|---|
| `nvme0n1p1` | 512 MB | `/boot/firmware` (unchanged) |
| `nvme0n1p2` | 64 GiB | root, overlaid (`overlayroot=tmpfs:recurse=0`) |
| `nvme0n1p3` | 174 GiB | ext4, label `persist`, mounted rw at `/persist` |

`recurse=0` makes overlayroot protect only `/`. Other fstab mounts stay real and writable.
That is the whole trick. With the default `recurse=1`, `/persist` would be overlaid too.

### 31.2 The one-shot repartition (`hardware/persist/`)

- `initramfs-hook-s660-repart` copies the real `e2fsck resize2fs dumpe2fs mke2fs sfdisk
  blockdev blkid` into **`/usr/lib/s660-repart/`**.
- `initramfs-premount-s660-repart` runs at `local-premount`. It only acts when the kernel
  cmdline has `s660_repart=check` or `s660_repart=apply`.
- `s660-repart-clear.service` strips that flag from `cmdline.txt` once the system is up. The
  flag is therefore one-shot by itself.

`apply` does: fsck → shrink the ext4 to 60 GiB → shrink p2 to 64 GiB → append p3 → fsck and
grow root back to fill 64 GiB → `mke2fs -L persist` on p3. The filesystem is never larger than
its partition at any moment. Each step checks the disk's state first, so an interrupted run
resumes. A p3 that exists is only formatted if it starts exactly where the script would put
it **and** has no filesystem signature. The script never formats a foreign p3. Output goes to
the panel (tty1) and to `/run/s660-repart.log`, which carries over into the booted system.

`check` is read-only. It runs `fsck -n` and a minimum-size estimate, then prints the plan.
**Always do a `check` boot first.**

**Three bugs, all found live, all stopped by the script's own guards (nothing was damaged):**
1. **No RTC → `resize2fs` refused.** In the initramfs the clock is behind the filesystem's
   last-mount time. The `e2fsck -f` that just ran therefore stamps a "last checked" time that
   looks stale, and `resize2fs` says *"Please run 'e2fsck -f' first"*. Fix: `resize2fs -f`.
   It is only reached after our own `e2fsck` has passed.
2. **BusyBox shadows the real tools.** The `zz-busybox` hook runs last. It hard-links its
   applets over `/usr/sbin/mke2fs` and `blockdev` (the giveaway: 269 hard links). BusyBox's
   `mke2fs` has no `-t`, so the format step aborted. Fix: ship the real binaries to a private
   directory and call them by full path. A `command -v` check cannot tell the difference.
3. **`blkid -p` returns 0 on a blank partition.** It reports the partition-table entry
   itself. The "is p3 blank?" test now asks for the filesystem `TYPE` (empty means blank).

**Measured on the dev unit.** Moving about 15 GB of data during the shrink took under 2
minutes on bench power. Afterwards root was 64 GiB (11 GB used) and fsck was clean. Boot was
unchanged: userspace 2.7 s, and the kiosk started at 2.5 s.

### 31.3 What lives on `/persist`

- **The journal.** `/persist/journal` is bind-mounted onto `/var/log/journal`.
  `journald-s660-persist.conf` sets `Storage=persistent`, `SyncIntervalSec=5s` and
  `SystemMaxUse=4G`. The default sync interval is 5 minutes, and an ignition cut would lose
  that much from the end of every drive.
- **The clock.** `/persist/timesync` is bind-mounted onto `/var/lib/systemd/timesync`. There
  is no RTC, and there is no network in the car. `systemd-timesyncd` advances the clock at
  boot to the mtime of its `clock` file. It only updates that file on an NTP sync or a clean
  shutdown, and neither happens on a drive. `s660-clock-save.timer` touches the file every
  minute. Each drive therefore starts where the last one ended. The timestamps are not real
  time, but they always move forward. A real NTP sync corrects them.
- `s660-persist-layout.service` creates both directories on a freshly made `/persist`. It is
  `Requires=persist.mount`, so it never creates them on the overlay.

**Every mount is `nofail`, and `/persist` has a 5 s device timeout.** A missing or damaged log
partition must never stop the unit booting to CarPlay. If `/persist` fails, the bind mounts
fail with it, and journald falls back to RAM as before. `/persist` is fsck pass 2, and
`fsck.repair=yes` is already on the cmdline.

### 31.4 Reading the logs after a drive

```bash
ssh s660 journalctl --list-boots               # one boot = one drive
ssh s660 journalctl -b -1 --no-pager           # the previous drive
ssh s660 journalctl -b -1 -u carplay --no-pager
ssh s660 journalctl -b -1 -k --no-pager        # kernel only (USB/dongle/undervoltage)
```

**Verified (2026-10-07):** with the overlay on, `/` was `overlayroot` over a read-only p2,
`/persist` was real ext4 on p3, and a marker logged before a clean reboot was readable with
`journalctl -b -1`.

**Hard power cut, same day** (power pulled with the kiosk running and the overlay on):
- The unit came straight back to CarPlay.
- The previous boot's journal was intact up to its last entry. That entry was the
  `s660-clock-save` run at 11:07:20, seconds before the cut.
- `systemd-fsck` on `/persist` showed `recovering journal` plus two free-count corrections.
  That is ordinary ext4 journal replay after an unclean stop, and the filesystem was clean.
- Before NTP, `systemd-timesyncd` logged *"System clock time advanced to recorded timestamp:
  11:07:20"*. The clock picked up exactly where the cut drive stopped.
- **Still unverified:** a drive with no network at all. NTP corrected the clock here.

**Bug found by the cut, and fixed.** The FAT boot partition logged *"Volume was not properly
unmounted"*. The cause was `s660-repart-clear.service`, which had
`RequiresMountsFor=/boot/firmware`. systemd pulls in that mount even when the unit's
`ConditionKernelCommandLine=` fails, so `/boot/firmware` was mounted rw on **every** boot.
Before this section it stayed unmounted (automount, §29). The line is gone. The unit's `sed`
touching the path fires the automount itself, and only on a flagged boot. Re-checked after a
reboot: `/boot/firmware` stays the `systemd-1` automount placeholder.

**Benign, older than this section:** every boot logs `EXT4-fs (nvme0n1p2): orphan cleanup on
readonly fs`. Orphan inodes on the lower root are cleaned in memory and cannot be written back
while it is read-only, so the message repeats. It was present before the cut. A `e2fsck -f`
of p2 in a maintenance window, with the overlay off, would clear it.

The benign `systemd-remount-fs` failure (§29.2) is still there, and still harmless.

### 31.5 Reproducing it

`provision.sh` PHASE 0 does all of this on a fresh install. It installs the hook and script
before `update-initramfs`, writes `overlayroot=tmpfs:recurse=0 s660_repart=apply` into
`cmdline.txt`, appends `fstab.persist`, and enables the units. The reboot at the end of the
script does the repartition.

## 32. 2026-10-07 — Path A retired: the web app in system Chromium is the only stack

**Decision.** Path A (the Electron `react-carplay` fork, under `cage --disable-gpu`) is no
longer supported. Path B (`carplay-web-app` in the Pi's system Chromium) is the only stack.
New work builds on it. That starts with the MITM physical controls (§30) and the CAN-bus
connection.

**Why.** Path B composites on the GPU and decodes H.264 on the V4L2 hardware decoder (§27.1).
Path A could do neither on this board without a custom-patched Electron (§8, §17). Path B has
been the running stack since §19/§20. Path A had become a second stack that nobody ran, kept
only to be maintained.

**What was removed**
- **Repo.** The Electron app and all of its root-level tooling: `src/`, `package.json` and
  its lockfile, `electron-builder.yml`, `electron.vite.config.ts`, `tsconfig*.json`, `build/`,
  the root eslint/prettier configs, `setup-pi.sh`, `test.html`, `.idea/`, the Electron VS Code
  launch/format settings, and the root GitHub workflow. That workflow was already broken: it
  ran a `build-package` script that did not exist. Nothing under `hardware/` depended on any
  of these (`hardware/path-b/node-CarPlay` has its own package and tooling).
- **`provision.sh`.** No more channel flags. PHASE 3 always installs Chromium and the web app.
  PHASE 4 installs **and enables** the kiosk unit (then `carplay-dev-chromium.service`, now
  `carplay.service`, §33). Before, that unit was
  installed disabled and Path A was the default.
- **The unit.** `Conflicts=carplay.service` was dropped, and the description no longer says
  "dev".
- **The dev Pi.** `carplay.service` (already disabled) and `~/react-carplay` (the 454 MB
  extracted AppImage) were removed. `libfuse2t64` and the `libz.so` symlink were left in
  place: they are harmless, and removing them is not worth the risk.

**Where it went.** The git tag **`path-a-final`** is the last commit with Path A in it. It
has `src/main/Canbus.ts` (a socketcan camera trigger), `PiMost.ts` (MOST-bus audio) and the
key-binding UI. These are useful reference material for the CAN-bus work, which will be built
fresh in the web-app stack. Use `git checkout path-a-final -- src/main/Canbus.ts` to look at
one of them without bringing the rest back.

**Left alone on purpose**
- **The kiosk unit kept its `carplay-dev-chromium.service` name here.** It was renamed the
  same day, as a separate change (§33).
- **Sections §5–§20 still talk about Path A and Path B.** They are dated history. The sections
  that only make sense for Path A (§6.2, §9, §14, §16, §17, §19) now carry a "Retired" banner.
- **The repo and directory are still named `react-carplay-s660`.** `serve-build.js`, the
  kiosk paths and the docs all hard-code `~/react-carplay-s660`. Do not rename it casually.

## 33. 2026-10-07 — Kiosk unit renamed: `carplay-dev-chromium.service` → `carplay.service`

**Why.** With Path A gone (§32), "dev" no longer means anything. The web app is the only stack,
so it gets the plain name. `carplay.service` was free: the Path A unit with that name was
removed in §32.

**What changed**
- `hardware/path-b/carplay-dev-chromium.service` is now `hardware/path-b/carplay.service`.
- The wrapper and static server moved from `~/carplay-dev/` to **`~/carplay-kiosk/`**, the same
  name as the unit's existing `RuntimeDirectory=carplay-kiosk`. `ExecStart=`, the wrapper's
  `serve-build.js` path and `provision.sh` (`KIOSK_DIR`) all follow.
- **The dev Pi.** The overlay was turned off, then the repo was pulled. The two files were
  installed into `~/carplay-kiosk/` from the repo, exactly as `provision.sh` does. The old unit
  was disabled and deleted, the new one enabled, and `~/carplay-dev/` removed. Its stale
  `.bak`/`.orig` wrapper copies from 2026-09-02 are in the 2026-10-07 backup on the Mac. The
  overlay was then turned back on.

**The name now means something different in older sections.** In §5–§20, `carplay.service`
is the **Path A** Electron unit. Those sections were not rewritten. Renaming them mechanically
would turn their A/B switch commands into nonsense like "disable `carplay.service`, enable
`carplay.service`". The §1 note maps the old names to the new ones instead.

**Logs.** For the kiosk's own logs, use `journalctl -u carplay`. Logs from earlier drives
were recorded under the old name, so read those with `-u carplay-dev-chromium`.

## 34. 2026-10-18 — CAN bus: discovery adapter (CANable V2.0 Pro) and its wiring

**Status.** Bus discovery has not started yet. Nothing below has been run in the car. The bit
rate is still **unknown**. Find it out with this adapter before designing the permanent
connection.

**Prior work (added 2026-10-26).** A Japanese S660 owner (ACTY typeR) has already decoded
42 CAN IDs, listening at the **OBD-II port**. Our restatement of their findings, with sources,
is in [`references/S660-CAN-bus.md`](../references/S660-CAN-bus.md). The signals this project
wants first are all reported there: reverse light (0x1A6 byte 2 bit 2), headlights (0x1A6
byte 0 bits 1–0), speed (0x309) and turn signals (0x294). So the OBD-II port should be enough
for them, and the gateway worry below probably does not apply. All of it is unverified until
our own capture shows it.

**Plan.** Use a USB adapter now to find out what is on the bus. Later, move to a CAN section
on the combined PDB + MITM board (rev B). The software does not care which: both show up in
Linux as the SocketCAN interface `can0`, which Path A's `Canbus.ts` (tag `path-a-final`)
already read. Code written against the adapter carries over unchanged. The rev B direction
favoured so far is an SPI CAN controller (MCP2518FD/MCP2515) on the Pi, plus an automotive
transceiver whose silent-mode pin is strapped silent. That makes listen-only a hardware
guarantee. It cannot share `PI_MOSI`/`PI_MISO` on J103: when the ATtiny is not held in
reset, `PI_MISO` is driven by its `LED3_DRV` output. It needs SPI1, or its own pins from
the TOFU's 40-pin header.

**The adapter.** It is a generic **"CANable 2.0 Pro"** with a USB-A plug, sold by Shenzhen
Yakaibao. It is **not** a Makerbase board, which an earlier version of this section said.
STM32G431CBU6, a BOOT button, a 2-pin 120R jumper. It runs the stock upstream `canable2` slcan
firmware (`16e7497-dirty`, USB product string `CANable2 b158aa7`), and appears as
`/dev/ttyACMn` (`16d0:117e`), not `can0`. **Isolation is unconfirmed.** The seller's photo says
"Isolated", and the board has what looks like an isolated DC-DC module and an isolated
transceiver, but the bundled manual (a generic template) says "non-isolated" twice. Check it:
adapter unplugged, continuity from the GND terminal to the USB plug shell. A beep means
non-isolated.

**Terminal order (corrected 2026-11-01).** The silkscreen next to the terminal reads CAN-H,
CAN-L, GND, with the 120R jumper beside GND. The order recorded here on 2026-10-18 was wrong.

| Terminal position | Signal | OBD-II pin (discovery tap) |
|---|---|---|
| 1 — farthest from the 120R jumper | **CAN-H** | 6 |
| 2 — middle | **CAN-L** | 14 |
| 3 — beside the 120R jumper | **GND** | 5 (signal ground) |

Leave OBD-II pin 16 (+12 V) unconnected.

**The stock firmware cannot listen silently (found 2026-11-01).** Its `M1` (silent) command
is accepted, but `O` (open) then hard-codes normal mode. So the adapter always ACKs, and at a
wrong bit rate it sends error frames onto the car's bus. Do not connect the stock firmware to
the car. The fix is the patched firmware in
[`hardware/can/canable2-fw/`](can/canable2-fw/README.md): silent from power-up, `M0` needed to
transmit, and an `m` query that reads the FDCAN's own `CCCR.MON` bit. The stock firmware was
backed up first (`canable2-original-full.bin`, 128 KiB, sha256 `9a15689e…`).

**Flashed and bench-verified (2026-11-01), nothing on the screw terminal.** USB product string
`CANable2 b158aa7-s660.1 github.com/CLedebur/react-carplay-s660`. Command → reply:
`V` → `b158aa7-s660.1 …`; `m` at power-up → `M1`; `S6`, `O`, `m` → `M1` (read from
`CCCR.MON` while open); `t1230` while silent → refused, error register still 0;
`C`, `M00000000`, `m` → `M1` (the filter command is ignored); `M0`, `O`, `m` → `M0`; `C`, `M1`,
`m` → `M1`. Normal mode is now selectable and silent is now real. Before the patch, both opened
as normal.

**Rules for using it in the car**
- **120R jumper OFF.** The car's bus already has its own 120 Ω termination. This adapter taps
  the middle of it.
- **Only the s660 firmware, and check `m` replies `M1` before the OBD-II plug goes in.**
- Name it by `/dev/serial/by-id/`, never `ttyACMn`. The OPERA MITM Pico is also a `ttyACM`
  device, and the numbers can swap at boot (the Pico's console-echo hazard).
- Do not use `slcand -l`. It sends LAWICEL `L`, which this firmware does not implement. Silent
  is already the default.
- Overlay FS is on (§29). Anything installed with `apt` (`can-utils`) is gone at the next
  power-off unless the overlay is turned off first.

**Bring-up is automatic (2026-11-01, `hardware/can/`, provision.sh PHASE 4c).**
- `90-s660-canable.rules` matches only a CANable whose USB product string contains `s660`, makes
  `/dev/s660-can`, and starts `s660-can.service`. A stock-firmware stick gets neither.
- `s660-can.service` runs `s660-can-check` first: it asks the adapter for `V` and `m`, and refuses
  unless the version contains `s660` and the mode is `M1`. Then `slcand -F -o -c -s6` makes `can0`,
  and `ip link set can0 up`. Unplugging the adapter stops the service (`BindsTo=`).
- Bit rate: `S660_CAN_SPEED` in the unit (6 = 500k). Change it with a drop-in, not by editing.
- `can-utils` was installed with the overlay off (`apt-get -s` first: 1 new package, 0 upgrades),
  and the overlay was turned back on.

Read the bus with `candump -cae can0` or `cansniffer -c can0`. No traffic: check the wiring against
the table first. With the silent firmware, a wrong bit rate only shows nothing on our side. Honda may
put a gateway between the OBD-II port and the internal buses, but ACTY typeR saw all the IDs in
`references/S660-CAN-bus.md` at the port.

**First result at the OBD-II port (2026-11-01, overlay on).** `can0` up 5.2 s after kernel start
(boot 5.216 s, the kiosk still started at 4.4 s). About 1,300 frames/s at **500 kbit/s**, 0 RX
errors, **0 TX**. So the S660's OBD-II CAN runs at 500k, and the adapter stays silent on it. The
frame contents are checked below.

**First capture (2026-11-01, parked, ignition on, engine off).** 321,129 frames in 3 min 36 s
(`2026-11-01-first.log` + `.markers`, kept out of git: on the Pi under `/persist/can/`), with a 7-step script: idle,
headlights, left and right indicator, clutch + reverse, brake + handbrake, wipers. **The car
sends exactly the 41 IDs** in `references/S660-CAN-bus.md`. Reverse, headlights, handbrake,
indicators, brake and wipers all match it. Two differences: the **clutch is 0x13C byte 6 bit 2**,
not bit 5, and 0x1A6 byte 4 is not the inverse of byte 3. The headlight value stayed at 2 because the switch
was left on AUTO, so it follows the lamps, not the switch. Odometer (44,677 km), outside
temperature and fuel level matched the dash exactly. The per-step table is in the reference's
"Checked on our car" section.

**Drive capture (2026-11-01, 13 min 28 s, 1,168,457 frames, nothing lost).** Run as a transient
unit (`systemd-run --unit=s660-can-drive … candump -L can0`), started only once the engine was
running, so it kept recording after the Mac lost the Pi. Gotcha: the log has a 51.7 s "gap",
which is the clock stepping at the first NTP sync (the clock resumes from `/persist` at boot,
§31). Frames were not lost. A future drive logger must use monotonic time or wait for the sync.
Results (details in the reference): the **wheel order is FL, FR, RL, RR** for 0x1D0 and 0x255
(the author's 2023 "correction" is wrong for these); **0x091 bytes 0–1 are the yaw rate** (new);
**longitudinal G is 0.00169 m/s² per count**; **gear is not on the bus**, so calculate it from
RPM ÷ speed (a parked, lever-by-lever bit-level test confirmed it: only reverse appears, and there is no
neutral bit either); 0x309 is the speedometer value, +4.95% over the wheel speeds. Another gotcha: Claude
runs on the Mac, so it can only reach the Pi while the Pi is on the home Wi-Fi. A
Bluetooth-tethered Pi (172.20.10.x) is behind the phone and unreachable from the Mac.

## 35. 2026-10-24 — Buddy Board rev B (`s660-pdb-mitm`): bench test

**Status.** The PDB half and the MITM half pass on the bench (12 V bench supply, 100 mA limit,
ON and ACC open; Pico USB to the CM4). Not tested yet: the CM4 reset output (J2, the cable is not
built), and everything that needs the car's audio switch panel (knob, keys, Back + Power toggle).
The ATtiny85 (U101) has no firmware yet, so K101 does not close by itself and LED103 stays dark.
These are not faults. Board sources: `opera-mitm/board/COMBINED.md`, `DESIGN.md`, `fab/rev-B/README.md`.

| Stage | Check | Result |
|---|---|---|
| 0 | Visual: C107/C103 polarity, U101 pin 1, D101 band, bridges | Pass |
| 1 | Resistance, power off: no shorts on `12V_IN` / `12V_SW` | Pass |
| 3 | First power-up: < 1 mA, `+3V3_AON` 3.343 V, `IGN_STATE` ≈ 3.3 V | Pass |
| 4 | Ignition sense: ACC or ON at 12 V → `IGN_STATE` ≈ 0.05 V | Pass |
| 5 | K101 driven by hand | Fail, then pass: bad solder joints on K101 and K1, reworked |
| 6 | JP101 bridge bypass | Pass |
| 7a | MITM resistance, Pico out | Pass |
| 7b | Pico seated, firmware running: K1 energised; J1 pin 1 `TXp` ≈ 3.6 V, pin 3 `PWp` ≈ 5 V | Pass. Pins 2 / 4 (`TXh`, `PWh`) read 0.65 / 0.47 V: they float (no head unit), not a fault |
| 7c | Socket resistance, Pico out: `RUN`, `+5V`, `+3V3` to GND open; SW2 closes `RUN` | Pass |
| 7d | J1 pin 5 `RX`, no car: 0 V; STATUS `car=0` | Pass (see E9 below) |
| 7e | Console `k`: the Pi gets `KEY_ENTER` from the "OPERA MITM" HID keyboard | Pass |

**Finding 1 — one CM4 USB port caused the Pico restarts.** On port `1-1.3` the Pico restarted
again and again, and the kernel log showed `device descriptor read/64, error -32` and
`device not accepting address, error -71`. Then the hub gave up (`unable to enumerate USB
device`), and `/dev/ttyACM0` disappeared (picocom: `FATAL: read zero bytes from port`). K1 never
engaged, because the Pico restarted before the 1.5 s relay delay. On port `1-1.4` with the same
board the Pico ran with no USB errors. Do not use that port for the Pico. If the Pico disappears,
read `sudo dmesg | grep "usb 1-1"` before you suspect the board.

**Finding 2 — RP2350 erratum E9 on GP13 (`RX_IN`) when J1 pin 5 is open.** After one power-up,
STATUS showed `car=1` with no car. After the next restart it showed `car=0`. With pin 5 open,
only R4 (15 kΩ) pulls GP13 down, which is more than the ~8.2 kΩ limit, so the pad can stay high.
In the car the head unit drives this line, so the risk depends on how it holds RX with ACC off.
This matters because `car_on()` enables the PWR SW logic: a false `car=1` with `PWp` at 0 V reads
as "Power held", and after 3 s the firmware pulses the CM4 reset (once J2 is connected). Not fixed
yet. Choices: a lower R4, or a firmware workaround. Check it in the car before J2 is connected.

**Firmware follow-ups.** Add `LED_PIN 22` for LED1 (GPIO25 is the W's wireless chip). Log the
restart reason (`watchdog_caused_reboot()`) on the console greeting.

### 35.1 Later the same day — car harness, J103 and the ignition path

- **Option coupler +B read 0 V.** The cause was not a blown fuse: **fuse slot 38** in the
  driver-side interior box (above the accelerator, top row, third from the left) is **empty
  from the factory**, and it is the slot that powers the option coupler. A 10 A low-profile
  fuse fixed it. Honda's owner's manual lists slot 38 with no circuit.
- **J103 ribbon short.** On the first connection, some J103 wires got hot. The CM4 lost power
  (the journal of that boot stops at 15:18:53), and no damage was found afterwards
  (`throttled=0x0`, wires and board intact). Probable cause: the 40-pin header was read in a
  different orientation from the wiring plan, so a GND wire landed on a 5 V pin. The wires
  were then also one row off (each in the right column, other row). The Pi's pin levels
  showed it: the ignition signal arrived on GPIO18, and GPIO3 was held low. The colour
  diagram `hardware/opera-mitm/board/j103-pi-gpio-wiring.png` shows the header with pin 1
  at the top right, odd pins in the top row.
- **Ignition path verified** after the rewire: GPIO17 goes LOW for ACC and for ON, and HIGH
  for OFF. It stayed LOW without a single 0.1 s glitch through an engine start.

## 36. 2026-10-24 — ATtiny85 power-supervisor firmware and the Pi-side programmer

**Firmware:** `pdb-circuit/firmware/`. `src/pdb.c` is the §4.3 state machine in plain C,
tested on the host (`make test`). `src/main.c` is the ATtiny glue. It builds to 1166 bytes.
There is one addition to the spec, **CYCLE**: if the Pi halts while the ignition is on, the
relay opens for 5 s, so the Pi restarts without a key cycle. LED103 shows the state: RUN a
short blink every 2 s, GRACE 4 Hz, CYCLE 1 Hz, CUT solid for 1 s, SLEEP dark.
**Status: written and tested on the host. Not yet flashed.**

**Programmer.** Debian Trixie's `avrdude` 7.1 is built **without** `linuxgpio`. avrdude
v8.3 was built from source with libgpiod into `/usr/local` (`provision.sh` PHASE 4b). The
overlay was off for the install. The programmer definition is `pdb_isp.conf`. First contact
over J103, with the JP101 bridge fitted: signature `1E 93 0B` (ATtiny85), read correctly 5
times out of 5. Factory fuses: `lfuse 0x62`, `hfuse 0xDF`, `efuse 0xFF`. So the R117 MOSI
margin concern (`REV-D-REVIEW.md`) did not stop programming on this unit at room
temperature.

**GPIO pulls** (`config.txt`, also in PHASE 4b): `gpio=5=ip,pd`, `gpio=6,13=ip,pn`. Before
this, the Pi's default pull-up on GPIO5 fed approx. 50 µA through R117 and R103 into the
relay transistor's base while the ATtiny was blank.

**First flash (same evening).** Fuses written and verified: `E2 / DD / FF`. Note: `make flash`
rebuilds the hex, so pass `FAST=1` to `make flash` as well, or the NORMAL build is written. This
happened once. The Makefile now prints which build it writes.

**Z102 leaks and must not be fitted.** The first key-off cut the relay after 10 s (the
low-battery rule), with the battery at 12.78 V. `BATT_SENSE` measured 1.970 V; the 68k/15k
divider should give 2.31 V. R101 (marking `683`) and R102 (`18C`) were correct. Z102
(BZT52C3V6) conducted approx. 28 µA at 2.3 V: a low-voltage zener's knee is soft, far below
its rated 3.6 V. With Z102 removed: 12.75 V → 2.30 V, exact. Protection without it: R101
limits the pin current to 0.37 mA at D101's 29 V clamp, within the ATtiny's clamp diodes.
**Z102 = DNP.** D8 (the same part on the MITM `CONT` divider) has the same error; `CONT` is
only logged. The 90×90 PDB's 1N5227B (Z2) is probably the same. These design files are
not changed yet.

**Bench results (FAST build, JP101 fitted, key in the car):**

| Test | Result |
|---|---|
| Key on → RUN | Pass: relay on 192–197 ms after the key |
| Key off → GRACE → CUT → SLEEP | Pass: cut 29.8 s after the key (30.2 s expected; RC oscillator approx. 1.3 % fast, so 5:15 ≈ 5:11 in the normal build) |
| Fuel stop: key off 12.6 s, then on again | Pass: the relay stayed closed |
| HALT in RUN (CYCLE) and HALT in GRACE | **Not done yet**. The test was paused. |

The relay drive and LED103 can be watched from the Pi through J103 without a meter:
`pinctrl lev 5,6,17,26` = COIL_DRV, LED3_DRV, IGN_STATE, PI_HALT. HALT can be simulated with
`pinctrl set 26 op dh` / `pinctrl set 26 ip pd`.

**Second day (2026-10-25), bench.** A J101 re-termination had ACC and GND swapped, which
put 12 V onto the board GND at key-on and blew the car's **ACC fuse 37 (7.5 A)**. The audio
unit then had no ACC: dark screen, OPERA TX/CONT/PWR SW all 0 V. On an MT S660 there is no
glove-box fuse box. The audio unit's ACC comes from fuse 37 in the driver-side box.
Bench checks after the fault: all J1 line resistances and the power-up readings matched rev B
Stage 1–7, so no protection part failed shorted. The board-only ignition test (12 V jumper
to ACC, then to ON) passed with the bench build.

**`HALT_IN` floats with J103 unplugged.** On the bench, the relay cycled on and off: a
floating HIGH looked like "Pi halted" for 2 s, so the ATtiny started CYCLE again and
again. Grounding J103 pin 3 stopped it. Firmware fix: HALT counts only after 3 s LOW since
the Pi got power (`halt_armed`). The hardware fix (a 100k pull-down) is on the
next-revision list (`COMBINED.md`).

**Guard build on the bench, then the normal build.** The CM4 can imitate the ignition: it
drives GPIO17 (`IGN_STATE`) LOW through J103 pin 2, which is only 0.33 mA against R112. So
no jumpers are needed. Results with the bench build: HALT in RUN → relay off 1.97 s (CYCLE),
then on again; HALT in GRACE → cut 1.98 s later. The guard armed, and it armed again after
the CYCLE. The **normal build** (5:15 / 10 s / 3 s arming) is now on the chip.

### 36.1 The Pi half of the shutdown (`hardware/pdb/`, provision.sh PHASE 4b)

- **`s660-ignition-watch`** (a service): when GPIO17 has been HIGH for 270 s (4:30), it runs
  `systemctl poweroff`. If the ignition comes back first, it cancels. The Pi's pull-down
  makes an unplugged J103 read "ignition on", so a loose cable never shuts the Pi down.
  **Bench work without ACC:** `sudo touch /persist/s660-bench` disables it
  (`ConditionPathExists=`). **Delete that file before the car.**
- **`s660-halt-signal`** (a `systemd-shutdown` hook in `/usr/lib/systemd/system-shutdown/`):
  on poweroff/halt only, it raises GPIO26 and then **sleeps 15 s**, so the ATtiny cuts the
  power during the sleep. The first version raised the pin and let the halt finish: the
  halted CM4 (EEPROM `WAKE_ON_GPIO=1`, `POWER_OFF_ON_HALT=0`) released GPIO26 (0 V on J103
  pin 3), and the ATtiny fell back to its 5:15 backstop. The filesystems are already
  read-only when the hook runs, so the cut is safe. Not the `gpio-poweroff` overlay: it
  would claim GPIO26, which avrdude needs as SCK.

**Full chain, bench (JP101 fitted, 30 s test timeout):** ignition off → power-off 30 s later
(the CM4 stopped answering ping at the expected second) → HALT 3.3 V on J103 pin 3 → relay
off approx. 10 s later, LED103 1 s then dark. **Pass.** The backstop was also proven in the
failed first run: the relay opened 5:15 (approx. 5:11 by the ATtiny's clock) after key-off.

### 36.2 2026-10-26 — Car test, JP101 removed: pass

The new 7.5 A fuse was fitted in slot 37, the J101 plug was checked, and JP101 was removed
(with ACC on, so the relay held the CM4 up). `/persist/s660-bench` was deleted.

| Time | Event |
|---|---|
| 21:00:03 | Key OFF. The watch logged "powering off in 270 s". |
| 21:04:38 | The CM4 stopped answering: power-off, 4:30 after key-off |
| approx. 21:04:50 | K101 clicked off (HALT → 10 s → CUT) |
| after | No restart. LED103 dark. `IGN_STATE` and `PI_ISP_RST` (J103 pins 2 and 9) near 3.3 V with the CM4 unpowered. |

A concern was checked and found not to occur: an unpowered CM4 could clamp `IGN_STATE` (or
the ATtiny's RESET, through R119) LOW through its GPIO protection diodes, and so restart the
CM4 in a loop while parked. It did not. At plug-in with JP101 still fitted, the ATtiny briefly
saw "ignition on" (RUN → GRACE), probably while the CM4 was starting up. That has no effect in
use, but **for the next revision:** buffer or isolate the Pi's GPIO17 from `IGN_STATE` (and
the ISP lines from the ATtiny), so that an unpowered CM4 cannot load them.

**Still to test:** the low-battery cut (host-tested only); the fuel stop and cranking in the
car with the normal build.

## 37. 2026-10-26 — OPERA MITM in the car: panel controls drive CarPlay

**Harness.** Before the first connection, J1's plug was checked at ACC with the board
unplugged: about 11 V only at position 6 (`CONT`), 5 V at 2, 4 and 5. The 3-pin and 4-pin
blocks are now glued together, so they cannot be swapped (a swap shorts the audio unit's
`CONT` to GND through K1's NC contacts).

| Test | Result |
|---|---|
| Pico unpowered: stock pass-through (power, volume, mode, back, phone on the stock unit) | Pass |
| Pico on: each panel control decoded and sent as its HID key | Pass, about 5 ms from panel to Chromium; two knob steps 109 ms apart both arrive |
| Back + Power: toggle to head-unit mode and back | Pass. Leaving head-unit mode sends the unit a "keys released" frame. |
| Panel controls on the CarPlay screen (web app `620f89b`) | Pass |

**Back is now sent on release** (Pico firmware). Back is also the first half of the
Back+Power toggle, and sending it on press made CarPlay go back one screen on every mode
switch. Now Back goes out as a 25 ms tap when it is released, and only if Power was not pressed
during the hold. **New console command `b`** reboots the Pico into BOOTSEL. The firmware's own
USB descriptors have no picotool reset interface, so `picotool -f` could not reach it.
`build.sh flash` sends `b`. The first flash needed BOOTSEL held + SW2 tapped.

**Input lag, not reproduced.** Once, knob input stalled for a few seconds, then all the
inputs ran at once, while the video kept moving. Temporary timing logs then covered
about 830 knob steps: every command reached the dongle within 2 ms of the browser's keydown.
So if the stall comes back, it is between the dongle and the phone, not on the CM4. Adding
`optimizeForLatency` to the decoder made no difference, and it was removed.

**Phone button = nudge right into the CarPlay sidebar.** Raw command values sent to the
dongle, read on the screen (iOS, RHD so the sidebar is on the right):

| Value | iOS action |
|---|---|
| 100, 107, 109 | focus previous (as knob anticlockwise) |
| 101, 108, 110 | focus next (as knob clockwise) |
| 102, 113 | nudge up |
| 103, 114 | nudge down |
| **111 / 112** | **nudge left / right**. Held until another real button event: `invalid` (0) does not end it, `selectUp` (105) does. |

The library now names 111/112 `nudgeLeft`/`nudgeRight`. The Phone button sends
`nudgeRight` + `selectUp`, one nudge per press. Inside an app that reaches the sidebar; on
home-screen page 1 the first press goes to page 2. Back-to-back nudges are dropped during the
page slide, and nudges 0.4 s apart worked but felt too slow, so the choice was one per press.

---

## 38. 2026-11-01 — Gray screen after an `apt dist-upgrade` with the overlay on; the native UI; tethering

### 38.1 The incident: new kernel on the boot partition, old modules on root

**What happened.** An `apt update && dist-upgrade` was run while the overlay (§29) was still active:
`mount` showed `overlayroot on / type overlay`, although the overlay had been turned off in
`raspi-config` and the unit rebooted. The upgrade's package files went into the tmpfs layer and were
gone at the next reboot. `/boot/firmware` is not overlaid (§29.2), so its new files stayed: `kernel8.img`
and `initramfs8` (both rewritten 21:05–21:06 the night before) held kernel **6.18.50**, while the NVMe root
still held modules only up to **6.18.39**. After the next reboot the unit stopped at a gray screen.

**Why `raspi-config` did not switch it off: unknown.** `cmdline.txt` still began with
`overlayroot=tmpfs:recurse=0`. The switch this build really uses is that word in `cmdline.txt`
(`tmpfs` = on, `disabled` = off; §26, §29.1), so check it directly.

**Recovery (the same route as §26).**
1. Boot mode (nRPIBOOT), `sudo rpiboot` on the Mac. The FAT boot partition mounts as a normal volume.
2. The ext4 root was read with `sudo debugfs -c -R ... /dev/rdisk10s2` (`-c` opens it read-only).
   Root's own `/boot` still held `vmlinuz-6.18.39+rpt-rpi-v8` and `initrd.img-6.18.39+rpt-rpi-v8`.
   That initramfs includes the overlay hook and NVMe support (checked: 63 `overlayroot` strings).
3. Backed up the 6.18.50 files on the boot partition (`kernel8.img.bak-6.18.50-2026-11-01`,
   `initramfs8.bak-6.18.50-2026-11-01`, `cmdline.txt.bak-2026-11-01`), copied the 6.18.39 pair over
   `kernel8.img` / `initramfs8`, checked both byte for byte, and set `overlayroot=disabled`.
   Device tree files and overlays were not touched by the upgrade and were left alone.
4. Booted fine. `uname -r` is 6.18.39, root is plain ext4. The newer firmware blobs from the upgrade
   (`start4.elf`, `fixup4.dat`, `bootcode.bin`) stay in place with the older kernel and work.

**State left behind.** dpkg on the root still believes the old package versions are installed.
The big upgrade (Chromium 152→156, cage 0.2→0.3, Mesa) has **not** been redone: those are exactly the
GPU and decode pieces §8.5 and §27.1 depend on, so it should be its own deliberate step.

**Rules that follow.**
- Before any `apt` run or other persistent change: `mount | grep " / "` must show ext4, not `overlayroot`.
- To switch the overlay, edit `cmdline.txt` and reboot, then check `mount`.
- A kernel, firmware or initramfs update with the overlay on desynchronises `/boot/firmware` and root.

### 38.2 The native head-unit UI (draft PR #9)

CarPlay shows full screen once the phone connects; otherwise, and from the hold-Mode switcher, a native UI
in the same page (`src/NativeUi.tsx`, `nav.ts`, `useHeadUnit.ts`; mockup in `hardware/path-b/ui-mockup/`).

- **Controls.** Mode now acts on **release**: a tap is CarPlay Home (or back to CarPlay), a hold of
  600 ms opens the panel switcher. Restart, Shut down and Reload CarPlay need the knob held 1.5 s.
- **Settings pages** (the knob turns past the rail through them): Status, Options (auto-run CarPlay,
  units, clock, web interface), CarPlay (hand drive, frame rate, dongle Wi-Fi band, night mode),
  Network, Maintenance & power. Vehicle Dynamics is a disabled rail entry until OBD-II.
- **Auto-run off:** a connected phone shows "Press the knob on CarPlay to open it" instead of taking over.
- **Server.** `serve-build.js` loads `s660-api.js` (localhost only): `/api/stats`, `/api/settings`,
  `/api/network`, `/api/network/connect`, `/api/webadmin`, `/api/power`. Writes need the `x-s660-ui`
  header. Power uses `sudo -n systemctl` (`s660` has passwordless sudo and no logind session).
- **Settings live in `/persist/ui/settings.json`**, made and chowned by `s660-persist-layout.service`.
  Every value is checked against an allowed list. Hand drive, frame rate and Wi-Fi band reach the dongle
  only when CarPlay starts, so the UI shows "Changes waiting" until Reload CarPlay. CarPlay now waits for
  the saved settings before starting the dongle. Night mode is also sent live.
- **Deploy.** Copy **all three** of `serve-build.js`, `s660-api.js`, `web-admin.js` into `~/carplay-kiosk/`
  (the first requires the others; a missing file crash-loops the kiosk), rebuild the web app, restart
  `carplay.service`. `provision.sh` installs them.
- **Not available:** "Forget phone" (the library has no such command), "keep running after ignition off"
  (the PDB firmware sets that window, §36).

### 38.3 Web interface (`web-admin.js`)

Off at every boot. The Options row turns it on and shows the address and a fresh 6-digit PIN on the
unit's screen only. Port 8080, plain HTTP, local network only. A session and the server expire after
30 minutes unused; five wrong PINs lock it for a minute; three lockouts turn it off. Pages: status,
settings, saved Wi-Fi networks (add, priority, delete; saving does not connect), logs, diagnostics,
restart CarPlay / reboot / shut down. The Wi-Fi page lists your networks as "1st choice, 2nd choice..."
(move up/down; priorities are set to 10, 20, 30... behind the scenes), Connect now, Change password,
hidden networks, Rescan, and a Nearby list with one-tap Add (the CarPlay dongle's own `AutoKit-*` network
is marked and cannot be added). Actions update the page in place. Tested on the Pi with a throwaway
profile: add, reorder, change password and delete all worked and persisted on `/persist/nm-connections`.

### 38.4 Network: Wi-Fi first, the phone over Bluetooth as the fallback

**Measurements (iPhone, Personal Hotspot on, bench, 2026-11-01).**

| Test | Result |
|---|---|
| Hotspot visible to the Pi with the Personal Hotspot screen closed, phone just used | Yes (2.4 GHz ch 6) |
| Same, phone locked, nothing connected | **Gone after about 2–3 minutes**, stayed gone for 6 |
| Bluetooth PAN (NAP) pairing, then `nmcli con up` | Works, internet through the phone |
| PAN reconnect after about 6 min locked | Works, by itself |
| PAN reconnect after **30 min** untouched | **Works**, connected in 9 s |
| Wi-Fi dropped on purpose | Phone link up 29 s later; Wi-Fi back; phone link down 21 s after that |
| Bluetooth link brought up **while CarPlay streams** (90 s, 2026-11-01 11:59) | Hardware decoder held throughout, no `carplay.service` errors, no dongle USB reset; ping over the phone 89/90 replies, 75 ms average, one 966 ms spike |

So an idle iPhone Wi-Fi hotspot is not a usable fallback, but Bluetooth tethering is, including while
CarPlay streams. **Not yet tested:** idle times beyond 30 minutes, and a full drive.

**What is in place.**
- `/persist/nm-connections` and `/persist/bluetooth` are bind-mounted over
  `/etc/NetworkManager/system-connections` and `/var/lib/bluetooth` (`persist/fstab.persist`), so saved
  networks and the phone's pairing survive the overlay. `s660-persist-layout.service` creates them
  (modes 755 and 700) and seeds them from the root the first time; an empty bind mount would hide the
  imager's Wi-Fi profile. On the live Pi they were migrated by hand, `/etc/fstab` backed up as
  `fstab.bak-2026-11-01-phase2`.
- The home Wi-Fi profile has `autoconnect-priority 100`. The `iPhone BT` profile does not autoconnect.
- `s660-uplink` (`/usr/local/sbin`, started by `s660-uplink.timer` 45 s after boot): after 30 s without
  Wi-Fi it brings the phone link up; 30 s after Wi-Fi is back it takes it down, but only a link it started.
  NetworkManager itself still starts 20 s after boot (§24), so networking stays behind CarPlay.
- Pairing recipe that worked: a persistent `bluetoothctl` with `agent DisplayYesNo`, `pair`, answer `yes`
  to the passkey while tapping Pair on the phone, `trust`, then
  `nmcli con add type bluetooth con-name "iPhone BT" autoconnect no bluetooth.bdaddr <MAC> bluetooth.type panu`.

### 38.5 Smaller findings

- **The G915 keyboard** (Lightspeed receiver) logged `can't set config #1, error -71` while the keyboard was
  in *Bluetooth* mode. Nothing was wrong with the Pi. In Lightspeed mode it enumerates normally.
  Its micro-USB cable is not a data path.
- **Decisions kept:** the CANable adapter stays the CAN interface (§34); no GPIO needed. Home Assistant
  integration and a GPS module (UART2 on GPIO0/1, since GPIO14/15 are the debug console) are ideas, not built.

### 38.6 Checks run on the bench before the PR was merged (2026-11-01, overlay on and off)

| Check | Result |
|---|---|
| Reboot with the overlay off: the four `/persist` bind mounts, Wi-Fi profile, iPhone bond, kiosk, uplink timer | All present; boot 5.3 s (2.07 s kernel + 3.27 s userspace) |
| Overlay switched on (`overlayroot=tmpfs:recurse=0`), boot 5.1 s | `mount` showed `overlayroot on /`; all four `/persist` mounts present |
| Overlay on: a setting, a Wi-Fi profile and Bluetooth activity written, then a second reboot | All three survived; the markers written under `/etc` and `/root` were gone; the iPhone link reconnected; the journal kept every boot |
| Controls, driven with `panel-keys.py` over SSH | Hold-Mode switcher, Settings navigation, web-interface toggle, Network connect button (6 s), Reload CarPlay (decoder released, then re-held about 10 s later) all worked |
| Restart: a 0.6 s press, then a 1.8 s hold | The short press did nothing; the hold rebooted the unit |
| Shut down (1.8 s hold) on the bench with an AC adapter on the TOFU and no Buddy Board | The unit halted and stayed off until the adapter was replugged. With the Buddy Board fitted, §36's HALT path cuts the power instead. |

Not yet tested: the new UI in the car, idle times beyond 30 minutes, LHD, 60 fps and the 2.4 GHz option
with a phone, and a fresh `provision.sh` run.

### 38.7 Security review of the web interface (2026-11-01)

An independent read of `web-admin.js`, `s660-api.js`, `s660-uplink` and `serve-build.js` (threat model: someone on
the same Wi-Fi while the interface is on, a hostile web page, a leaked PIN). **No PIN bypass, no argument
injection into `sudo nmcli`, no XSS.** What it found, and what was done:

| Finding | Action |
|---|---|
| **Wi-Fi passwords in the journal.** `sudo` logs every allowed command line; the `nmcli ... wifi-sec.psk <password>` lines landed in the persistent journal under `carplay.service`, which the Logs page shows. Reproduced on the Pi with the throwaway test profiles. | `sudoers-s660-nmcli` (`Defaults!/usr/bin/nmcli !log_allowed`, installed by `provision.sh`); the Logs page also redacts any `psk`. **The three dummy test passwords already in the journal stay there; they are not real.** |
| Plain HTTP: a sniffer sees the PIN and the cookie. | The PIN is now **single use** (a new one is made after every login) and a session only works from the address that logged in. TLS is not added: keep the interface on a network you trust, and it stays off by default and expires in 30 minutes. |
| Error text containing the password could reach the URL and browser history. | Fixed messages only; no command output goes into a redirect or an error page. |
| `GET /%` killed the kiosk's static server (`decodeURIComponent` threw). | Returns 400. |
| The traversal guard had no trailing separator. | Compares against `ROOT + path.sep`. |
| No connection or timeout limits on port 8080. | `maxConnections` 20, 10 s headers, 15 s request, 2 s keep-alive. |
| The `nmcli -t` parser mishandled a trailing backslash; `s660-uplink` broke on a profile name with a colon. | One-pass parser; the uplink script reads the type first. |
| A Wi-Fi profile could take the Bluetooth profile's name. | The add form refuses any name already used by any connection; the API now uses `con up id`. |
| A login in flight when the interface is switched off could leave a session. | Checked again before the session is made. |

Accepted, not changed: the lockout counter is global (anyone on the LAN can force the interface off with 15 wrong
PINs; guessing odds stay about 1.5e-5 per enable); `GET /api/webadmin` returns the PIN to any script on the
unit's own origin (the CarPlay app renders no phone-supplied HTML); no Host-header allowlist on port 8080.
**Decided, not a gap:** `s660` has `NOPASSWD: ALL`. That is intentional: there is little sensitive on the unit
and logins are SSH key only. Anything that runs code as `s660` is root by design; do not flag it again.

## 39. 2026-11-01 — Vehicle panel, Settings tab bar, and the aspect-ratio tool (UI only)

### 39.1 Navigation and the Vehicle panel
- The rail now has **CarPlay, Vehicle, Settings**. Vehicle and Settings each have a **tab bar** under the title strip
  (Vehicle: Drive, Engine, Dynamics, Body, Diag; Settings: Status, Options, CarPlay, Network, Display, Power).
  **The knob works one level at a time** (changed 2026-11-02; before, it ran from the rail straight on through the
  tabs, so reaching Vehicle's tabs meant turning past Settings): on the rail it walks only the three panels; **push**
  opens one and moves onto its tab bar, where it walks only the tabs (wrapping) and the page follows; **push** on a tab
  with controls enters a short loop of its own items. **Back** climbs one level: out of a tab onto the tab bar, off
  the tab bar onto the rail, and from the rail to CarPlay. The Vehicle tabs are read-only.
- **Engine** shows coolant, fuel, intake air and boost (2 x 2). The car's warning bits (0x324) are on **Diag** (the summary line that was on Engine, plus a box per lamp), and
  the **outside temperature** is in the title strip beside the clock on every native page (hidden with no CAN data).
  Logic and tests: `nav.ts`, `nav.test.ts`.
- The title strip's bottom line used to run across the rail's top icon; it now starts at the rail's divider.
- `src/VehicleTabs.tsx` draws the four tabs. Values are `null` until their CAN message has been seen, and then show `--`;
  with no live data a dialog says so. Open the app with **`?demo=1`** to see the screens move with made-up data.
- **The contract the CAN service must answer: `GET /api/vehicle`** (localhost only, like the other `/api/*`), JSON,
  the `VehicleData` interface in `src/vehicle.ts`, **physical units, already decoded**: km/h, rpm, bar (relative to the
  atmosphere), MPa, °C, g, degrees, `fuelPct` 0-100, booleans. Sign conventions are in that file (steering and yaw +
  right; `latG` + = pushed left; `longG` + = accelerating). `live:false` (or any field `null`) when the bus is silent.
  The UI polls it every **200 ms while the Vehicle panel is up**, every 2 s on any other native page (the strip's outside
  temperature and Settings > Status's "CAN bus" row), and **never while CarPlay is full screen**, so the backend can start
  and stop its candump on demand.

### 39.4 The CAN service: `hardware/path-b/s660-can.js` (2026-11-01)
- **Loaded by `s660-api.js`** (a guarded `require`: without the file `/api/vehicle` answers `{"live":false}` and the
  kiosk keeps running). No npm deps. **Listen-only**: it spawns `candump -L can0` filtered to the 16 IDs the panel
  needs (`s660-can.service`, §34, brings `can0` up from the adapter's silent firmware), keeps each ID's last frame,
  and decodes on request. candump starts on the first `/api/vehicle` request and **stops 10 s after the last one**, so
  with the Vehicle panel and Settings > Status closed it costs nothing. A value older than 1 s is `null`.
- **Decoding** follows `references/S660-CAN-bus.md`, including the on-car corrections: clutch 0x13C byte 6 bit 2;
  wheel order FL, FR, RL, RR; yaw 0x091 (raw − 32768) × 0.0037 °/s; G 0.00169 m/s² per count (lateral assumed);
  gear from 0x1DC rpm ÷ 0x158 speed within 6 % of the measured ratios with the clutch up, `R` from the reverse
  bit; boost against the manifold pressure last seen with the engine stopped (else 760 mmHg); brake pressure from
  the sheet's points, zero up to raw 106 (our car rests at 101–105); fuel raw 5–105 → 0–100 %.
- **Unverified on the car, shown anyway:** seat belts (0x305) and the three warning bits (0x324). With the ignition on
  and the engine off, the "engine" and "EPS" bits read 1, as the dash's own lamps do then; during the drive they were 0.
- **Tests:** `node --test hardware/path-b/s660-can.test.js` (real frames from the 2026-11-01 captures). The whole
  drive capture was also replayed through `createVehicle` at the panel's 200 ms rate: speed 0–128.4 km/h, gears 1–6 in
  a plausible order, R while reversing out of the garage, odometer ending at the dash's 44,697 km. The G values
  are often exactly 0.00: 28 % of 0x1EA frames are zero (the sensor's dead band), so a steady cruise reads 0 g.
- Live check on the Pi (listening while a diagnostic sweep ran): `live:true`, odometer 44,697, no stray candump after `stop()`.
- **Deployed to the car 2026-11-02** (overlay off): `live:true` within 1.5 s of the first request, candump gone 10 s after
  the last. The Carlinkit dongle was missing after both software reboots that day (nothing on its hub port,
  1-1.3.1, until it was plugged back in). **Unconfirmed:** the dongle is also unplugged by hand while the car is parked
  (so the phone does not connect to it from the office), so this may not be the reboot's doing. Retest with the dongle
  known to be plugged in before treating it as a fault.
- Display thresholds in `VehicleTabs.tsx` (coolant amber 105 °C, red 110 °C; low fuel 10 %) are placeholders, not
  Honda's numbers.

### 39.2 The aspect-ratio tool (Settings > Display)
- §22.8 squeezed only the CarPlay video. The native UI was laid out 720 wide and so appeared **25 % too wide** on the
  1.875 : 1 glass. Everything native is now drawn **`glassAspect x 480`** logical pixels wide (900 at 1.875) and squeezed by
  `scaleX(720 / width)` into the 720 x 480 output (`Fit` in `NativeUi.tsx`), so the panel's stretch gives square pixels back.
- `glassAspect` is a setting (x 1000, default 1875, range 1500-2400; `settings.ts`, validated in `s660-api.js`; not on the
  web interface's form). **Display > Adjust with test pattern** shows a full-screen grid: cells are 1/10 of the height
  (7.2 mm on a 72 mm glass), square, circles, a diagonal cross, and a yellow frame at the edges. Turn the knob until
  the squares are square and the circles round; push toggles fine (0.005) and coarse (0.020) steps; **Back saves**
  (the value is only written when the pattern closes). **Reset** returns to 1.875.
- Once the ratio is known, the measured value goes in as the default. **The CarPlay video is unchanged**: it is still
  848 x 480 stretched over the frame, so it stays about 6 % wide at 1.875. A "true shape" option (black bars either
  side, width 720 x 848/480 / aspect = 678 px at 1.875) would remove that at the cost of 6 % of the screen width.

### 39.3 CarPlay picture: true shape and render width (Settings > Display)
- **CarPlay picture** (`carplayShape`): *Fill screen* (default, as before) or *True shape*: the video is drawn at its real shape on
  the glass, `720 x (width/480) / glassAspect` px wide (678 px for 848 at 1.875), pushed to the right edge, with the black bar on the left.
  Applies at once.
- **CarPlay width** (`carplayWidth`): the width the dongle renders at, **896** (default; 1.867 : 1, the glass's own shape) or **848**.
  Height is always 480. Applies after Reload CarPlay. 896 is the setting that made Waze move its speed-limit badge off the frame
  in §22.8; **Retested 2026-11-01 on the glass: Waze no longer misplaces the badge at 896** (a newer Waze than in September), and CarPlay looked sharp and filled the screen. **896 is now the default**; 848 stays in the setting for anyone whose Waze or phone still misbehaves. With 896 and *True shape*, the bar is 6 px, not 42 (with 848 it is 42).


## 40. 2026-11-02 — Drive recorder (Settings > Options > Drive recording)

- **The setting** `driveLog`: **Off** (default) / **Listen only** / **Listen + engine data**, on the Options tab and the
  web interface. Kept in `/persist/ui/settings.json` like the others.
- **The recorder** is `hardware/can/s660-drive-log`, run from boot by `s660-drive-log.service` (both installed by
  `provision.sh` PHASE 4c, with `s660-diag`, into `/usr/local/sbin/`). It re-reads the setting every 2 s. A recording
  **starts when the car's broadcast is heard and stops 10 s after it goes quiet**, so every ignition-on is one recording,
  however many stops a trip has (the one-boot arming used on 2026-11-02 missed the last leg of a three-stop errand,
  references/S660-diagnostics.md). Only 11-bit frames count as the car: our own OBD requests are 29-bit and the host sees them too.
- **Files:** `/persist/can/drives/DATE-TIME-BOOT-MODE.log` (`candump -L can0`, about 220 MB an hour) and, with engine
  data, `.jsonl` (every request and reply). The names carry 4 characters of the boot id, because the clock is only right
  once the Pi has been online. The newest are kept up to **20 GB**; the oldest are deleted first.
- **Listen only never transmits.** **Listen + engine data** opens an `s660-diag` session (adapter `M0`, verified), reads
  the stored and pending fault codes once, then polls 15 read-only OBD PIDs at 5 requests per second
  (references/S660-diagnostics.md, stage 5). When the recording ends, the setting changes, or the service stops for any reason (`ExecStopPost`),
  `session-stop` sets the adapter back to `M1` and verifies it. `s660-diag session-start` now refuses while another
  session is open, and the recorder records listen-only if a manual session already holds the adapter.
- **On screen:** a **Rec** pill in the title strip whenever the setting is on: dim while waiting for the car, green
  while recording, **amber "Rec + OBD" while requests are being sent**. Settings > Status has a "Drive rec" row with the
  size of the current recording. The state comes from `/run/s660-drive-log.json` through `GET /api/stats` (`driveLog`).
- **Battery monitor (Vehicle > Battery, 2026-11-02).** No CAN message carries the battery voltage, so it comes from the
  recorder's OBD poll: PID 42 (module voltage) is asked 4 times in every 18 requests, about every 0.9 s. The recorder
  publishes the latest reply to each PID and the last 900 voltages in its status file; `GET /api/vehicle` adds
  `batteryV` (null if older than 5 s), `batteryTrend` (the last 15 min, at most 180 points) and `engineData`. The tab
  shows the voltage, a verdict (`batteryState` in `vehicle.ts`, tested: engine running 13.2–15 V = charging, below =
  NOT CHARGING, above = OVERCHARGING; stopped ≥ 12.6 full, ≥ 12.4 good, ≥ 12.1 low, else very low) and the trend.
  **It needs Drive recording on "Listen + engine data"**; otherwise the tab says so. First reading on the car: 12.75 V,
  ignition on, engine off, battery tender connected.

## 41. 2026-11-02 — Everything the bus and the engine poll give, on the Vehicle panel; gear pop-up; knob scrolling

- **Vehicle tabs:** Drive, Engine, **Tuning** (new), Dynamics, Body, Battery, Diag. **Push on any read-only tab** (all
  of Vehicle, and Settings > Status) **lets the knob scroll it** (120 px a click, a yellow bar on the left and a yellow
  scrollbar while it does); **Back** returns to the tab bar. Each tab opens at the top. Logic and tests: `nav.ts`.
- **Diag:** the engine computer's **fault codes**, stored (OBD 03) and pending (07), and the **check-engine lamp** with
  its code count (PID 01), asked in every poll cycle (about every 4.4 s). This unit never clears codes. Below them the
  broadcast warning lamps, **corrected** (references 0x324): check engine, two oil / charge lamps (which is which is
  unknown), EPS, and the 0x294 coolant-temperature lamp. The sheet's "oil" bit, never seen set, is gone.
- **Engine:** fuel in litres and the **range as on the dash**, with the km/L it is worked out with (cluster 0x60 DID
  0x702A, data bytes 6–7 km/L × 10, 12–13 fuel L × 10, 14–15 range km).
- **Tuning** (engine poll): ignition timing, air-fuel ratio actual and target (λ × 14.7; "CUT" at λ 2.0, the fuel
  cut), short and long fuel trims, calculated and absolute load, throttle plate, catalyst temperature. From the
  broadcast: torque estimated / requested (raw, unit unknown) and the blow-off valve.
- **Dynamics:** a row of stability chips: VSA, ABS, Agile Handling Assist, VSA OFF button, hill start hold, brake
  system, power steering (0x1A4, 0x1A6, 0x1AB, 0x1B0; mostly unverified on our car). With the engine stopped the
  "brake system" and "power steering" bits read set (ERROR / DISABLED); to be checked with the engine running.
- **Lateral G** scale corrected to 0.012 m/s² per count (provisional, later superseded by speed × yaw rate); it read about 7 × low.
- **The engine data** (`s660-can.js` `engineData`, tested) is decoded from the recorder's status file and merged into
  `/api/vehicle`; all of it needs Drive recording on "Listen + engine data", and the tabs say so when it is off. The
  poll is now 22 requests at 5 per second (`s660-diag poll` takes `s03` for a whole OBD service and `60:702A` for a
  UDS read).
- **Gear pop-up** (Settings > Options, **Off / 1–5 s**, default 2): after a shift, the estimated gear shows over
  CarPlay's top-right corner in a yellow box with a black figure. A gear counts once it has held 400 ms; a further
  change replaces it and restarts the time; after 3 s with no gear (a stop) pulling away shows 1 again
  (`gearPopup.ts`, tested). While it is on, `/api/vehicle` is polled every 200 ms over CarPlay too.
  **2026-11-03:** it now shows over every page (Vehicle, Settings, the waiting page, the switcher), not only over
  CarPlay, so `/api/vehicle` is polled every 200 ms everywhere while it is on. It was about 2 s late on the road: the
  clutch switch says "up" a median 0.6 s after the gear is already engaged. The estimate no longer waits for it
  (the ratio within 4 %; with the pedal down, only above 1,100 rpm) and a gear settles after 300 ms: on that
  drive's 30 shifts, about 0.7 s sooner with no more wrong gears (references/S660-diagnostics.md). **Lateral G**
  on the Vehicle panel is now speed x yaw rate; 0x1EA bytes 0-1 are not usable.
- **Later the same day:** the pill reads just **Rec** (amber still means requests are being sent); the Engine tab's range
  card was dropped (the dash shows it); the Battery trend is shorter so its card fits the screen (scale 11.5–14.5 V,
  guides at 12, 13, 14 V). **Settings > CarPlay > CarPlay** (on / off): off = the dongle is found but never started, so
  the phone has nothing to join (testing in the garage without unplugging it). Changing it on the unit reloads the
  page; a change made through the API or web interface applies at the next kiosk start. Tabs with controls scroll to
  keep the knob's row in view.
- **`?view=PANEL.TAB`** (e.g. `http://localhost:3000/?view=vehicle.battery`) opens a page on that tab, for headless
  screenshots on the Pi: `chromium --headless=new --user-data-dir=/tmp/hl --hide-scrollbars --window-size=720,480
  --virtual-time-budget=8000 --screenshot=/tmp/x.png "http://localhost:3000/?view=vehicle.battery"`. **Such a page
  never starts the dongle.** Before that rule, the first headless screenshot did: CarPlay's start resets the dongle,
  and it dropped off USB under the running kiosk for 3 s (the kiosk recovered by itself).
- **CarPlay off, final form:** the app never starts the dongle and stops looking for it; the CarPlay panel says
  "CarPlay is off" and the strip shows one "CarPlay off" pill instead of Dongle / Phone. Left unstarted, **the dongle
  reboots itself about every 12 s** (it falls off USB for ~4 s and comes back); that is harmless, and the phone does
  not connect (checked 2026-11-02). **Switching the dongle's hub port off was tried and dropped:** the port really
  loses power (`…/1-1.3-port1/disable`, the dongle's light goes out), but on this car something else shares that port
  through a splitter, and it went off too. Do not reintroduce port switching for this.

## 42. 2026-11-02 — Highlight colour (Settings > Display)

- **Highlight colour** (`accent`): the 14 S660 paint colours from the model/trim chart, in its order; **Carnival
  Yellow 2 (#FFD400) is the default**. `accent.ts` holds the names and hex values. Each sets three CSS variables on
  `.nui-root`: `--focus` (the block), `--focus-ink` (black or white, whichever has more contrast) and `--focus-edge`.
  Paints with contrast below 3 : 1 against the black screen (Night Hawk Black, Mystic Night, Velvet Maroon, British
  Green, Admiral Gray) get a **white edge** on the focused item, so the knob's position never disappears. The gear
  pop-up, the scroll bar, the test pattern's frame and the steering mark follow the colour too. Tested in
  `accent.test.ts`; checked in headless screenshots (black, red, white, mystic night).
- **Choosing:** push on the row opens a **picker**: every paint, one per row with its swatch, the saved one ticked. The
  knob walks the list (it scrolls), push picks, Back keeps the old colour (`nav.ts`, tested). Screenshot it with
  `?view=settings.display.picker`.

## 43. 2026-11-03 — AHA / VSA pop-up (Settings > Options)

- **What it shows:** `AHA`, `VSA` or `ABS` in the highlight colour, top left (the gear pop-up is top right), over any
  page, for **`vsaPopup`** seconds (0–5, default 2, 0 = off) after the car intervenes. AHA is Agile Handling Assist,
  the corner braking that the 2026-11-03 drive showed 29 times (references/S660-diagnostics.md, VSA 0x4072).
- **How:** `s660-can.js` counts each intervention as it **starts**, from 0x1A4 (byte 4 bit 7 AHA, byte 2 bit 0 VSA
  braking, byte 2 bit 1 ABS), and `/api/vehicle` returns the counts as `vsaEvents`. An AHA lasts 1–2 s and could fall
  between two 200 ms polls, so the screen watches the counts rise, not the bits. `vsaPopup.ts` (pure, tested) treats
  the first counts as a baseline, names the stronger intervention if two start together (ABS > VSA > AHA), and takes a
  count that falls (the CAN service restarted) as a new baseline. The Vehicle data is polled fast while either pop-up is on.
- Not yet seen in the car: needs a drive with corners.

## 44. 2026-11-03 — Pico firmware: whole-line console, LED1, restart reason

- **The console takes whole lines only.** A command is a line that is exactly one word: `s` / `status`, `carplay`,
  `headunit`, `toggle`, `reset-cm4`, `fake-power`, `test-key`, `bootsel`, `?`. Before, every single character was a
  command, and on 2026-10-31 a Pi tty with echo on sent the Pico's own log text back to it (fake Power to the head unit,
  a CM4 reset, BOOTSEL). No log line is a bare command word, so an echo now does nothing. Checked after the flash: `p`,
  `r`, `b` and an echoed STATUS line did nothing; `s` and `?` answered. `build.sh flash` sends `bootsel` with echo off
  (older firmware rebooted on its first letter, `b`).
- **LED1 (GP22):** on in CarPlay mode, blinking (1 Hz) in head-unit mode, a 60 ms flicker for each panel message.
- **Restart reason** on the console greeting: watchdog timeout (the firmware hung), watchdog reboot, or power-on /
  reset button / a new image.
- Still open, and harmless while **J2 (the CM4 reset cable) is not connected**: the RP2350 E9 false `car=1` (§35).
  Fix it (a lower R4, or a firmware workaround) before J2 goes in.

## 45. 2026-11-03 — Web interface from SSH; live vehicle data and drive history on it

- **`s660-web`** (`hardware/path-b/s660-web`, installed in `/usr/local/bin`): over SSH, `s660-web` switches the web
  interface on and prints its address and the login PIN; `s660-web status` prints them without switching; `s660-web
  off` switches it off. It makes the same calls to the kiosk's local API as Settings > Options. The PIN is still single
  use (run it again after each login), and the server still switches itself off after 30 minutes unused and at boot.
  SSH access (key only) is at least as strong a proof of presence as seeing the screen.
- **Vehicle** page: everything the unit's Vehicle panel shows (drive, dynamics, engine, body, warnings) and a G dot,
  updated every second from `/vehicle.json` (the same data as `/api/vehicle`, behind the web login).
- **Drives** page: every drive-recorder log, newest first, with length, distance, top speed and rpm, AHA / VSA / ABS
  counts and fault codes. Parked recordings (ignition on, no movement) are hidden behind a link. Each drive has its
  own page: trip, peaks (G as a 1 s average), time in each gear, stalls, the battery range, and charts of speed, rpm,
  boost, lateral / longitudinal G, accelerator and coolant (inline SVG, one point a second).
- **`s660-drives.js`** works the summaries out from the candump log with `s660-can.js`'s own decoding, in a `nice`
  child process, one log at a time, on the first visit to the page; each is kept in `/persist/ui/drives/` (deleted when
  the recorder deletes its log). A 325 MB log takes about 45 s on the CM4. Tested with `s660-drives.test.js` and
  checked against the 2026-11-03 drive (18.4 km, 133 km/h, 29 AHA, 1 VSA, 3 ABS, the one stall).

## 46. 2026-12-12 — Battery thresholds; per-network rules (garage CarPlay stop, web always on); fixed web PIN; WireGuard

### 46.1 Battery "Low" / "Very Low" (engine stopped)

The engine-stopped labels used the textbook **resting** table (12.6 / 12.4 / 12.1 V) and called a car that started
normally "VERY LOW". The reading is not a resting voltage: with the ignition on, the ECU, the fuel pump's prime, the
blower and this unit load the battery, and PID 42 is measured at the ECU. Every engine-data log on `/persist/can/drives`
(2026-11-02 to 2026-12-12) was paired with PID 0C:

- After key-on the voltage falls 0.25–0.4 V in about 20 s, then settles (2026-11-08: 12.97 → 12.24 V in 40 s;
  2026-12-12: 11.84 → 11.59 V in 9 s).
- Engine-stopped medians drift down over the month: 12.7–12.9 V (early November, after the trickle charger) →
  12.0 V (12-04, 12-05) → 11.66 V (12-06) → 11.56 V, minimum 11.34 V (12-12). The car started on 12-12 and charged at
  14.3 V. The battery is **not** flat, but this is a real downward trend, not noise: check the trickle charger.
- Running: 14.2–14.5 V once warm, as before.

`vehicle.ts` `STOPPED_V` moves the table down by about 0.35 V: FULL ≥ 12.3, GOOD ≥ 11.9, LOW ≥ 11.2, VERY LOW below.
11.4 V now shows **LOW** (amber), not VERY LOW (red). The Battery tab's bar starts at 11 V so such readings are on it.

### 46.2 Per-network rules (`s660-netrules.js`, a sixth kiosk server file)

Set per saved network on the web interface's **Wi-Fi** page, kept in `/persist/ui/networks.json`, applied every 3 s
by `s660-netrules.js` (required by `s660-api.js`, optional like `s660-can.js`):

- **Stop CarPlay while connected to this network.** The garage is below ground with no mobile signal: with CarPlay
  running, the phone leaves the home Wi-Fi for the dongle's and goes offline. While the unit is on such a network
  **and** the CAN handbrake bit (0x1A6) has been on for 3 s, `GET /api/netrules` reports `hold.active`, and the app
  treats CarPlay exactly as Settings > CarPlay > off (page reload, dongle never started), with its own "CarPlay is
  paused" page and strip pill. Releasing the handbrake ends it at once. The hold is never saved, so a power cut cannot
  leave CarPlay off. With no CAN data (ignition off, adapter unplugged) there is no hold. The app waits for the first
  `/api/netrules` answer before starting the dongle; otherwise every hold-triggered reload would start CarPlay for a
  moment and reload again.
- **Always enable web server while connected to this network.** The web interface (port 8080) switches itself on, with
  no idle time-out, and goes off when the unit leaves the network if it was started that way. Switched off by hand on
  that network, it stays off until the unit leaves. After three PIN lockouts it stays off, auto-on included, until it
  is switched on at the unit or over SSH.
- **Do not connect to VPN while on this network** (added the same day). The chosen WireGuard profile stays down on that
  network even with "Connect when: any link", so the unit never tunnels back into the home LAN it is already on.
  Tested live with a dummy profile on "always": up on the home Wi-Fi with the rule off, down within one 3 s check with
  it on.

### 46.3 Fixed web PIN

With the server on by itself on the bench there may be no screen to read a single-use PIN from. A fixed 6-digit PIN can
now be set; only its scrypt hash is stored (`/persist/ui/web-pin.json`, mode 600), and it is read on every login.
- **Knob:** Settings > Options > Web interface PIN. A full-screen PIN pad: turn picks the digit, push takes it, BACK
  takes it back (or leaves). With a fixed PIN set, the current one is asked for and checked first
  (`POST /api/webadmin/pin {"check"}`), then the new one twice. Saving logs every web session out.
- **SSH (forgotten PIN):** `s660-web pin` (asks twice, no echo) or `s660-web pin clear` (back to single-use).
Until one is set nothing changes: the screen shows a fresh single-use PIN each time.

### 46.4 WireGuard

NetworkManager 1.52 has WireGuard built in and the kernel ships `wireguard.ko`, so no package is added. Profiles are
NetworkManager connections, which already live on `/persist/nm-connections` (bind mount), so they outlive the overlay.
- Web interface **VPN** page: paste a wg-quick `.conf`, name it (saved as `wg-<name>`, also its interface name),
  imported with `nmcli con import type wireguard` from a 600 temp file that is deleted at once, then set
  `autoconnect no`. PreUp/PostUp/PreDown/PostDown/SaveConfig lines are refused (wg-quick scripts, never run).
- At most one is chosen. `s660-netrules.js` brings it up when the unit is online through the phone's Bluetooth
  tethering (default) or through any link (option), takes it down otherwise, and retries a failed start each minute.
- For Home Assistant only, set the peer's AllowedIPs to the home subnet; 0.0.0.0/0 sends everything home.
- Verified on the unit with a dummy profile (TEST-NET endpoint, 10.99.0.0/24): import, autoconnect off, up on "any
  link" over Wi-Fi (`wg-e2etest` interface UP), down again on "tethering only", delete. **Not yet tried against the
  real Home Assistant server over the phone's tethering.**
- **Upload a .conf** (added the same day): the VPN page's file picker reads the file in the browser into the paste
  box, and its file name into Name if that is empty. Nothing is uploaded until Save profile, so it goes through the
  same checks as a paste.

- **Edit a profile** (added the same day): each profile on the VPN page has an Edit box showing it as a wg-quick
  .conf, rebuilt from NetworkManager's keyfile. The private and preshared keys are shown as `(unchanged)` and never
  reach the page; on save they are put back (a preshared key by its peer's PublicKey). Saving imports the new version
  under a temporary `wg-tmpXXXXXX` name first (so NetworkManager has accepted it before anything is removed), then
  deletes the old one and renames the new one to its name. Tested live with a dummy profile (`web-admin.test.js`
  covers the conversion).

### 46.4a Drive summaries: worked out in the background, and clock jumps removed (2026-12-12)

- **Background:** `s660-drives.js` `background()` (started by `s660-api.js`) looks 2 min after the server starts and
  then every 5 min, and queues every finished drive with no summary, newest first. A summary that fails is not retried
  in the background (opening the drive's page still retries). The worker runs under `ionice -c3 nice -n 19`, so it is
  fine during a later drive. On the first live run it summarised 27 waiting drives within seconds.
- **Clock jumps:** the drive of 2026-12-04 11:58 showed **23 h 22 min**. It was really 7.7 min on **12-05 11:13**: the
  Pi has no battery clock, so it booted on the last saved time (12-04 11:58), stayed offline for the first 7 min, and
  timesyncd jumped it a day forward at 11:20:58, mid-drive. The 22 empty hours in the log were the jump, not time
  passing (the journal of that boot has no entries in between). Because the recorder ends a file after 10 s of a quiet
  bus, any gap over 30 s between frames (or any step back over 2 s) inside one log is now treated as the clock moving:
  it is taken out of every figure, the start and end are moved onto the corrected clock, and the Drives list shows
  and sorts by the corrected date. The drive page says when a correction was made. `VERSION` went to 2, so every
  summary is worked out again in the background.
- **The boot's clock log** (same day): a jump is only visible inside a recording if it happens during one. The recorder
  (`s660-drive-log`) now also keeps `clock-<boot tag>.jsonl` in the drives folder: a line at start and one whenever
  the wall clock moves more than 2 s against `CLOCK_MONOTONIC`, `{"mono": s, "off": wall - mono}`. The last line is
  the boot's corrected clock. A summary first removes any jump inside the recording, then finds the stretch of that
  log the recording ended in and moves it by the difference to the last line, so a drive that ended before the Pi got
  online gets its real date too. A summary is worked out again when its boot's clock log grows (`clockBytes`).
  `VERSION` 3. Tested: a +300 s move with timesyncd stopped and its -300 s correction were both logged within the
  1 s tick. Note: timesyncd puts back a manual `date -s` within milliseconds while it runs, so stop it to test.
- Ending a drive when the engine stops was considered and not done: that drive had the engine running on both sides of
  the jump, so it would not have helped.

### 46.4b Speed and distance in miles (2026-12-12)

Settings > Options > **Speed and distance**: `km/h · km` (default) or `mph · miles`, for British cars
(`distanceUnits`, `km` | `mi`). The car still reports km and km/h; only what is shown changes: on the unit, the
Vehicle panel's speed, wheel speeds and odometer; on the web interface, the live vehicle data (speed, wheels, range,
odometer; the dash's economy becomes UK mpg, 1 km/L = 2.8248 mpg) and the Drives list and drive pages (distance, top
speed, odometer, the speed chart). Fuel stays in litres, as UK pumps sell it.

### 46.4c Settings page groups, colour picker, CarPlay day/night (2026-12-12)

- The web interface's Settings page is in groups (`SETTING_GROUPS` in `web-admin.js`): CarPlay, Display and units,
  Pop-ups, Controls, Drive recording. The highlight colour is a list with each paint's swatch, like the unit's own
  picker, instead of a native drop-down (which cannot show colours); it fills a hidden input, so saving is unchanged.
- Wording: "Enable CarPlay" (Enabled / Disabled), the pop-ups' first choice is "Off", then "1 second" … "5 seconds".
- **CarPlay day/night mode** replaces the on/off night mode: `auto` (default), `day`, `night`. Auto follows the
  car's lights, like a factory head unit's illumination wire: night once the parking lights or headlights are on,
  day once they are off, each held 3 s first so a high-beam flash never flips it (`nightMode.ts`, unit-tested). With
  Auto chosen the vehicle data is polled at least every 2 s, CarPlay included. A saved `true` becomes Night and
  `false` becomes Auto (`readSettings` in `s660-api.js`). Not yet seen in the car at dusk.
- The web interface's accent (links, outlines, the "Saved." box, charts) follows the highlight colour. On the dark
  page the paint is lightened, on the light page darkened, only as far as needed to read at 4.5:1 (`accentCss` in
  `web-admin.js`), so Night Hawk Black shows as grey on the dark page and Star White as grey on the light one.

### 46.5 Not yet verified in the car

The handbrake hold is unit-tested (`node --test hardware/path-b/s660-netrules.test.js`) but not yet run with the
ignition on in the garage: CarPlay should stop about 3 s after the handbrake is on (on a marked network), and start
again when it is released.

## 47. 2026-12-12 — Knob filter and Knob sensitivity (Settings > Options)

Complaint: in CarPlay the smallest knob movement moves the selection, worst when pushing. Nothing filtered the knob:
each OPERA `42 0A`/`42 0B` message became one 25 ms arrow-key pulse on the Pico and one CarPlay step.

**Recording** (read-only, `/dev/input/…OPERA_MITM…-event-kbd` with kernel timestamps; 58 events). One detent always sends
exactly **one** message: the panel is not double-counting. Ten deliberate pushes (held 80–216 ms) had no turn during
or just before them. The strays that did show: a second same-way click **88 and 104 ms** after a lone deliberate
click (deliberate spins never came faster than ~230 ms apart), and an other-way click **296 ms** after a click (the
hand settling).

**`knobFilter.ts`**, applied in `App.tsx` before the native UI and CarPlay. Every rule only drops a click; nothing is
delayed:
1. A same-way click within 150 ms of a lone click (one after ≥ 0.5 s still) is dropped.
2. An other-way click within 350 ms of the last kept click is dropped.
3. Turns while the knob is pushed, and for 150 ms after release, are dropped.
Replaying the recording (`knobFilter.test.ts`) drops exactly the three strays above and keeps every other click.

**Knob sensitivity: Low** (Settings > Options, and the web interface's Settings): two kept clicks the same way, within
1.5 s, make one step. This is the only answer to a light brush that really moves one detent, which the electronics
cannot tell from a deliberate click.

Not yet judged in the car.

## 48. 2026-12-12 — Home Assistant: car data and three shortcuts, over MQTT only

### 48.1 Design: the car holds no Home Assistant token

- **MQTT only.** An HA long-lived token cannot be limited to some entities, and back-dated statistics need an
  **admin** one (`recorder/import_statistics` is `@websocket_api.require_admin` in HA's source). With a token on the
  NVMe, a stolen unit would control the house. The car instead has an MQTT login that the Mosquitto ACL limits to
  `s660/#` and its discovery topics. A stolen login can publish car data and the three "shortcut pressed" messages,
  nothing else.
- **Transport:** MQTT over secure WebSockets (`wss://mqtt.ledebur.pt`) through Cloudflare Tunnel to the Mosquitto
  add-on's WebSocket listener (port 1884). A Cloudflare Access **service token** goes in the
  `CF-Access-Client-Id` / `CF-Access-Client-Secret` headers (checked against the real `mqtt` package). It works on any
  uplink, with no WireGuard. Revoking the service token cuts the car off at once.
- **One npm package:** `mqtt` 5.17.0, pinned in `hardware/path-b/package.json`. The Pi runs Node 20 (no built-in
  WebSocket client). It is the first package of the kiosk server files.

- **Cloudflare is optional (added the same day).** The web page offers two routes (`route` in `ha.json`):
  *Through Cloudflare Tunnel* (`wss://` only, service token required) or *Directly*, over the WireGuard tunnel of
  §46 or on the home network (`mqtt://`, `mqtts://`, `ws://` or `wss://`, no Cloudflare headers). A file without
  `route` reads as Cloudflare. The page warns when a direct address is not encrypted. It does **not** hold a plain
  `mqtt://` connection back until the VPN is up: the login can only publish under `s660/#` (the ACL), and someone would
  need a broker at the same private address on the network the car is on to catch it. Revisit if that changes.
- **The web page carries the whole setup** as numbered steps (a "Step-by-step setup" box, open until HA is set up):
  Mosquitto login, ACL, Cloudflare or WireGuard, the integration, this page, the checks, picking each shortcut's
  automation (with a hand-written automation as the advanced route), trying it in the car, and the stolen-unit steps.

### 48.2 Files

- `hardware/path-b/s660-ha.js` (the seventh kiosk server file, optional): connection, discovery (device "S660":
  coolant, outside temperature, fuel, odometer, engine running; three device triggers `button_long_press` /
  `button_1..3`), live state (on change, at most every 10 s), shortcut commands, the unlock gate, and the backfill.
  Settings in `/persist/ui/ha.json` (mode 600).
- `s660-api.js`: `GET /api/ha`, `POST /api/ha/probe|unlock|press` (localhost only, `x-s660-ui` header).
- `web-admin.js`: the **Home Assistant** page. Set up only here, never with the knob.
- Web app: `useHomeAssistant.ts`, the switcher row in `NativeUi.tsx`, `nav.ts` (`sw:ha1..3`, `HaView`).
- `hardware/ha/`: the HA custom integration (imports the backfill; runs the automation picked per shortcut,
  `commands.py`) and the README with the setup checklist, the Mosquitto ACL, the Cloudflare steps, example
  automations, and the stolen-unit runbook.

### 48.3 The shortcuts

- A row of three above the switcher's panels, in smaller text. The switcher opens on CarPlay; turning
  anticlockwise goes up into the row (Shortcut 3 first). Hidden until HA is set up.
- **Hold the knob 3 s** by default: the button fills left to right like Reload CarPlay (the CSS fill now takes
  `--hold`). The time is a drop-down on the web page's Home Assistant page (2026-12-12): Instant, 1, 1.5, 2, 2.5 or 3 s
  (`holdMs` in `ha.json`, `HOLD_CHOICES`). Only those values are saved, and anything else reads as 3 s: `Number(null)`
  is 0, so a missing value must never become Instant. Instant (0) fires on the push itself.
  Letting go early cancels. The result shows on the button for 4 s: Sent ✓, HA didn't confirm, No connection ·
  not sent, and so on.
- **Commands are never queued.** QoS 0 (with QoS 1 the client resends an unacknowledged message after a reconnect,
  so a garage door could open minutes later) and `queueQoSZero: false`. Each carries `ts`; HA ignores a command more
  than 30 s off (`abs`, so a wrong car clock fails safe).
- **What a shortcut runs is chosen in Home Assistant**, never on the car (2026-12-12): S660 head unit > Configure has
  three pickers, each an automation or a script. The integration checks the press, starts it (`automation.trigger`,
  actions only, like Run actions; or `script.turn_on`, in the background) and answers the car. A script's state is
  `off` whenever it is idle, so only an automation is refused for being off. The car's web page sets only the button name, and shows the mapping from
  the retained `s660/shortcuts` (ACL: `topic read s660/shortcuts`). Rejected: typing the automation's name on the
  car's page, because a stolen login could then ask for any automation. A hand-written automation on the device
  trigger still works for a shortcut left empty in Configure.

### 48.4 The unlock gate (server side, `createGate` in `s660-ha.js`)

Unlocked when the **engine is running** (fresh rpm ≥ 300) **and the phone is here**, or with the **fixed PIN**.
- The phone is normally NOT connected to the Pi: checked live, `Connected: no` on Wi-Fi, because `s660-uplink` only
  uses tethering when Wi-Fi is gone. So opening the switcher starts a **probe**, which counts for 2 minutes.
- **The probe asks only for the Bluetooth link, not for internet** (changed 2026-12-12). It was `nmcli con up` on the
  tethering profile. On the first road test, with wireless CarPlay running, every probe failed although the phone
  answered: bluetoothd logged `bnep0 connected`, then NetworkManager `ip-config -> failed (bluetooth-failed)`. The
  iPhone was on the dongle's Wi-Fi, and its hotspot handed out no address. The link coming up already proves the
  phone, because it needs the pairing key. So the probe now calls BlueZ `Network1.Connect("nap")` (`sudo busctl`),
  then `Disconnect` at once. The address comes from the tethering profile (`nmcli -g bluetooth.bdaddr`). An
  already-up tethering link still counts and is left alone. Answers are logged on change (`s660-ha: phone found` /
  `not found`). Not yet known: whether the iPhone answers with Personal Hotspot off.
- Wireless CarPlay does **not** count as the phone: Carlinkit dongles take new pairings, so a CarPlay session does not
  prove it is the owner's phone.
- Both signals together stop a relay-attack thief (running engine, no phone).
- **PIN:** HA setup on the web page requires a fixed PIN first; the web interface uses the same one. `s660-web pin
  clear` is refused while HA is on. The PIN guard is on `/persist/ui/ha-pin-guard.json` (a fuse pull does not reset
  it): 5 wrong lock it for a minute; 3 lockouts block the PIN until the next engine + phone unlock. A PIN unlock ends
  at ignition off (the CAN bus goes quiet) or after 30 minutes.
- The guards only stop someone sitting in the car. Against a stolen NVMe only the small rights of the MQTT login and
  revoking the service token help.

### 48.5 Backfill: a complete record despite dead zones

MQTT cannot back-date (HA stamps a value when it arrives). So:
- `s660-drives.js` summary **v4** adds `hourly` (UTC hours, clock-corrected): min/max/mean/n for coolant and outside
  temperature, the last fuel and odometer value. `summaries()` reads every saved summary; `createDrives({ keep })`
  stops prune from deleting one whose hours HA has not got.
- `s660-ha.js` merges the hours of all summaries (two drives in one hour: weighted mean, the later last value),
  fingerprints each hour, and sends the unsent ones oldest first to `s660/backfill` (QoS 1, a week of hours per
  message). Only HA's `{"ok":true}` on `s660/backfill/ack` marks them sent (`/persist/ui/ha-sent.json`); the answer
  sends the next batch at once. A summary worked out again changes its fingerprint and is sent again.
- The HA integration imports them as **external statistics** `s660:coolant_temp`, `s660:outside_temp`,
  `s660:fuel_level`, `s660:odometer` (hourly is HA's long-term resolution; the 1 s trace stays on the Drives page).
  It accepts only `s660:*` ids.
- Battery voltage is not in it: it is not in the broadcast decode. Add it when its source is decoded.

### 48.6 Deploy

Overlay off first (`mount | grep " / "`). Copy `s660-ha.js`, `package.json` and `package-lock.json` with the other
kiosk files into `~/carplay-kiosk/`, run `npm ci --omit=dev` there, rebuild the web app, restart `carplay.service`.
`provision.sh` does the same. Without `node_modules/mqtt` the kiosk runs on, with no HA row.

### 48.7 Not yet verified

Everything above is unit-tested (`node --test hardware/path-b/s660-ha.test.js`, `s660-drives.test.js`, the web
app's `nav.test.ts`, `hardware/ha/tests`) and the web page was exercised locally. Not yet tried: the real broker
through Cloudflare, the probe against the real iPhone, the row on the glass, and an HA import on a live system.
