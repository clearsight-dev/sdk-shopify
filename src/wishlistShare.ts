/**
 * The shopper's shared wishlist (0.28.0; on Apptile's shopper service from 0.29.0), behind `useWishlistShare`.
 * One store per provider, so a favourite saved on any screen updates the shared list, not only on the
 * favourites page.
 *
 * - **One share per shopper**, at a link on the store's own site that stays the same
 *   (`https://{store}/pages/wishlist?wishlistshare={code}`). `shareWishlist()` sends this phone's favourites;
 *   the service merges them into the shopper's synced list and keeps a snapshot of the newest
 *   `WISHLIST_SHARE_MAX_ITEMS` the store still sells (product cards, the shopper's first name and photo), and
 *   answers the link.
 * - **It follows the favourites**: while a share exists, a change re-publishes it `WISHLIST_SHARE_DEBOUNCE_MS`
 *   (10 s) after the last change. An empty list isn't published (the service takes 1–100): the page keeps the
 *   last list until there are favourites again, or the shopper stops sharing.
 * - **Loaded on sign-in** (`GET`), and kept per customer in the provider's `storage` with the ids last
 *   published, so a change made just before the app closed (or offline) is published at the next launch.
 * - Writes go one at a time in the order asked, so a stop is never overtaken by an earlier re-publish.
 * - Without a client (the provider has no `profileApi`, or the shopper signed in with a password): `unavailable`, and nothing is sent.
 *
 * Framework-free, with the clock and timers swappable, so the rules are tested without React or waiting
 * (test/shopper-profile.test.mjs).
 */
import type { WishlistShareClient } from './shopper';
import type { WishlistRemoval, WishlistSyncedItem } from './types';
import { featureStatus, numericCustomerId, type ShopperSessionView } from './shopperProfile';
import { syncKey } from './wishlistSync';
import { ShopperError } from './types';
import type { ShopperFeatureStatus, WishlistShare, WishlistStorageAdapter } from './types';

/** How long after the last favourites change a shared list is published again. */
export const WISHLIST_SHARE_DEBOUNCE_MS = 10_000;
/** The most products a shared list holds (the service's limit): the newest favourites. */
export const WISHLIST_SHARE_MAX_ITEMS = 100;
/** @deprecated 0.29.0: a share has no title; it is headed with the shopper's first name. */
export const WISHLIST_SHARE_TITLE_MAX = 60;
/** Each customer's share and the ids last published: this, then their numeric customer id. */
export const WISHLIST_SHARE_STORAGE_PREFIX = 'tile:shopify:wishlistShare:v1:';

const PRODUCT_GID = /^gid:\/\/shopify\/Product\/\d+$/;

/** Product GIDs only, each once, in order, at most `WISHLIST_SHARE_MAX_ITEMS`. */
export function shareableProductIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const id = typeof raw === 'string' ? (/^\d+$/.test(raw) ? `gid://shopify/Product/${raw}` : raw) : '';
    if (!PRODUCT_GID.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length === WISHLIST_SHARE_MAX_ITEMS) break;
  }
  return out;
}

const sameIds = (a: readonly string[] | null, b: readonly string[]) =>
  !!a && a.length === b.length && a.every((id, i) => id === b[i]);

export interface WishlistShareState {
  /** The provider has a `profileApi` and the shopper a Shopify sign-in. */
  available: boolean;
  signedIn: boolean;
  restoring: boolean;
  /** Numeric; whose share `share` is. */
  customerId: string | null;
  share: WishlistShare | null;
  /** Whether a share exists is known for `customerId` (cached or read). */
  known: boolean;
  loading: boolean;
  /** A share or a stop is on its way (not a background re-publish). */
  saving: boolean;
  failed: boolean;
}

export function wishlistShareStatus(s: WishlistShareState): ShopperFeatureStatus {
  return featureStatus(s);
}

export interface WishlistShareStore {
  getState(): WishlistShareState;
  subscribe(listener: () => void): () => void;
  setAvailable(available: boolean): void;
  setSession(session: ShopperSessionView): void;
  /** The favourites' product ids, in their order, after every change (and once at the start). */
  favouritesChanged(productIds: readonly string[]): void;
  /**
   * Publishes the favourites now and answers the link. Rejects `ShopperError` (`empty` with no favourites, or none
   * the store still sells). `title` is ignored from 0.29.0.
   */
  shareWishlist(options?: { title?: string }): Promise<{ url: string }>;
  /** Stops sharing: the link stops working. Rejects `ShopperError`. */
  stopSharing(): Promise<void>;
  /** Reads whether a share exists (`GET`). Rejects `ShopperError`. */
  refresh(): Promise<WishlistShare | null>;
  /** The app came back to the foreground: a re-publish that failed or was cut short is tried again. */
  foreground(): void;
  /** Stops the timer (the provider unmounts). */
  dispose(): void;
  /** Tests: resolves once the storage work and writes started so far are done. */
  settled(): Promise<void>;
}

