import { useSdk } from "@get-bb/plugin-sdk/app";
import { useEffect, useState } from "react";
import { visiblePoll } from "../../kit/app/visible-poll";

export interface ProviderCard {
  providerId: string;
  displayName: string;
  status: string;
  accountEmail: string | null;
  loginCommand: string | null;
}

export const PROVIDER_POLL_MS = 3_000;
export const PROVIDER_READY_TTL_MS = 60_000;
const PRIMARY_HOST_TTL_MS = 5 * 60_000;

type RawProvider = Omit<ProviderCard, "accountEmail" | "loginCommand"> & {
  accountEmail?: string | null;
  loginCommand?: string | null;
};

interface ProviderCardsSdk {
  system: {
    config(): Promise<{ primaryHostId?: string | null }>;
    providerStates(args?: { hostId: string }): Promise<{ providers: readonly RawProvider[] }>;
  };
}

interface ProviderCardsCache {
  providers: readonly RawProvider[] | null;
  cards: ProviderCard[] | null;
  loadedAt: number;
  primaryHostId: string | null;
  primaryHostLoadedAt: number;
  error: unknown;
  inflight: Promise<void> | null;
  listeners: Set<() => void>;
}

const cache: ProviderCardsCache = {
  providers: null,
  cards: null,
  loadedAt: 0,
  primaryHostId: null,
  primaryHostLoadedAt: 0,
  error: null,
  inflight: null,
  listeners: new Set(),
};

/** Clears the shared provider cards cache (for tests). */
export function resetProviderCardsCache(): void {
  cache.providers = null;
  cache.cards = null;
  cache.loadedAt = 0;
  cache.primaryHostId = null;
  cache.primaryHostLoadedAt = 0;
  cache.error = null;
  cache.inflight = null;
  cache.listeners.clear();
}

function notifyProviderCards(): void {
  for (const listener of cache.listeners) listener();
}

function loadProviderCards(sdk: ProviderCardsSdk, minAgeMs = 0): Promise<void> {
  if (cache.inflight) return cache.inflight;
  const now = Date.now();
  if (minAgeMs > 0 && cache.loadedAt > 0 && now - cache.loadedAt < minAgeMs) return Promise.resolve();
  let run: Promise<void> | null = null;
  run = (async () => {
    try {
      const hostFresh = cache.primaryHostId !== null && cache.primaryHostLoadedAt > 0 && Date.now() - cache.primaryHostLoadedAt < PRIMARY_HOST_TTL_MS;
      if (!hostFresh) {
        const { primaryHostId } = await sdk.system.config();
        cache.primaryHostId = primaryHostId ?? null;
        cache.primaryHostLoadedAt = Date.now();
      }
      const { providers } = await sdk.system.providerStates(cache.primaryHostId ? { hostId: cache.primaryHostId } : undefined);
      cache.providers = providers;
      cache.cards = providerCards(providers, true);
      cache.loadedAt = Date.now();
      cache.error = null;
    } catch (error) {
      cache.error = error;
      if (cache.providers === null) {
        cache.providers = [];
        cache.cards = [];
      }
    } finally {
      if (cache.inflight === run) cache.inflight = null;
      notifyProviderCards();
    }
  })();
  cache.inflight = run;
  return run;
}

const SIGN_IN_STATES = new Set(["unauthenticated", "expired"]);

export const isReady = (card: Pick<ProviderCard, "status">) => card.status === "ready";
export const canSignIn = (card: Pick<ProviderCard, "status" | "loginCommand">) => !!card.loginCommand && SIGN_IN_STATES.has(card.status);
export const anyReady = (cards: readonly Pick<ProviderCard, "status">[] | null) => !!cards?.some(isReady);

const ORDER = ["claude-code", "codex"];

export function sortCards(cards: readonly ProviderCard[]): ProviderCard[] {
  const rank = (card: ProviderCard) => {
    const known = ORDER.indexOf(card.providerId);
    return known === -1 ? ORDER.length : known;
  };
  return [...cards].sort((a, b) => rank(a) - rank(b) || a.displayName.localeCompare(b.displayName));
}

/**
 * The providers to show: those you can sign in to, and any that is ready
 * without a sign-in (an ACP agent on a local model, OpenCode with its own
 * keys). Without the second kind, a BB whose only ready agents are ACP agents
 * would read as having no model at all, and hide the picker (and Auto).
 */
export function cardsFrom(providers: readonly { providerId: string; displayName: string; status: string; accountEmail?: string | null; loginCommand?: string | null }[]): ProviderCard[] {
  return sortCards(providers
    .filter((each) => !!each.loginCommand || isReady(each))
    .map((each) => ({ providerId: each.providerId, displayName: each.displayName, status: each.status, accountEmail: each.accountEmail ?? null, loginCommand: each.loginCommand ?? null })));
}

/** Whether "Connect a model" is done: a provider you sign in to is ready. A ready agent with no sign-in is listed but doesn't count. */
export function finishesOnboarding(cards: readonly Pick<ProviderCard, "status" | "loginCommand">[] | null): boolean {
  return anyReady(cards?.filter((card) => !!card.loginCommand) ?? null);
}

/** The cards to show: providers with a sign-in, and with `withReadyAgents` also those ready without one. */
export function providerCards(providers: Parameters<typeof cardsFrom>[0], withReadyAgents: boolean): ProviderCard[] {
  return cardsFrom(withReadyAgents ? providers : providers.filter((each) => !!each.loginCommand));
}

/**
 * `withReadyAgents`: also count providers that are ready with no sign-in (for
 * the composer's gate). The first-run "Connect a model" screen leaves it off:
 * an ACP agent with no account check reads as ready as soon as it is
 * installed, which doesn't mean a model is connected.
 */
export function useProviderCards(enabled = true, withReadyAgents = false): ProviderCard[] | null {
  const sdk = useSdk() as unknown as ProviderCardsSdk;
  const [cards, setCards] = useState<ProviderCard[] | null>(() => (cache.providers ? providerCards(cache.providers, withReadyAgents) : null));
  useEffect(() => {
    if (!enabled) return;
    const sync = () => setCards(cache.providers ? providerCards(cache.providers, withReadyAgents) : null);
    cache.listeners.add(sync);
    sync();
    if (cache.providers === null) {
      void loadProviderCards(sdk);
    } else {
      const current = providerCards(cache.providers, withReadyAgents);
      const ttl = anyReady(current) ? PROVIDER_READY_TTL_MS : PROVIDER_POLL_MS;
      if (cache.loadedAt === 0 || Date.now() - cache.loadedAt >= ttl) void loadProviderCards(sdk, ttl);
    }
    return () => { cache.listeners.delete(sync); };
  }, [sdk, enabled, withReadyAgents]);

  const ready = anyReady(cards);
  useEffect(() => {
    if (!enabled || cards === null) return;
    if (!ready) {
      return visiblePoll(() => void loadProviderCards(sdk, PROVIDER_POLL_MS - 100), PROVIDER_POLL_MS);
    }
    if (typeof document === "undefined") return;
    const onVisible = () => {
      if (document.visibilityState === "visible" && Date.now() - cache.loadedAt >= PROVIDER_READY_TTL_MS) {
        void loadProviderCards(sdk, PROVIDER_READY_TTL_MS);
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [sdk, enabled, cards !== null, ready]);

  return cards;
}
