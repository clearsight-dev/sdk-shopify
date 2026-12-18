/**
 * The shopper's identity for Apptile's services, and the clients for their shopper routes (0.28.0). Framework-
 * free, so it is tested without React (test/shopper-profile.test.mjs); `ShopifyProvider` connects its session
 * here, and `useShopperProfile` / `useWishlistShare` are the React side.
 *
 * - **Headers** (`getShopperAuthHeaders`): the store's myshopify domain, the app's public Storefront token, the
 *   shopper's own Shopify token and which kind it is, plus the shop's numeric id when the provider has
 *   `auth.customerAccount`. Each service reads the ones it needs and verifies the token with Shopify itself.
 * - Everything goes to Apptile's shopper service (`profileApi`, `shopper-actions` on Cloud Run), which works with
 *   the shopper's own Customer Account API token. The first time a store's shopper saves a field, it also creates
 *   the store's customer-writable field definition, with the store's credentials found by `X-Shopify-App-Id`.
 * - **Photo writes**: it re-encodes the upload, puts the files on the CDN and writes the customer metafield.
 *   Reading the photo needs no call here: it comes with the customer (`profilePhoto.ts`).
 * - **Favourites** (0.29.0): this phone's list goes up and the merged one comes back (`wishlistSync.ts`).
 * - **Shares** (0.29.0): a snapshot of the favourites behind a link on the store's own site
 *   (`https://{store}/pages/wishlist?wishlistshare={code}`), read back by anyone with `fetchSharedWishlist`.
 */
import { getConfig, isConfigured } from './client';
import { toShopperPhoto } from './profilePhoto';
import { ShopperError } from './types';
import type {
  AuthMethod,
  ShopperErrorCode,
  ShopperPhoto,
  ShopperTokenKind,
  WishlistRemoval,
  WishlistShare,
  WishlistSyncedItem,
} from './types';

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

// ── Identity: the headers ───────────────────────────────────────────────────

/** The session `getShopperAuthHeaders` reads: `createCustomerSession`'s, which `ShopifyProvider` connects. */
export interface ShopperSessionLike {
  getState(): { kind: AuthMethod | null };
  /** A usable token, refreshed when needed; null when signed out. */
  getAccessToken(): Promise<string | null>;
  /** A token renewed now (a Shopify sign-in); null when it can't be. */
  renewAccessToken?(): Promise<string | null>;
}

/**
 * Where the store's domain and Storefront token come from (`ShopifyConfig`), and the shop's numeric id 
 * (`auth.customerAccount.shopId`), which the photo service needs.
 */
export type ShopperStoreConfig = () => {
  storeDomain: string;
  storefrontAccessToken: string;
  /** The number in `shopify.com/<shopId>/account`; sent as `X-Shopify-Shop-Id`. */
  shopId?: string | null;
  /**
   * The app's Apptile id, sent as `X-Shopify-App-Id`. The photo service needs it only for a store's one-time
   * photo setup (it finds the store's credentials by it); the shopper is still checked with their own token.
   */
  apptileAppId?: string | null;
} | null;

interface Connection {
  session: ShopperSessionLike;
  store: ShopperStoreConfig;
}

let connection: Connection | null = null;

/**
 * Makes `session` the one `getShopperAuthHeaders` and the shopper clients use, with the store from `store`
 * (default: the config `shopify.init` set, with no app id). `ShopifyProvider` does this for its own session; an
 * app without React that made its own `createCustomerSession` calls it once. Returns the disconnect, which only
 * disconnects if this session is still the one connected.
 */
export function connectShopperSession(session: ShopperSessionLike, store?: ShopperStoreConfig): () => void {
  const mine: Connection = { session, store: store ?? (() => (isConfigured() ? getConfig() : null)) };
  connection = mine;
  return () => {
    if (connection === mine) connection = null;
  };
}

/** Whether a session (this one, when given) is connected. */
export function isShopperSessionConnected(session?: ShopperSessionLike): boolean {
  return session ? connection?.session === session : connection !== null;
}

/** `X-Shopper-Token-Kind` for a session: a `shopify` sign-in holds a Customer Account API token. */
export function shopperTokenKind(sessionKind: AuthMethod): ShopperTokenKind {
  return sessionKind === 'shopify' ? 'customer-account' : 'storefront';
}