export interface WishlistShareStoreDeps {
  /** Apptile's shopper service; null when the provider has no `profileApi`. */
  client: () => WishlistShareClient | null;
  /** This phone's favourites and removals, sent with every share (0.29.0). */
  list: () => { items: WishlistSyncedItem[]; removed: WishlistRemoval[] };
  /** The merged list a share answers with, taken as this phone's (0.29.0). */
  applySynced?: (list: { items: WishlistSyncedItem[]; removed: WishlistRemoval[] }) => void;
  storage: () => WishlistStorageAdapter | null;
  debounceMs?: number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  /** A background read or re-publish that failed. */
  onError?: (error: unknown) => void;
}

interface StoredShare {
  customerId: string;
  share: WishlistShare;
  /** The ids last published, in order. */
  ids: string[];
}

function parseStored(raw: string | null, customerId: string): StoredShare | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<StoredShare>;
    if (!value || value.customerId !== customerId || !value.share || typeof value.share.url !== 'string') return null;
    return {
      customerId,
      share: value.share,
      ids: Array.isArray(value.ids) ? value.ids.filter((id): id is string => typeof id === 'string') : [],
    };
  } catch {
    return null;
  }
}

const SIGNED_OUT = {
  signedIn: false,
  customerId: null,
  share: null,
  known: false,
  loading: false,
  saving: false,
  failed: false,
} as const;

