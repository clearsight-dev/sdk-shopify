/**
 * Favourites synced to the shopper's account (0.29.0), so they follow a shopper to every device they sign in on.
 * One store per provider; `ShopifyProvider` connects it to the favourites and the session.
 *
 * - The favourites stay on the device (`wishlist.ts`), and work signed out exactly as before.
 * - **Signed in with Shopify**: on sign-in, and `WISHLIST_SYNC_DEBOUNCE_MS` (2 s) after the last change, this
 *   phone's whole list and its removals go to Apptile's shopper service, which merges them with the list stored
 *   on the customer (product by product, the latest add or removal wins) and answers the result, which becomes
 *   this phone's list. Coming back to the foreground syncs again when the last sync is 5 minutes old.
 * - Nothing syncs until the favourites have been read from the device (the first `changed()` after that starts it).
 * - One sync at a time; a change made while one is on its way is sent after it. An answer to a list that changed
 *   while it was on its way isn't taken (it would undo that change): the next sync sends the new list instead.
 * - A store that can't keep favourites (`unavailable`), or a token the service refused (`unauthorized`), stops
 *   syncing until the next sign-in; anything else is tried again on the next change or foreground.
 *
 * Framework-free, with the clock and timers swappable, so the rules are tested without React or waiting.
 */
import type { WishlistSyncClient } from './shopper';
import { numericCustomerId, type ShopperSessionView } from './shopperProfile';
import { ShopperError } from './types';
import type { WishlistRemoval, WishlistSyncedItem } from './types';

export const WISHLIST_SYNC_DEBOUNCE_MS = 2_000;
/** Back in the foreground, a sync older than this is done again (another device may have changed the list). */
export const WISHLIST_SYNC_STALE_MS = 5 * 60_000;

type SyncList = { items: WishlistSyncedItem[]; removed: WishlistRemoval[] };

export interface WishlistSyncState {
  available: boolean;
  signedIn: boolean;
  customerId: string | null;
  syncing: boolean;
  /** ms epoch of the last sync that came back, this session. */
  lastSyncedAt: number | null;
  /** The service won't keep this shopper's favourites (store not set up, or token refused) until the next sign-in. */
  stopped: boolean;
}

export interface WishlistSyncStore {
  getState(): WishlistSyncState;
  subscribe(listener: () => void): () => void;
  /** The provider has a `profileApi` and the session is a Shopify sign-in. */
  setAvailable(available: boolean): void;
  setSession(session: ShopperSessionView): void;
  /** The favourites changed on this phone (also called after a synced list was taken: that is told apart). */
  changed(): void;
  foreground(): void;
  /** Syncs now. Rejects `ShopperError`. */
  syncNow(): Promise<void>;
  dispose(): void;
  /** Tests: resolves once the syncs started so far are done. */
  settled(): Promise<void>;
}

export interface WishlistSyncStoreDeps {
  client: () => WishlistSyncClient | null;
  /** The favourites have been read from the device: nothing syncs before, or an empty list would go up. */
  ready: () => boolean;
  /** This phone's favourites and removals. */
  list: () => SyncList;
  /** Takes a merged list as this phone's. */
  apply: (list: SyncList) => Promise<unknown>;
  debounceMs?: number;
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  onError?: (error: unknown) => void;
}

/** What a list holds, to tell a real change from the one a synced list made. */
export function syncKey(list: SyncList): string {
  return `${list.items.map((item) => `${item.productId}@${item.addedAt}`).join(',')}|${list.removed
    .map((removal) => `${removal.productId}@${removal.at}`)
    .join(',')}`;
}