/** `skandi-apparel.myshopify.com` from whatever the config holds (no scheme, path or case). */
function bareDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
}

/** The headers, from parts already in hand. `X-Shopify-Shop-Id` only with a numeric `shopId`, `X-Shopify-App-Id` only with an `apptileAppId`. */
export function shopperHeaders(parts: {
  storeDomain: string;
  storefrontAccessToken: string;
  token: string;
  kind: ShopperTokenKind;
  shopId?: string | null;
  apptileAppId?: string | null;
}): Record<string, string> {
  const shopId = typeof parts.shopId === 'string' ? parts.shopId.trim() : '';
  const appId = typeof parts.apptileAppId === 'string' ? parts.apptileAppId.trim() : '';
  return {
    'X-Shopify-Store-Domain': bareDomain(parts.storeDomain),
    'X-Shopify-Storefront-Token': parts.storefrontAccessToken,
    'X-Shopper-Token': parts.token,
    'X-Shopper-Token-Kind': parts.kind,
    ...(/^\d{1,20}$/.test(shopId) ? { 'X-Shopify-Shop-Id': shopId } : {}),
    ...(appId ? { 'X-Shopify-App-Id': appId } : {}),
  };
}

/**
 * The headers for the connected session. Null when signed out or nothing is connected. A token that has to be
 * refreshed and can't be (offline) throws `network` here; `getShopperAuthHeaders` answers null for it.
 */
async function headersForSession(): Promise<Record<string, string> | null> {
  const current = connection;
  if (!current) return null;
  const kind = current.session.getState().kind;
  if (!kind) return null;
  const store = current.store();
  if (!store?.storeDomain || !store.storefrontAccessToken) return null;
  let token: string | null;
  try {
    // Fresh: a Shopify sign-in's token is refreshed first when it is about to expire.
    token = await current.session.getAccessToken();
  } catch (error) {
    throw new ShopperError('network', `Couldn't refresh the shopper's token: ${describe(error)}`);
  }
  // Signed out, or signed in again another way, while the token was fetched.
  if (!token || connection !== current || current.session.getState().kind !== kind) return null;
  return shopperHeaders({ storeDomain: store.storeDomain, storefrontAccessToken: store.storefrontAccessToken, shopId: store.shopId, apptileAppId: store.apptileAppId, token, kind: shopperTokenKind(kind) });
}

/**
 * The headers every shopper call sends, for the current session: `X-Shopify-Store-Domain`,
 * `X-Shopify-Storefront-Token`, `X-Shopper-Token` (refreshed first when it is about to expire) and
 * `X-Shopper-Token-Kind` (`customer-account` for a Shopify sign-in, `storefront` for email and password), plus
 * `X-Shopify-Shop-Id` when the provider has `auth.customerAccount`. Null when signed out, before a `ShopifyProvider`
 * mounts, or when the token can't be refreshed (offline). Never throws. For another SDK's own calls to Apptile
 * (the live SDK's comments token).
 */
export async function getShopperAuthHeaders(): Promise<Record<string, string> | null> {
  try {
    return await headersForSession();
  } catch {
    return null;
  }
}

/** Renews the connected session's token after a 401. True when there is a new one to try. */
async function renewSessionToken(): Promise<boolean> {
  const current = connection;
  if (!current?.session.renewAccessToken || current.session.getState().kind !== 'shopify') return false;
  try {
    return !!(await current.session.renewAccessToken());
  } catch {
    return false;
  }
}

// ── Errors ──────────────────────────────────────────────────────────────────

/** What a call was for: a 400 or 403 means something different for a photo upload. */
export type ShopperCallKind = 'profile' | 'photo' | 'share' | 'wishlist';

/** The services' `error` codes, and a few spellings of each, to the SDK's. */
const BODY_CODES: Record<string, ShopperErrorCode> = {
  shopper_unauthorized: 'unauthorized',
  unauthorized: 'unauthorized',
  photo_blocked: 'photo_blocked',
  // The store hasn't had the photo field's one-time setup (shopper-photo README): photos aren't offered there.
  photos_not_enabled: 'unavailable',
  // The same for the favourites field, and a store whose Wishlist page can't be made (0.29.0).
  wishlist_not_enabled: 'unavailable',
  sharing_not_enabled: 'unavailable',
  rate_limited: 'rate_limited',
  too_many_requests: 'rate_limited',
  too_large: 'too_large',
  file_too_large: 'too_large',
  payload_too_large: 'too_large',
  not_image: 'not_image',
  invalid_image: 'not_image',
  unsupported_type: 'not_image',
  unsupported_media_type: 'not_image',
  // Shopify couldn't be reached to verify the shopper (503): try again, nobody is signed out.
  shopify_unavailable: 'network',
};

