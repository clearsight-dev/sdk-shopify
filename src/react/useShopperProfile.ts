/**
 * The signed-in shopper's profile photo and shared wishlist (0.28.0), for an Edit Profile screen, the account
 * header, the favourites page and the live SDK's comments. The stores live in `ShopifyProvider` (one each, shared
 * by every caller); these hooks only read them. See `../shopperProfile.ts` and `../wishlistShare.ts` for the
 * rules.
 *
 * ```tsx
 * const profile = useShopperProfile();
 * <Avatar uri={profile.avatarUrl(256)} initial={customer?.firstName?.[0]} />
 * if (profile.canEdit) await profile.setPhoto(asset.uri, asset.mimeType); // rejects ShopperError
 *
 * const sharing = useWishlistShare();
 * const { url } = await sharing.shareWishlist();
 * Share.share({ url, message: url });
 * ```
 *
 * Outside a `ShopifyProvider` both answer `unavailable` instead of throwing, so another SDK can call them in
 * any tree.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { fetchSharedProducts, fetchSharedWishlist, isWishlistShareCode } from '../sharedWishlist';
import { avatarUrlFor, isShopperPic } from '../profilePhoto';
import { featureStatus, type ShopperProfileState } from '../shopperProfile';
import { wishlistShareStatus, type WishlistShareState } from '../wishlistShare';
import { ShopperError } from '../types';
import type { AvatarSize, Product, SharedWishlist, ShopperFeatureStatus, ShopperPhoto, WishlistShare } from '../types';
import { useShopperStores } from './ShopifyProvider';

/** What `useShopperProfile()` answers. */
export interface ShopperProfile {
  /**
   * `signedOut` for a guest, `loading` while the session restores or the first read runs with nothing cached,
   * `ready` once known (`photo` may be null: none), `saving` during an upload or removal, `failed` when the
   * first read failed with nothing cached. `unavailable` only outside a `ShopifyProvider`.
   */
  status: ShopperFeatureStatus;
  /** The shopper's photo; null for none, signed out, or not known yet. */
  photo: ShopperPhoto | null;
  /** `photo.pic`: the key a live comment carries. Null with no photo. */
  pic: string | null;
  /** The provider has a `profileApi`, so `setPhoto` and `removePhoto` can work. Reading needs none. */
  canEdit: boolean;
  /** The photo's URL at 96, 256 or 512 px (another number: the next size up) from `avatarCdnUrl`; null with none. */
  avatarUrl: (size?: AvatarSize | number) => string | null;
  /**
   * Uploads a photo from the device (an image picker's `uri` and `mimeType`) and makes it the shopper's: the
   * answer is the photo at once. Downsize it first: the service takes at most 5 MB. Rejects `ShopperError`
   * (`unavailable` without `profileApi`, `unauthorized` signed out, `too_large`, `not_image`, `rate_limited`,
   * `photo_blocked`, `network`).
   */
  setPhoto: (localUri: string, mimeType?: string) => Promise<ShopperPhoto>;
  /** Removes the photo. Rejects `ShopperError`, as `setPhoto`. */
  removePhoto: () => Promise<void>;
  /** Reads the photo from Shopify now (pull to refresh). Rejects `ShopperError`. */
  refresh: () => Promise<ShopperPhoto | null>;
}

/** What `useWishlistShare()` answers. */
export interface WishlistSharing {
  /**
   * `unavailable` without `profileApi` (or for a password sign-in), `signedOut` for a guest, `loading` until it's
   * known whether a share exists, `ready` (`share` null: not shared), `saving` while a share or stop is on its way,
   * `failed` when that couldn't be read.
   */
  status: ShopperFeatureStatus;
  /** The shared list (its `url`), or null when the favourites aren't shared. */
  share: WishlistShare | null;
  /**
   * Publishes the favourites (the newest 100 the store still sells, as product cards, headed with the shopper's
   * first name and photo) and answers the link on the store's own site; it follows the favourites from then on.
   * After a stop, it shares again at a new link. `title` is ignored from 0.29.0. Rejects `ShopperError` (`empty`
   * with no favourites, `unavailable`, `unauthorized`, `rate_limited`, `network`).
   */
  shareWishlist: (options?: { title?: string }) => Promise<{ url: string }>;
  /** Stops sharing: the link stops working. Rejects `ShopperError`. */
  stopSharing: () => Promise<void>;
}

const noSubscription = () => () => undefined;
const outsideProvider = () => null;
const unavailable = () => Promise.reject(new ShopperError('unavailable', 'Not inside a ShopifyProvider'));

