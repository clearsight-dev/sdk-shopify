/**
 * The shopper's profile photo as Shopify holds it (0.28.0): the customer metafield `apptile.profile_photo`
 * (type json, `{ pic, urls: { "96", "256", "512" }, updatedAt }`). The photo service writes it with the shopper's
 * own Customer Account API token, which Shopify allows only under a definition giving customer accounts write
 * access; the service creates that definition the first time a store's shopper uploads (0.28.4). Read inside the SDK's own customer query (`Customer.profilePhoto`), so showing the
 * photo needs no Apptile call. Only a Shopify sign-in (Customer Account API) can read it; for an email and
 * password session (App Store review only) the Storefront API shows no photo.
 *
 * A photo is referred to by its `pic` key (`{shopId}/{customerId}/{version}`), never by a URL: whoever shows it
 * builds the URL from a CDN base they trust (`avatarUrlFor`), so a live comment can't make other viewers load an
 * image from anywhere else. A value that doesn't parse, or whose `pic` isn't a photo key, is "no photo".
 */
import { request as storefrontRequest } from './client';
import { ShopperError } from './types';
import type { AuthMethod, AvatarSize, ShopperPhoto } from './types';

// ── Keys and URLs ───────────────────────────────────────────────────────────

/** What a valid `pic` looks like: `{shopId}/{customerId}/{version}`. Anything else is ignored. */
export const SHOPPER_PIC_PATTERN = /^[0-9]{1,20}\/[0-9]{1,20}\/[a-z0-9]{8,16}$/;
/** Where the photos are served from unless the provider's `avatarCdnUrl` says otherwise. */
export const DEFAULT_AVATAR_CDN_URL = 'https://bcdn.apptile.io';
/** The sizes the CDN keeps, smallest first. */
export const AVATAR_SIZES: readonly AvatarSize[] = [96, 256, 512];

let configuredCdnUrl: string | null = null;

/** A CDN base with no trailing slash; null for anything that isn't an http(s) URL. */
function cdnBase(url: string | null | undefined): string | null {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim().replace(/\/+$/, '');
  return /^https?:\/\/[^\s/]+/i.test(trimmed) ? trimmed : null;
}

/** The provider's `avatarCdnUrl`, for `avatarUrlFor` calls that pass none. Null: the default. */
export function setAvatarCdnUrl(url: string | null | undefined): void {
  configuredCdnUrl = cdnBase(url);
}

/** The CDN base in use: the provider's `avatarCdnUrl`, else `DEFAULT_AVATAR_CDN_URL`. */
export function avatarCdnUrl(): string {
  return configuredCdnUrl ?? DEFAULT_AVATAR_CDN_URL;
}

/** Whether `pic` is a photo key (`SHOPPER_PIC_PATTERN`). */
export function isShopperPic(pic: unknown): pic is string {
  return typeof pic === 'string' && SHOPPER_PIC_PATTERN.test(pic);
}

/**
 * The photo's URL at `size` px (96, 256 or 512; another number gets the smallest kept size at least that big,
 * 512 at most), from the provider's `avatarCdnUrl` unless `cdnUrl` is passed. Null for a `pic` that isn't a
 * photo key, or a size that isn't a positive number: never a URL built from bad input.
 */
export function avatarUrlFor(pic: string | null | undefined, size: AvatarSize | number = 96, cdnUrl?: string): string | null {
  if (!isShopperPic(pic)) return null;
  if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) return null;
  const kept = AVATAR_SIZES.find((s) => s >= size) ?? AVATAR_SIZES[AVATAR_SIZES.length - 1];
  const base = (cdnUrl === undefined ? null : cdnBase(cdnUrl)) ?? avatarCdnUrl();
  // `{shopId}/profileImages/{customerId}/{version}`: a store's customer files, by type.
  return `${base}/${pic.replace('/', '/profileImages/')}/${kept}.webp`;
}

// ── The metafield ───────────────────────────────────────────────────────────

export const PROFILE_PHOTO_NAMESPACE = 'apptile';
export const PROFILE_PHOTO_KEY = 'profile_photo';
/** The alias the customer queries read the metafield under. */
const ALIAS = 'apptileProfilePhoto';
/** The selection spliced into both customer queries (Storefront and Customer Account API). */
export const PROFILE_PHOTO_SELECTION = `${ALIAS}: metafield(namespace: "${PROFILE_PHOTO_NAMESPACE}", key: "${PROFILE_PHOTO_KEY}") { value }`;