/**
 * A failed answer as a `ShopperError`: the service's `error` code when it is one the SDK knows (`shopify_unavailable`,
 * Shopify unreachable, is `network`), else the status. 401 `unauthorized`; 403 `photo_blocked` for a photo upload, else `unauthorized`; 413 `too_large`; 415, and 400
 * for a photo upload, `not_image`; 429 `rate_limited`; 404 `unavailable` (no such route); anything else (5xx, an
 * unexpected 4xx) `network`, with `status` set.
 */
export function shopperErrorFor(status: number, body: unknown, kind: ShopperCallKind): ShopperError {
  const raw = body && typeof body === 'object' ? (body as { error?: unknown; message?: unknown }) : null;
  const bodyCode = typeof raw?.error === 'string' ? raw.error.trim().toLowerCase() : '';
  const detail = typeof raw?.message === 'string' ? raw.message : bodyCode || `HTTP ${status}`;
  // A share of a list with nothing the store still sells.
  if (bodyCode === 'bad_request' && kind === 'share') return new ShopperError('empty', `Shopper share call refused: ${detail}`, status);
  const known = BODY_CODES[bodyCode];
  if (known) return new ShopperError(known, `Shopper ${kind} call refused: ${detail}`, status);
  let code: ShopperErrorCode;
  if (status === 401) code = 'unauthorized';
  else if (status === 403) code = kind === 'photo' ? 'photo_blocked' : 'unauthorized';
  else if (status === 413) code = 'too_large';
  else if (status === 415 || (status === 400 && kind === 'photo')) code = 'not_image';
  else if (status === 429) code = 'rate_limited';
  else if (status === 404) code = 'unavailable';
  else code = 'network';
  return new ShopperError(code, `Shopper ${kind} call failed: ${detail}`, status);
}

/** The service's `{ code, url, updatedAt, itemCount }` (or 0.28's `slug`), or null when it isn't one. */
export function toWishlistShare(raw: unknown): WishlistShare | null {
  const s = raw as (Partial<WishlistShare> & { code?: unknown }) | null;
  const slug = typeof s?.code === 'string' ? s.code : s?.slug;
  if (!s || typeof s !== 'object' || typeof s.url !== 'string' || !s.url || typeof slug !== 'string' || !slug) return null;
  return {
    slug,
    url: s.url,
    updatedAt: typeof s.updatedAt === 'string' ? s.updatedAt : '',
    itemCount: typeof s.itemCount === 'number' && Number.isFinite(s.itemCount) ? s.itemCount : 0,
  };
}

const PRODUCT_GID = 'gid://shopify/Product/';
const asProductGid = (id: unknown) => {
  const text = typeof id === 'number' ? String(id) : typeof id === 'string' ? id : '';
  return /^\d+$/.test(text) ? PRODUCT_GID + text : text.startsWith(PRODUCT_GID) ? text : '';
};

/** A synced list as the service sends it (`{ items: [{ id, handle, addedAt }], removed: [{ id, at }] }`). */
export function toSyncedWishlist(raw: unknown): { items: WishlistSyncedItem[]; removed: WishlistRemoval[] } | null {
  const w = raw as { items?: unknown; removed?: unknown } | null;
  if (!w || typeof w !== 'object' || !Array.isArray(w.items)) return null;
  const items: WishlistSyncedItem[] = [];
  for (const item of w.items as any[]) {
    const productId = asProductGid(item?.id);
    if (productId && typeof item?.addedAt === 'number') {
      items.push({ productId, handle: typeof item.handle === 'string' ? item.handle : null, addedAt: item.addedAt });
    }
  }
  const removed: WishlistRemoval[] = [];
  for (const removal of Array.isArray(w.removed) ? (w.removed as any[]) : []) {
    const productId = asProductGid(removal?.id);
    if (productId && typeof removal?.at === 'number') removed.push({ productId, at: removal.at });
  }
  return { items, removed };
}

