import { StudioClient } from "./client.js";
import { BatteryMonitor } from "./battery.js";
import { parseCombos, writeCombos, comboAppliesToLayer } from "./combos.js";
import { parseKeymapLayerNames, parseKeyPositions } from "./keymap-layers.js";
import { positionLabel } from "./labels.js";
import { staticEyelashLayout } from "./physical-layout.js";
import { BINDING_GROUPS, scanLocalBehaviors, scanUsedBindings } from "./bindings.js";
import { core, behaviors as behaviorReq, keymap as keymapReq } from "./messages.js";
import {
  MODIFIERS, MODIFIER_KEYS, PAGE_KEYBOARD,
  behaviorAbbreviation, constantAbbreviation, decodeKeycode, encodeKeycode, keyGlyph, keycodeName,
  shiftedTwin, usageForEventCode, usageGroups,
} from "./keycodes.js";

const $ = (id) => document.getElementById(id);
const client = new StudioClient();
const scrollBehavior = () => matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";

const state = {
  keymap: null,
  layouts: null,
  behaviors: new Map(),
  layerIndex: 0,
  keyPosition: null,
  dirty: false,
  // Combos are not part of the RPC protocol; they come from the .keymap file.
  keymapText: null,
  keymapPath: "",
  keymapLayerNames: [],
  combos: [],
  comboSelected: null,
  comboDraft: null,
  comboError: "",
  usedBindings: new Set(),
  localBehaviors: [],
  typing: false,
  connecting: false,
  connectingTransport: null,
  connectionError: "",
  locked: false,
  pressed: new Set(),
  recentKeys: [],
  deviceName: "",
  panel: "keymap",
  bluetooth: { state: "starting", name: "", levels: new Map(), reason: "", updatedAt: null },
};

// --- logging --------------------------------------------------------------

// Everything lands in the activity log behind the status bar. Outcomes the
// user is waiting on ("ok", "error") also surface as a toast, so nothing
// important hides in a panel that happens to be closed.
function log(msg, kind = "") {
  const text = String(msg);
  const line = document.createElement("div");
  line.textContent = `${new Date().toLocaleTimeString()}  ${text}`;
  if (kind) line.className = kind;
  $("log").prepend(line);
  while ($("log").childElementCount > 80) $("log").lastElementChild.remove();

  $("status-text").textContent = text;
  $("log-toggle").className = `status-line${kind ? ` ${kind}` : ""}`;
  if (kind) toast(text, kind);
}

function toast(text, kind) {
  const host = $("toasts");
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  const message = document.createElement("span");
  message.textContent = text.charAt(0).toUpperCase() + text.slice(1);
  el.append(message);
  if (kind === "error") el.setAttribute("role", "alert");
  const dismiss = () => {
    el.classList.add("leaving");
    setTimeout(() => el.remove(), 220);
  };
  el.addEventListener("click", dismiss);
  const close = document.createElement("button");
  close.className = "ghost toast-close";
  close.type = "button";
  close.textContent = "×";
  close.setAttribute("aria-label", "Dismiss notification");
  el.append(close);
  setTimeout(dismiss, kind === "error" ? 9000 : 4000);
  host.append(el);
  while (host.childElementCount > 3) host.firstElementChild.remove();
}

$("log-toggle").addEventListener("click", () => {
  const open = $("log").hidden;
  $("log").hidden = !open;
  $("log-toggle").setAttribute("aria-expanded", String(open));
});

// --- dialogs --------------------------------------------------------------
//
// In-page replacements for confirm() and prompt(): same blocking question,
// but styled, labelled with the action, and not suppressible by the browser.

// Resolves the question that is currently open. Answers are delivered straight
// from the controls rather than from the dialog's `close` event, which the
// browser may dispatch late enough for two questions to share one answer.
let settleDialog = null;

function openDialog({ title, body = "", confirmLabel = "OK", danger = false, input = null }) {
  const dialog = $("dialog");
  const dismissed = input === null ? false : null;
  // A second question while one is open would orphan the first promise.
  if (settleDialog) return Promise.resolve(dismissed);

  $("dialog-title").textContent = title;
  $("dialog-body").textContent = body;
  $("dialog-body").hidden = !body;
  const field = $("dialog-input");
  field.hidden = input === null;
  field.value = input?.value ?? "";
  field.placeholder = input?.placeholder ?? "";
  if (input?.maxLength) field.maxLength = input.maxLength;
  else field.removeAttribute("maxlength");
  const ok = $("dialog-ok");
  ok.textContent = confirmLabel;
  ok.className = `primary${danger ? " danger" : ""}`;

  return new Promise((resolve) => {
    settleDialog = (accepted) => {
      settleDialog = null;
      if (dialog.open) dialog.close();
      resolve(accepted ? (input === null ? true : field.value) : dismissed);
    };
    dialog.showModal();
    if (input !== null) field.select();
    else ok.focus();
  });
}

$("dialog-cancel").addEventListener("click", () => settleDialog?.(false));
// Enter in the text field and the confirm button both submit the form.
$("dialog").querySelector("form").addEventListener("submit", (event) => {
  event.preventDefault();
  settleDialog?.(true);
});
// Escape is a "no".
$("dialog").addEventListener("cancel", () => settleDialog?.(false));

const confirmDialog = (title, body, options = {}) => openDialog({ title, body, ...options });
const promptDialog = (title, options = {}) =>
  openDialog({ title, input: { value: options.value ?? "", ...options }, confirmLabel: options.confirmLabel ?? "Save" });

// --- protocol helpers -----------------------------------------------------

const send = (subsystem, body) => client.request(subsystem, body);

async function loadBehaviors() {
  const list = await send("behaviors", behaviorReq.listAll());
  state.behaviors.clear();
  for (const id of list.ids) {
    const res = await send("behaviors", behaviorReq.getDetails(id));
    state.behaviors.set(id, res.details);
  }
}

async function loadKeymap() {
  const res = await send("keymap", keymapReq.getKeymap());
  state.keymap = res.keymap;
  if (state.layerIndex >= state.keymap.layers.length) state.layerIndex = 0;
}

async function loadLayouts() {
  const res = await send("keymap", keymapReq.getPhysicalLayouts());
  state.layouts = res.layouts;
  // Some firmware reports an active index it never sent a layout for; left as
  // is, that renders an empty board on a perfectly healthy keyboard.
  const count = state.layouts?.layouts?.length ?? 0;
  const active = state.layouts?.activeLayoutIndex ?? 0;
  if (count && (active < 0 || active >= count)) {
    log(`device reports active layout ${active} of ${count} — falling back to the first`);
    state.layouts.activeLayoutIndex = 0;
  }
}

async function refreshDirty() {
  const res = await send("keymap", keymapReq.checkUnsavedChanges());
  setDirty(res.unsaved);
}

function setDirty(dirty) {
  state.dirty = dirty;
  const show = client.connected && dirty;
  $("dirty-group").hidden = !show;
  $("save").disabled = !show;
  $("discard").disabled = !show;
  $("save-status").hidden = show;
  $("save-status").textContent = client.connected ? "All changes saved" : "Preview only";
  $("save-status").dataset.saved = String(client.connected);
}

async function loadAll() {
  await loadLayouts();
  await loadBehaviors();
  await loadKeymap();
  await refreshDirty();
  renderAll();
}

// --- behavior/parameter metadata ------------------------------------------

// Flattens every metadata set into the distinct descriptions allowed per slot.
function paramSlots(behavior) {
  const p1 = [];
  const p2 = [];
  for (const set of behavior?.metadata ?? []) {
    p1.push(...set.param1);
    p2.push(...set.param2);
  }
  return [p1, p2];
}

const slotHas = (descs, type) => descs.some((d) => d.type === type);

// The picker's shifted-symbol entries (TILDE, EXCL, ...) are LSFT(<key>).
const SHIFTED_ENTRY_MODS = 0x02;
const FRIENDLY_KEYS = {
  RET: "Enter", ESC: "Escape", BSPC: "Backspace", TAB: "Tab", SPACE: "Space", CAPS: "Caps Lock",
  INS: "Insert", DEL: "Delete", PG_UP: "Page up", PG_DN: "Page down", PSCRN: "Screenshot",
  SLCK: "Scroll Lock", PAUSE_BREAK: "Pause / Break", LCTRL: "Left Ctrl", RCTRL: "Right Ctrl",
  LSHFT: "Left Shift", RSHFT: "Right Shift", LALT: "Left Alt", RALT: "Right Alt",
  LGUI: "Left Super / Command", RGUI: "Right Super / Command", NONE: "No key",
  C_VOL_UP: "Volume up", C_VOL_DN: "Volume down", C_MUTE: "Mute audio", C_PP: "Play / pause",
  C_PLAY: "Play", C_PAUSE: "Pause", C_STOP: "Stop playback", C_NEXT: "Next track", C_PREV: "Previous track",
  C_FF: "Fast forward", C_RW: "Rewind", C_RECORD: "Record", C_EJECT: "Eject",
  C_BRI_UP: "Brightness up", C_BRI_DN: "Brightness down", C_AL_MAIL: "Open email",
  C_AL_CALC: "Open calculator", C_AL_MY_COMPUTER: "Open file browser", C_AL_CCC: "Open system controls",
  C_AC_SEARCH: "Search", C_AC_HOME: "Browser home", C_AC_BACK: "Browser back", C_AC_FORWARD: "Browser forward",
  C_AC_STOP: "Stop loading", C_AC_REFRESH: "Refresh page", C_AC_BOOKMARKS: "Bookmarks",
  K_VOL_UP: "Volume up (keyboard)", K_VOL_DN: "Volume down (keyboard)", K_MUTE: "Mute (keyboard)",
  K_COPY: "Copy", K_CUT: "Cut", K_PASTE: "Paste", K_UNDO: "Undo", K_FIND: "Find", K_APP: "Context menu",
};

// A keycap-sized label: what the key does, with the behavior only spelled out
// when it is not a plain key press. `title` carries the unabbreviated truth.
function bindingLabel(binding) {
  const behavior = state.behaviors.get(binding.behaviorId);
  if (!behavior) {
    return binding.behaviorId === 0
      ? { main: "\u2014", sub: "", dim: true, title: "empty" }
      : { main: "?", sub: "", dim: true, title: `unknown behavior #${binding.behaviorId}` };
  }

  const name = behavior.displayName;
  const lower = name.trim().toLowerCase();
  if (lower === "transparent") return { main: "\u25bd", sub: "", dim: true, title: "Transparent" };
  if (lower === "none") return { main: "\u2715", sub: "", dim: true, title: "None" };

  const [p1] = paramSlots(behavior);

  if (slotHas(p1, "hidUsage")) {
    const isKeyPress = lower === "key press";
    return {
      top: isKeyPress ? shiftedTwin(binding.param1) : null,
      main: keyGlyph(binding.param1),
      sub: isKeyPress ? "" : behaviorAbbreviation(name),
      dim: false,
      title: `${name} \u00b7 ${FRIENDLY_KEYS[keycodeName(binding.param1)] ?? keycodeName(binding.param1)}`,
    };
  }

  if (slotHas(p1, "layerId")) {
    const layer = state.keymap?.layers[binding.param1];
    return {
      main: layer?.name || `L${binding.param1}`,
      sub: behaviorAbbreviation(name),
      dim: false,
      title: `${name} \u00b7 layer ${binding.param1}`,
    };
  }

  // A named constant — &bt BT_CLR_ALL, &out OUT_USB — reads as its name, not
  // as the raw number the firmware happens to give it.
  const constant = p1.find((d) => d.type === "constant" && d.value === binding.param1);
  if (constant?.name) {
    // Only the set this constant belongs to says whether a second parameter
    // (a profile index) means anything for it.
    const set = (behavior.metadata ?? []).find((m) =>
      m.param1.some((d) => d.type === "constant" && d.value === binding.param1),
    );
    const takesIndex = (set?.param2 ?? []).some((d) => d.type === "range");
    const short = constantAbbreviation(constant.name);
    return {
      main: takesIndex ? `${short} ${binding.param2}` : short,
      sub: behaviorAbbreviation(name),
      dim: false,
      title: `${name} \u00b7 ${constant.name}${takesIndex ? ` ${binding.param2}` : ""}`,
    };
  }

  if (p1.length === 0) {
    return { main: behaviorAbbreviation(name), sub: "", dim: false, title: name };
  }

  return { main: String(binding.param1), sub: behaviorAbbreviation(name), dim: false, title: name };
}

// --- rendering ------------------------------------------------------------

function renderAll() {
  renderLayers();
  renderLayoutSelect();
  renderKeyboard();
  renderInspector();
  renderCombos();
  renderComboEditor();
  renderBindingSheet();
  renderWorkspace();
}