export function useShopperProfile(): ShopperProfile {
  const store = useShopperStores()?.profile ?? null;
  const state: ShopperProfileState | null = useSyncExternalStore(
    store ? store.subscribe : noSubscription,
    store ? store.getState : outsideProvider,
    store ? store.getState : outsideProvider,
  );
  const setPhoto = useCallback(
    (localUri: string, mimeType?: string) => (store ? store.setPhoto(localUri, mimeType) : unavailable()),
    [store],
  );
  const removePhoto = useCallback(() => (store ? store.removePhoto() : unavailable()), [store]);
  const refresh = useCallback(() => (store ? store.refresh({ force: true }) : unavailable()), [store]);
  return useMemo(() => {
    const photo = state?.photo ?? null;
    const pic = photo && isShopperPic(photo.pic) ? photo.pic : null;
    return {
      status: state ? featureStatus({ ...state, available: true }) : 'unavailable',
      photo,
      pic,
      canEdit: !!state?.canEdit,
      avatarUrl: (size?: AvatarSize | number) => avatarUrlFor(pic, size),
      setPhoto,
      removePhoto,
      refresh,
    };
  }, [state, setPhoto, removePhoto, refresh]);
}

export function useWishlistShare(): WishlistSharing {
  const store = useShopperStores()?.share ?? null;
  const state: WishlistShareState | null = useSyncExternalStore(
    store ? store.subscribe : noSubscription,
    store ? store.getState : outsideProvider,
    store ? store.getState : outsideProvider,
  );
  const shareWishlist = useCallback(
    (options?: { title?: string }) => (store ? store.shareWishlist(options) : unavailable()),
    [store],
  );
  const stopSharing = useCallback(() => (store ? store.stopSharing() : unavailable()), [store]);
  return useMemo(() => ({
    status: state ? wishlistShareStatus(state) : 'unavailable',
    share: state?.share ?? null,
    shareWishlist,
    stopSharing,
  }), [state, shareWishlist, stopSharing]);
}

/** What `useSharedWishlist(code)` answers (0.29.0). */
export interface SharedWishlistView {
  /**
   * `loading` until the snapshot is read, `ready`, `notFound` (the shopper stopped sharing, or a wrong code),
   * `failed` (couldn't be read: `reload()`), `unavailable` (no `profileApi` or shop id, or outside a provider).
   */
  status: 'loading' | 'ready' | 'notFound' | 'failed' | 'unavailable';
  /** The snapshot: draw its cards at once. */
  wishlist: SharedWishlist | null;
  /**
   * The products read live from the store, by product GID, once they come: use them over the snapshot's cards.
   * `null`: the store no longer sells it (hide the card). Absent: not read yet, or the read failed.
   */
  products: Record<string, Product | null>;
  reload(): void;
}

/**
 * Someone's shared wishlist, from the code in its link (`wishlistShareCodeFrom(url)`): the snapshot at once, then
 * the products live. No sign-in needed.
 *
 * ```tsx
 * const code = wishlistShareCodeFrom(url);
 * const shared = useSharedWishlist(code);
 * shared.wishlist?.items
 *   .filter((card) => shared.products[card.id] !== null)
 *   .map((card) => <ProductCard key={card.id} card={card} live={shared.products[card.id]} />);
 * ```
 */
export function useSharedWishlist(code: string | null | undefined): SharedWishlistView {
  const stores = useShopperStores();
  const source = stores?.sharedSource() ?? null;
  const baseUrl = source?.baseUrl ?? null;
  const shopId = source?.shopId ?? null;
  const [attempt, setAttempt] = useState(0);
  const [view, setView] = useState<Omit<SharedWishlistView, 'reload'>>({ status: 'loading', wishlist: null, products: {} });
  const current = useRef(0);

  useEffect(() => {
    const mine = ++current.current;
    if (!baseUrl || !shopId) {
      setView({ status: 'unavailable', wishlist: null, products: {} });
      return;
    }
    if (!isWishlistShareCode(code)) {
      setView({ status: 'notFound', wishlist: null, products: {} });
      return;
    }
    setView((previous) => ({ status: 'loading', wishlist: previous.wishlist?.code === code ? previous.wishlist : null, products: {} }));
    fetchSharedWishlist(code, { baseUrl, shopId }).then(
      (wishlist) => {
        if (mine !== current.current) return;
        if (!wishlist) {
          setView({ status: 'notFound', wishlist: null, products: {} });
          return;
        }
        setView({ status: 'ready', wishlist, products: {} });
        fetchSharedProducts(wishlist.items.map((item) => item.id)).then(
          (products) => {
            if (mine === current.current) setView((previous) => ({ ...previous, products }));
          },
          () => undefined, // The snapshot's cards stay.
        );
      },
      () => {
        if (mine === current.current) setView((previous) => ({ ...previous, status: previous.wishlist ? 'ready' : 'failed' }));
      },
    );
  }, [baseUrl, shopId, code, attempt]);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  return useMemo(() => ({ ...view, reload }), [view, reload]);
}