/** The body a favourites save or a share sends: this phone's whole list and its removals. */
export function syncBody(list: { items: WishlistSyncedItem[]; removed: WishlistRemoval[] }): string {
  return JSON.stringify({
    items: list.items.map((item) => ({ id: item.productId, handle: item.handle, addedAt: item.addedAt })),
    removed: list.removed.map((removal) => ({ id: removal.productId, at: removal.at })),
  });
}

// ── Photo upload body ───────────────────────────────────────────────────────

/** The types the photo service takes, and the file extension sent with each. */
const PHOTO_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heif',
};
const EXTENSION_TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
  // Image files the service refuses: named so they aren't sent as JPEG.
  gif: 'image/gif',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  svg: 'image/svg+xml',
};

/**
 * The upload's `type` and `name`: `mimeType` when given (`image/jpg` read as JPEG), else from the URI's extension
 * (or a `data:` URI's type), else JPEG (what image pickers give). Null for a type the service doesn't take.
 */
export function photoFileFor(localUri: string, mimeType?: string | null): { type: string; name: string } | null {
  let type = (mimeType ?? '').trim().toLowerCase();
  if (!type) {
    const data = /^data:([^;,]+)/i.exec(localUri);
    const extension = /\.([a-z0-9]+)$/i.exec(localUri.split(/[?#]/)[0])?.[1]?.toLowerCase();
    type = data ? data[1].toLowerCase() : (extension && EXTENSION_TYPES[extension]) || 'image/jpeg';
  }
  if (type === 'image/jpg') type = 'image/jpeg';
  const extension = PHOTO_TYPES[type];
  return extension ? { type, name: `photo.${extension}` } : null;
}

/**
 * The multipart body, one field `photo`. On a phone that is React Native's file part `{ uri, name, type }`, which
 * streams the file from disk; a `blob:` or `data:` URI (the web preview) is read into a Blob first. No
 * Content-Type is set by hand: XMLHttpRequest (`sendForm`) writes the multipart boundary itself.
 */
async function photoForm(localUri: string, file: { type: string; name: string }): Promise<FormData> {
  const FormDataClass = (globalThis as { FormData?: typeof FormData }).FormData;
  if (!FormDataClass) throw new ShopperError('unavailable', 'FormData is not available on this engine');
  const form = new FormDataClass();
  if (/^(blob|data):/i.test(localUri)) {
    let blob: Blob;
    try {
      blob = await (await fetch(localUri)).blob();
    } catch (error) {
      throw new ShopperError('not_image', `Couldn't read the photo: ${describe(error)}`);
    }
    form.append('photo', blob, file.name);
  } else {
    form.append('photo', { uri: localUri, name: file.name, type: file.type } as unknown as Blob);
  }
  return form;
}

// ── Requests ────────────────────────────────────────────────────────────────

export interface ShopperClientOptions {
  /** The service's base, no trailing slash. */
  baseUrl: string;
  /** The headers, read before every request. Default: the connected session's (`getShopperAuthHeaders`). */
  headers?: () => Promise<Record<string, string> | null>;
  /** After a 401: renew the token and say whether to try once more. Default: the connected Shopify session's. */
  renew?: () => Promise<boolean>;
  /** Per request, in ms. Default 20 s. */
  timeoutMs?: number;
  /** A photo upload, in ms. Default 60 s. */
  uploadTimeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 60_000;

interface Answer {
  status: number;
  ok: boolean;
  body: unknown;
}

type Call = (
  method: string,
  path: string,
  kind: ShopperCallKind,
  options?: { body?: () => Promise<FormData | string>; upload?: boolean; missingIsNull?: boolean },
) => Promise<unknown>;

/**
 * A multipart body, sent with XMLHttpRequest rather than `fetch`. Expo (the default from SDK 54) replaces the global
 * `fetch` with its own, which refuses React Native's `{ uri, name, type }` file part ("Unsupported FormDataPart
 * implementation"), so a photo never left the phone. React Native's XMLHttpRequest is left in place and streams that
 * part from disk; a browser's takes the web preview's Blob. Never rejects for an HTTP status, only for no answer.
 *
 * A connection error is tried once more, on a new connection: iOS can fail a reused HTTP/3 connection that sat idle
 * (seen as POSIX 40, "Message too long", with nothing sent) and doesn't retry an upload with a streamed body itself.
 * A photo sent twice is harmless: the service keeps the newer one and deletes the other.
 */
async function sendForm(
  method: string,
  url: string,
  headers: Record<string, string>,
  form: FormData,
  limitMs: number,
): Promise<{ status: number; text: string }> {
  try {
    return await sendFormOnce(method, url, headers, form, limitMs);
  } catch (error) {
    if (!(error instanceof ConnectionError)) throw error;
    await new Promise((resolve) => setTimeout(resolve, 300));
    return sendFormOnce(method, url, headers, form, limitMs);
  }
}

/** The request never got an answer because the connection failed (not a timeout or an abort). */
class ConnectionError extends Error {}

function sendFormOnce(
  method: string,
  url: string,
  headers: Record<string, string>,
  form: FormData,
  limitMs: number,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.timeout = limitMs;
    xhr.onload = () => resolve({ status: xhr.status, text: typeof xhr.responseText === 'string' ? xhr.responseText : '' });
    xhr.onerror = () => reject(new ConnectionError('Network request failed'));
    xhr.ontimeout = () => reject(new Error(`No answer in ${limitMs} ms`));
    xhr.onabort = () => reject(new Error('Upload aborted'));
    xhr.send(form);
  });
}

/**
 * One call with headers read just now. A 401 renews a Shopify sign-in's token once and sends again; nothing here
 * signs anyone out (a service also answers 401 for a store it can't verify). Every failure is a `ShopperError`.
 */
function requester(options: ShopperClientOptions): Call {
  const base = options.baseUrl.trim().replace(/\/+$/, '');
  const headers = options.headers ?? headersForSession;
  const renew = options.renew ?? renewSessionToken;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const uploadTimeoutMs = options.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;

  async function send(
    method: string,
    path: string,
    auth: Record<string, string>,
    body: (() => Promise<FormData | string>) | undefined,
    limitMs: number,
  ): Promise<Answer> {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), limitMs) : null;
    try {
      const payload = body ? await body() : undefined;
      const url = `${base}${path}`;
      const sent = {
        Accept: 'application/json',
        // JSON says so; a FormData body gets its multipart type and boundary from fetch or XMLHttpRequest.
        ...(typeof payload === 'string' ? { 'Content-Type': 'application/json' } : {}),
        ...auth,
      };
      let status: number;
      let text: string;
      if (payload !== undefined && typeof payload !== 'string' && typeof XMLHttpRequest === 'function') {
        ({ status, text } = await sendForm(method, url, sent, payload, limitMs));
      } else {
        const res = await fetch(url, {
          method,
          headers: sent,
          body: payload,
          ...(controller ? { signal: controller.signal } : {}),
        });
        status = res.status;
        text = typeof res.text === 'function' ? await res.text() : '';
      }
      let parsed: unknown = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = { message: text.slice(0, 200) };
        }
      }
      return { status, ok: status >= 200 && status < 300, body: parsed };
    } catch (error) {
      if (error instanceof ShopperError) throw error;
      throw new ShopperError('network', `${method} ${path}: ${describe(error)}`);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return async (method, path, kind, { body, upload = false, missingIsNull = false } = {}) => {
    const limitMs = upload ? uploadTimeoutMs : timeoutMs;
    let auth = await headers();
    if (!auth) throw new ShopperError('unauthorized', 'No signed-in shopper');
    let answer = await send(method, path, auth, body, limitMs);
    if (answer.status === 401 && (await renew())) {
      auth = await headers();
      if (auth) answer = await send(method, path, auth, body, limitMs);
    }
    if (answer.status === 404 && missingIsNull) return null;
    if (!answer.ok) throw shopperErrorFor(answer.status, answer.body, kind);
    return answer.body;
  };
}

