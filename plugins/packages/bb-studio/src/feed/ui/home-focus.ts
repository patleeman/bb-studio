// Between Home and the title-bar line outside it (HeadsUp.tsx). The line's
// ↵ opens a row in Home and its T opens the row with the cursor in Ask: an
// open Home hears the request at once; one that mounts later takes it on
// mount. A key inside an open Home is Home's (G then N jumps in its list),
// so the line's chord stands aside for it; elsewhere (a conversation beside
// Home) the chord is the line's.

import { keyInScope } from "../../ui/typing-target";

export interface HomeFocus { id: string; ask: boolean }

const EVENT = "studio:home-focus";
let pending: HomeFocus | null = null;
const homes = new Set<() => Element | null>();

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

/** Home, while mounted: hears each request, and `scope` is where its keys are. */
export function attachHome(listener: () => void, scope: () => Element | null): () => void {
  homes.add(scope);
  window.addEventListener(EVENT, listener);
  return () => {
    homes.delete(scope);
    window.removeEventListener(EVENT, listener);
  };
}

/** Whether a key with focus on `target` goes to an open Home. */
export function isHomeKey(target: EventTarget | null): boolean {
  for (const scope of homes) if (keyInScope(target, scope())) return true;
  return false;
}
