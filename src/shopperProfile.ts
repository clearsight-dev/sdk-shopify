/**
 * The signed-in shopper's profile photo (0.28.0), behind `useShopperProfile`. One store per provider, shared by
 * every caller (the account header, Edit Profile, the live SDK's comments).
 *
 * - **Read from Shopify**: the customer metafield `apptile.profile_photo` comes with the session's own profile
 *   (`Customer.profilePhoto`, both kinds of session), so signing in brings the photo with no extra call. A
 *   refresh reads the metafield alone.
 * - **Cached per customer** in the provider's `storage`, so the photo shows at launch before any request. While
 *   a stored session is restored (or offline at launch, the profile not loaded yet), the last customer's cache
 *   is shown; once the session's customer is known, only that customer's is.
 * - **Refreshed** on sign-in and when the app comes back to the foreground, at most once every
 *   `SHOPPER_PROFILE_REFRESH_MS` (10 minutes).
 * - **Written** through the photo service (`profileApi`); its answer is the photo at once. Without a writer,
 *   writes reject `unavailable` and reading still works.
 * - **Cleared on sign-out**, from memory and storage.
 *
 * Framework-free: the provider hands it the session, the reader and the foreground, so the rules are tested
 * without React (test/shopper-profile.test.mjs).
 */
import type { ProfilePhotoClient } from './shopper';
import { ShopperError } from './types';
import type { ShopperFeatureStatus, ShopperPhoto, WishlistStorageAdapter } from './types';

/** The least time between two reads of the photo, unless a caller forces one. */
export const SHOPPER_PROFILE_REFRESH_MS = 10 * 60_000;
/** Each customer's cached photo: this, then their numeric customer id. */
export const SHOPPER_PROFILE_STORAGE_PREFIX = 'tile:shopify:shopperProfile:v1:';
/** The customer whose cache is shown while a stored session is restored at launch. */
export const SHOPPER_PROFILE_CURRENT_KEY = `${SHOPPER_PROFILE_STORAGE_PREFIX}current`;

/** `gid://shopify/Customer/123` (or `123`) → `123`; null for anything else. */
export function numericCustomerId(id: string | null | undefined): string | null {
  if (!id) return null;
  const match = /(?:^|\/)(\d{1,20})$/.exec(id.trim());
  return match ? match[1] : null;
}

/** What the session says, as the provider hands it over. */
export interface ShopperSessionView {
  signedIn: boolean;
  /** A stored session is still being read at launch. */
  restoring: boolean;
  /** The session's customer (`gid://shopify/Customer/…`); null until the profile has loaded. */
  customerId: string | null;
  /** The photo the session's profile carried (`Customer.profilePhoto`); undefined when it didn't say. */
  photo?: ShopperPhoto | null;
}

export interface ShopperProfileState {
  /** The provider has a `profileApi`: `setPhoto` and `removePhoto` can work. */
  canEdit: boolean;
  signedIn: boolean;
  restoring: boolean;
  /** Numeric; whose photo `photo` is. */
  customerId: string | null;
  photo: ShopperPhoto | null;
  /** `photo` is known for `customerId` (cached or read). */
  known: boolean;
  /** A read is on its way. */
  loading: boolean;
  /** An upload or removal is on its way. */
  saving: boolean;
  /** The last read failed with nothing known. */
  failed: boolean;
}

/** `ShopperFeatureStatus` for a state (shared with the wishlist share). */
export function featureStatus(s: {
  available: boolean;
  signedIn: boolean;
  restoring: boolean;
  known: boolean;
  saving: boolean;
  failed: boolean;
}): ShopperFeatureStatus {
  if (!s.available) return 'unavailable';
  if (!s.signedIn) return s.restoring ? 'loading' : 'signedOut';
  if (s.saving) return 'saving';
  if (s.known) return 'ready';
  return s.failed ? 'failed' : 'loading';
}