export function createWishlistSyncStore(deps: WishlistSyncStoreDeps): WishlistSyncStore {
  const debounceMs = deps.debounceMs ?? WISHLIST_SYNC_DEBOUNCE_MS;
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? ((run: () => void, ms: number) => setTimeout(run, ms));
  const clearTimer = deps.clearTimer ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  let state: WishlistSyncState = {
    available: false,
    signedIn: false,
    customerId: null,
    syncing: false,
    lastSyncedAt: null,
    stopped: false,
  };
  const listeners = new Set<() => void>();
  /** Bumped when the customer changes hands: a sync on its way for the last one is dropped. */
  let generation = 0;
  /** The list as it stood after the last sync: a change back to it isn't sent. */
  let syncedKey: string | null = null;
  let timer: unknown = null;
  let running: Promise<void> | null = null;
  let again = false;
  let work: Promise<unknown> = Promise.resolve();

  function publish(patch: Partial<WishlistSyncState>) {
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  }

  function cancelTimer() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  }

  const canSync = () => state.available && state.signedIn && !!state.customerId && !state.stopped && deps.ready() && !!deps.client();

  function schedule() {
    cancelTimer();
    if (!canSync()) return;
    timer = setTimer(() => {
      timer = null;
      void sync().catch((error) => deps.onError?.(error));
    }, debounceMs);
  }

  function sync(): Promise<void> {
    if (running) {
      again = true;
      return running;
    }
    const client = deps.client();
    if (!client || !canSync()) return Promise.resolve();
    cancelTimer();
    const mine = generation;
    publish({ syncing: true });
    const run = (async () => {
      try {
        const sent = deps.list();
        const sentKey = syncKey(sent);
        const answer = await client.putWishlist(sent);
        if (mine !== generation) return;
        // Changed meanwhile: taking the answer would drop that change. The service has what was sent; send again.
        if (syncKey(deps.list()) !== sentKey) {
          again = true;
          return;
        }
        await deps.apply(answer.list);
        if (mine !== generation) return;
        syncedKey = syncKey(deps.list());
        publish({ lastSyncedAt: now() });
      } catch (error) {
        if (mine === generation && error instanceof ShopperError && (error.code === 'unavailable' || error.code === 'unauthorized')) {
          publish({ stopped: true });
        }
        throw error;
      } finally {
        // A sign-in meanwhile cleared it, and another customer's sync may be running now.
        if (mine === generation) {
          running = null;
          publish({ syncing: false });
        }
        if (again && mine === generation) {
          again = false;
          schedule();
        }
      }
    })();
    running = run;
    work = Promise.all([work, run.catch(() => undefined)]);
    return run;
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
      else if (state.signedIn && state.customerId) void sync().catch((error) => deps.onError?.(error));
    },
    setSession(session) {
      const id = session.signedIn ? numericCustomerId(session.customerId) : null;
      if (session.signedIn && (!id || id === state.customerId)) {
        if (!state.signedIn) publish({ signedIn: true });
        return;
      }
      if (!session.signedIn && session.restoring) return;
      cancelTimer();
      generation += 1;
      syncedKey = null;
      again = false;
      running = null;
      publish({ signedIn: !!id, customerId: id, syncing: false, lastSyncedAt: null, stopped: false });
      if (id) void sync().catch((error) => deps.onError?.(error));
    },
    changed() {
      if (!canSync()) return;
      if (syncedKey !== null && syncKey(deps.list()) === syncedKey) return;
      if (running) {
        again = true;
        return;
      }
      schedule();
    },
    foreground() {
      if (!canSync() || running || timer !== null) return;
      const stale = state.lastSyncedAt === null || now() - state.lastSyncedAt >= WISHLIST_SYNC_STALE_MS;
      const unsent = syncedKey !== null && syncKey(deps.list()) !== syncedKey;
      if (stale || unsent) void sync().catch((error) => deps.onError?.(error));
    },
    syncNow() {
      if (!deps.client() || !state.available) return Promise.reject(new ShopperError('unavailable', 'ShopifyProvider has no profileApi'));
      if (!state.signedIn || !state.customerId) return Promise.reject(new ShopperError('unauthorized', 'No signed-in shopper'));
      if (!deps.ready()) return Promise.resolve();
      return sync();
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
