# Corne Keymap Studio

A local client that detects this keyboard over Bluetooth on Linux and macOS,
shows each half's battery, and edits its live keymap over Bluetooth (Linux) or USB. Keymap changes
take effect on the next keypress; nothing is written to flash until you press
**Save to keyboard**.

No `npm install`, no bundler, no `node_modules`, and nothing is fetched at runtime —
consistent with the vendoring policy in [VENDOR.md](../../VENDOR.md).

## Requirements

- Left half flashed with the **studio** firmware (`eyelash_corne_studio_left` in
  [`build.yaml`](../../build.yaml): `CONFIG_ZMK_STUDIO=y`, snippet `studio-rpc-usb-uart`).
- For USB editing: a Chromium-based browser (Chrome or Edge). WebSerial is not available in Firefox or Safari.
- For Bluetooth editing on Linux: BlueZ and Python GObject/Gio (`python-gobject`
  on Arch/Omarchy, `python3-gi` on Debian/Ubuntu), plus
  `CONFIG_ZMK_STUDIO_TRANSPORT_BLE=y` on the central. The current studio firmware
  already enables this by default; the setting is now explicit in the left config.
- Python 3 to serve the directory over `http://localhost` — WebSerial requires a
  secure context, and `file://` does not qualify.

## Running it

From the repository root:

```bash
# start the app and open your default browser (http://localhost:8181/)
run

# or pick a different port
run 9000

```

Leave that terminal running — it is the server. `Ctrl-C` stops it. To serve the
page without opening a browser, run `python3 tools/keymap-studio/serve.py`.

`run` is available in this checkout through the project `.mise.toml` and mise's
shell integration. On a new machine, review the config and run
`mise trust .mise.toml` once. Without mise, use `./bin/run` from the repository
root instead. Arguments such as a port number or `--help` are passed through.

Equivalent invocations, if you prefer:

```bash
python3 tools/keymap-studio/serve.py 8181     # same thing, no wrapper
cd tools/keymap-studio && ./serve.sh          # from inside the directory
```

Run the tests (no hardware or server needed):

```bash
node tools/keymap-studio/test.js
node tools/keymap-studio/test_client.mjs
```

```bash
python3 -m unittest discover -s tools/keymap-studio -p 'test*.py'
```

If the port is already taken, free it or use another:

```bash
lsof -ti tcp:8181 | xargs kill        # stop a server left running
```

### Linux

The keyboard shows up as `/dev/ttyACM0` (or `ttyACM1`), owned by the `uucp` group
on Arch-based distros (`dialout` on Debian/Ubuntu). The browser can't open it until
your user is in that group:

```bash
sudo usermod -aG uucp "$USER"      # Debian/Ubuntu: dialout instead of uucp
# then log out and back in (or reboot) so the new group applies
```

For the flash steps, the bootloader drive (`NICENANO`) has to be mounted. An
automounter such as udiskie or a desktop file manager mounts it under
`/run/media/$USER/` or `/media/$USER/`, which the server checks. Without one,
mount it yourself: `udisksctl mount -b /dev/sdX` (`lsblk` shows which device).

> `file:///…/index.html` will **not** work: WebSerial needs a secure context, and
> a `file://` page is not one. It has to be served over `http://localhost`.

## Use

Open the page to see the Bluetooth connection and both batteries automatically.
On Linux, click **Edit over Bluetooth** in the keyboard card to load the live layers and edit
keys without a cable. Changes, Save, Undo unsaved, Refresh keymap, and the typing test work
through the same Studio protocol as USB. Bluetooth editing uses the local
server's native BlueZ connection; it requires no browser Bluetooth chooser.
Only one tab may hold the Bluetooth editor at once. Disconnecting the editor
leaves the keyboard's typing connection intact.

For USB editing, plug the **left** half in, click **Use USB instead**, and pick the
keyboard's serial port from the browser prompt (on macOS it appears as a
`usbmodem` device; there are usually two — the studio RPC port is the one that
answers, so if the first choice times out, try the other).

If USB power is attached while editing over Bluetooth, select Bluetooth output
on the keyboard (`&out OUT_BLE`). ZMK serves Studio on the selected output.
If Studio does not respond, the app closes its editor session and explains this
instead of leaving a half-open connection. Native Bluetooth editing currently
supports Linux; macOS retains Bluetooth battery monitoring and USB editing.

Then:

- Pick a layer from the tabs above the board, click a key, choose a behavior and
  its parameters in the panel on the right, then **Apply to keyboard**.