function renderLayers() {
  const host = $("layers");
  host.textContent = "";
  const layers = state.keymap?.layers ?? [];
  const connected = client.connected;
  const editable = connected && layers.length > 0;
  host.setAttribute("role", layers.length ? "tablist" : "group");
  $("keyboard").setAttribute("role", layers.length ? "tabpanel" : "group");
  if (layers.length) {
    $("keyboard").setAttribute("aria-labelledby", `layer-tab-${state.layerIndex}`);
    $("keyboard").removeAttribute("aria-label");
  } else {
    $("keyboard").removeAttribute("aria-labelledby");
    $("keyboard").setAttribute("aria-label", "Base layer preview");
  }

  $("layer-menu").hidden = !editable;
  if (!editable) $("layer-menu").open = false;
  $("add-layer").disabled = !editable || (state.keymap?.availableLayers ?? 0) === 0;
  $("rename-layer").disabled = !editable;
  $("remove-layer").disabled = !editable || layers.length <= 1;
  $("move-up").disabled = !editable || state.layerIndex === 0;
  $("move-down").disabled = !editable || state.layerIndex >= layers.length - 1;

  if (!layers.length) {
    const hint = document.createElement("span");
    hint.className = "stage-hint";
    hint.textContent = connected
      ? "No layers loaded."
      : "Base layer preview";
    host.append(hint);
    return;
  }

  layers.forEach((layer, index) => {
    const tab = document.createElement("button");
    tab.type = "button";
    tab.id = `layer-tab-${index}`;
    tab.className = `layer-tab${index === state.layerIndex ? " active" : ""}`;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-selected", String(index === state.layerIndex));
    tab.setAttribute("aria-controls", "keyboard");
    tab.tabIndex = index === state.layerIndex ? 0 : -1;
    tab.append(
      Object.assign(document.createElement("span"), { className: "idx", textContent: String(index) }),
      Object.assign(document.createElement("span"), { textContent: layer.name || `Layer ${index}` }),
    );
    tab.addEventListener("click", () => {
      if (index === state.layerIndex) return;
      state.layerIndex = index;
      state.keyPosition = null;
      // Held keys were matched against the old layer's bindings.
      state.pressed.clear();
      renderAll();
      $(`layer-tab-${index}`)?.focus();
    });
    tab.addEventListener("keydown", event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? layers.length - 1
        : (index + (event.key === "ArrowRight" ? 1 : -1) + layers.length) % layers.length;
      $(`layer-tab-${next}`)?.click();
    });
    host.append(tab);
  });
}

function renderLayoutSelect() {
  const select = $("layout");
  select.textContent = "";
  const layouts = state.layouts?.layouts ?? [];
  layouts.forEach((layout, index) => {
    const option = document.createElement("option");
    option.value = String(index);
    option.textContent = `${layout.name} (${layout.keys.length})`;
    option.selected = layout === activeLayout();
    select.append(option);
  });
  // One layout is the normal case; a picker with a single entry is just noise.
  const choosable = client.connected && layouts.length >= 2;
  select.disabled = !choosable;
  select.hidden = !choosable;
}

const UNIT = 0.58; // px per 1/100 key unit, i.e. 58px per 1u key
const MAX_SCALE = 1.5;

// Corner positions of one key after its own rotation, so rotated thumb keys
// are inside the measured board instead of hanging off the plate.
function keyCorners(key) {
  const corners = [
    [key.x, key.y],
    [key.x + key.width, key.y],
    [key.x + key.width, key.y + key.height],
    [key.x, key.y + key.height],
  ];
  if (!key.r) return corners;

  const angle = (key.r / 100) * (Math.PI / 180);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return corners.map(([x, y]) => {
    const dx = x - key.rx;
    const dy = y - key.ry;
    return [key.rx + dx * cos - dy * sin, key.ry + dx * sin + dy * cos];
  });
}

function boardBounds(keys) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const key of keys) {
    for (const [x, y] of keyCorners(key)) {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  return { minX, minY, width: maxX - minX, height: maxY - minY };
}

// Wide windows are an app shell (see style.css): the board fills whatever
// height the stage leaves it. Narrow windows scroll as one column instead.
const SHELL_QUERY = "(min-width: 900px)";

// Fit the board when possible. Keep keys large enough to use on small screens;
// the board scrolls rather than shrinking its targets below a usable size.
function fitBoard() {
  const fit = document.querySelector(".board-fit");
  const box = document.querySelector(".case");
  const canvas = document.querySelector(".board-canvas");
  const column = document.querySelector(".stage");
  if (!fit || !box || !box.offsetWidth || !column.clientWidth) return;

  box.style.transform = "none";
  const shell = matchMedia(SHELL_QUERY).matches;
  const style = getComputedStyle(column);
  const available = column.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  // In the shell the board gets exactly the stage's free height; in the
  // scrolling layout a height cap keeps it from taking the whole screen.
  const height = shell ? fit.clientHeight - 16 : Math.max(220, window.innerHeight * 0.48);
  const shortestKey = Math.min(...[...$("keyboard").querySelectorAll(".key")].map(key => Math.min(key.offsetWidth, key.offsetHeight)));
  // Touch needs a fingertip; a mouse can hit a smaller cap, which lets a
  // half-screen window keep the whole board visible.
  const minKey = matchMedia("(pointer: coarse)").matches ? 36 : 28;
  const minScale = Number.isFinite(shortestKey) && shortestKey > 0 ? minKey / shortestKey : 0;
  const scale = Math.max(minScale, Math.min(
    MAX_SCALE,
    (available - 10) / box.offsetWidth,
    height / box.offsetHeight,
  ));
  box.style.transform = `scale(${scale})`;
  canvas.style.width = `${box.offsetWidth * scale + 10}px`;
  canvas.style.height = `${box.offsetHeight * scale + 10}px`;
  fit.style.width = shell ? "" : `${Math.min(available, box.offsetWidth * scale + 10)}px`;
}

// The layout the board draws. Falls back to the first one so an out-of-range
// active index reported by the device never blanks the board.
function activeLayout() {
  const layouts = state.layouts?.layouts ?? [];
  if (!layouts.length) return null;
  return layouts[state.layouts.activeLayoutIndex] ?? layouts[0];
}

// Layers a combo can be scoped to: live names when connected, else the file's.
function comboLayerEntries() {
  const rpc = state.keymap?.layers ?? [];
  if (rpc.length) return rpc.map((layer, index) => ({ index, name: layer.name || `Layer ${index}` }));
  return state.keymapLayerNames.map((layer, index) => ({
    index,
    name: layer.name || layer.nodeName || `Layer ${index}`,
  }));
}

// The board is always drawn. Live layers come from Studio; without them the
// static file layout stands in, which is all combo picking needs.
function resolveBoard() {
  const rpcLayout = activeLayout();
  const rpcLayer = state.keymap?.layers[state.layerIndex];
  if (rpcLayout && rpcLayer) {
    return { layout: rpcLayout, rpcLayer, staticOnly: false };
  }
  return { layout: staticEyelashLayout(), rpcLayer: null, staticOnly: true };
}

// Why a connected keyboard cannot be edited right now, or null when there is
// nothing to explain.
function boardGapText() {
  if (!client.connected || state.connecting) return null;
  if (state.locked) {
    return [
      "Keyboard is locked",
      "Press the Studio unlock key on the keyboard (top-left of the Fn layer); the keymap loads by itself once it unlocks.",
    ];
  }
  if (!activeLayout()) {
    return [
      "Connected, but no physical layout",
      "The keyboard reported no layout to draw. Press Reload; if it stays empty, the firmware was built without ZMK Studio layout data.",
    ];
  }
  if (!state.keymap?.layers?.length) {
    return ["Connected, but no keymap", "The keyboard reported no layers. Press Reload."];
  }
  return null;
}

function renderKeyboard() {
  const host = $("keyboard");
  host.textContent = "";
  const board = resolveBoard();
  const layout = board.layout;
  const layer = board.rpcLayer;
  const staticLabels = board.staticOnly;
  const pickingCombo = state.panel === "combos" && Boolean(state.comboDraft);

  const gap = boardGapText();
  const note = $("board-note");
  note.hidden = !gap;
  if (gap) {
    note.querySelector("strong").textContent = gap[0];
    note.querySelector("span").textContent = gap[1];
  }

  // The typing test matches HID usages against live bindings, so it has
  // nothing to work with on the static board.
  $("typing-toggle").hidden = staticLabels;
  if (staticLabels && state.typing) setTyping(false);

  // Static keys only do something while a combo is picking positions.
  host.classList.toggle("inert", staticLabels && !pickingCombo);

  const bounds = boardBounds(layout.keys);

  layout.keys.forEach((key, position) => {
    const el = document.createElement("button");
    el.type = "button";
    el.className = `key${position === state.keyPosition ? " selected" : ""}`;
    el.dataset.position = String(position);
    el.style.left = `${(key.x - bounds.minX) * UNIT}px`;
    el.style.top = `${(key.y - bounds.minY) * UNIT}px`;
    el.style.width = `${key.width * UNIT - 3}px`;
    el.style.height = `${key.height * UNIT - 3}px`;
    if (key.r) {
      el.style.transformOrigin = `${(key.rx - key.x) * UNIT}px ${(key.ry - key.y) * UNIT}px`;
      el.style.transform = `rotate(${key.r / 100}deg)`;
    }

    const comboRole = comboRoleFor(position);
    if (comboRole) el.classList.add(comboRole);
    if (state.pressed.has(position)) el.classList.add("pressed");
    const draftOrder = pickingCombo ? state.comboDraft.keyPositions.indexOf(position) : -1;
    if (draftOrder >= 0) {
      const order = document.createElement("span");
      order.className = "combo-order";
      order.textContent = String(draftOrder + 1);
      el.append(order);
    }

    const binding = layer?.bindings?.[position];
    const label = staticLabels || !binding
      ? {
        main: positionLabel(position),
        sub: "",
        dim: false,
        title: `position ${position} · ${positionLabel(position)}`,
      }
      : bindingLabel(binding);
    if (label.dim) el.classList.add("dim");

    // Stacked legend: shifted symbol above, the key itself below — the way a
    // physical keycap is printed.
    const top = document.createElement("span");
    top.className = "top";
    top.textContent = label.top ?? "";
    el.append(top);

    const main = document.createElement("span");
    main.className = "main";
    main.textContent = label.main;
    if (label.main.length > 4) main.classList.add("long");
    else if (label.main.length > 2) main.classList.add("medium");
    el.append(main);

    if (label.sub) {
      const sub = document.createElement("span");
      sub.className = "sub";
      sub.textContent = label.sub;
      el.append(sub);
    }
    el.title = `${label.title} · key ${position}`;
    el.setAttribute("aria-label", `Key ${position}: ${label.title}`);
    el.setAttribute("aria-pressed", String(pickingCombo ? draftOrder >= 0 : position === state.keyPosition));
    el.disabled = staticLabels && !pickingCombo;
    el.tabIndex = position === (state.keyPosition ?? 0) ? 0 : -1;
    el.addEventListener("keydown", event => {
      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      let target = event.key === "Home" ? 0 : event.key === "End" ? layout.keys.length - 1
        : event.key === "ArrowLeft" ? Math.max(0, position - 1) : Math.min(layout.keys.length - 1, position + 1);
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        const direction = event.key === "ArrowDown" ? 1 : -1;
        const candidates = layout.keys.map((other, index) => ({index, dx: Math.abs(other.x - key.x), dy: (other.y - key.y) * direction}))
          .filter(other => other.dy > 45).sort((a, b) => (a.dx + a.dy * 1.5) - (b.dx + b.dy * 1.5));
        target = candidates[0]?.index ?? position;
      }
      for (const button of host.querySelectorAll(".key")) button.tabIndex = -1;
      const next = host.querySelector(`[data-position="${target}"]`);
      next.tabIndex = 0;
      next.focus();
    });

    el.addEventListener("click", () => {
      // While a combo is being edited, the board picks its key positions
      // instead of selecting a key to rebind.
      if (pickingCombo) {
        toggleDraftPosition(position);
        host.querySelector(`[data-position="${position}"]`)?.focus({preventScroll:true});
        return;
      }
      if (staticLabels) return; // nothing to rebind without a live layer
      state.keyPosition = position === state.keyPosition ? null : position;
      renderKeyboard();
      renderInspector();
      host.querySelector(`[data-position="${position}"]`)?.focus({preventScroll:true});
      if (state.keyPosition !== null) document.querySelector(".inspector").scrollIntoView({
        block: matchMedia(SHELL_QUERY).matches ? "nearest" : "start", behavior: scrollBehavior(),
      });
    });

    host.append(el);
  });

  host.style.width = `${bounds.width * UNIT}px`;
  host.style.height = `${bounds.height * UNIT}px`;
  $("board-instruction").textContent = pickingCombo ? "Pick two or more keys for this combo. Click a selected key again to remove it."
    : state.panel === "combos" ? "Select a combo to highlight its keys, or create a new one."
    : staticLabels ? "This is a preview. Connect the editor to see your saved layers and edit keys."
    : "Click any key to edit its action. Your changes stay on this layer.";
  fitBoard();
}