// ── The photo service (`profileApi`) ────────────────────────────────────────

/** The photo service's routes, for the signed-in shopper. Every method throws `ShopperError`. */
export interface ProfilePhotoClient {
  /** `PUT /shopper-profile/photo`, multipart: the new photo, also written to the customer metafield. */
  uploadPhoto(localUri: string, mimeType?: string): Promise<ShopperPhoto>;
  /** `DELETE /shopper-profile/photo`: the metafield and the files go. */
  removePhoto(): Promise<void>;
  /** `GET /shopper-profile`: the photo as the service reads it with the shopper's own token. */
  getProfile(): Promise<{ shopId: string; customerId: string; photo: ShopperPhoto | null }>;
}

/** A client for `profileApi.baseUrl` (e.g. `https://shopper-photo-638743550702.us-east1.run.app`). */
export function createProfilePhotoClient(options: ShopperClientOptions): ProfilePhotoClient {
  const call = requester(options);
  return {
    async uploadPhoto(localUri, mimeType) {
      const file = photoFileFor(localUri, mimeType);
      if (!file) throw new ShopperError('not_image', `Photos must be JPEG, PNG, WebP or HEIC, not ${mimeType}`);
      // A new form for each send: a part isn't sent twice.
      const body = (await call('PUT', '/shopper-profile/photo', 'photo', {
        body: () => photoForm(localUri, file),
        upload: true,
      })) as { photo?: unknown } | null;
      const photo = toShopperPhoto(body?.photo);
      if (!photo) throw new ShopperError('network', 'The upload answered without a photo');
      return photo;
    },
    async removePhoto() {
      // 'profile': a 400 or 403 here isn't about an image.
      await call('DELETE', '/shopper-profile/photo', 'profile');
    },
    async getProfile() {
      const body = (await call('GET', '/shopper-profile', 'profile')) as Record<string, unknown> | null;
      return { shopId: String(body?.shopId ?? ''), customerId: String(body?.customerId ?? ''), photo: toShopperPhoto(body?.photo) };
    },
  };
}