- The top bar shows **Unsaved changes** while the device holds edits in RAM.
- **Save to keyboard** persists them to flash; **Undo unsaved** restores the last saved keymap.
- Layers can be added, renamed, reordered and removed from the **Layers** menu.
- Without a keyboard the board shows the static base layout from the repo, which
  is all the Combos and Firmware tabs need.
- Results appear as a short toast; the full activity log opens from the status
  bar at the bottom.

The top navigation separates **Keymap** (live key editing), **Combos** (chorded
actions), **Firmware** (commit, build, install), and **Guide & reference**
(workflow explanations, battery help, and binding syntax). Each workspace shows
only its relevant tools. Advanced shortcut modifiers and firmware resets are
available in expandable sections. The keyboard can be navigated with arrow keys
and activated with Enter or Space; the main navigation also supports arrow keys.
A dot on the Firmware tab means something there
needs attention: uncommitted keymap changes, a build running, firmware ready to
flash, or a failed build.

## Combos

Combos are **not** part of the ZMK Studio protocol — the device cannot report or
accept them over RPC. They are devicetree, living in `config/eyelash_corne.keymap`,
so the Combos panel reads and writes that file through the server's `/api/keymap`
endpoint. **A combo change only takes effect after a rebuild and flash**, unlike
every other edit in this tool, which is live.

- Combos on the current layer mark their keys with a green dot; selecting one
  highlights its keys on the board.
- **Edit** or **New combo**, then click keys on the board to choose the positions
  (numbered in press order) and fill in the binding, e.g. `&kp ESCAPE`. You do
  **not** need USB for this: **New combo** shows a static Eyelash Corne layout from
  the repo, and you can type positions manually (e.g. `23 24`) if you prefer.
- The **Guide & reference** workspace lists every standard ZMK binding with its parameters and
  an example, filters as you type, tags which ones the connected firmware reports and which your keymap
  already uses, and adds the custom behaviors your keymap declares (`&rsr_vol`,
  `&rsr_trans`). **Use** drops one into the binding field.
- Leaving every layer unticked means the combo is active on all layers, which is
  how ZMK reads a missing `layers` property.
- Properties the parser does not recognise are carried through untouched, and an
  unchanged round-trip rewrites the file byte-for-byte.

This build sets `CONFIG_ZMK_STUDIO_LOCKING=n`, so no unlock gesture is needed. If
you re-enable locking, the device answers with `UNLOCK_REQUIRED` until unlocked.

Edits made here live in the keyboard's settings partition and **override**
`config/eyelash_corne.keymap` until the settings are reset. Treat the `.keymap`
file as the source of truth: once you settle on a layout, mirror the change back
into it and rebuild, or a later `settings_reset` flash will silently undo your work.

## Battery

The keyboard card shows **Connected via Bluetooth** and separate **Left half**
and **Right half** battery gauges whenever Eyelash Corne is connected to this
laptop. The page checks status every five seconds. Clicking the batteries checks
the latest report immediately. Bluetooth detection does not require USB or a
browser device chooser. Connecting the editor loads the live keymap separately.

`serve.py` selects a native helper, and the page polls `/api/battery`:

- **Linux:** `battery_linux.py` reads BlueZ through `busctl` (included with systemd,
  including on Omarchy). It uses the existing Bluetooth connection, reads both
  Battery services, and identifies the right half by ZMK's `Peripheral 0`
  descriptor. It requires no Python packages, pairing changes, or root access in
  a normal desktop session. Renaming the device's Bluetooth alias is supported.
- **macOS:** `battery_mac.py` uses CoreBluetooth because Chrome's Bluetooth chooser
  skips keyboards already held by the system as HID devices. `serve.sh` installs
  `pyobjc-framework-CoreBluetooth` into `tools/keymap-studio/.venv` on first run.
  Allow Bluetooth for your terminal app in System Settings › Privacy & Security
  › Bluetooth if prompted, then restart `serve.sh`.
- No firmware change is needed: the left half re-publishes the right half's level
  (`CONFIG_ZMK_SPLIT_BLE_CENTRAL_BATTERY_LEVEL_PROXY`). The right half shows `—`
  until the left half has fetched its first reading.
- Dimmed gauges mean the keyboard dropped off (asleep, or on another BT profile);
  they show the last levels seen, with a last-read time when available.
- A connected keyboard remains visible even if battery reads are unavailable.
  Missing readings show `—`; Bluetooth errors and unsupported platforms stay
  visible with an explanation instead of hiding the keyboard.