window.addEventListener("resize", fitBoard);

// Builds one parameter control. Returns null when the slot takes no value.
function paramControl(descs, current, labelText) {
  if (!descs.length) return null;

  const wrap = document.createElement("div");
  wrap.className = "field";
  const label = document.createElement("label");
  label.textContent = labelText;
  wrap.append(label);

  if (slotHas(descs, "hidUsage")) {
    const usage = descs.find((d) => d.type === "hidUsage").value;
    const groups = usageGroups(usage.keyboardMax || 0xffff, usage.consumerMax || 0xffff);
    const { mods: initialMods, page, id } = decodeKeycode(current);

    // One-click bases for the keys people reach for most: plain modifiers.
    const quickDetails = document.createElement("details");
    quickDetails.className = "modifier-shortcuts";
    const quickSummary = document.createElement("summary");
    quickSummary.textContent = "Use a modifier as the key";
    quickDetails.append(quickSummary);
    const quick = document.createElement("div");
    quick.className = "quick-mods";
    quickDetails.append(quick);
    wrap.append(quickDetails);

    const filter = document.createElement("input");
    filter.type = "search";
    filter.placeholder = "Search keys\u2026 media, volume, arrow";
    filter.className = "filter";
    filter.setAttribute("aria-label", `Search ${labelText.toLowerCase()}`);
    wrap.append(filter);

    const select = document.createElement("select");
    select.size = 8;
    select.setAttribute("aria-label", `Choose ${labelText.toLowerCase()}`);
    wrap.append(select);

    const populate = (needle) => {
      // Every word must match somewhere in the option's search text, so
      // "vol up" narrows instead of widening, and "media" matches a whole group.
      const terms = needle.trim().toLowerCase().split(/\s+/).filter(Boolean);
      const matches = (o) => {
        const hay = o.search ?? o.name.toLowerCase();
        return terms.every((t) => hay.includes(t));
      };
      const chosen = select.value;
      select.textContent = "";
      let shown = 0;
      for (const group of groups) {
        const options = terms.length ? group.options.filter(matches) : group.options;
        if (!options.length) continue;
        const optgroup = document.createElement("optgroup");
        optgroup.label = group.name;
        for (const opt of options) {
          const option = document.createElement("option");
          option.value = String(opt.value);
          option.textContent = FRIENDLY_KEYS[opt.name] ? `${FRIENDLY_KEYS[opt.name]} · ${opt.name}` : opt.label ?? opt.name;
          optgroup.append(option);
        }
        select.append(optgroup);
        shown += options.length;
      }
      if (!shown) {
        const option = document.createElement("option");
        option.disabled = true;
        option.textContent = "no keys match — try a shorter word";
        select.append(option);
      }
      // Keep the current selection when it survives the filter.
      if (chosen && select.querySelector(`option[value="${chosen}"]`)) select.value = chosen;
    };

    populate("");
    // LSFT(GRAVE) is its own entry (TILDE); select it rather than GRAVE + a ticked LSFT.
    const shiftedEntry = String(encodeKeycode(page, id, initialMods & SHIFTED_ENTRY_MODS));
    const hasShiftedEntry = (initialMods & SHIFTED_ENTRY_MODS) !== 0
      && select.querySelector(`option[value="${shiftedEntry}"]`) !== null;
    select.value = hasShiftedEntry ? shiftedEntry : String(encodeKeycode(page, id));
    if (!select.value) select.value = "0";
    const boxMods = hasShiftedEntry ? initialMods & ~SHIFTED_ENTRY_MODS : initialMods;

    for (const [name, usageId] of MODIFIER_KEYS) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = name;
      button.addEventListener("click", () => {
        filter.value = "";
        populate("");
        select.value = String(encodeKeycode(PAGE_KEYBOARD, usageId));
        update();
      });
      quick.append(button);
    }

    const modsField = document.createElement("details");
    modsField.className = "field mods-field";
    const modsLabel = document.createElement("summary");
    modsLabel.textContent = "Add shortcut modifiers";
    modsField.append(modsLabel);
    modsField.open = Boolean(boxMods);
    const modsHelp = document.createElement("p");
    modsHelp.className = "small-help";
    modsHelp.textContent = "Hold these modifiers with the chosen key. For example, Ctrl + C copies.";
    modsField.append(modsHelp);

    const modsBox = document.createElement("div");
    modsBox.className = "mods";
    const boxes = MODIFIERS.map(([name, bit]) => {
      const holder = document.createElement("label");
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = Boolean(boxMods & bit);
      const friendly = name.replace("LCTL", "Left Ctrl").replace("RCTL", "Right Ctrl").replace("LSFT", "Left Shift").replace("RSFT", "Right Shift").replace("LALT", "Left Alt").replace("RALT", "Right Alt").replace("LGUI", "Left Super").replace("RGUI", "Right Super");
      input.setAttribute("aria-label", friendly);
      holder.append(input, document.createTextNode(friendly));
      modsBox.append(holder);
      return [input, bit];
    });
    modsField.append(modsBox);

    const preview = document.createElement("div");
    preview.className = "preview";
    wrap.append(modsField, preview);

    const value = () => {
      // A filtered-out or empty selection must not silently become usage 0,
      // which the firmware rejects as invalid parameters.
      const raw = Number(select.value);
      const base = decodeKeycode(Number.isFinite(raw) ? raw : 0);
      const modBits = boxes.reduce((acc, [input, bit]) => (input.checked ? acc | bit : acc), 0);
      // Shifted-symbol entries carry their own LSFT; the checkboxes add to it.
      return encodeKeycode(base.page, base.id, base.mods | modBits);
    };

    function update() {
      const encoded = value();
      const { mods, id: baseId } = decodeKeycode(encoded);
      preview.textContent = `= ${keycodeName(encoded)}`;
      // Modifier bits with no key underneath send nothing at all.
      const empty = mods !== 0 && baseId === 0;
      preview.classList.toggle("warn", empty);
      if (empty) {
        preview.textContent = "Modifiers alone send nothing — pick a real key, or choose LCTRL/LSHFT/… above for a plain modifier key.";
      }
    }

    filter.addEventListener("input", () => { populate(filter.value); update(); });
    select.addEventListener("change", update);
    for (const [input] of boxes) input.addEventListener("change", update);
    update();

    // A listbox does not scroll to its own selection; without this the
    // current key sits somewhere below the fold of a 300-entry list.
    const reveal = () => {
      const chosen = select.selectedOptions[0];
      if (!chosen) return;
      const box = select.getBoundingClientRect();
      const row = chosen.getBoundingClientRect();
      select.scrollTop += row.top - box.top - (box.height - row.height) / 2;
    };

    return { element: wrap, getValue: value, reveal };
  }

  if (slotHas(descs, "layerId")) {
    const select = document.createElement("select");
    select.setAttribute("aria-label", labelText);
    (state.keymap?.layers ?? []).forEach((layer, index) => {
      const option = document.createElement("option");
      option.value = String(index);
      option.textContent = `${index}: ${layer.name || "unnamed"}`;
      option.selected = index === current;
      select.append(option);
    });
    wrap.append(select);
    return { element: wrap, getValue: () => Number(select.value) };
  }

  const range = descs.find((d) => d.type === "range");
  if (range) {
    const input = document.createElement("input");
    input.type = "number";
    input.setAttribute("aria-label", labelText);
    input.min = String(range.value.min);
    input.max = String(range.value.max);
    input.value = String(current);
    wrap.append(input);
    return { element: wrap, getValue: () => Number(input.value) };
  }

  const constants = descs.filter((d) => d.type === "constant");
  if (constants.length) {
    const select = document.createElement("select");
    select.setAttribute("aria-label", labelText);
    for (const desc of constants) {
      const option = document.createElement("option");
      option.value = String(desc.value);
      option.textContent = desc.name || String(desc.value);
      option.selected = desc.value === current;
      select.append(option);
    }
    wrap.append(select);
    return { element: wrap, getValue: () => Number(select.value) };
  }

  return null; // nil-only slot
}

function renderInspector() {
  const host = $("inspector");
  host.textContent = "";

  const layer = state.keymap?.layers[state.layerIndex];
  if (!layer || state.keyPosition === null) {
    const empty = document.createElement("div");
    empty.className = "insp-empty";
    const illustration = document.createElement("div");
    illustration.className = "empty-keys";
    illustration.setAttribute("aria-hidden", "true");
    for (const letter of ["Q", "W", "E"]) illustration.append(Object.assign(document.createElement("span"), {textContent: letter}));
    empty.append(illustration);
    const say = (title, detail) => {
      empty.append(
        Object.assign(document.createElement("strong"), { textContent: title }),
        Object.assign(document.createElement("span"), { textContent: detail }),
      );
    };
    if (state.panel === "combos" && state.comboDraft) {
      say("Editing a combo", "Click keys on the board to add or remove them from the combo.");
    } else if (!client.connected) {
      const wireless = state.bluetooth.state === "on" && state.bluetooth.editorAvailable;
      say("Connect to edit a key", wireless
        ? "Choose Edit over Bluetooth above to load the layers saved on your keyboard."
        : "Connect your keyboard, then open the Bluetooth or USB editor above.");
    } else if (!layer) {
      say("Nothing to edit yet", "The keymap has not loaded from the keyboard.");
    } else {
      say("Select a key", "Choose a key on the layout to see its current action and change it.");
      const hint = document.createElement("p");
      hint.className = "editor-tip";
      hint.textContent = "Try a letter, a media control, a shortcut, or a layer switch. Your other layers stay as they are.";
      empty.append(hint);
    }
    host.append(empty);
    return;
  }

  const binding = layer.bindings[state.keyPosition] ?? { behaviorId: 0, param1: 0, param2: 0 };

  const current = bindingLabel(binding);
  const header = document.createElement("div");
  header.className = "insp-head";
  const cap = document.createElement("div");
  cap.className = `insp-cap${current.main.length > 4 ? " long" : current.main.length > 2 ? " medium" : ""}`;
  cap.textContent = current.main;
  const title = document.createElement("div");
  title.className = "insp-title";
  title.append(
    Object.assign(document.createElement("strong"), { textContent: current.title }),
    Object.assign(document.createElement("span"), {
      textContent: `${layer.name || `Layer ${state.layerIndex}`} · key ${state.keyPosition}`,
    }),
  );
  const close = document.createElement("button");
  close.className = "ghost insp-close";
  close.textContent = "×";
  close.title = "Deselect (Esc)";
  close.setAttribute("aria-label", "Deselect key");
  close.addEventListener("click", deselectKey);
  header.append(cap, title, close);
  host.append(header);

  const behaviorField = document.createElement("div");
  behaviorField.className = "field";
  behaviorField.innerHTML = '<label for="behavior-type">What should this key do?</label>';
  const behaviorSelect = document.createElement("select");
  behaviorSelect.id = "behavior-type";
  const sorted = [...state.behaviors.values()].sort((a, b) => a.displayName.localeCompare(b.displayName));
  for (const behavior of sorted) {
    const option = document.createElement("option");
    option.value = String(behavior.id);
    option.textContent = behavior.displayName;
    option.selected = behavior.id === binding.behaviorId;
    behaviorSelect.append(option);
  }
  behaviorField.append(behaviorSelect);
  const behaviorHelp = document.createElement("p");
  behaviorHelp.className = "small-help behavior-help";
  behaviorField.append(behaviorHelp);
  host.append(behaviorField);

  const paramsHost = document.createElement("div");
  paramsHost.className = "insp-params";
  host.append(paramsHost);

  let controls = [];

  const renderParams = () => {
    paramsHost.textContent = "";
    const behavior = state.behaviors.get(Number(behaviorSelect.value));
    behaviorHelp.textContent = BINDING_GROUPS.flatMap(group => group.entries).find(entry => entry.studioName?.toLowerCase() === behavior?.displayName?.toLowerCase())?.what || "Choose the values below for this action. Custom actions come from your keyboard’s firmware.";
    behaviorHelp.title = behaviorHelp.textContent; // full text when short screens clamp it
    const [p1, p2] = paramSlots(behavior);
    const sameBehavior = behavior?.id === binding.behaviorId;
    controls = [
      paramControl(p1, sameBehavior ? binding.param1 : 0, p1[0]?.name || "Parameter 1"),
      paramControl(p2, sameBehavior ? binding.param2 : 0, p2[0]?.name || "Parameter 2"),
    ];
    for (const control of controls) {
      if (!control) continue;
      paramsHost.append(control.element);
      control.reveal?.();
    }
  };

  behaviorSelect.addEventListener("change", renderParams);
  renderParams();

  const footer = document.createElement("div");
  footer.className = "insp-apply";
  const apply = document.createElement("button");
  apply.className = "primary";
  apply.textContent = "Apply to keyboard";
  apply.addEventListener("click", async () => {
    apply.disabled = true;
    try {
      await applyBinding({
        behaviorId: Number(behaviorSelect.value),
        param1: controls[0]?.getValue() ?? 0,
        param2: controls[1]?.getValue() ?? 0,
      });
    } finally {
      apply.disabled = false;
    }
  });
  footer.append(apply, Object.assign(document.createElement("div"), {
    className: "insp-hint",
    textContent: "Takes effect now. Save to keyboard to keep it.",
  }));
  host.append(footer);
}

