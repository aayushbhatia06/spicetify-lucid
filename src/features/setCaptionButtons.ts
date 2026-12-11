import setControls, { updateTitlebarHeight } from "@/features/setControls.ts";
import appStore from "@/store/appStore.ts";
import { isWindows } from "@/utils/platform.ts";
import { showNotification } from "@/utils/showNotification.tsx";

/**
 * WinUI 3 caption buttons (minimize, maximize/restore, close) for Windows.
 *
 * Spotify draws its own window buttons on a dark layer, which cannot be lightened from CSS, so
 * light themes end up with a grey block in the top right corner. Spotify's desktop shell exposes
 * two esperanto services that make a replacement possible:
 *   1. DesktopUpdateUi.SetButtonsVisibility hides the native buttons.
 *   2. DesktopWindowState Get/SetWindowState and CloseWindow drive the window.
 * Spotify's own web code only subscribes to DesktopWindowState, so Set and Close are checked at
 * runtime: if a call throws or the window state does not change, the native buttons come back and
 * the setting turns itself off.
 *
 * Hiding the native titlebar also hides Spotify's native "..." app menu, which web code cannot
 * open, so a small WinUI menu with its useful commands takes its place in the same spot.
 */

const WINDOW_STATE_SERVICE = "spotify.desktop.window_state_esperanto.proto.DesktopWindowState";
const ZOOM_SERVICE = "spotify.desktop.zoom_esperanto.proto.DesktopZoom";
const LIFECYCLE_SERVICE = "spotify.desktop.lifecycle_esperanto.proto.DesktopLifecycle";
const STATE = { NORMAL: 1, MAXIMIZED: 2, MINIMIZED: 3, HIDDEN: 4 } as const;
const VERIFY_DELAY_MS = 450;
const CALL_TIMEOUT_MS = 1500;
/**
 * Spotify keeps hit-testing its hidden buttons inside the titlebar height, so the mouse never
 * reached ours there (hover only showed below that line). While ours are on, that strip is 1px.
 */
const NATIVE_HIDDEN_HEIGHT = 1;

type Transport = {
  callSingle: (request: { service: string; method: string; payload: Uint8Array }) => Promise<unknown>;
};
type UpdateUiClient = {
  transport?: Transport;
  setButtonsVisibility?: (request: { showButtons: boolean }) => Promise<unknown>;
};

function getUpdateUiClient(): UpdateUiClient | null {
  const platform = Spicetify?.Platform as unknown as Record<string, { _updateUiClient?: UpdateUiClient }>;
  return platform?.UpdateAPI?._updateUiClient ?? platform?.ControlMessageAPI?._updateUiClient ?? null;
}