// ── Favourites and shares (`profileApi`, 0.29.0) ────────────────────────────

type SyncList = { items: WishlistSyncedItem[]; removed: WishlistRemoval[] };

/** The service's favourites routes, for the signed-in shopper. Every method throws `ShopperError`. */
export interface WishlistSyncClient {
  /** `PUT /shopper-profile/wishlist`: this phone's list in, the merged one (and the share) back. */
  putWishlist(list: SyncList): Promise<{ list: SyncList; share: WishlistShare | null }>;
}

/** The service's share routes, for the signed-in shopper. Every method throws `ShopperError`. */
export interface WishlistShareClient {
  /** `GET /shopper-profile/wishlist`: the share, or null when there is none. */
  getShare(): Promise<WishlistShare | null>;
  /**
   * `POST /shopper-profile/wishlist/share` with this phone's list (merged in first): a snapshot of the favourites
   * the store still sells. Sharing again updates it and keeps the link.
   */
  putShare(list: SyncList): Promise<{ share: WishlistShare; list: SyncList | null }>;
  /** `DELETE /shopper-profile/wishlist/share`: the link stops working. */
  deleteShare(): Promise<void>;
}

/** Both, for `profileApi.baseUrl` (e.g. `https://shopper-actions-638743550702.us-east1.run.app`). */
export function createWishlistClients(options: ShopperClientOptions): { sync: WishlistSyncClient; share: WishlistShareClient } {
  const call = requester(options);
  return {
    sync: {
      async putWishlist(list) {
        const body = syncBody(list);
        const answer = (await call('PUT', '/shopper-profile/wishlist', 'wishlist', { body: async () => body })) as Record<string, unknown> | null;
        const merged = toSyncedWishlist(answer?.wishlist);
        if (!merged) throw new ShopperError('network', 'The favourites save answered without a list');
        return { list: merged, share: toWishlistShare(answer?.share) };
      },
    },
    share: {
      async getShare() {
        const answer = (await call('GET', '/shopper-profile/wishlist', 'share')) as Record<string, unknown> | null;
        return toWishlistShare(answer?.share);
      },
      async putShare(list) {
        const body = syncBody(list);
        const answer = (await call('POST', '/shopper-profile/wishlist/share', 'share', { body: async () => body })) as Record<string, unknown> | null;
        const share = toWishlistShare(answer?.share);
        if (!share) throw new ShopperError('network', 'The share answered without a link');
        return { share, list: toSyncedWishlist(answer?.wishlist) };
      },
      async deleteShare() {
        await call('DELETE', '/shopper-profile/wishlist/share', 'share', { missingIsNull: true });
      },
    },
  };
}