function deselectKey() {
  if (state.keyPosition === null) return;
  state.keyPosition = null;
  renderKeyboard();
  renderInspector();
}

// --- mutations ------------------------------------------------------------

const BINDING_ERRORS = ["ok", "invalid location", "invalid behavior", "invalid parameters"];

async function applyBinding(binding) {
  // Captured up front: the selection can move while the request is in flight.
  const layer = state.keymap?.layers[state.layerIndex];
  const position = state.keyPosition;
  if (!layer || position === null) return; // unplugged or deselected meanwhile
  const behavior = state.behaviors.get(binding.behaviorId);
  const [p1] = paramSlots(behavior);
  // The firmware rejects usage 0 outright; catch it here so the reason is clear.
  if (slotHas(p1, "hidUsage") && (binding.param1 & 0xffff) === 0) {
    log("pick a key first — a bare modifier or empty selection is not a valid keycode", "error");
    return;
  }
  try {
    const res = await send("keymap", keymapReq.setLayerBinding(layer.id, position, binding));
    if (res.code !== 0) {
      log(`set binding rejected: ${BINDING_ERRORS[res.code] ?? res.code}`, "error");
      return;
    }
    layer.bindings[position] = binding;
    log(`key ${position} is now ${bindingLabel(binding).title}`, "ok");
    renderKeyboard();
    renderInspector();
    await refreshDirty();
  } catch (err) {
    log(err.message, "error");
  }
}

async function guarded(fn) {
  try {
    await fn();
  } catch (err) {
    log(err.message, "error");
  }
}

// --- combos ---------------------------------------------------------------
//
// Combos are devicetree, not RPC. They are read from and written back to
// config/eyelash_corne.keymap, and only take effect after a rebuild and flash.

// How a key position relates to the combo currently in focus.
function comboRoleFor(position) {
  if (state.panel === "combos" && state.comboDraft) {
    return state.comboDraft.keyPositions.includes(position) ? "combo-member" : null;
  }
  const selected = state.combos[state.comboSelected];
  if (selected?.keyPositions.includes(position)) return "combo-member";

  const onThisLayer = state.combos.some(
    (combo) => comboAppliesToLayer(combo, state.layerIndex) && combo.keyPositions.includes(position),
  );
  return onThisLayer ? "combo-touched" : null;
}

function toggleDraftPosition(position) {
  const draft = state.comboDraft;
  const at = draft.keyPositions.indexOf(position);
  if (at >= 0) draft.keyPositions.splice(at, 1);
  else draft.keyPositions.push(position);
  renderKeyboard();
  renderComboEditor();
}

async function loadCombos() {
  try {
    const data = await api("/api/keymap");
    state.keymapText = data.text;
    state.keymapPath = data.path;
    state.combos = parseCombos(data.text);
    // Indices into the old list mean nothing for the list just read.
    state.comboSelected = null;
    state.comboDraft = null;
    state.comboError = "";
    state.keymapLayerNames = parseKeymapLayerNames(data.text);
    state.usedBindings = scanUsedBindings(data.text);
    state.localBehaviors = scanLocalBehaviors(data.text);
    log(`Loaded ${state.combos.length} ${state.combos.length === 1 ? "combo" : "combos"} from your keymap file.`);
  } catch (err) {
    state.keymapText = null;
    state.combos = [];
    log(`could not read keymap for combos: ${err.message}`, "error");
  }
  refreshComboViews();
  renderBindingSheet();
}