function withTimeout<T>(promise: Promise<T>, ms = CALL_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** Calls a desktop esperanto service. timeoutMs null waits forever (restart and quit never reply). */
async function callService(
  service: string,
  method: string,
  payload: Uint8Array = new Uint8Array(0),
  timeoutMs: number | null = CALL_TIMEOUT_MS,
) {
  const transport = getUpdateUiClient()?.transport;
  if (!transport?.callSingle) throw new Error("Spotify desktop transport not found");
  const call = transport.callSingle({ service, method, payload });
  return timeoutMs === null ? call : withTimeout(call, timeoutMs);
}

async function callWindowService(method: string, payload: Uint8Array = new Uint8Array(0)) {
  return callService(WINDOW_STATE_SERVICE, method, payload);
}

function toBytes(response: unknown): Uint8Array | null {
  if (response instanceof ArrayBuffer) return new Uint8Array(response);
  if (ArrayBuffer.isView(response)) {
    return new Uint8Array(response.buffer, response.byteOffset, response.byteLength);
  }
  if (Array.isArray(response)) return Uint8Array.from(response);
  return null;
}

/** Reads field 1 (the window state enum) from the protobuf reply. Returns 0 when absent. */
function decodeState(response: unknown): number {
  const bytes = toBytes(response);
  if (!bytes) return 0;
  let pos = 0;
  const readVarint = () => {
    let value = 0;
    let shift = 0;
    while (pos < bytes.length) {
      const byte = bytes[pos++];
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
      shift += 7;
    }
    return value;
  };
  while (pos < bytes.length) {
    const tag = readVarint();
    const field = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (wireType === 0) {
      const value = readVarint();
      if (field === 1) return value;
    } else if (wireType === 2) pos += readVarint();
    else if (wireType === 1) pos += 8;
    else if (wireType === 5) pos += 4;
    else return 0;
  }
  return 0;
}

/** Spotify fills in Platform after the theme starts, so wait for the window transport briefly. */
async function waitForTransport(timeoutMs = 10000) {
  const start = Date.now();
  while (!getUpdateUiClient()?.transport?.callSingle || !getUpdateUiClient()?.setButtonsVisibility) {
    if (Date.now() - start > timeoutMs) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function getWindowState() {
  return decodeState(await callWindowService("GetWindowState"));
}

async function setWindowState(state: number) {
  await callWindowService("SetWindowState", Uint8Array.of(0x08, state));
}

async function setNativeButtonsVisible(showButtons: boolean) {
  const client = getUpdateUiClient();
  if (!client?.setButtonsVisibility) throw new Error("SetButtonsVisibility not available");
  await withTimeout(Promise.resolve(client.setButtonsVisibility({ showButtons })));
}

const GLYPH = { minimize: "", maximize: "", restore: "", close: "" };

let container: HTMLDivElement | null = null;
let maximizeButton: HTMLButtonElement | null = null;
let active = false;

function makeButton(kind: "minimize" | "maximize" | "close", label: string, onClick: () => void) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `lucid-caption-button lucid-caption-${kind}`;
  button.setAttribute("aria-label", label);
  button.tabIndex = -1;
  button.textContent = GLYPH[kind];
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    onClick();
  });
  return button;
}

function updateMaximizeGlyph(state: number) {
  if (!maximizeButton) return;
  const isMaximized = state === STATE.MAXIMIZED;
  maximizeButton.textContent = isMaximized ? GLYPH.restore : GLYPH.maximize;
  maximizeButton.setAttribute("aria-label", isMaximized ? "Restore" : "Maximize");
}

async function refreshMaximizeGlyph() {
  if (!active) return;
  try {
    updateMaximizeGlyph(await getWindowState());
  } catch {
    /* glyph only, ignore */
  }
}

let reassertTimer: ReturnType<typeof setTimeout> | undefined;

/** Spotify can bring its buttons back after a resize or state change, so hide them again. */
async function reassertNativeHidden() {
  if (!active) return;
  await updateTitlebarHeight(NATIVE_HIDDEN_HEIGHT);
  try {
    await setNativeButtonsVisible(false);
  } catch (error) {
    console.debug("[Lucid] could not re-hide Spotify's window buttons", error);
  }
}

function onResize() {
  refreshMaximizeGlyph();
  clearTimeout(reassertTimer);
  reassertTimer = setTimeout(reassertNativeHidden, 250);
}

function onFocusChange() {
  document.body.classList.toggle("lucid-window-inactive", !document.hasFocus());
}

/* ---------- Glyph contrast: white glyphs when a dark view (full screen lyrics, cinema) is under them ---------- */

/** Perceived lightness (0 to 1) and alpha of a computed CSS colour, or null if it is not readable. */
function readColor(value: string): { lightness: number; alpha: number } | null {
  const fromRgb = (r: number, g: number, b: number, alpha: number) => {
    const linear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    const y = 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
    const lightness = y > 0.008856 ? (116 * Math.cbrt(y) - 16) / 100 : (903.3 * y) / 100;
    return [r, g, b, alpha].some(Number.isNaN) ? null : { lightness, alpha };
  };
  const numbers = (text: string) => text.split(/[\s,/]+/).filter(Boolean).map(Number.parseFloat);
  const trimmed = value.trim();
  let match = trimmed.match(/^rgba?\(([^)]+)\)$/);
  if (match) {
    const [r, g, b, alpha = 1] = numbers(match[1]);
    return fromRgb(r / 255, g / 255, b / 255, alpha);
  }
  match = trimmed.match(/^color\(srgb\s+([^)]+)\)$/);
  if (match) {
    const [r, g, b, alpha = 1] = numbers(match[1]);
    return fromRgb(r, g, b, alpha);
  }
  match = trimmed.match(/^okl(?:ab|ch)\(([^)]+)\)$/);
  if (match) {
    const parts = match[1].split(/[\s/]+/).filter(Boolean);
    const lightness = Number.parseFloat(parts[0]) / (parts[0].endsWith("%") ? 100 : 1);
    const alpha = parts.length > 3 ? Number.parseFloat(parts[3]) : 1;
    return Number.isNaN(lightness) || Number.isNaN(alpha) ? null : { lightness, alpha };
  }
  return null;
}

