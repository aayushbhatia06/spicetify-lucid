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
 */

const WINDOW_STATE_SERVICE = "spotify.desktop.window_state_esperanto.proto.DesktopWindowState";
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

async function callWindowService(method: string, payload: Uint8Array = new Uint8Array(0)) {
  const transport = getUpdateUiClient()?.transport;
  if (!transport?.callSingle) throw new Error("Spotify window transport not found");
  return withTimeout(transport.callSingle({ service: WINDOW_STATE_SERVICE, method, payload }));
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
}

function unmountButtons() {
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
