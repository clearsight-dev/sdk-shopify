// The wishlist: products a shopper saved, newest first, kept on the device by `storedList` (the
// storage rules, shared with the waitlist). Each entry is a superset of every shape the key has held,
// so whatever reads it finds what it expects:
//   - `productId`, `basic`, `addedAt`: sdk-shopify up to 0.8, which an older bundle (an OTA rollback)
//     still reads;
//   - `id` (the numeric product id) and `handle`: Apptile's engine, whose key an app migrating from it
//     keeps using;
//   - `product`: the product as last fetched, trimmed, so the list draws offline (`null`: gone).
// Init reads it, merges any `migrateFrom` keys once, shows it at once, then refreshes the products in
// the background. A refresh that fails keeps what was stored.
//
// Removals (0.29.0) are kept beside it (`{storageKey}:removed`): which favourites were taken away and when,
// so a signed-in shopper's synced list (wishlistSync.ts) doesn't bring back one removed here. A product the
// store no longer has, dropped by `refresh`, counts as removed too.
import { request, getConfig } from './client';
import { normalizeProduct } from './products';
import { peekProduct, rememberProducts } from './productStore';
import { nodesAsProductsQuery } from './queries';
import { createStoredList } from './storedList';
import type {
  Product,
  ShopifyWishlistAPI,
  WishlistChangeListener,
  WishlistInitOptions,
  WishlistItem,
  WishlistRefreshOptions,
  WishlistRemoval,
  WishlistStorageAdapter,
  WishlistSyncedItem,
} from './types';

const DEFAULT_STORAGE_KEY = 'tile:shopify:wishlist:v1';
const DEFAULT_BATCH_SIZE = 100;
const MAX_REMOVALS = 300;
const REMOVAL_KEPT_MS = 90 * 24 * 60 * 60 * 1000;
const PRODUCT_GID = 'gid://shopify/Product/';

interface WishlistState {
  ready: boolean;
  items: WishlistItem[];
  index: Map<string, number>;    // productId → items[] index
  batchSize: number;
  /** Lazy (`hydrateOnInit: false`): the saved products haven't been read from the store since `init`. */
  unreadSinceInit: boolean;
  listeners: Set<WishlistChangeListener>;
  /** Newest first. */
  removed: WishlistRemoval[];
  removedStorage: WishlistStorageAdapter | null;
  removedKey: string;
}

const state: WishlistState = {
  ready: false,
  items: [],
  index: new Map(),
  batchSize: DEFAULT_BATCH_SIZE,
  unreadSinceInit: false,
  listeners: new Set(),
  removed: [],
  removedStorage: null,
  removedKey: `${DEFAULT_STORAGE_KEY}:removed`,
};

function defaultStorage(): WishlistStorageAdapter | null {
  if (typeof globalThis !== 'undefined' && typeof (globalThis as any).localStorage !== 'undefined') {
    return (globalThis as any).localStorage as WishlistStorageAdapter;
  }
  return null;
}

/** Apptile's engine kept the numeric id; everything else here is the GID. */
function toProductGid(id: string): string {
  return /^\d+$/.test(id) ? `${PRODUCT_GID}${id}` : id;
}

function numericId(gid: string): string {
  return gid.startsWith(PRODUCT_GID) ? gid.slice(PRODUCT_GID.length) : gid;
}

function isStoredProduct(v: unknown, productId: string): v is Product {
  const p = v as Partial<Product> | null;
  return !!p && typeof p === 'object' && p.id === productId && typeof p.handle === 'string' && !!p.priceRange;
}

/** A product saved before 0.20.0 has no `rating`: none until the refresh reads it, never undefined. */
function withRating(p: Product): Product {
  return p.rating === undefined ? { ...p, rating: null } : p;
}

/**
 * What is kept of a product: everything a card and a product page's instant view use, without the
 * gallery (images past the first, media), which a product page fetches anyway. `hasVideo` stays.
 */