export function createWishlistShareStore(deps: WishlistShareStoreDeps): WishlistShareStore {
  const debounceMs = deps.debounceMs ?? WISHLIST_SHARE_DEBOUNCE_MS;
  const setTimer = deps.setTimer ?? ((run: () => void, ms: number) => setTimeout(run, ms));
  const clearTimer = deps.clearTimer ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  let state: WishlistShareState = { ...SIGNED_OUT, available: false, restoring: true };
  const listeners = new Set<() => void>();
  /** Bumped when the customer changes hands. */
  let generation = 0;
  /** Bumped by a stop: a re-publish queued before it doesn't run. */
  let epoch = 0;
  /** The favourites now, as they'd be published. */
  let latest: string[] = [];
  /** The ids the share holds, as far as this device knows; null when it doesn't. */
  let published: string[] | null = null;
  let timer: unknown = null;
  let writes: Promise<unknown> = Promise.resolve();
  let pendingSaves = 0;
  let work: Promise<unknown> = Promise.resolve();

  function publish(patch: Partial<WishlistShareState>) {
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  }

  function track<T>(promise: Promise<T>): Promise<T> {
    work = Promise.all([work, promise.catch(() => undefined)]);
    return promise;
  }

  function cancelTimer() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  }

  function storageKey(customerId: string) {
    return WISHLIST_SHARE_STORAGE_PREFIX + customerId;
  }

  function persist(customerId: string) {
    const s = deps.storage();
    if (!s) return;
    const value: StoredShare | null = state.share ? { customerId, share: state.share, ids: published ?? [] } : null;
    void track(
      Promise.resolve()
        .then(() => (value ? s.setItem(storageKey(customerId), JSON.stringify(value)) : s.removeItem(storageKey(customerId))))
        .catch(() => undefined),
    );
  }

  function forget(customerId: string | null) {
    const s = deps.storage();
    if (!s || !customerId) return;
    void track(Promise.resolve().then(() => s.removeItem(storageKey(customerId))).catch(() => undefined));
  }

  /** Writes one at a time, in the order asked. */
  function enqueue<T>(write: () => Promise<T>): Promise<T> {
    const run = writes.then(write);
    writes = run.catch(() => undefined);
    return track(run);
  }

  /** Starts (or restarts) the countdown to a re-publish, when there is something new to publish. */
  function schedule() {
    if (!state.share || !state.available || !state.signedIn || latest.length === 0 || sameIds(published, latest)) {
      cancelTimer();
      return;
    }
    cancelTimer();
    timer = setTimer(() => {
      timer = null;
      republish();
    }, debounceMs);
  }

  function republish() {
    const client = deps.client();
    const ids = latest;
    const customerId = state.customerId;
    if (!client || !state.share || !customerId || ids.length === 0 || sameIds(published, ids)) return;
    const mine = generation;
    const myEpoch = epoch;
    void enqueue(async () => {
      // Stopped, or signed out, while it waited.
      if (mine !== generation || myEpoch !== epoch || !state.share) return;
      try {
        const sent = deps.list();
        const { share, list } = await client.putShare(sent);
        if (mine !== generation || myEpoch !== epoch) return;
        published = ids;
        publish({ share });
        persist(customerId);
        if (list && syncKey(deps.list()) === syncKey(sent)) deps.applySynced?.(list);
      } catch (error) {
        // Tried again on the next change, or when the app comes back to the foreground.
        deps.onError?.(error);
      }
      // Favourites that changed while it was on its way.
      if (mine === generation && myEpoch === epoch && timer === null) schedule();
    });
  }

  function load(customerId: string, mine: number) {
    void track((async () => {
      const s = deps.storage();
      let stored: StoredShare | null = null;
      if (s) {
        try {
          stored = parseStored((await Promise.resolve(s.getItem(storageKey(customerId)))) ?? null, customerId);
        } catch {
          stored = null;
        }
      }
      if (mine !== generation) return;
      if (stored && !state.known) {
        published = stored.ids;
        publish({ share: stored.share, known: true });
      }
      if (state.available) await refresh().catch((error) => deps.onError?.(error));
    })());
  }

  function refresh(): Promise<WishlistShare | null> {
    const client = state.available ? deps.client() : null;
    if (!client) return Promise.reject(new ShopperError('unavailable', 'No profileApi, or not a Shopify sign-in'));
    const customerId = state.customerId;
    if (!state.signedIn || !customerId) return Promise.reject(new ShopperError('unauthorized', 'No signed-in shopper'));
    const mine = generation;
    publish({ loading: true });
    return track(client.getShare().then(
      (share) => {
        if (mine !== generation) return state.share;
        if (!share) {
          published = null;
          publish({ share: null, known: true, loading: false, failed: false });
          forget(customerId);
          return null;
        }
        // Shared from another install: what it holds isn't known here, so only the next change publishes.
        if (published === null) published = latest;
        publish({ share, known: true, loading: false, failed: false });
        persist(customerId);
        // A change this device made that never reached the share (offline, or the app closed first).
        schedule();
        return share;
      },
      (error: unknown) => {
        if (mine === generation) publish({ loading: false, failed: !state.known });
        throw error;
      },
    ));
  }

  /** `saving` while a share or a stop the shopper asked for is on its way. */
  function saving<T>(promise: Promise<T>): Promise<T> {
    pendingSaves += 1;
    publish({ saving: true });
    const finish = () => {
      pendingSaves -= 1;
      if (pendingSaves === 0 && state.saving) publish({ saving: false });
    };
    return promise.then(
      (value) => {
        finish();
        return value;
      },
      (error) => {
        finish();
        throw error;
      },
    );
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    setAvailable(available) {
      if (available === state.available) return;
      publish({ available });
      if (!available) cancelTimer();
      else if (state.signedIn && state.customerId) refresh().catch((error) => deps.onError?.(error));
    },
    setSession(session) {
      if (!session.signedIn) {
        if (session.restoring) {
          if (!state.restoring || state.signedIn) publish({ ...SIGNED_OUT, restoring: true });
          return;
        }
        const previous = state.customerId;
        cancelTimer();
        generation += 1;
        epoch += 1;
        published = null;
        if (state.signedIn || state.restoring || previous) publish({ ...SIGNED_OUT, restoring: false });
        // The share stays on the backend (the shopper didn't stop it); this device forgets it.
        forget(previous);
        return;
      }
      const id = numericCustomerId(session.customerId);
      if (!id || id === state.customerId) {
        if (!state.signedIn || state.restoring !== session.restoring) publish({ signedIn: true, restoring: session.restoring });
        return;
      }
      cancelTimer();
      generation += 1;
      epoch += 1;
      published = null;
      publish({ ...SIGNED_OUT, signedIn: true, restoring: session.restoring, customerId: id });
      load(id, generation);
    },
    favouritesChanged(productIds) {
      latest = shareableProductIds(productIds);
      schedule();
    },
    shareWishlist() {
      const client = state.available ? deps.client() : null;
      if (!client) return Promise.reject(new ShopperError('unavailable', 'No profileApi, or not a Shopify sign-in'));
      const customerId = state.customerId;
      if (!state.signedIn || !customerId) return Promise.reject(new ShopperError('unauthorized', 'No signed-in shopper'));
      const ids = latest;
      if (ids.length === 0) return Promise.reject(new ShopperError('empty', 'There are no favourites to share'));
      cancelTimer();
      const mine = generation;
      return saving(enqueue(async () => {
        if (mine !== generation) throw new ShopperError('unauthorized', 'The shopper signed out');
        const sent = deps.list();
        const { share, list } = await client.putShare(sent);
        if (mine === generation) {
          published = ids;
          publish({ share, known: true, failed: false });
          persist(customerId);
          // Not when the favourites changed meanwhile: that change would be undone (the sync sends it).
          if (list && syncKey(deps.list()) === syncKey(sent)) deps.applySynced?.(list);
          // Favourites that changed while it was on its way.
          schedule();
        }
        return { url: share.url };
      }));
    },
    stopSharing() {
      const client = state.available ? deps.client() : null;
      if (!client) return Promise.reject(new ShopperError('unavailable', 'No profileApi, or not a Shopify sign-in'));
      const customerId = state.customerId;
      if (!state.signedIn || !customerId) return Promise.reject(new ShopperError('unauthorized', 'No signed-in shopper'));
      cancelTimer();
      epoch += 1;
      const mine = generation;
      return saving(enqueue(async () => {
        if (mine !== generation) throw new ShopperError('unauthorized', 'The shopper signed out');
        await client.deleteShare();
        if (mine === generation) {
          published = null;
          publish({ share: null, known: true, failed: false });
          forget(customerId);
        }
      }));
    },
    refresh,
    foreground() {
      if (timer === null) schedule();
    },
    dispose() {
      cancelTimer();
    },
    settled: async () => {
      for (;;) {
        const seen = work;
        await seen;
        await Promise.resolve();
        if (seen === work) return;
      }
    },
  };
}