### Charging and USB power

Each half has a power label below its percentage: **USB powered**, **On battery**,
or **Power status unavailable**. The label reports the hardware's VBUS detector.
The nice!nano v2 charger status signal only drives its charge LED, so software
cannot distinguish active charging from a full battery. See the controller's
[official schematic](https://nicekeyboards.com/docs/nice-nano/pinout-schematic/).
The app therefore labels USB power explicitly and preserves an unknown charging
state instead of deriving one from the battery percentage.

This telemetry needs a one-time build and flash of **both** halves with
`CONFIG_CORNE_POWER_TELEMETRY=y` (enabled in both shield configs). Keep saved
settings; a settings reset is not required. The local module in
`src/power_telemetry.c` relays the right half's power state to the left and
exposes a read-only encrypted GATT characteristic. Until the firmware is flashed,
percentages and Bluetooth editing still work, and power labels remain unavailable.
The right state expires after 65 seconds without a report. Offline readings are
marked as last seen. macOS reads the same telemetry when present.

## Typing test

**Test keys** (above the board, while connected) listens to the browser's keyboard events —
which is exactly what the keyboard is sending as a HID device — and lights up the
matching keys on the board, with a readout of the last ten presses and the
positions they landed on. Keystrokes are swallowed while it runs, so nothing types
into the page.

A key shown as *not on this layer* means the HID usage that arrived is not bound
anywhere on the layer you are viewing: it came from another layer, a combo, or a
key whose binding differs from what the board shows. Layer keys (`&mo`) and other
behaviors that send no HID usage never appear — the browser only sees what the
keyboard actually types.

## Applying combos

Because combos are compiled in, the **Firmware** tab runs the whole
pipeline from the page:

1. **Commit & push** — stages *only* `config/eyelash_corne.keymap`, commits it with
   your message, and pushes the current branch. Other modified files are never
   swept in. Pushing `main` is blocked by a repository ruleset, so work on a branch.
   If the keymap is clean but local commits were never pushed, the same button
   becomes **Push**, since GitHub can only build what it has.
2. **CI build** — polls GitHub Actions every 10s for the build of that exact commit
   and reports success, failure or a link to the run. After a failure,
   **Check again** re-reads the same commit (e.g. once you re-run the job).
### Remove all combos but keep keybinds

Combos exist only in the compiled firmware (`combos { … }` in the keymap file), not
in the Studio settings partition. To wipe combos and leave layer bindings alone:

1. In the Combos panel, delete every combo (or remove the whole `combos` node in the
   file) and save.
2. **Commit & push**, wait for CI.
3. On the Firmware steps, click **Keep settings & continue** (do **not** flash
   `settings_reset`).
4. **Flash left** and **Flash right** from that build.

Your USB/Studio keybind overrides stay in flash; only combo behavior changes.

3. **Settings reset (both halves, optional)** — from the same CI zip, flash
   `settings_reset-nice_nano_v2-zmk.uf2` to the **left**, then the **right**
   (USB + double-tap reset each time). This erases Studio-saved layer bindings,
   RGB/backlight prefs, Bluetooth bonds, and other flash settings so the keyboard
   matches the compiled keymap and your new combos — not an older live edit.
   Bluetooth stays off until you flash normal firmware again; re-pair hosts afterward.
4. **Flash left** — double-tap reset on the **left** half; copies
   `eyelash_corne_studio_left.uf2` from the CI artifact.
5. **Flash right** — plug in the **right** half, double-tap reset, **Flash right**
   (`eyelash_corne_right … .uf2`). **Required for combo changes** on keys like N, M,
   ,, . — the old left-only flash left stale combos on the right half.

**Reset saved keymap over USB** (optional, while connected) calls the Studio RPC that
drops only keymap overrides in flash. It is **not** a substitute for flashing
`settings_reset` on both halves when you want a clean slate.

Needs `git` and an authenticated `gh` CLI.

## Flashing a firmware change already pushed to GitHub

The **Firmware** tab can also use the CI build of the current
commit without making another keymap commit. This is the path for firmware code
changes such as per-half USB power reporting. Commit and push those source
changes first: the website's **Commit & push** button only stages
`config/eyelash_corne.keymap`, so it does not publish changes to firmware code.
**Use existing build** cannot include uncommitted local changes.

For this power update, the firmware files can be published from the repository
root with these commands (use a development branch rather than protected `main`):

```bash
git add CMakeLists.txt Kconfig src/power_telemetry.c zephyr/module.yml \
  boards/shields/eyelash_corne/eyelash_corne_left.conf \
  boards/shields/eyelash_corne/eyelash_corne_right.conf
git commit -m "Report USB power for both keyboard halves"
git push
```

These commands publish the firmware update; the local app changes can remain in
your checkout. If the firmware changes were already committed, just push that
commit instead.

1. Start the local app with `run` and open
   `http://localhost:8181/` in a browser.
2. Open **Firmware** and click **Use existing build**. The app selects the GitHub Actions run
   for that exact pushed commit and waits for a successful build.
3. Connect the **left** half over USB and double-tap its reset button. When the
   `NICENANO` bootloader drive appears, click **Flash left** and confirm that the
   connected half is the left one. The app downloads and copies only
   `eyelash_corne_studio_left.uf2`.
4. For the per-half USB power update, connect the **right** half by USB,
   double-tap reset, mount its `NICENANO` drive, then choose **Flash right**.
   Both halves need this update, even if the page calls the right update optional.
   Keep saved settings; do not flash `settings_reset`.
5. Reconnect over Bluetooth and refresh the page to see each half's power label.

Locally built files in `build/power-telemetry/` are separate from GitHub builds;
the website cannot install them directly. To use those files now, copy
`eyelash_corne_studio_left.uf2` to the left half's `NICENANO` drive and
`eyelash_corne_right.uf2` to the right half's drive, entering the bootloader on
each half as described above.

The app needs one-time GitHub CLI authentication (`gh auth login -h github.com`)
to read Actions artifacts. It will show an authentication error if that login is
missing or expired. It cannot press the keyboard's physical reset button or tell
left and right bootloader drives apart, so confirm the connected half before
flashing. macOS's own Bluetooth menu shows only the left half's level; the
studio's keyboard card shows both (see [Battery](#battery)).

## Layout

| File | Role |
|------|------|
| `proto.js` | Minimal protobuf wire codec (varint, length-delimited, zigzag) |
| `framing.js` | SOF/ESC/EOF framing, mirroring `vendor/zmk/app/src/studio/msg_framing.c` |
| `messages.js` | Encoders and decoders for the `zmk.core` / `zmk.behaviors` / `zmk.keymap` subsystems |
| `client.js` | USB/Bluetooth Studio client, request queue, response correlation, notifications |
| `bluetooth.js` | Browser-side Bluetooth editor session and ordered indication stream |
| `bluetooth_bridge.py` | Single-owner native editor session, write acknowledgements, expiry |
| `studio_linux.py` | Persistent Gio/BlueZ connection for Studio GATT writes and indications |
| `keycodes.js` | HID usage tables and the `(mods << 24) \| (page << 16) \| id` keycode packing |
| `battery.js` | Polls `/api/battery` for connection status and both battery gauges |
| `battery_linux.py` | Linux BlueZ helper that detects the connected keyboard and reads both batteries |
| `battery_mac.py` | macOS CoreBluetooth helper that reads both halves' Battery services |
| `app.js` | UI: layer list, physical-layout key grid, binding inspector |
| `combos.js` | Parses and rewrites the `combos` node of the .keymap devicetree |
| `bindings.js` | Binding reference data, plus scanners for behaviors the keymap defines and uses |
| `serve.py` | Local static server, no-store headers, the `/api/keymap` endpoint, and the commit/build/flash pipeline |
| `test.js` | Offline protocol and combo tests — no hardware required |

The message definitions this implements are vendored at
[`vendor/zmk-studio-messages/proto/zmk/`](../../vendor/zmk-studio-messages/proto/zmk).
If those protos change, update `messages.js` to match.

## Tests

`node tools/keymap-studio/test.js` builds device-shaped frames, runs them through
the real decoders, re-parses the tool's own requests the way the firmware would,
and round-trips the combo parser against the keymap.

## Not implemented

- The `zmk.custom` subsystem (field 100) used by the vendored `settings-rpc`,
  `ble-management` and `battery-history` modules. `client.js` surfaces those
  responses as raw bytes.
- Native Bluetooth keymap editing on macOS (Linux is supported).
- Live combo editing. The protocol has no combo messages, so the Combos panel
  edits the source file and needs a rebuild; it cannot push a combo to a running
  keyboard.
- `combos.js` handles the flat `name { prop = <…>; }` shape combos actually use,
  not devicetree in general — no macros, includes or nested nodes inside a combo.