export interface ShopperProfileStore {
  getState(): ShopperProfileState;
  subscribe(listener: () => void): () => void;
  /** Whether the provider has a `profileApi` now. */
  setCanEdit(canEdit: boolean): void;
  /** After every session change: sign-in, the profile loading or re-read, sign-out. */
  setSession(session: ShopperSessionView): void;
  /** Reads the photo now, unless one was read in the last 10 minutes (`force` skips that). Rejects `ShopperError`. */
  refresh(options?: { force?: boolean }): Promise<ShopperPhoto | null>;
  /** The app came back to the foreground: reads the photo if the last read is 10 minutes old. Never rejects. */
  foreground(): void;
  /** Uploads a photo from the device and makes it the shopper's. Rejects `ShopperError`. */
  setPhoto(localUri: string, mimeType?: string): Promise<ShopperPhoto>;
  /** Removes the shopper's photo. Rejects `ShopperError`. */
  removePhoto(): Promise<void>;
  /** Tests: resolves once the storage reads and writes started so far are done. */
  settled(): Promise<void>;
}

export interface ShopperProfileStoreDeps {
  /** Reads the signed-in customer's photo metafield from Shopify. Throws when it can't. */
  read: () => Promise<{ customerId: string | null; photo: ShopperPhoto | null }>;
  /** The photo service; null when the provider has no `profileApi`. */
  writer: () => ProfilePhotoClient | null;
  /** The provider's `storage`, for the cache. */
  storage: () => WishlistStorageAdapter | null;
  now?: () => number;
  /** A background read that failed. */
  onError?: (error: unknown) => void;
}

interface CachedProfile {
  customerId: string;
  photo: ShopperPhoto | null;
  /** When it was read, epoch ms. */
  fetchedAt: number;
}

function parseCache(raw: string | null | undefined, customerId: string): CachedProfile | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<CachedProfile>;
    if (!value || value.customerId !== customerId) return null;
    const photo = value.photo && typeof value.photo === 'object' && typeof value.photo.pic === 'string' ? value.photo : null;
    return { customerId, photo, fetchedAt: typeof value.fetchedAt === 'number' ? value.fetchedAt : 0 };
  } catch {
    return null;
  }
}

const SIGNED_OUT = {
  signedIn: false,
  customerId: null,
  photo: null,
  known: false,
  loading: false,
  saving: false,
  failed: false,
} as const;

const unavailable = () => new ShopperError('unavailable', 'ShopifyProvider has no profileApi');
const signedOut = () => new ShopperError('unauthorized', 'No signed-in shopper');