/** The first mostly opaque background under the buttons, or null when it is a photo or unknown. */
function surfaceUnderButtons(): "dark" | "light" | null {
  if (!container) return null;
  const rect = container.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  const elements = document.elementsFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
  for (const element of elements) {
    if (container.contains(element)) continue;
    const style = getComputedStyle(element);
    const color = readColor(style.backgroundColor);
    if (color && color.alpha >= 0.5) return color.lightness < 0.5 ? "dark" : "light";
    if (style.backgroundImage.includes("url(") && !element.matches("html, body")) return null;
  }
  return null;
}

function updateCaptionContrast() {
  if (!container) return;
  const themeIsDark = document.documentElement.getAttribute("theme") === "dark";
  const surface = surfaceUnderButtons() ?? (themeIsDark ? "dark" : "light");
  container.classList.toggle("lucid-on-dark", surface === "dark");
}

/* ---------- App menu: stands in for Spotify's native "..." menu, hidden with the titlebar ---------- */

const MENU_GLYPH = "\uE712"; // Segoe Fluent Icons "More"

type MenuEntry = { label: string; run: () => unknown } | "separator";

const MENU_ENTRIES: MenuEntry[] = [
  {
    label: "Settings",
    run: () => {
      const history = (Spicetify?.Platform as unknown as { History?: { push: (path: string) => void } })
        ?.History;
      if (!history) throw new Error("History not available");
      history.push("/preferences");
    },
  },
  "separator",
  { label: "Zoom in", run: () => callService(ZOOM_SERVICE, "ZoomIn") },
  { label: "Zoom out", run: () => callService(ZOOM_SERVICE, "ZoomOut") },
  "separator",
  { label: "Restart Spotify", run: () => callService(LIFECYCLE_SERVICE, "Restart", undefined, null) },
  { label: "Quit Spotify", run: () => callService(LIFECYCLE_SERVICE, "Shutdown", undefined, null) },
];

let menuButton: HTMLButtonElement | null = null;
let menu: HTMLDivElement | null = null;

function closeMenu(focusButton = false) {
  if (!menu) return;
  menu.remove();
  menu = null;
  menuButton?.setAttribute("aria-expanded", "false");
  document.removeEventListener("pointerdown", onOutsidePointer, true);
  document.removeEventListener("keydown", onMenuKey, true);
  window.removeEventListener("blur", onMenuWindowBlur);
  window.removeEventListener("resize", onMenuWindowBlur);
  if (focusButton) menuButton?.focus();
}

function onMenuWindowBlur() {
  closeMenu();
}

function onOutsidePointer(event: PointerEvent) {
  const target = event.target as Node | null;
  if (target && (menu?.contains(target) || menuButton?.contains(target))) return;
  closeMenu();
}

function onMenuKey(event: KeyboardEvent) {
  if (!menu) return;
  const items = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
  const index = items.indexOf(document.activeElement as HTMLButtonElement);
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    closeMenu(true);
  } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    event.stopPropagation();
    const step = event.key === "ArrowDown" ? 1 : -1;
    const next =
      index < 0 ? (step > 0 ? 0 : items.length - 1) : (index + step + items.length) % items.length;
    items[next]?.focus();
  } else if (event.key === "Tab") {
    closeMenu();
  }
}