// Returns false, having said why, when the file could not be written.
async function saveCombos() {
  if (state.keymapText === null) {
    log("keymap file was never loaded; refusing to write", "error");
    return false;
  }
  try {
    // Only the combos node is ours. Start from the file as it is on disk now,
    // so edits made in an editor since this page loaded are not written over.
    const disk = await api("/api/keymap");
    const text = writeCombos(disk.text, state.combos);
    await api("/api/keymap", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    state.keymapText = text;
  } catch (err) {
    log(`combo save failed: ${err.message}`, "error");
    return false;
  }
  log("combos saved to the keymap file \u2014 open Firmware to build and flash", "ok");
  refreshRepoState();
  return true;
}

function renderCombos() {
  const host = $("combo-list");
  host.textContent = "";
  $("combo-count").textContent = state.keymapText === null ? "" : String(state.combos.length);
  $("combo-new").disabled = state.keymapText === null;

  if (state.keymapText === null) {
    host.innerHTML = '<span class="empty">Keymap file unavailable — start the page with serve.sh to edit combos.</span>';
    return;
  }
  if (!state.combos.length) {
    host.innerHTML = '<span class="empty">No combos yet. Press New combo, then click the keys to chord.</span>';
    return;
  }

  state.combos.forEach((combo, index) => {
    const row = document.createElement("div");
    row.className = "combo-row";
    if (index === state.comboSelected) row.classList.add("active");
    if (!comboAppliesToLayer(combo, state.layerIndex)) row.classList.add("other-layer");

    const name = document.createElement("span");
    name.className = "combo-name";
    name.textContent = combo.name;
    row.append(name);

    const keys = document.createElement("span");
    keys.className = "combo-keys";
    combo.keyPositions.forEach((position, i) => {
      if (i) keys.append(Object.assign(document.createElement("span"), {
        className: "plus", textContent: "+",
      }));
      const chip = document.createElement("span");
      chip.className = "chip";
      chip.textContent = positionLabel(position);
      chip.title = `position ${position} (${positionLabel(position)})`;
      keys.append(chip);
    });
    row.append(keys);

    const arrow = document.createElement("span");
    arrow.className = "arrow";
    arrow.textContent = "\u2192";
    row.append(arrow);

    const binding = document.createElement("code");
    binding.className = "combo-binding";
    binding.textContent = combo.bindings;
    row.append(binding);

    const meta = document.createElement("span");
    meta.className = "combo-meta";
    meta.textContent = combo.layers.length
      ? `layers ${combo.layers.join(", ")}`
      : "all layers";
    if (combo.timeoutMs !== null) meta.textContent += ` \u00b7 ${combo.timeoutMs}ms`;
    row.append(meta);

    row.addEventListener("click", () => {
      state.comboSelected = index === state.comboSelected ? null : index;
      state.comboDraft = null;
      state.comboError = "";
      refreshComboViews();
    });

    const edit = document.createElement("button");
    edit.className = "combo-edit";
    edit.textContent = "Edit";
    edit.addEventListener("click", (event) => {
      event.stopPropagation();
      state.comboSelected = index;
      state.comboDraft = { ...combo, keyPositions: [...combo.keyPositions], layers: [...combo.layers] };
      state.comboError = "";
      state.keyPosition = null;
      refreshComboViews();
    });
    row.append(edit);

    const remove = document.createElement("button");
    remove.className = "danger combo-edit";
    remove.textContent = "Delete";
    remove.addEventListener("click", (event) => {
      event.stopPropagation();
      deleteCombo(combo);
    });
    row.append(remove);

    host.append(row);
  });
}

function refreshComboViews() {
  renderCombos();
  renderComboEditor();
  renderKeyboard();
  renderInspector();
}

// Deletes by identity, not index: the list may have changed while the
// confirmation was open.
async function deleteCombo(combo) {
  const sure = await confirmDialog(
    `Delete combo \u201c${combo.name}\u201d?`,
    "It is removed from the keymap file now. The keyboard keeps it until both halves are flashed with a new build.",
    { confirmLabel: "Delete", danger: true },
  );
  if (!sure || !state.combos.includes(combo)) return;
  const previous = state.combos;
  state.combos = state.combos.filter((c) => c !== combo);
  if (await saveCombos()) {
    state.comboDraft = null;
    state.comboSelected = null;
    state.comboError = "";
  } else {
    state.combos = previous;
  }
  refreshComboViews();
}

function closeComboDraft() {
  if (!state.comboDraft) return;
  const wasNew = state.comboSelected !== null && state.comboSelected >= state.combos.length;
  state.comboDraft = null;
  state.comboError = "";
  if (wasNew) state.comboSelected = null;
  refreshComboViews();
}

// A blank field means "leave the property out"; anything else has to be a
// whole number of milliseconds, or the devicetree will not compile.
function parseMs(value) {
  const trimmed = String(value).trim();
  if (trimmed === "") return null;
  return /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
}

function renderComboEditor() {
  const host = $("combo-editor");
  host.textContent = "";
  const draft = state.comboDraft;
  host.hidden = !draft;
  if (!draft) return;

  const isNew = state.comboSelected === null || state.comboSelected >= state.combos.length;

  const grid = document.createElement("div");
  grid.className = "combo-form";

  const textField = (label, value, onInput, placeholder = "") => {
    const wrap = document.createElement("label");
    wrap.className = "combo-field";
    wrap.append(Object.assign(document.createElement("span"), { textContent: label }));
    const input = document.createElement("input");
    input.value = value ?? "";
    input.placeholder = placeholder;
    input.addEventListener("input", () => onInput(input.value));
    wrap.append(input);
    const explanations = {
      Name: "A unique name, such as jk_escape. Use letters, numbers, underscores, or hyphens.",
      Binding: "The action to trigger. For example, &kp ESCAPE sends Escape.",
      "Timeout (ms)": "How close together the key presses must be. Start with 50 milliseconds.",
      "Require prior idle (ms)": "Only trigger after this much time without typing. Leave blank to turn this off.",
    };
    if (explanations[label]) wrap.append(Object.assign(document.createElement("small"), {className: "small-help", textContent: explanations[label]}));
    return wrap;
  };

  grid.append(textField("Name", draft.name, (v) => { draft.name = v.trim().replace(/\s+/g, "_"); }, "jk_esc"));
  const bindingField = textField("Binding", draft.bindings, (v) => { draft.bindings = v.trim(); }, "&kp ESCAPE");
  bindingField.querySelector("input").setAttribute("list", "binding-options");
  bindingField.querySelector("span").append(
    Object.assign(document.createElement("button"), {
      className: "link",
      textContent: "Browse actions ↗",
      onclick: () => showBindingSheet(),
    }),
  );
  grid.append(bindingField);
  const msField = (label, key, placeholder) => {
    const field = textField(label, draft[key] ?? "", (v) => {
      draft[key] = parseMs(v);
      field.classList.toggle("invalid", Number.isNaN(draft[key]));
    }, placeholder);
    field.querySelector("input").inputMode = "numeric";
    field.classList.toggle("invalid", Number.isNaN(draft[key]));
    return field;
  };
  grid.append(msField("Timeout (ms)", "timeoutMs", "50"));
  grid.append(msField("Require prior idle (ms)", "requirePriorIdleMs", "off"));
  host.append(grid);

  // Key positions, picked by clicking the board.
  const positions = document.createElement("div");
  positions.className = "combo-field wide";
  positions.append(Object.assign(document.createElement("span"), {
    textContent: "Keys \u2014 click them on the board, or type positions (0\u201347)",
  }));
  const posInput = document.createElement("input");
  posInput.placeholder = "e.g. 23 24";
  posInput.value = draft.keyPositions.join(" ");
  positions.append(posInput);
  const chips = document.createElement("div");
  chips.className = "combo-keys editing";
  const renderChips = () => {
    chips.textContent = "";
    if (!draft.keyPositions.length) {
      chips.append(Object.assign(document.createElement("span"), {
        className: "empty", textContent: "No keys yet \u2014 click two or more on the board above.",
      }));
    }
    draft.keyPositions.forEach((position, i) => {
      if (i) chips.append(Object.assign(document.createElement("span"), { className: "plus", textContent: "+" }));
      const chip = document.createElement("button");
      chip.className = "chip removable";
      chip.textContent = `${positionLabel(position)} (${position})`;
      chip.title = "remove";
      chip.addEventListener("click", () => toggleDraftPosition(position));
      chips.append(chip);
    });
  };
  renderChips();
  // `change` fires as focus leaves the field, often because Save is being
  // clicked. Rebuilding the whole form here would pull that button out from
  // under the click, so only the chips and the board are refreshed.
  posInput.addEventListener("change", () => {
    draft.keyPositions = parseKeyPositions(posInput.value);
    posInput.value = draft.keyPositions.join(" ");
    renderChips();
    renderKeyboard();
  });
  positions.append(chips);
  host.append(positions);

  // Layers: an empty list means every layer, which is how ZMK reads it, so the
  // "All layers" toggle just clears the list rather than ticking every box.
  const layers = document.createElement("div");
  layers.className = "combo-field wide";
  layers.append(Object.assign(document.createElement("span"), { textContent: "Active on layers" }));

  const allLayers = draft.layers.length === 0;
  const allHolder = document.createElement("label");
  allHolder.className = "combo-all-layers";
  const allInput = document.createElement("input");
  allInput.type = "checkbox";
  allInput.checked = allLayers;
  allInput.addEventListener("change", () => {
    // Turning it off has to leave a layer picked, or the combo silently
    // goes back to meaning "all layers" anyway.
    draft.layers = allInput.checked ? [] : [state.layerIndex ?? 0];
    renderComboEditor();
  });
  allHolder.append(allInput, document.createTextNode("All layers"));

  const layerBoxes = document.createElement("div");
  layerBoxes.className = "combo-layers";
  comboLayerEntries().forEach(({ index, name }) => {
    const holder = document.createElement("label");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = draft.layers.includes(index);
    input.disabled = allLayers;
    input.addEventListener("change", () => {
      if (input.checked) draft.layers = [...new Set([...draft.layers, index])].sort((a, b) => a - b);
      else draft.layers = draft.layers.filter((l) => l !== index);
      // Unticking the last layer is the same as "all layers": keep the toggle honest.
      renderComboEditor();
    });
    holder.append(input, document.createTextNode(`${index} ${name}`.trim()));
    layerBoxes.append(holder);
  });
  layerBoxes.append(allHolder);
  layers.append(layerBoxes);
  layers.append(Object.assign(document.createElement("p"), {className: "small-help", textContent: "Choose where this combo works. All layers makes it available everywhere."}));
  host.append(layers);

  const actions = document.createElement("div");
  actions.className = "combo-actions";

  // Problems show up right here, next to the button that was pressed.
  if (state.comboError) {
    const error = document.createElement("div");
    error.className = "form-error";
    error.setAttribute("role", "alert");
    error.textContent = state.comboError;
    host.append(error);
  }

  const fail = (message) => {
    state.comboError = message;
    renderComboEditor();
  };

  const save = document.createElement("button");
  save.className = "primary";
  save.textContent = isNew ? "Create combo" : "Save combo";
  save.addEventListener("click", async () => {
    if (!draft.name) return fail("Give the combo a name, like jk_esc.");
    if (!/^[A-Za-z_][\w-]*$/.test(draft.name)) {
      return fail("Names start with a letter and use only letters, digits, _ and -.");
    }
    draft.bindings = draft.bindings.trim();
    if (!/^&\S/.test(draft.bindings)) {
      return fail("The binding must look like &kp ESCAPE or &soft_off.");
    }
    if (/[;{}<>]/.test(draft.bindings)) {
      return fail("The binding cannot contain ; { } < or > \u2014 write it as it appears inside the brackets, e.g. &kp ESCAPE.");
    }
    if (draft.keyPositions.length < 2) return fail("A combo needs at least two keys.");
    if (Number.isNaN(draft.timeoutMs) || Number.isNaN(draft.requirePriorIdleMs)) {
      return fail("Timeouts are whole milliseconds, like 50. Leave the field blank to omit it.");
    }

    const clash = state.combos.findIndex((c, i) => c.name === draft.name && i !== state.comboSelected);
    if (clash >= 0) return fail(`Another combo is already named ${draft.name}.`);

    const next = [...state.combos];
    if (isNew) next.push(draft);
    else next[state.comboSelected] = draft;

    save.disabled = true;
    const previous = state.combos;
    state.combos = next;
    if (await saveCombos()) {
      state.comboDraft = null;
      state.comboError = "";
      state.comboSelected = isNew ? next.length - 1 : state.comboSelected;
    } else {
      state.combos = previous;
      state.comboError = "Could not write the keymap file \u2014 see the activity log.";
    }
    refreshComboViews();
  });
  actions.append(save);

  const cancel = document.createElement("button");
  cancel.textContent = "Cancel";
  cancel.addEventListener("click", closeComboDraft);
  actions.append(cancel);

  if (!isNew) {
    const remove = document.createElement("button");
    remove.className = "ghost danger";
    remove.textContent = "Delete";
    remove.style.marginLeft = "auto";
    remove.addEventListener("click", () => deleteCombo(state.combos[state.comboSelected]));
    actions.append(remove);
  }

  host.append(actions);
}

// --- binding reference sheet ----------------------------------------------

// Does the connected keyboard actually report this behavior?
function deviceHasBehavior(studioName) {
  if (!studioName || !state.behaviors.size) return false;
  const wanted = studioName.toLowerCase();
  return [...state.behaviors.values()].some((b) => b.displayName.trim().toLowerCase() === wanted);
}

// --- panels ---------------------------------------------------------------

const WORKSPACES = {
  keymap: ["CUSTOMIZE", "Your keymap", "Choose a layer, select a key, and change its action."],
  combos: ["COMBOS", "Key combinations", "Press two or more keys together to trigger a shortcut."],
  firmware: ["BUILD & INSTALL", "Firmware updates", "Update both halves over USB. Your saved keys and pairings can stay."],
  reference: ["HELP & ACTIONS", "Guide & reference", "Find an action, understand your batteries, or follow the editing workflow."],
};

function renderWorkspace() {
  const [eyebrow, title, description] = WORKSPACES[state.panel];
  $("workspace-eyebrow").textContent = eyebrow;
  $("workspace-title").textContent = title;
  $("workspace-description").textContent = description;
  const live = client.connected && Boolean(state.keymap?.layers?.length);
  $("workspace-mode").textContent = state.panel === "keymap" ? live ? "Live keymap" : "Layout preview"
    : state.panel === "combos" ? "Saved to file · build required" : state.panel === "firmware" ? "USB needed to install" : "Always here to help";
  $("workspace-mode").dataset.live = String(live && state.panel === "keymap");
}

function showPanel(name) {
  if (!WORKSPACES[name]) return;
  if (state.typing && name !== "keymap") setTyping(false);
  state.panel = name;
  document.body.dataset.workspace = name;
  if (name === "firmware") refreshRepoState();
  for (const tab of document.querySelectorAll(".workspace-nav button")) {
    const on = tab.dataset.panel === name;
    tab.classList.toggle("active", on);
    tab.setAttribute("aria-selected", String(on));
    tab.tabIndex = on ? 0 : -1;
    const panel = $(`panel-${tab.dataset.panel}`);
    if (panel) panel.hidden = !on;
  }
  $("keymap-workspace").hidden = !["keymap", "combos"].includes(name);
  $("keymap-workspace").setAttribute("role", name === "keymap" ? "tabpanel" : "region");
  $("keymap-workspace").setAttribute("aria-labelledby", name === "combos" ? "nav-combos" : "nav-keymap");
  document.querySelector(".inspector").hidden = name !== "keymap";
  document.querySelector(".panels").hidden = name === "keymap";
  $("live-workflow").hidden = name !== "keymap";
  renderWorkspace();
  renderKeyboard();
  if (name === "keymap") renderInspector();
  if (name === "reference") renderBindingSheet();
}

for (const tab of document.querySelectorAll(".workspace-nav button")) {
  tab.addEventListener("click", () => showPanel(tab.dataset.panel));
  tab.addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const tabs = [...document.querySelectorAll(".workspace-nav button")];
    const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
      : (tabs.indexOf(tab) + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
    showPanel(tabs[next].dataset.panel);
    tabs[next].focus();
  });
}
for (const button of document.querySelectorAll("[data-go]")) button.addEventListener("click", () => showPanel(button.dataset.go));
$("power-help").addEventListener("click", () => {
  showPanel("reference");
  $("charging-guide").scrollIntoView({ block: "center", behavior: scrollBehavior() });
  $("nav-reference").focus({preventScroll: true});
});

function showBindingSheet() {
  showPanel("reference");
  document.querySelector(".reference-heading").scrollIntoView({block: "start", behavior: scrollBehavior()});
  $("sheet-filter").focus();
}

function bindingRow(entry) {
  const row = document.createElement("div");
  row.className = "sheet-row";

  const code = document.createElement("code");
  code.className = "sheet-code";
  code.textContent = entry.params ? `${entry.code} ${entry.params}` : entry.code;
  row.append(code);

  const what = document.createElement("span");
  what.className = "sheet-what";
  what.textContent = entry.what ?? "Defined by this keymap.";
  row.append(what);

  const tags = document.createElement("span");
  tags.className = "sheet-tags";
  if (deviceHasBehavior(entry.studioName)) {
    tags.append(Object.assign(document.createElement("span"), {
      className: "tag on-device", textContent: "on your keyboard", title: "reported by the connected firmware",
    }));
  }
  if (state.usedBindings.has(entry.code)) {
    tags.append(Object.assign(document.createElement("span"), {
      className: "tag in-keymap", textContent: "in your keymap",
    }));
  }
  row.append(tags);

  const use = document.createElement("button");
  use.className = "sheet-use";
  use.textContent = state.comboDraft ? "Use in combo" : "Use in a combo";
  use.disabled = !state.comboDraft;
  use.title = state.comboDraft ? "Put this action in the combo you are editing" : "Create or edit a combo first, then choose a binding here";
  use.addEventListener("click", () => {
    if (!state.comboDraft) {
      log("open or create a combo first, then press Use", "error");
      return;
    }
    state.comboDraft.bindings = entry.params ? `${entry.code} ` : entry.code;
    state.comboError = "";
    showPanel("combos");
    renderComboEditor();
    $("combo-editor").querySelector("input[list]")?.focus();
  });
  row.append(use);

  return row;
}

function renderBindingSheet() {
  const host = $("binding-sheet");
  host.textContent = "";

  const groups = [...BINDING_GROUPS];
  if (state.localBehaviors.length) {
    groups.push({
      group: "Defined in this keymap",
      entries: state.localBehaviors.map((entry) => ({
        ...entry,
        what: "Custom behavior declared in config/eyelash_corne.keymap.",
      })),
    });
  }

  const terms = $("sheet-filter").value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (entry, group) => {
    const hay = `${entry.code} ${entry.params ?? ""} ${entry.what ?? ""} ${entry.studioName ?? ""} ${group}`.toLowerCase();
    return terms.every((term) => hay.includes(term));
  };

  let shown = 0;
  for (const { group, entries } of groups) {
    const visible = entries.filter((entry) => matches(entry, group));
    if (!visible.length) continue;
    const heading = document.createElement("h3");
    heading.className = "sheet-group";
    heading.textContent = group;
    host.append(heading);
    for (const entry of visible) host.append(bindingRow(entry));
    shown += visible.length;
  }
  if (!shown) {
    host.append(Object.assign(document.createElement("span"), {
      className: "empty", textContent: "Nothing matches \u2014 try a shorter word.",
    }));
  }

  // Autocomplete for the combo binding field.
  const list = $("binding-options");
  list.textContent = "";
  for (const { entries } of groups) {
    for (const entry of entries) {
      const option = document.createElement("option");
      option.value = entry.example ?? entry.code;
      list.append(option);
    }
  }
}

$("sheet-filter").addEventListener("input", renderBindingSheet);

// --- typing test ----------------------------------------------------------
//
// The keyboard is a HID device, so the browser sees exactly what it sends.
// Matching that against the keymap shows whether a key does what it should.

// Positions on the current layer bound to this HID usage.
function positionsForUsage(usage) {
  const layer = state.keymap?.layers[state.layerIndex];
  if (!layer) return [];
  const positions = [];
  layer.bindings.forEach((binding, position) => {
    const behavior = state.behaviors.get(binding.behaviorId);
    const [p1] = paramSlots(behavior);
    if (!slotHas(p1, "hidUsage")) return;
    if ((binding.param1 & 0xffff) === usage) positions.push(position);
  });
  return positions;
}