function trimProduct(p: Product): Product {
  return { ...p, images: p.images.slice(0, 1), media: [], mediaContentTypes: [] };
}

const stored = createStoredList<WishlistItem>({
  idOf: (item) => item.productId,
  addedAt: (item) => item.addedAt,
  read(v) {
    if (!v || typeof v !== 'object') return null;
    const e = v as Record<string, unknown>;
    const rawId =
      typeof e.productId === 'string' ? e.productId : typeof e.id === 'string' || typeof e.id === 'number' ? String(e.id) : '';
    if (!rawId) return null;
    const productId = toProductGid(rawId);
    const basic: WishlistItem['basic'] = e.basic && typeof e.basic === 'object' ? { ...(e.basic as WishlistItem['basic']) } : {};
    if (!basic.handle && typeof e.handle === 'string') basic.handle = e.handle;
    const product = e.product === null ? null : isStoredProduct(e.product, productId) ? withRating(e.product) : undefined;
    return { productId, basic, addedAt: typeof e.addedAt === 'number' ? e.addedAt : 0, product };
  },
  write(item, details) {
    const entry: Record<string, unknown> = {
      productId: item.productId,
      id: numericId(item.productId),
      handle: item.basic.handle ?? item.product?.handle,
      basic: item.basic,
      addedAt: item.addedAt,
    };
    if (item.product === null) entry.product = null;
    else if (details !== undefined) entry.product = details;
    return entry;
  },
  detailsOf: (item) => (item.product ? trimProduct(item.product) : undefined),
});

async function saveToStorage(): Promise<boolean> {
  return stored.save(state.items);
}

function readRemovals(raw: string | null): WishlistRemoval[] {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    const since = Date.now() - REMOVAL_KEPT_MS;
    return value
      .filter((r): r is WishlistRemoval => !!r && typeof r.productId === 'string' && typeof r.at === 'number' && r.at > since)
      .slice(0, MAX_REMOVALS);
  } catch {
    return [];
  }
}

async function saveRemovals(): Promise<void> {
  const s = state.removedStorage;
  if (!s) return;
  try {
    await s.setItem(state.removedKey, JSON.stringify(state.removed));
  } catch {
    // Kept in memory; the next save tries again.
  }
}

function noteRemovals(productIds: string[], at = Date.now()): void {
  if (!productIds.length) return;
  const ids = new Set(productIds);
  state.removed = [...productIds.map((productId) => ({ productId, at })), ...state.removed.filter((r) => !ids.has(r.productId))]
    .slice(0, MAX_REMOVALS);
}

function dropRemoval(productId: string): boolean {
  const before = state.removed.length;
  state.removed = state.removed.filter((r) => r.productId !== productId);
  return state.removed.length !== before;
}

function rebuildIndex(): void {
  state.index.clear();
  state.items.forEach((it, i) => state.index.set(it.productId, i));
}

function notify(): void {
  const snapshot = state.items.slice();
  state.listeners.forEach((fn) => {
    try { fn(snapshot); } catch { /* listener errors don't break others */ }
  });
}

function basicFromProduct(p: Product): WishlistItem['basic'] {
  return {
    handle: p.handle,
    title: p.title,
    image: p.featuredImage?.url ?? p.images?.[0]?.url,
    price: p.priceRange?.min,
  };
}

interface NodesResponse {
  nodes: Array<{ __typename?: string } | null>;
}

/** Position-preserving: same length as `ids`, `null` where a product no longer resolves. */
async function fetchProductsByIds(ids: string[]): Promise<Array<Product | null>> {
  if (ids.length === 0) return [];
  const out: Array<Product | null> = [];
  for (let i = 0; i < ids.length; i += state.batchSize) {
    const chunk = ids.slice(i, i + state.batchSize);
    const data = await request<NodesResponse>(nodesAsProductsQuery(), { ids: chunk }, { imageTransform: getConfig().imageTransforms?.wishlist });
    const nodes = Array.isArray(data.nodes) ? data.nodes : [];
    for (let j = 0; j < chunk.length; j++) {
      const node = nodes[j];
      if (node && (node as any).__typename === 'Product') {
        out.push(normalizeProduct(node));
      } else {
        out.push(null);
      }
    }
  }
  rememberProducts(out, 'base');
  return out;
}