function openMenu() {
  if (!menuButton) return;
  closeMenu();
  const flyout = document.createElement("div");
  flyout.id = "lucid-app-menu";
  flyout.setAttribute("role", "menu");
  flyout.setAttribute("aria-label", "Spotify menu");
  for (const entry of MENU_ENTRIES) {
    if (entry === "separator") {
      const separator = document.createElement("div");
      separator.className = "lucid-app-menu-separator";
      separator.setAttribute("role", "separator");
      flyout.append(separator);
      continue;
    }
    const item = document.createElement("button");
    item.type = "button";
    item.className = "lucid-app-menu-item";
    item.setAttribute("role", "menuitem");
    item.tabIndex = -1;
    item.textContent = entry.label;
    item.addEventListener("click", async (event) => {
      event.stopPropagation();
      closeMenu();
      try {
        await entry.run();
      } catch (error) {
        console.warn(`[Lucid] app menu "${entry.label}" failed`, error);
        showNotification({
          id: "lucid-app-menu-error",
          message: `${entry.label} did not work.`,
          isError: true,
          timeout: 4000,
        });
      }
    });
    flyout.append(item);
  }
  const rect = menuButton.getBoundingClientRect();
  flyout.style.top = `${Math.round(rect.bottom + 4)}px`;
  if (document.documentElement.dir === "rtl") {
    flyout.style.right = `${Math.round(window.innerWidth - rect.right)}px`;
  } else {
    flyout.style.left = `${Math.round(rect.left)}px`;
  }
  document.body.append(flyout);
  menu = flyout;
  menuButton.setAttribute("aria-expanded", "true");
  document.addEventListener("pointerdown", onOutsidePointer, true);
  document.addEventListener("keydown", onMenuKey, true);
  window.addEventListener("blur", onMenuWindowBlur);
  window.addEventListener("resize", onMenuWindowBlur);
  flyout.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus({ preventScroll: true });
}

/** Puts the menu button in the spacer Spotify keeps for its native menu (re-added if React remounts it). */
function ensureMenuButton() {
  const spacer = document.querySelector<HTMLElement>(".main-globalNav-historyButtonsSpacer");
  if (!spacer) return;
  if (!menuButton) {
    const button = document.createElement("button");
    button.type = "button";
    button.id = "lucid-app-menu-button";
    button.title = "More";
    button.setAttribute("aria-label", "Menu");
    button.setAttribute("aria-haspopup", "menu");
    button.setAttribute("aria-expanded", "false");
    button.textContent = MENU_GLYPH;
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (menu) closeMenu();
      else openMenu();
    });
    menuButton = button;
  }
  if (menuButton.parentElement !== spacer) spacer.append(menuButton);
}

/* ---------- Upkeep while mounted ---------- */

let tickTimer: ReturnType<typeof setInterval> | undefined;
let tickFrame = 0;
let bodyObserver: MutationObserver | null = null;

function tick() {
  if (document.hidden) return;
  updateCaptionContrast();
  ensureMenuButton();
}

function scheduleTick() {
  if (tickFrame) return;
  tickFrame = requestAnimationFrame(() => {
    tickFrame = 0;
    tick();
  });
}

function mountButtons() {
  if (container) return;
  container = document.createElement("div");
  container.id = "lucid-caption-buttons";
  container.setAttribute("role", "group");
  container.setAttribute("aria-label", "Window controls");

  const minimize = makeButton("minimize", "Minimize", () =>
    runAndVerify(
      () => setWindowState(STATE.MINIMIZED),
      (state) => state === STATE.MINIMIZED || state === STATE.HIDDEN,
      "minimize",
    ),
  );
  maximizeButton = makeButton("maximize", "Maximize", async () => {
    let current: number = STATE.NORMAL;
    try {
      current = await getWindowState();
    } catch (error) {
      return fallBack(`maximize: ${String(error)}`);
    }
    const target = current === STATE.MAXIMIZED ? STATE.NORMAL : STATE.MAXIMIZED;
    runAndVerify(() => setWindowState(target), (state) => state === target, "maximize", () =>
      updateMaximizeGlyph(target),
    );
  });
  const close = makeButton("close", "Close", () =>
    runAndVerify(
      () => callWindowService("CloseWindow"),
      (state) => state === STATE.HIDDEN || state === STATE.MINIMIZED,
      "close",
    ),
  );

  container.append(minimize, maximizeButton, close);
  document.body.appendChild(container);
  window.addEventListener("resize", onResize);
  window.addEventListener("focus", onFocusChange);
  window.addEventListener("blur", onFocusChange);
  onFocusChange();

  // Views that cover the window (full screen lyrics, cinema) mount straight under body.
  bodyObserver = new MutationObserver(scheduleTick);
  bodyObserver.observe(document.body, { childList: true });
  tickTimer = setInterval(tick, 1000);
  tick();
}