/** A `Photo` object (the metafield's value, or a write's answer), or null for none or one that isn't a photo. */
export function toShopperPhoto(raw: unknown): ShopperPhoto | null {
  const p = raw as Partial<ShopperPhoto> | null;
  if (!p || typeof p !== 'object' || !isShopperPic(p.pic)) return null;
  const urls = (p.urls && typeof p.urls === 'object' ? p.urls : {}) as Partial<ShopperPhoto['urls']>;
  const url = (size: '96' | '256' | '512') => (typeof urls[size] === 'string' ? urls[size] as string : '');
  return {
    pic: p.pic,
    urls: { '96': url('96'), '256': url('256'), '512': url('512') },
    updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : '',
  };
}

/** The metafield's `value` (a JSON string) as a photo; null when unset, unparseable or not a photo. */
export function parseProfilePhoto(value: unknown): ShopperPhoto | null {
  if (typeof value !== 'string' || !value) return null;
  try {
    return toShopperPhoto(JSON.parse(value));
  } catch {
    return null;
  }
}

/**
 * A customer as read with `PROFILE_PHOTO_SELECTION`: the alias swapped for `profilePhoto`. A customer read
 * without it (an answer that lacks the alias) is returned as it is, with no `profilePhoto`.
 */
export function withProfilePhoto<C>(raw: C): C {
  if (!raw || typeof raw !== 'object' || !(ALIAS in (raw as object))) return raw;
  const { [ALIAS]: field, ...rest } = raw as Record<string, unknown>;
  return { ...rest, profilePhoto: parseProfilePhoto((field as { value?: unknown } | null)?.value) } as C;
}

/** The photo alone, for a refresh that needn't read the whole profile: Customer Account API. */
export const CUSTOMER_ACCOUNT_PROFILE_PHOTO_QUERY = /* GraphQL */ `
  query CustomerProfilePhoto {
    customer {
      id
      ${PROFILE_PHOTO_SELECTION}
    }
  }
`;

/** The photo alone: Storefront API, for a password session. */
export const STOREFRONT_PROFILE_PHOTO_QUERY = /* GraphQL */ `
  query CustomerProfilePhotoStorefront($customerAccessToken: String!) {
    customer(customerAccessToken: $customerAccessToken) {
      id
      ${PROFILE_PHOTO_SELECTION}
    }
  }
`;

/** What either photo query answers. */
export interface ProfilePhotoAnswer {
  customer: ({ id: string } & Record<string, unknown>) | null;
}

/** The photo from either query's answer, with the customer it belongs to; null customer when there was none. */
export function profilePhotoFromAnswer(answer: ProfilePhotoAnswer | null | undefined): { customerId: string | null; photo: ShopperPhoto | null } {
  const customer = answer?.customer ? withProfilePhoto(answer.customer) as { id: string; profilePhoto?: ShopperPhoto | null } : null;
  return { customerId: customer?.id ?? null, photo: customer?.profilePhoto ?? null };
}

/** The session `readProfilePhoto` reads with: `createCustomerSession`'s. */
export interface ProfilePhotoSession {
  getState(): { kind: AuthMethod | null };
  getAccessToken(): Promise<string | null>;
  customerAccountRequest<T>(query: string, variables?: Record<string, unknown>): Promise<T>;
}

/**
 * Reads the signed-in customer's photo metafield alone: the Customer Account API for a Shopify sign-in, the
 * Storefront API for a password session. Throws `unauthorized` when signed out or the answer has no customer;
 * whatever the API throws otherwise (offline) is passed on.
 */
export async function readProfilePhoto(session: ProfilePhotoSession): Promise<{ customerId: string | null; photo: ShopperPhoto | null }> {
  const kind = session.getState().kind;
  let answer: ProfilePhotoAnswer;
  if (kind === 'shopify') {
    answer = await session.customerAccountRequest<ProfilePhotoAnswer>(CUSTOMER_ACCOUNT_PROFILE_PHOTO_QUERY);
  } else if (kind === 'password') {
    const token = await session.getAccessToken();
    if (!token) throw new ShopperError('unauthorized', 'The customer session has ended');
    answer = await storefrontRequest<ProfilePhotoAnswer>(STOREFRONT_PROFILE_PHOTO_QUERY, { customerAccessToken: token }, { fresh: true });
  } else {
    throw new ShopperError('unauthorized', 'No signed-in shopper');
  }
  if (!answer?.customer) throw new ShopperError('unauthorized', 'No customer for the session');
  return profilePhotoFromAnswer(answer);
}