export function createShopperProfileStore(deps: ShopperProfileStoreDeps): ShopperProfileStore {
  const now = deps.now ?? Date.now;
  let state: ShopperProfileState = { ...SIGNED_OUT, canEdit: false, restoring: true };
  const listeners = new Set<() => void>();
  /** Bumped when the customer changes hands: work for the previous one is dropped. */
  let generation = 0;
  /** The last read of the photo (attempted, or the profile's), for the 10-minute floor. */
  let lastReadAt = 0;
  /** Writes landed so far: a read that started before one is older than the write's answer. */
  let writesLanded = 0;
  /**
   * The photo the session's profile last carried (`pic`, `''` for none). Only a change counts: a profile read
   * before an upload still carries the old photo, and must not put it back.
   */
  let profilePhotoKey: string | undefined;
  let inFlight: Promise<ShopperPhoto | null> | null = null;
  /** The launch fallback (the last customer's cache while restoring) is used once, and never after a sign-out. */
  let fallbackUsed = false;
  /** Uploads and removals, one at a time, in the order asked. */
  let writes: Promise<unknown> = Promise.resolve();
  let pendingWrites = 0;
  /** Storage work started, for `settled`. */
  let storageWork: Promise<unknown> = Promise.resolve();

  function publish(patch: Partial<ShopperProfileState>) {
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  }

  function track<T>(work: Promise<T>): Promise<T> {
    storageWork = Promise.all([storageWork, work.catch(() => undefined)]);
    return work;
  }

  async function readItem(key: string): Promise<string | null> {
    const s = deps.storage();
    if (!s) return null;
    try {
      return (await Promise.resolve(s.getItem(key))) ?? null;
    } catch {
      return null;
    }
  }

  function writeItem(key: string, value: string | null): Promise<void> {
    const s = deps.storage();
    if (!s) return Promise.resolve();
    return track(
      Promise.resolve()
        .then(() => (value === null ? s.removeItem(key) : s.setItem(key, value)))
        .then(() => undefined, () => undefined),
    );
  }

  function saveCache(customerId: string, photo: ShopperPhoto | null, fetchedAt: number) {
    const entry: CachedProfile = { customerId, photo, fetchedAt };
    void writeItem(SHOPPER_PROFILE_STORAGE_PREFIX + customerId, JSON.stringify(entry));
    void writeItem(SHOPPER_PROFILE_CURRENT_KEY, customerId);
  }

  /** Every cached photo this device holds for a shopper who signed out: theirs and the launch pointer's. */
  function clearCache(previous: string | null) {
    void track((async () => {
      const pointed = await readItem(SHOPPER_PROFILE_CURRENT_KEY);
      const ids = new Set([previous, pointed].filter((id): id is string => !!id && /^\d+$/.test(id)));
      await Promise.all([...ids].map((id) => writeItem(SHOPPER_PROFILE_STORAGE_PREFIX + id, null)));
      await writeItem(SHOPPER_PROFILE_CURRENT_KEY, null);
    })());
  }

  /** The photo the session's profile carried, when it changed: as good as a read, made just now. */
  function takeProfilePhoto(customerId: string, photo: ShopperPhoto | null | undefined): boolean {
    if (photo === undefined) return false;
    const key = photo ? photo.pic : '';
    if (key === profilePhotoKey) return state.known;
    profilePhotoKey = key;
    const at = now();
    lastReadAt = at;
    publish({ photo, known: true, failed: false });
    saveCache(customerId, photo, at);
    return true;
  }

  /** Shows `customerId`'s cached photo, then reads it if the cache is 10 minutes old. */
  function adopt(customerId: string, mine: number, { readAfter }: { readAfter: boolean }) {
    void track((async () => {
      const cached = parseCache(await readItem(SHOPPER_PROFILE_STORAGE_PREFIX + customerId), customerId);
      if (mine !== generation) return;
      // The profile's photo or a read that already answered for this customer is newer than the cache.
      if (cached && !state.known) {
        lastReadAt = Math.max(lastReadAt, cached.fetchedAt);
        publish({ photo: cached.photo, known: true, failed: false });
      }
      if (readAfter) {
        void writeItem(SHOPPER_PROFILE_CURRENT_KEY, customerId);
        refresh().catch((error) => deps.onError?.(error));
      }
    })());
  }

  /** The launch fallback: the customer the last session cached, shown while the session restores. */
  function adoptLastCustomer(mine: number) {
    void track((async () => {
      const pointed = await readItem(SHOPPER_PROFILE_CURRENT_KEY);
      if (mine !== generation || !pointed || !/^\d+$/.test(pointed)) return;
      // The session's own customer arrived meanwhile.
      if (state.customerId) return;
      publish({ customerId: pointed });
      adopt(pointed, mine, { readAfter: false });
    })());
  }

  function setSession(session: ShopperSessionView) {
    if (!session.signedIn) {
      if (session.restoring) {
        if (!state.restoring || state.signedIn) publish({ ...SIGNED_OUT, restoring: true });
        return;
      }
      const previous = state.customerId;
      const changed = state.signedIn || state.restoring || previous !== null;
      generation += 1;
      inFlight = null;
      fallbackUsed = true;
      lastReadAt = 0;
      profilePhotoKey = undefined;
      if (changed) publish({ ...SIGNED_OUT, restoring: false });
      // On every signed-out state, launch included: a session that ended while the app was closed.
      clearCache(previous);
      return;
    }

    const id = numericCustomerId(session.customerId);
    if (!id) {
      // Signed in, the profile not loaded yet: at launch, the last customer's cache (once).
      const first = !state.signedIn;
      if (first || state.restoring !== session.restoring) publish({ signedIn: true, restoring: session.restoring });
      if (first && !fallbackUsed) {
        fallbackUsed = true;
        adoptLastCustomer(generation);
      }
      return;
    }

    fallbackUsed = true;
    if (id === state.customerId) {
      // The launch fallback's customer, now confirmed by the session; or the profile read again.
      const confirming = !state.signedIn || !lastReadAt;
      if (!state.signedIn || state.restoring !== session.restoring) publish({ signedIn: true, restoring: session.restoring });
      if (takeProfilePhoto(id, session.photo)) return;
      if (confirming && !inFlight && now() - lastReadAt >= SHOPPER_PROFILE_REFRESH_MS) {
        void writeItem(SHOPPER_PROFILE_CURRENT_KEY, id);
        refresh().catch((error) => deps.onError?.(error));
      }
      return;
    }

    // Signed in, or another account: this customer's own photo, never another's. The one before signed out
    // in effect, so their cache goes (the launch fallback's customer included).
    if (state.customerId) void writeItem(SHOPPER_PROFILE_STORAGE_PREFIX + state.customerId, null);
    generation += 1;
    inFlight = null;
    lastReadAt = 0;
    profilePhotoKey = undefined;
    publish({ ...SIGNED_OUT, signedIn: true, restoring: session.restoring, customerId: id });
    // The profile brought the photo: nothing to read.
    if (takeProfilePhoto(id, session.photo)) return;
    adopt(id, generation, { readAfter: true });
  }

  function refresh(options?: { force?: boolean }): Promise<ShopperPhoto | null> {
    if (!state.signedIn) return Promise.reject(signedOut());
    if (inFlight) return inFlight;
    const customerId = state.customerId;
    // Signed in before the profile loaded: whose photo it would be isn't known yet.
    if (!customerId) return Promise.resolve(state.photo);
    if (!options?.force && state.known && now() - lastReadAt < SHOPPER_PROFILE_REFRESH_MS) return Promise.resolve(state.photo);
    const mine = generation;
    const writesBefore = writesLanded;
    lastReadAt = now();
    publish({ loading: true });
    const run = deps
      .read()
      .then((answer) => {
        if (mine !== generation) return state.photo;
        if (numericCustomerId(answer.customerId) !== customerId) {
          // Another customer's token, or none: never show their photo as this shopper's.
          throw new ShopperError('unauthorized', 'The photo read answered for another customer');
        }
        if (writesLanded !== writesBefore) {
          // A write landed after this read started: its answer is the newer photo.
          publish({ loading: false });
          return state.photo;
        }
        const readAt = now();
        lastReadAt = readAt;
        publish({ photo: answer.photo, known: true, loading: false, failed: false });
        saveCache(customerId, answer.photo, readAt);
        return answer.photo;
      })
      .catch((error: unknown) => {
        if (mine === generation) {
          // Nothing known yet: the next ask tries again at once.
          if (!state.known) lastReadAt = 0;
          publish({ loading: false, failed: !state.known });
        }
        throw error instanceof ShopperError ? error : new ShopperError('network', `Couldn't read the photo: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        if (inFlight === run) inFlight = null;
      });
    inFlight = run;
    return run;
  }

  /** Queues a write behind the others; `saving` while any is on its way. */
  function write<T>(work: (client: ProfilePhotoClient, mine: number) => Promise<T>): Promise<T> {
    const client = deps.writer();
    if (!client) return Promise.reject(unavailable());
    if (!state.signedIn) return Promise.reject(signedOut());
    const mine = generation;
    pendingWrites += 1;
    publish({ saving: true });
    const run = writes.then(() => {
      if (mine !== generation) throw signedOut();
      return work(client, mine);
    });
    writes = run.catch(() => undefined);
    const finish = () => {
      pendingWrites -= 1;
      if (pendingWrites === 0 && state.saving) publish({ saving: false });
    };
    return run.then(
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

  /** A write's answer as the photo now, for the customer it was made for. */
  function applyWritten(photo: ShopperPhoto | null, mine: number) {
    if (mine !== generation) return;
    // Signed in before the profile loaded: the photo's own key says whose it is.
    const customerId = state.customerId ?? (photo ? photo.pic.split('/')[1] : null);
    const at = now();
    writesLanded += 1;
    lastReadAt = at;
    publish({ photo, known: true, failed: false, customerId });
    if (customerId) saveCache(customerId, photo, at);
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    setCanEdit(canEdit) {
      if (canEdit !== state.canEdit) publish({ canEdit });
    },
    setSession,
    refresh,
    foreground() {
      if (!state.signedIn || !state.customerId || inFlight) return;
      if (now() - lastReadAt < SHOPPER_PROFILE_REFRESH_MS) return;
      refresh().catch((error) => deps.onError?.(error));
    },
    setPhoto(localUri, mimeType) {
      return write(async (client, mine) => {
        const photo = await client.uploadPhoto(localUri, mimeType);
        applyWritten(photo, mine);
        return photo;
      });
    },
    removePhoto() {
      return write(async (client, mine) => {
        await client.removePhoto();
        applyWritten(null, mine);
      });
    },
    settled: async () => {
      // Work can start more work (a read after the cache): wait until nothing new started.
      for (;;) {
        const seen = storageWork;
        await seen;
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (seen === storageWork) return;
      }
    },
  };
}