function unmountButtons() {
  closeMenu();
  menuButton?.remove();
  menuButton = null;
  clearInterval(tickTimer);
  cancelAnimationFrame(tickFrame);
  tickFrame = 0;
  bodyObserver?.disconnect();
  bodyObserver = null;
  container?.remove();
  container = null;
  maximizeButton = null;
  window.removeEventListener("resize", onResize);
  clearTimeout(reassertTimer);
  window.removeEventListener("focus", onFocusChange);
  window.removeEventListener("blur", onFocusChange);
  document.body.classList.remove("lucid-window-inactive");
}

/**
 * Sends the command, then checks the window really changed. A closed window may take the whole
 * renderer down with it, so an exception after a close counts as success only if the page is gone.
 */
async function runAndVerify(
  command: () => Promise<unknown>,
  isExpected: (state: number) => boolean,
  name: string,
  onSuccess?: () => void,
) {
  try {
    await command();
  } catch (error) {
    return fallBack(`${name}: ${String(error)}`);
  }
  setTimeout(async () => {
    if (!active) return;
    try {
      const state = await getWindowState();
      if (isExpected(state)) return onSuccess?.();
      fallBack(`${name}: window state stayed ${state}`);
    } catch (error) {
      fallBack(`${name} verify: ${String(error)}`);
    }
  }, VERIFY_DELAY_MS);
}

async function enable() {
  if (active) return;
  const state = await getWindowState(); // throws when the service is missing
  if (!state) throw new Error("window state unavailable");
  mountButtons();
  await updateTitlebarHeight(NATIVE_HIDDEN_HEIGHT);
  await setNativeButtonsVisible(false);
  active = true;
  document.body.classList.add("lucid-caption-buttons");
  updateMaximizeGlyph(state);
  // Startup code may still send its own titlebar height after this, so check again shortly.
  setTimeout(reassertNativeHidden, 1500);
}

async function disable() {
  const wasActive = active || !!container;
  active = false;
  document.body.classList.remove("lucid-caption-buttons");
  unmountButtons();
  if (wasActive) {
    try {
      await setNativeButtonsVisible(true);
    } catch (error) {
      console.warn("[Lucid] could not restore Spotify's window buttons", error);
    }
    setControls(); // puts back the user's Window Control Height and the backdrop
  }
}

function fallBack(reason: string) {
  console.warn(`[Lucid] WinUI window buttons turned off: ${reason}`);
  // Turn the setting off first: setControls only restores Spotify's titlebar once it is off.
  appStore.getState().setUIPreferences({ winuiCaptionButtons: false });
  disable();
  showNotification({
    id: "lucid-caption-fallback",
    message: "Spotify did not accept the WinUI window buttons, so its own buttons are back.",
    isError: true,
    timeout: 6000,
  });
}

export default async function setCaptionButtons(
  enabled = appStore.getState().uiPreferences.winuiCaptionButtons,
) {
  if (!isWindows()) return;
  if (!enabled) return disable();
  try {
    await waitForTransport();
    await enable();
  } catch (error) {
    fallBack(`enable: ${String(error)}`);
  }
}

appStore.subscribe((state) => state.uiPreferences.winuiCaptionButtons, (enabled) => {
  setCaptionButtons(enabled);
});
document.addEventListener("fullscreenchange", () => {
  container?.classList.toggle("hidden", !!document.fullscreenElement);
});