function renderTypingReadout() {
  const host = $("typing-readout");
  host.textContent = "";

  if (!state.typing) return;
  if (!state.recentKeys.length) {
    host.innerHTML = '<span class="empty">Listening \u2014 press keys on the keyboard and they light up on the board.</span>';
    return;
  }

  for (const entry of state.recentKeys) {
    const chip = document.createElement("span");
    chip.className = `typed${entry.positions.length ? "" : " unmatched"}`;
    chip.append(Object.assign(document.createElement("strong"), { textContent: entry.glyph }));
    chip.append(Object.assign(document.createElement("span"), {
      textContent: entry.positions.length
        ? `key ${entry.positions.join(", ")}`
        : "not on this layer",
    }));
    host.append(chip);
  }
}

// Toggle the class in place: a full re-render on every keystroke would
// flicker and re-run the board fit.
function markPressed(position, down) {
  const el = $("keyboard").querySelector(`.key[data-position="${position}"]`);
  el?.classList.toggle("pressed", down);
}

function noteKeyPress(usage) {
  const positions = positionsForUsage(usage);
  state.recentKeys.unshift({ glyph: keyGlyph(encodeKeycode(PAGE_KEYBOARD, usage)), positions });
  state.recentKeys = state.recentKeys.slice(0, 10);
  for (const position of positions) {
    state.pressed.add(position);
    markPressed(position, true);
  }
  renderTypingReadout();
}

function releaseKey(usage) {
  for (const position of positionsForUsage(usage)) {
    state.pressed.delete(position);
    markPressed(position, false);
  }
}

function setTyping(on) {
  state.typing = on;
  $("typing-toggle").textContent = on ? "Stop key test" : "Test keys";
  $("typing-toggle").classList.toggle("on", on);
  $("typing").hidden = !on;
  // Focus left on a button would let Space or Enter re-press it mid-test.
  if (on) document.activeElement?.blur();
  if (!on) {
    for (const position of state.pressed) markPressed(position, false);
    state.pressed.clear();
    state.recentKeys = [];
  }
  renderTypingReadout();
}

$("typing-toggle").addEventListener("click", () => setTyping(!state.typing));

window.addEventListener("keydown", (event) => {
  // Escape closes the layer menu or drops the key selection. Not during the
  // typing test (Escape is a key worth testing) and not from inside a field,
  // where it already means "clear this".
  if (event.key === "Escape" && !state.typing && !$("dialog").open
      && !event.target.closest?.("input, select, textarea")) {
    if ($("layer-menu").open) $("layer-menu").open = false;
    else if (!state.comboDraft) deselectKey();
    return;
  }
  if (!state.typing) return;
  const usage = usageForEventCode(event.code);
  if (usage === null) return;
  // Swallow the keystroke so the test does not type into the page.
  event.preventDefault();
  if (event.repeat) return;
  noteKeyPress(usage);
});

window.addEventListener("keyup", (event) => {
  if (!state.typing) return;
  const usage = usageForEventCode(event.code);
  if (usage === null) return;
  event.preventDefault();
  releaseKey(usage);
});

// --- apply pipeline -------------------------------------------------------
//
// Combos are compiled into the firmware, so "applying" one means committing
// the keymap, letting CI build it, and flashing the result.

const apply = {
  sha: null,
  mode: null,
  runId: null,
  buildTimer: null,
  bootloaderTimer: null,
  startedAt: 0,
  flashLeftDone: false,
  flashRightDone: false,
  settingsResetLeftDone: false,
  settingsResetRightDone: false,
  settingsResetSkipped: false,
  committing: false,
  buildFailed: false,
  pendingWork: false,
};

// The dot on the Firmware tab: something there needs attention, even while
// another tab is open.
function updateFirmwareBadge() {
  const badge = $("firmware-badge");
  const flashed = apply.flashLeftDone && (apply.mode === "firmware" || apply.flashRightDone);
  let kind = null;
  let title = "";
  if (apply.buildFailed) [kind, title] = ["failed", "Build failed"];
  else if (apply.buildTimer) [kind, title] = ["busy", "Build in progress"];
  else if (apply.runId && !flashed) [kind, title] = ["ready", "Firmware ready to flash"];
  else if (apply.pendingWork) [kind, title] = ["", "Local updates not built yet"];
  badge.hidden = kind === null;
  badge.className = `badge${kind ? ` ${kind}` : ""}`;
  badge.title = title;
  badge.textContent = kind === null ? "" : kind === "busy" ? "…" : kind === "ready" ? "↓" : "!";
  badge.setAttribute("aria-hidden", "true");
  $("nav-firmware").setAttribute("aria-label", title ? `Firmware: ${title}` : "Firmware");
}

// GitHub's own status strings are not written for people to read.
const BUILD_STATES = {
  queued: "Queued on GitHub Actions…",
  in_progress: "Building firmware…",
  waiting: "Waiting for a runner…",
  requested: "Requested…",
};

function setStep(step, state, detail) {
  const li = document.querySelector(`#apply-steps li[data-step="${step}"]`);
  if (!li) return;
  li.className = state; // "", "active", "done", "failed"
  if (detail !== undefined) {
    $(`step-${step}-detail`).textContent = detail;
    for (const link of li.querySelectorAll(".step-link")) link.remove();
  }
}

const stepIs = (step, cls) =>
  document.querySelector(`#apply-steps li[data-step="${step}"]`)?.classList.contains(cls) ?? false;

// Adds (or replaces) the "run 123" link under a step.
function setStepLink(step, href, text) {
  const li = document.querySelector(`#apply-steps li[data-step="${step}"]`);
  if (!li) return;
  li.querySelector("a.step-link")?.remove();
  const link = document.createElement("a");
  link.className = "step-link";
  link.href = href;
  link.target = "_blank";
  link.rel = "noreferrer";
  link.textContent = text;
  $(`step-${step}-detail`).after(link);
}

async function api(path, options) {
  const res = await fetch(path, options);
  let payload = {};
  try {
    payload = await res.json();
  } catch {
    // Non-JSON error pages still need a usable message.
  }
  if (!res.ok) throw new Error(payload.hint ? `${payload.error} — ${payload.hint}` : payload.error ?? res.statusText);
  return payload;
}

async function refreshRepoState() {
  // A commit in flight owns the step; do not repaint it underneath.
  if (apply.committing) return null;
  try {
    const repo = await api("/api/repo");
    if (apply.committing) return repo;
    const bits = [repo.branch];
    if (repo.keymapDirty) bits.push("keymap modified");
    if (repo.unpushed) bits.push(`${repo.unpushed} unpushed`);
    $("repo-state").textContent = bits.join(" \u00b7 ");
    $("repo-state").title = repo.worktreeDirty
      ? "Other uncommitted files exist; only the keymap is ever committed, and they are not part of any build."
      : "";
    // With nothing to commit, the same button still gets local commits to CI.
    const pushOnly = !repo.keymapDirty && repo.unpushed > 0;
    $("do-commit").disabled = !repo.keymapDirty && !pushOnly;
    $("do-commit").textContent = pushOnly ? "Push" : "Commit & push";
    $("commit-message").hidden = !repo.keymapDirty;
    $("do-use-current").disabled = !repo.head || repo.unpushed > 0 || repo.keymapDirty;
    $("do-use-current").title = repo.keymapDirty
      ? "The keymap has uncommitted changes \u2014 commit them first, or the build will not include them"
      : repo.unpushed > 0
        ? "Push first: GitHub has not seen the current commit"
        : "Skip the commit and use the build of the commit already pushed";
    apply.pendingWork = repo.keymapDirty || repo.unpushed > 0;
    // A finished push stays reported as done; only an idle step tracks the file.
    if (stepIs("commit", "failed")) {
      // Leave the failure on screen until the next attempt replaces it.
    } else if (!apply.sha) {
      setStep("commit", apply.pendingWork ? "active" : "", repo.keymapDirty
        ? "The keymap file has changes that are not committed yet."
        : pushOnly
          ? `${repo.unpushed} local commit(s) not pushed yet \u2014 GitHub builds only what is pushed.`
          : "Nothing to commit. Use the latest build to reflash the current firmware.");
    } else if (repo.keymapDirty) {
      setStep("commit", "active", "New keymap edits since that push \u2014 commit again to include them.");
    }
    updateFirmwareBadge();
    return repo;
  } catch (err) {
    $("repo-state").textContent = err.message;
    return null;
  }
}

async function pollBuild() {
  const sha = apply.sha;
  if (!sha) return;
  try {
    const build = await api(`/api/run?sha=${sha}`);
    if (apply.sha !== sha) return; // answer for a build that has been replaced
    if (build.state === "pending") {
      const waited = Math.round((Date.now() - apply.startedAt) / 1000);
      // GitHub normally queues a run within seconds of a push.
      setStep("build", "active", waited < 90
        ? "Waiting for GitHub Actions to pick up the commit\u2026"
        : `Still no build for this commit after ${waited}s. Check that it was pushed and that Actions is enabled for the repository.`);
      return;
    }
    if (build.state !== "completed") {
      const elapsed = Math.round((Date.now() - apply.startedAt) / 1000);
      setStep("build", "active", `${BUILD_STATES[build.state] ?? build.state} — ${elapsed}s elapsed`);
      setStepLink("build", build.url, `run ${build.runId}`);
      return;
    }

    clearInterval(apply.buildTimer);
    apply.buildTimer = null;

    if (build.conclusion === "success") {
      apply.buildFailed = false;
      apply.runId = build.runId;
      const took = Math.round((Date.now() - apply.startedAt) / 1000);
      setStep("build", "done", `Build succeeded in ${took}s.`);
      setStepLink("build", build.url, `run ${build.runId}`);
      if (apply.mode === "firmware") {
        apply.settingsResetSkipped = true;
        $("do-skip-reset").disabled = true;
        setStep("reset-left", "done", "Skipped — saved settings are preserved.");
        setStep("reset-right", "done", "Skipped.");
        setStep("flash-left", "active", "Plug in the left half and double-tap reset.");
        setStep("flash-right", "", "Optional — flash only if this update changes the right half.");
      } else {
        $("do-skip-reset").disabled = false;
        setStep("reset-left", "active");
        setStep("reset-right", "", "After the left half, reset the right half the same way.");
        setStep("flash-left", "", "Available after settings reset on both halves.");
        setStep("flash-right", "", "Flash after the studio left firmware.");
      }
      watchBootloader();
      log(apply.mode === "firmware"
        ? "firmware built — flash the affected half (left for battery reporting)"
        : "firmware built — settings reset both halves, then flash left and right", "ok");
    } else {
      apply.buildFailed = true;
      setStep("build", "failed", `Build ${build.conclusion}.`);
      setStepLink("build", build.url, "Open the failed run");
      addBuildRetry();
      log(`CI build ${build.conclusion}`, "error");
    }
  } catch (err) {
    if (apply.sha !== sha) return;
    apply.buildFailed = true;
    setStep("build", "failed", err.message);
    addBuildRetry();
    clearInterval(apply.buildTimer);
    apply.buildTimer = null;
  }
  updateFirmwareBadge();
}

// After a failure (or a re-run started on GitHub) the same commit can be
// checked again without committing anything new.
function addBuildRetry() {
  const li = document.querySelector('#apply-steps li[data-step="build"]');
  li.querySelector(".step-retry")?.remove();
  const retry = document.createElement("button");
  retry.type = "button";
  retry.className = "link step-link step-retry";
  retry.textContent = "Check again";
  retry.addEventListener("click", () => startBuild(apply.sha, apply.mode));
  li.querySelector(".step-body").append(retry);
}

// The bootloader drive appears only after a double-tap of reset, so poll for it
// rather than making the user tell us when it is ready.
function watchBootloader() {
  if (apply.bootloaderTimer) return;
  apply.bootloaderTimer = setInterval(async () => {
    if (document.hidden) return; // nobody is looking; skip the git and disk checks
    const repo = await api("/api/repo").catch(() => null);
    const mounted = Boolean(repo?.bootloader);
    const ready = mounted && apply.runId;
    const resetsDone = apply.settingsResetSkipped
      || (apply.settingsResetLeftDone && apply.settingsResetRightDone);
    $("do-reset-left").disabled = apply.mode === "firmware" || !ready || apply.settingsResetLeftDone;
    $("do-reset-right").disabled = apply.mode === "firmware" || !ready || apply.settingsResetRightDone;
    $("do-flash-left").disabled = !ready || !resetsDone || apply.flashLeftDone;
    $("do-flash-right").disabled = !ready || !resetsDone || apply.flashRightDone;
    const mountMsg = mounted
      ? `Bootloader at ${repo.bootloader} — flash the step for whichever half is plugged in.`
      : "Plug in one half over USB, double-tap reset, then flash.";
    // A step that is finished, skipped or showing a failure keeps its own
    // text; the drive hint only belongs on steps still waiting for the user.
    const waiting = (step) => !stepIs(step, "done") && !stepIs(step, "failed");
    const resetPending = apply.mode !== "firmware" && !apply.settingsResetSkipped;
    if (resetPending && !apply.settingsResetLeftDone && waiting("reset-left")) {
      $("step-reset-left-detail").textContent = mountMsg;
    }
    if (resetPending && !apply.settingsResetRightDone && waiting("reset-right")) {
      $("step-reset-right-detail").textContent = mountMsg;
    }
    if (!apply.flashLeftDone && waiting("flash-left")) {
      $("step-flash-left-detail").textContent = resetsDone
        ? mountMsg
        : "Finish settings reset on both halves first.";
    }
    if (waiting("flash-right")) $("step-flash-right-detail").textContent = apply.mode === "firmware"
      ? apply.flashRightDone ? "Right half flashed for this build." : `Optional if the right half changed. ${mountMsg}`
      : apply.flashRightDone
      ? "Right half flashed for this build."
      : resetsDone
        ? `${mountMsg} Combos on N/M/, etc. require flashing the right half.`
        : "Finish settings reset on both halves, or skip to keep saved keybinds.";
  }, 2000);
}

