// Between Home and the title-bar line outside it (HeadsUp.tsx). The line's
// ↵ opens a row in Home and its T opens the row with the cursor in Ask: an
// open Home hears the request at once; one that mounts later takes it on
// mount. While a Home is open its own keys own G then N, so the line's
// chord stands aside.

export interface HomeFocus { id: string; ask: boolean }

const EVENT = "studio:home-focus";
let pending: HomeFocus | null = null;
let openHomes = 0;

export function requestHomeFocus(id: string, ask: boolean): void {
  pending = { id, ask };
  window.dispatchEvent(new CustomEvent(EVENT));
}

/** The waiting request, once. */
export function takeHomeFocus(): HomeFocus | null {
  const focus = pending;
  pending = null;
  return focus;
}

/** Home, while mounted: hears each request and counts as open. */
export function attachHome(listener: () => void): () => void {
  openHomes += 1;
  window.addEventListener(EVENT, listener);
  return () => {
    openHomes -= 1;
    window.removeEventListener(EVENT, listener);
  };
}

export function isHomeOpen(): boolean {
  return openHomes > 0;
}