async function init(opts?: WishlistInitOptions): Promise<WishlistItem[]> {
  const storage = opts?.storage ?? defaultStorage();
  stored.open(storage, opts?.storageKey ?? DEFAULT_STORAGE_KEY);
  state.removedStorage = storage;
  state.removedKey = `${opts?.storageKey ?? DEFAULT_STORAGE_KEY}:removed`;
  try {
    state.removed = readRemovals(storage ? ((await Promise.resolve(storage.getItem(state.removedKey))) ?? null) : null);
  } catch {
    state.removed = [];
  }
  state.batchSize = Math.max(1, Math.min(250, opts?.batchSize ?? DEFAULT_BATCH_SIZE));
  state.items     = await stored.mergeOnce(await stored.load(), opts?.migrateFrom ?? []);
  rebuildIndex();
  // A saved product opened offline still gets its product page's instant view: what was stored seeds
  // the product store wherever it has nothing newer.
  rememberProducts(
    state.items.map((item) => item.product).filter((p): p is Product => !!p && !peekProduct(p.id)),
    'base',
  );
  state.ready = true;
  state.unreadSinceInit = opts?.hydrateOnInit === false && state.items.length > 0;

  if (opts?.hydrateOnInit !== false && state.items.length > 0) {
    // Fire-and-forget: cached items already render, and a caller that needs the
    // hydrated products can await `refresh()` itself.
    void refresh({ keepDeleted: opts?.keepDeleted }).catch(() => {});
  }
  notify();
  return state.items.slice();
}

function isReady(): boolean {
  return state.ready;
}

async function add(a: Product | string, b?: WishlistItem['basic']): Promise<WishlistItem> {
  const productId = typeof a === 'string' ? a : a.id;
  const basic = typeof a === 'string' ? (b ?? {}) : basicFromProduct(a);
  const existingIdx = state.index.get(productId);
  if (existingIdx != null) {
    // Refresh the snapshot but preserve `addedAt`.
    const existing = state.items[existingIdx];
    const merged: WishlistItem = { ...existing, basic: { ...existing.basic, ...basic } };
    if (typeof a !== 'string') merged.product = a;
    state.items[existingIdx] = merged;
    await saveToStorage();
    notify();
    return merged;
  }
  const item: WishlistItem = {
    productId,
    basic,
    addedAt: Date.now(),
    product: typeof a === 'string' ? undefined : a,
  };
  state.items.unshift(item);
  rebuildIndex();
  if (dropRemoval(productId)) await saveRemovals();
  await saveToStorage();
  notify();
  return item;
}

async function remove(productId: string): Promise<boolean> {
  const idx = state.index.get(productId);
  if (idx == null) return false;
  state.items.splice(idx, 1);
  rebuildIndex();
  noteRemovals([productId]);
  await saveRemovals();
  await saveToStorage();
  notify();
  return true;
}

async function toggle(a: Product | string, b?: WishlistItem['basic']): Promise<boolean> {
  const productId = typeof a === 'string' ? a : a.id;
  if (state.index.has(productId)) {
    await remove(productId);
    return false;
  }
  await add(a as any, b);
  return true;
}

function has(productId: string): boolean {
  return state.index.has(productId);
}

function list(): WishlistItem[] {
  return state.items.slice();
}

function count(): number {
  return state.items.length;
}

/** Every favourite counts as removed, so a synced list empties on the shopper's other devices too. */
async function clear(): Promise<void> {
  noteRemovals(state.items.map((item) => item.productId));
  state.items = [];
  state.index.clear();
  await saveRemovals();
  await stored.clear();
  notify();
}