function skipSettingsReset() {
  // Skipping is the safe path (nothing is erased), so it needs no confirmation.
  if (!apply.runId || apply.mode === "firmware") return;
  $("do-skip-reset").disabled = true;
  apply.settingsResetSkipped = true;
  setStep("reset-left", "done", "Skipped — saved keybinds kept.");
  setStep("reset-right", "done", "Skipped.");
  setStep("flash-left", "active");
  log("skipped settings reset — flash both halves to apply combo changes only");
}

async function flashSettingsResetHalf(half) {
  if (!await confirmDialog(
    `Clear saved settings on the ${half} half?`,
    "This erases Studio key changes and Bluetooth bonds on that half. You will need to pair the keyboard again afterwards.",
    { confirmLabel: "Flash settings reset", danger: true },
  )) return;
  const step = half === "left" ? "reset-left" : "reset-right";
  const button = $(`do-reset-${half}`);
  button.disabled = true;
  setStep(step, "active", `Copying settings_reset to the ${half} half…`);
  try {
    const result = await api("/api/flash", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: apply.runId, sha: apply.sha, half, kind: "settings_reset" }),
    });
    setStep(step, "done", `Flashed ${result.flashed} — settings cleared on boot.`);
    log(`settings reset on ${half} half (${result.flashed})`, "ok");
    if (half === "left") {
      apply.settingsResetLeftDone = true;
      setStep("reset-right", apply.settingsResetRightDone ? "done" : "active");
    } else {
      apply.settingsResetRightDone = true;
      if (apply.settingsResetLeftDone) {
        setStep("flash-left", "active");
        log("both halves reset — flash studio left, then right, then re-pair Bluetooth if needed");
      }
    }
  } catch (err) {
    setStep(step, "failed", err.message);
    log(err.message, "error");
    button.disabled = false;
  }
}

async function resetSavedKeymapRpc() {
  if (!client.connected) {
    log("connect the editor to reset saved layer bindings", "error");
    return;
  }
  if (!await confirmDialog(
    "Reset the saved keymap?",
    "Every key you changed here goes back to what the firmware was built with. "
    + "Combos and Bluetooth bonds are not touched.",
    { confirmLabel: "Reset keymap", danger: true },
  )) return;
  try {
    const res = await send("core", core.resetSettings());
    if (res.ok) {
      log("saved keymap settings cleared — reload and match config/eyelash_corne.keymap", "ok");
      await loadAll();
    } else {
      log("reset saved keymap failed on device", "error");
    }
  } catch (err) {
    log(String(err.message ?? err), "error");
  }
}

async function flashFirmwareHalf(half) {
  if (!await confirmDialog(
    `Flash the ${half} half?`,
    `Make sure the ${half} half is the one plugged in and in bootloader mode. `
    + "The two halves cannot be told apart from the drive name, and the wrong firmware on a half stops it working until it is reflashed.",
    { confirmLabel: `Flash ${half}` },
  )) return;
  const step = half === "left" ? "flash-left" : "flash-right";
  const button = $(`do-flash-${half}`);
  button.disabled = true;
  setStep(step, "active", `Downloading firmware and copying to the ${half} half…`);
  try {
    const result = await api("/api/flash", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: apply.runId, sha: apply.sha, half }),
    });
    setStep(step, "done", `Flashed ${result.flashed}.`);
    log(`flashed ${half} half (${result.flashed})`, "ok");
    if (half === "left") {
      apply.flashLeftDone = true;
      if (apply.mode === "firmware") {
        log("left firmware flashed — reconnect the keyboard to check it");
      } else {
        setStep("flash-right", apply.flashRightDone ? "done" : "active");
      }
    } else {
      apply.flashRightDone = true;
      if (apply.mode === "combo") {
        await loadCombos();
        log("combo list matches keymap file — keyboard should match after both halves are flashed");
      } else {
        log("right firmware flashed");
      }
    }
    updateFirmwareBadge();
  } catch (err) {
    setStep(step, "failed", err.message);
    log(err.message, "error");
    button.disabled = false;
  }
}

function startBuild(sha, mode) {
  apply.sha = sha;
  apply.mode = mode;
  apply.runId = null;
  apply.buildFailed = false;
  apply.flashLeftDone = false;
  apply.flashRightDone = false;
  apply.settingsResetLeftDone = false;
  apply.settingsResetRightDone = false;
  apply.settingsResetSkipped = false;
  apply.startedAt = Date.now();
  document.querySelector("#apply-steps .step-retry")?.remove();
  setStep("build", "active", "Looking for the GitHub Actions build\u2026");
  // A new build invalidates whatever the later steps said about the old one.
  for (const step of ["reset-left", "reset-right", "flash-left", "flash-right"]) setStep(step, "");
  for (const id of ["do-skip-reset", "do-reset-left", "do-reset-right", "do-flash-left", "do-flash-right"]) {
    $(id).disabled = true;
  }
  clearInterval(apply.buildTimer);
  apply.buildTimer = setInterval(pollBuild, 10000);
  updateFirmwareBadge();
  pollBuild();
}

$("do-commit").addEventListener("click", () => guarded(async () => {
  const button = $("do-commit");
  button.disabled = true;
  apply.committing = true;
  setStep("commit", "active", "Committing and pushing\u2026");
  try {
    const result = await api("/api/commit-push", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: $("commit-message").value.trim() }),
    });
    setStep("commit", "done", `Pushed ${result.sha.slice(0, 7)} to ${result.branch}.`);
    log(`pushed ${result.sha.slice(0, 7)} to ${result.branch}`, "ok");
    $("commit-message").value = "";
    startBuild(result.sha, "combo");
  } catch (err) {
    setStep("commit", "failed", err.message);
    log(err.message, "error");
    button.disabled = false;
  } finally {
    apply.committing = false;
  }
  refreshRepoState();
}));

$("do-use-current").addEventListener("click", () => guarded(async () => {
  const repo = await api("/api/repo");
  if (repo.unpushed) {
    throw new Error("Push the current commit before using its build.");
  }
  setStep("commit", "done", `Using pushed commit ${repo.head.slice(0, 7)} on ${repo.branch}.`);
  log(`using firmware build for ${repo.head.slice(0, 7)}`);
  startBuild(repo.head, "firmware");
}));

$("do-skip-reset").addEventListener("click", () => skipSettingsReset());
$("do-reset-left").addEventListener("click", () => guarded(() => flashSettingsResetHalf("left")));
$("do-reset-right").addEventListener("click", () => guarded(() => flashSettingsResetHalf("right")));
$("do-rpc-reset").addEventListener("click", () => guarded(() => resetSavedKeymapRpc()));
$("do-flash-left").addEventListener("click", () => guarded(() => flashFirmwareHalf("left")));
$("do-flash-right").addEventListener("click", () => guarded(() => flashFirmwareHalf("right")));

$("combo-reload").addEventListener("click", () => guarded(async () => {
  await loadCombos();
  log("reloaded combos from disk", "ok");
}));

// --- wiring ---------------------------------------------------------------

function setConnectedUi(connected) {
  $("connect").hidden = connected;
  $("connect-bluetooth").hidden = connected;
  $("connect").disabled = connected;
  for (const id of ["disconnect", "reload"]) {
    $(id).hidden = !connected;
    $(id).disabled = !connected;
  }
  $("do-rpc-reset").disabled = !connected;
  if (!connected) {
    state.deviceName = "";
    state.locked = false;
    setDirty(false);
  }
  renderDevice();
  setDirty(state.dirty);
}

function renderDevice() {
  const el = $("device");
  const bluetooth = state.bluetooth;
  const wireless = bluetooth.state === "on";
  const serverOffline = bluetooth.serverUnavailable === true;
  const editing = client.connected;
  const transport = client.transport === "bluetooth" ? "Bluetooth" : "USB";
  const connecting = state.connectingTransport === "bluetooth" ? "Bluetooth" : "USB";
  const serialSupported = "serial" in navigator;
  $("connect").disabled = state.connecting || editing || !serialSupported;
  $("connect").textContent = state.connecting && connecting === "USB" ? "Connecting USB…" : "Use USB instead";
  $("connect").title = serialSupported
    ? "Connect the left half over USB to edit its live keymap"
    : "USB editing needs Chrome, Edge, or another browser with Web Serial support";
  $("connect-bluetooth").disabled = state.connecting || editing || !wireless || !bluetooth.editorAvailable;
  $("connect-bluetooth").textContent = state.connecting && connecting === "Bluetooth" ? "Connecting Bluetooth…" : "Edit over Bluetooth";
  $("connect-bluetooth").title = !bluetooth.editorAvailable ? "Native Bluetooth editing is available on Linux"
    : !wireless ? "Connect Eyelash Corne in this laptop’s Bluetooth settings first" : "Edit the live keymap over the existing Bluetooth connection";
  if (state.connecting) {
    el.textContent = `Connecting ${connecting} editor…`;
    el.dataset.state = "busy";
  } else if (state.locked) {
    el.textContent = `${transport} editor locked`;
    el.dataset.state = "locked";
  } else if (editing || wireless) {
    el.textContent = editing ? `${transport} editor connected` : "Bluetooth connected";
    el.dataset.state = "on";
  } else {
    el.textContent = ["starting", "searching"].includes(bluetooth.state) ? "Looking for keyboard…" : "Bluetooth not connected";
    el.dataset.state = bluetooth.state === "starting" ? "busy" : "off";
  }

  $("keyboard-name").textContent = state.deviceName || bluetooth.name || "Eyelash Corne";
  const badge = $("keyboard-connection");
  badge.dataset.state = editing || wireless ? "on" : ["error", "denied", "unavailable"].includes(bluetooth.state) ? "error" : "off";
  badge.textContent = wireless ? "Bluetooth connected" : editing ? "USB connected" : serverOffline ? "Studio server offline"
    : bluetooth.state === "bluetooth-off" ? "Bluetooth is off"
    : bluetooth.state === "unavailable" ? "Bluetooth status unavailable"
    : ["error", "denied"].includes(bluetooth.state) ? "Check Bluetooth access"
    : bluetooth.state === "away" ? "Keyboard disconnected" : "Looking for keyboard…";
  $("connection-help").textContent = wireless ? "Connected to this laptop. Ready for typing."
    : editing ? "Connected to this laptop by USB."
    : serverOffline ? "Start Studio with run, then refresh this page."
    : bluetooth.state === "bluetooth-off" ? "Turn on Bluetooth to see your keyboard and batteries."
    : ["error", "denied", "unavailable"].includes(bluetooth.state) ? bluetooth.reason || BATTERY_STATES[bluetooth.state]
    : "Pair Eyelash Corne in this laptop’s Bluetooth settings.";
  const editor = $("editor-status");
  const editorError = !editing && (Boolean(state.connectionError) || serverOffline) && !state.connecting;
  editor.textContent = state.connecting ? `Opening ${connecting}…` : state.locked ? "Editor locked"
    : editing ? `${transport} editor connected` : serverOffline ? "Studio server offline" : editorError ? "Connection needs attention" : "Not connected";
  editor.dataset.state = editorError || state.locked ? "error" : editing ? "on" : "off";
  $("editor-help").textContent = serverOffline && !editing ? "Run Studio to reconnect the wireless editor."
    : editorError ? state.connectionError
    : state.connecting ? "Loading the keys saved on your keyboard."
    : state.locked ? "Unlock Studio on the keyboard to load its keys."
    : editing ? "Apply changes, then save to keep them after restart."
    : wireless && bluetooth.editorAvailable ? "Load your saved keys and edit wirelessly."
    : "Open the editor over Bluetooth or USB to change keys.";
  if (!serialSupported && !bluetooth.editorAvailable && !serverOffline) $("editor-help").textContent = "Use Chrome or Edge for USB editing on this platform.";
  renderWorkspace();
}

