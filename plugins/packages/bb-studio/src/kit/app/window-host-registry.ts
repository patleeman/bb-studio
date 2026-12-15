// Cross-bundle singleton host registry stored on `window` under a versioned
// key, with a revision counter and CustomEvent notification for React's
// `useSyncExternalStore`. Used when multiple plugin bundles share a host
// registered by Studio (e.g. item chat and item stars).
import { useSyncExternalStore } from "react";

interface Registry<THost> {
  host: THost | null;
  revision: number;
}

export interface WindowHostRegistry<THost> {
  changed(): void;
  setHost(host: THost | null): () => void;
  useHost(): THost | null;
}

export function createWindowHostRegistry<THost>(
  registryKey: string,
  changeEvent: string,
): WindowHostRegistry<THost> {
  function registry(): Registry<THost> {
    const scope = window as unknown as Record<string, Registry<THost> | undefined>;
    scope[registryKey] ??= { host: null, revision: 0 };
    return scope[registryKey];
  }

  function changed(): void {
    registry().revision += 1;
    window.dispatchEvent(new Event(changeEvent));
  }

  function setHost(host: THost | null): () => void {
    registry().host = host;
    changed();
    return () => {
      if (registry().host !== host) return;
      registry().host = null;
      changed();
    };
  }

  function subscribe(listener: () => void): () => void {
    window.addEventListener(changeEvent, listener);
    return () => window.removeEventListener(changeEvent, listener);
  }

  const revision = () => registry().revision;

  function useHost(): THost | null {
    useSyncExternalStore(subscribe, revision, revision);
    return registry().host;
  }

  return { changed, setHost, useHost };
}
