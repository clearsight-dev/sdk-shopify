/**
 * Someone else's shared wishlist (0.29.0): the link a shopper shares is on their store's own site,
 * `https://{store}/pages/wishlist?wishlistshare={code}`, and an app opening that link draws the same wishlist.
 *
 * - `wishlistShareCodeFrom(url)` reads the code from the link (or answers null for any other address).
 * - `fetchSharedWishlist(code, …)` reads the snapshot from Apptile's shopper service: who shared it and a card for
 *   each product as the store showed it then (title, picture, price, and each option's name, picture and price),
 *   so a screen draws at once. Null when the shopper stopped sharing.
 * - `fetchSharedProducts(ids)` then reads the products live from the store, to swap in current prices and stock
 *   and drop what it no longer sells. `useSharedWishlist` does both.
 *
 * Reading needs no sign-in.
 */
import { request } from './client';
import { normalizeProduct } from './products';
import { rememberProducts } from './productStore';
import { nodesAsProductsQuery } from './queries';
import type { Money, Product, SharedWishlist, SharedWishlistProduct, SharedWishlistVariant } from './types';

/** The query parameter a shared link carries the code in. */
export const WISHLIST_SHARE_PARAM = 'wishlistshare';

/** A code: the customer id in base 36, a dash, 12 random letters and digits. */
const SHARE_CODE = /^[0-9a-z]{1,13}-[0-9A-Za-z]{12}$/;

export function isWishlistShareCode(value: unknown): value is string {
  return typeof value === 'string' && SHARE_CODE.test(value);
}

/** The code in a shared link (any host, any path), or null when the address isn't one. */
export function wishlistShareCodeFrom(url: string | null | undefined): string | null {
  if (!url) return null;
  const match = new RegExp(`[?&]${WISHLIST_SHARE_PARAM}=([^&#]+)`).exec(url);
  if (!match) return null;
  let code: string;
  try {
    code = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  return isWishlistShareCode(code) ? code : null;
}

const moneyOf = (value: any): Money | null =>
  typeof value?.amount === 'string' && typeof value?.currencyCode === 'string' ? { amount: value.amount, currencyCode: value.currencyCode } : null;

const PRODUCT_GID = 'gid://shopify/Product/';
const VARIANT_GID = 'gid://shopify/ProductVariant/';
const idOf = (value: unknown) => (typeof value === 'string' && /^\d{1,20}$/.test(value) ? value : null);

function variantOf(raw: any): SharedWishlistVariant | null {
  const id = idOf(raw?.id);
  const price = moneyOf(raw?.price);
  if (!id || typeof raw.title !== 'string' || !price) return null;
  return {
    id: VARIANT_GID + id,
    title: raw.title,
    image: typeof raw.image === 'string' ? raw.image : null,
    price,
    available: raw.available === true,
  };
}

function productOf(raw: any): SharedWishlistProduct | null {
  const id = idOf(raw?.id);
  const price = moneyOf(raw?.price);
  if (!id || typeof raw.handle !== 'string' || typeof raw.title !== 'string' || !price) return null;
  return {
    id: PRODUCT_GID + id,
    handle: raw.handle,
    title: raw.title,
    image: typeof raw.image === 'string' ? raw.image : null,
    price,
    compareAtPrice: moneyOf(raw.compareAtPrice),
    available: raw.available === true,
    onWeb: raw.onWeb !== false,
    variants: (Array.isArray(raw.variants) ? raw.variants : []).map(variantOf).filter((v: SharedWishlistVariant | null): v is SharedWishlistVariant => !!v),
  };
}

/** The service's snapshot as the SDK's type (product and variant ids as GIDs), or null when it isn't one. */
export function toSharedWishlist(raw: unknown): SharedWishlist | null {
  const w = raw as any;
  if (!w || typeof w !== 'object' || !isWishlistShareCode(w.code) || !Array.isArray(w.items)) return null;
  const photo = w.photo && typeof w.photo === 'object' ? w.photo : null;
  return {
    code: w.code,
    name: typeof w.name === 'string' && w.name.trim() ? w.name.trim() : null,
    photo: photo && typeof photo['256'] === 'string' ? { '96': photo['96'], '256': photo['256'], '512': photo['512'] } : null,
    items: w.items.map(productOf).filter((p: SharedWishlistProduct | null): p is SharedWishlistProduct => !!p),
    createdAt: typeof w.createdAt === 'string' ? w.createdAt : '',
    updatedAt: typeof w.updatedAt === 'string' ? w.updatedAt : '',
  };
}

export interface FetchSharedWishlistOptions {
  /** Apptile's shopper service (`profileApi.baseUrl`), no trailing slash. */
  baseUrl: string;
  /** The shop's numeric id (`auth.customerAccount.shopId`). */
  shopId: string;
  /** In ms. Default 15 s. */
  timeoutMs?: number;
}

/**
 * The snapshot behind a code; null when there is none (the shopper stopped sharing, or the code is wrong).
 * Throws on no answer or a failed one.
 */
export async function fetchSharedWishlist(code: string, options: FetchSharedWishlistOptions): Promise<SharedWishlist | null> {
  if (!isWishlistShareCode(code)) return null;
  const base = options.baseUrl.trim().replace(/\/+$/, '');
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000) : null;
  try {
    const res = await fetch(`${base}/wishlist-shares/${encodeURIComponent(options.shopId)}/${encodeURIComponent(code)}`, {
      headers: { Accept: 'application/json' },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Shared wishlist: HTTP ${res.status}`);
    const body = (await res.json()) as { wishlist?: unknown };
    const wishlist = toSharedWishlist(body?.wishlist);
    if (!wishlist) throw new Error('Shared wishlist: the answer was not a wishlist');
    return wishlist;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The products live from the store, by GID: null for one it no longer has. 100 per call. */
export async function fetchSharedProducts(ids: readonly string[]): Promise<Record<string, Product | null>> {
  const out: Record<string, Product | null> = {};
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const data = await request<{ nodes: Array<{ __typename?: string } | null> }>(nodesAsProductsQuery(), { ids: chunk });
    const nodes = Array.isArray(data.nodes) ? data.nodes : [];
    const products = chunk.map((_, j) => {
      const node = nodes[j];
      return node && node.__typename === 'Product' ? normalizeProduct(node) : null;
    });
    rememberProducts(products, 'base');
    chunk.forEach((id, j) => {
      out[id] = products[j];
    });
  }
  return out;
}