// --- battery ----------------------------------------------------------------

// Battery levels come from serve.py over Bluetooth, not the Studio serial
// link, so they show whether or not Studio is connected. See battery.js.
const battery = new BatteryMonitor(renderBattery);

function batteryCell(side, level, power, stale) {
  const cell = document.createElement("span");
  cell.className = "cell";
  cell.dataset.level = level == null ? "unknown" : level <= 10 ? "critical" : level <= 20 ? "low" : "ok";
  const label = document.createElement("span");
  label.className = "side";
  label.textContent = (side === "left" ? "Left half" : side === "right" ? "Right half" : side)
    + (level != null && level <= 10 ? " · Critical" : level != null && level <= 20 ? " · Low" : "");
  const gauge = document.createElement("span");
  gauge.className = "gauge";
  gauge.setAttribute("aria-hidden", "true");
  gauge.style.setProperty("--fill", String((level ?? 0) / 100));
  const value = document.createElement("span");
  value.className = "value";
  value.textContent = level == null ? "\u2014" : `${level}%`;
  cell.append(label, gauge, value);
  const source = document.createElement("span");
  source.className = "power-source";
  source.dataset.powered = String(power?.usbPowered === true && !stale);
  const status = power?.charging === true ? "Charging" : power?.usbPowered === true ? "USB powered"
    : power?.usbPowered === false ? "On battery" : "Power unknown";
  source.textContent = stale && power?.usbPowered != null ? `Last: ${status}` : status;
  source.title = power?.usbPowered == null ? "No recent power report from this half. Update both halves' firmware, or wake and reconnect the right half."
    : "USB power detection. The controller cannot distinguish active charging from a full battery.";
  cell.append(source);
  return cell;
}

// Why the gauges are missing or stale, in words for the tooltip.
const BATTERY_STATES = {
  starting: "Checking this laptop’s Bluetooth connection\u2026",
  searching: "Looking for the keyboard on this laptop\u2026",
  away: "Keyboard disconnected, asleep, or using another Bluetooth profile",
  denied: "Bluetooth access denied \u2014 allow your terminal in System Settings \u203a Privacy & Security \u203a Bluetooth, then restart serve.sh",
  "bluetooth-off": "Bluetooth is turned off on this laptop",
};

function renderBattery(report) {
  const { state: status, name, levels, reason, updatedAt, power } = report;
  const changed = state.bluetooth.state !== status;
  state.bluetooth = report;
  const el = $("battery");
  el.dataset.state = status;
  el.replaceChildren();
  const why = BATTERY_STATES[status] || reason || status;
  // Left first, then right, then anything else a bigger split might report.
  const order = (side) => (side === "left" ? 0 : side === "right" ? 1 : 2);
  const sides = [...new Set(["left", "right", ...levels.keys()])].sort((a, b) => order(a) - order(b));
  for (const side of sides) el.append(batteryCell(side, levels.get(side), power?.[side], status !== "on"));
  const summary = sides
    .map((side) => `${side} ${levels.get(side) == null ? "unavailable" : `${levels.get(side)}%`}, ${power?.[side]?.usbPowered === true ? "USB powered" : power?.[side]?.usbPowered === false ? "on battery" : "power unknown"}`)
    .join(", ");
  el.title = status === "on"
    ? `${name || "Keyboard"}: ${summary}. Click to refresh.`
    : `${why}. Last seen: ${summary}`;
  el.setAttribute("aria-label", `${el.title} Refresh battery levels.`);
  const seen = updatedAt ? new Date(updatedAt * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
  $("battery-note").textContent = report.serverUnavailable ? "Start Studio to refresh connection and battery status." : status === "on"
    ? reason || (levels.get("left") == null && levels.get("right") == null ? "Waiting for battery readings."
      : levels.get("right") == null ? "Waiting for the right half’s battery reading."
      : levels.get("left") == null ? "Waiting for the left half’s battery reading."
      : !Object.keys(power ?? {}).length ? "Live levels · update firmware for power info."
      : "Live · updates every 5 seconds")
    : levels.size ? `Last known charge${seen ? ` at ${seen}` : ""} · ${status === "away" || status === "bluetooth-off" ? "keyboard offline" : "Bluetooth status unavailable"}` : "Battery readings appear when Bluetooth connects.";
  renderDevice();
  if (changed && !client.connected) renderInspector();
}

$("battery").addEventListener("click", () => battery.poll());

async function connectEditor(transport) {
  if (state.connecting || client.connected) return;
  state.connectionError = "";
  state.connecting = true;
  state.connectingTransport = transport;
  $("connect").disabled = true;
  renderDevice();
  try {
    if (transport === "bluetooth") await client.connectBluetooth();
    else await client.connect();
    const info = await send("core", core.getDeviceInfo());
    const lock = await send("core", core.getLockState());
    state.deviceName = info.info.name;
    state.locked = lock.locked;
    if (lock.locked) {
      log("keyboard is locked \u2014 press its Studio unlock key to load the keymap", "error");
    } else {
      await loadAll();
      log(`connected to ${state.deviceName}`, "ok");
    }
  } catch (err) {
    // Closing the port picker is a decision, not a failure.
    if (err?.name !== "NotFoundError") {
      state.connectionError = err.message;
      log(client.connected
        ? `the ${transport === "bluetooth" ? "Bluetooth connection" : "port"} opened but Studio did not answer (${err.message}). ${transport === "bluetooth" ? "Select Bluetooth output on the keyboard if USB power is connected, then reconnect." : "Use the left half with Studio firmware."}`
        : err.message, "error");
    }
    // Never stay half-connected to something that is not answering.
    if (client.connected) await client.disconnect();
  } finally {
    state.connecting = false;
    state.connectingTransport = null;
    $("connect").disabled = client.connected;
    renderDevice();
    renderAll();
  }
}

$("connect").addEventListener("click", () => connectEditor("usb"));
$("connect-bluetooth").addEventListener("click", () => connectEditor("bluetooth"));

$("disconnect").addEventListener("click", () => guarded(() => client.disconnect()));
$("reload").addEventListener("click", () => guarded(async () => {
  await loadAll();
  log("keymap reloaded from the keyboard", "ok");
}));

$("save").addEventListener("click", () => guarded(async () => {
  const res = await send("keymap", keymapReq.saveChanges());
  if (res.result.ok) {
    log("saved to flash", "ok");
    await refreshDirty();
  } else {
    log(`save failed (code ${res.result.err})`, "error");
  }
}));

$("discard").addEventListener("click", () => guarded(async () => {
  if (!await confirmDialog(
    "Undo unsaved changes?",
    "Restore the last saved keymap. All changes applied since your last save will be undone.",
    { confirmLabel: "Undo unsaved", danger: true },
  )) return;
  await send("keymap", keymapReq.discardChanges());
  await loadKeymap();
  await refreshDirty();
  renderAll();
  log("restored the last saved keymap", "ok");
}));

$("add-layer").addEventListener("click", () => guarded(async () => {
  const res = await send("keymap", keymapReq.addLayer());
  if (res.result.err !== null) {
    log(`add layer failed (code ${res.result.err})`, "error");
    return;
  }
  await loadKeymap();
  state.layerIndex = res.result.ok.index;
  state.keyPosition = null;
  await refreshDirty();
  renderAll();
}));

$("remove-layer").addEventListener("click", () => guarded(async () => {
  const index = state.layerIndex;
  const doomed = state.keymap.layers[index];
  if (!await confirmDialog(
    `Remove layer \u201c${doomed.name || `Layer ${index}`}\u201d?`,
    "Its bindings go with it, and keys that switch to higher layers will point one layer off. Undo unsaved brings it back until you save.",
    { confirmLabel: "Remove", danger: true },
  )) return;
  // The question was about this layer; do not remove another one instead.
  if (state.layerIndex !== index || state.keymap?.layers[index] !== doomed) return;
  const res = await send("keymap", keymapReq.removeLayer(state.layerIndex));
  if (res.result.err !== null) {
    log(`remove layer failed (code ${res.result.err})`, "error");
    return;
  }
  state.layerIndex = Math.max(0, state.layerIndex - 1);
  state.keyPosition = null;
  await loadKeymap();
  await refreshDirty();
  renderAll();
}));

$("rename-layer").addEventListener("click", () => guarded(async () => {
  const layer = state.keymap.layers[state.layerIndex];
  const name = await promptDialog("Rename layer", {
    value: layer.name || "",
    placeholder: "Layer name",
    maxLength: state.keymap.maxLayerNameLength || undefined,
    confirmLabel: "Rename",
  });
  if (name === null || name.trim() === (layer.name || "")) return;
  const res = await send("keymap", keymapReq.setLayerProps(layer.id, name.trim()));
  if (res.code !== 0) {
    log(`rename failed (code ${res.code})`, "error");
    return;
  }
  await loadKeymap();
  await refreshDirty();
  renderAll();
}));

const moveLayer = (delta) => guarded(async () => {
  const dest = state.layerIndex + delta;
  const res = await send("keymap", keymapReq.moveLayer(state.layerIndex, dest));
  if (res.result.err !== null) {
    log(`move layer failed (code ${res.result.err})`, "error");
    return;
  }
  state.layerIndex = dest;
  await loadKeymap();
  await refreshDirty();
  renderAll();
});

// Picking an action closes the layer menu; so does clicking anywhere else.
$("layer-menu").addEventListener("click", (event) => {
  if (event.target.closest(".menu-items button")) $("layer-menu").open = false;
});
document.addEventListener("click", (event) => {
  if (!event.target.closest("#layer-menu")) $("layer-menu").open = false;
});

$("move-up").addEventListener("click", () => moveLayer(-1));
$("move-down").addEventListener("click", () => moveLayer(1));

$("layout").addEventListener("change", (event) => guarded(async () => {
  const index = Number(event.target.value);
  const res = await send("keymap", keymapReq.setActivePhysicalLayout(index));
  if (res.result.err !== null) {
    log(`layout switch failed (code ${res.result.err})`, "error");
    return;
  }
  state.layouts.activeLayoutIndex = index;
  state.keymap = res.result.ok;
  state.keyPosition = null;
  renderAll();
}));

$("combo-new").addEventListener("click", () => {
  state.comboSelected = state.combos.length;
  state.comboDraft = {
    name: "",
    bindings: "&kp ",
    keyPositions: [],
    layers: [],
    timeoutMs: 50,
    requirePriorIdleMs: null,
    slowRelease: false,
    unknown: [],
  };
  state.comboError = "";
  state.keyPosition = null;
  refreshComboViews();
  $("combo-editor").querySelector("input")?.focus();
});

client.addEventListener("connected", () => setConnectedUi(true));
client.addEventListener("disconnected", () => {
  state.keymap = null;
  state.layouts = null;
  state.keyPosition = null;
  state.behaviors.clear();
  setConnectedUi(false);
  renderAll();
  log("disconnected");
});
client.addEventListener("warning", (event) => log(event.detail));
client.addEventListener("error", (event) => log(String(event.detail?.message ?? event.detail), "error"));
client.addEventListener("notification", (event) => {
  const note = event.detail;
  if (!note) return;
  if (note.kind === "unsavedChangesStatusChanged") setDirty(note.unsaved);
  if (note.kind === "lockStateChanged") {
    state.locked = Boolean(note.locked);
    renderDevice();
    if (state.locked) {
      log("keyboard locked");
      renderAll();
    } else {
      // Unlocking is what the keymap was waiting for.
      guarded(async () => {
        await loadAll();
        log("keyboard unlocked", "ok");
      });
    }
  }
});

// The board is sized from its column, which also changes when the inspector
// wraps below it or a scrollbar appears, not only when the window resizes.
{
  const fitter = new ResizeObserver(() => fitBoard());
  fitter.observe(document.querySelector(".stage"));
  // The free height also changes inside the stage: notices, the key test.
  fitter.observe(document.querySelector(".board-fit"));
}
new ResizeObserver(([entry]) => {
  const height = `${entry.target.offsetHeight}px`;
  if (document.documentElement.style.getPropertyValue("--topbar-h") !== height) document.documentElement.style.setProperty("--topbar-h", height);
}).observe(document.querySelector(".topbar"));
window.addEventListener("focus", refreshRepoState);

setConnectedUi(false);
battery.start();

// Combos come from the keymap file, so they load whether or not a keyboard
// is connected.
loadCombos();
renderAll();
showPanel("keymap");
refreshRepoState();