async function refresh(opts?: WishlistRefreshOptions): Promise<WishlistItem[]> {
  if (state.items.length === 0) {
    notify();
    return [];
  }
  const ids = state.items.map((it) => it.productId);
  const hydrated = await fetchProductsByIds(ids);

  const nextItems: WishlistItem[] = [];
  const gone: string[] = [];
  const keepDeleted = opts?.keepDeleted === true;
  for (let i = 0; i < state.items.length; i++) {
    const item = state.items[i];
    const product = hydrated[i];
    if (product == null && !keepDeleted) {
      gone.push(item.productId);
      continue;
    }
    const nextBasic = product ? { ...item.basic, ...basicFromProduct(product) } : item.basic;
    nextItems.push({ ...item, basic: nextBasic, product });
  }
  state.items = nextItems;
  state.unreadSinceInit = false;
  rebuildIndex();
  if (gone.length) {
    // The store no longer has them: gone on every device.
    noteRemovals(gone);
    await saveRemovals();
  }
  await saveToStorage();
  notify();
  return state.items.slice();
}

/** What a synced list is built from: every favourite (newest first) and every removal kept. */
function syncState(): { items: WishlistSyncedItem[]; removed: WishlistRemoval[] } {
  return {
    items: state.items.map((item) => ({
      productId: item.productId,
      handle: item.basic.handle ?? item.product?.handle ?? null,
      addedAt: item.addedAt,
    })),
    removed: state.removed.slice(),
  };
}

/**
 * Takes the synced list as this device's (wishlistSync.ts). Products already here keep what is stored of
 * them; new ones are read from the store, and any it no longer has are dropped as removed. Resolves whether
 * the favourites changed.
 */
async function applySynced(items: WishlistSyncedItem[], removed: WishlistRemoval[]): Promise<boolean> {
  const before = state.items.map((item) => `${item.productId}@${item.addedAt}`).join(',');
  const next: WishlistItem[] = [];
  const fresh: string[] = [];
  const seen = new Set<string>();
  for (const synced of items) {
    if (seen.has(synced.productId)) continue;
    seen.add(synced.productId);
    const idx = state.index.get(synced.productId);
    if (idx != null) {
      next.push({ ...state.items[idx], addedAt: synced.addedAt });
    } else {
      next.push({ productId: synced.productId, basic: synced.handle ? { handle: synced.handle } : {}, addedAt: synced.addedAt });
      fresh.push(synced.productId);
    }
  }
  state.items = next;
  state.removed = removed.slice(0, MAX_REMOVALS);
  rebuildIndex();
  await saveRemovals();
  const changed = before !== state.items.map((item) => `${item.productId}@${item.addedAt}`).join(',');
  if (fresh.length) {
    try {
      const products = await fetchProductsByIds(fresh);
      const gone: string[] = [];
      fresh.forEach((productId, i) => {
        const idx = state.index.get(productId);
        if (idx == null) return;
        const product = products[i];
        if (product) state.items[idx] = { ...state.items[idx], basic: { ...state.items[idx].basic, ...basicFromProduct(product) }, product };
        else gone.push(productId);
      });
      if (gone.length) {
        const dropped = new Set(gone);
        state.items = state.items.filter((item) => !dropped.has(item.productId));
        rebuildIndex();
        noteRemovals(gone);
        await saveRemovals();
      }
    } catch {
      // Drawn from the handle until the next refresh reads them.
    }
  }
  if (changed || fresh.length) {
    await saveToStorage();
    notify();
  }
  return changed;
}

function needsFirstRead(): boolean {
  return state.unreadSinceInit;
}

function onChange(listener: WishlistChangeListener): () => void {
  state.listeners.add(listener);
  return () => { state.listeners.delete(listener); };
}

export const wishlist: ShopifyWishlistAPI = {
  init,
  isReady,
  add: add as ShopifyWishlistAPI['add'],
  remove,
  toggle: toggle as ShopifyWishlistAPI['toggle'],
  has,
  list,
  count,
  clear,
  refresh,
  needsFirstRead,
  onChange,
  syncState,
  applySynced,
};

export default wishlist;
