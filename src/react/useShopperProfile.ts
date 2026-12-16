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
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { avatarUrlFor, isShopperPic } from '../profilePhoto';
import { featureStatus, type ShopperProfileState } from '../shopperProfile';
import { wishlistShareStatus, type WishlistShareState } from '../wishlistShare';
import { ShopperError } from '../types';
import type { AvatarSize, ShopperFeatureStatus, ShopperPhoto, WishlistShare } from '../types';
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
   * `unavailable` without `shopperApi`, `signedOut` for a guest, `loading` until it's known whether a share
   * exists, `ready` (`share` null: not shared), `saving` while a share or stop is on its way, `failed` when that
   * couldn't be read.
   */
  status: ShopperFeatureStatus;
  /** The shared list (its `url`), or null when the favourites aren't shared. */
  share: WishlistShare | null;
  /**
   * Publishes the favourites (newest first, up to 200) and answers the link; it follows the favourites from
   * then on. After a stop, it shares again at a new link. `title` (60 characters at most) heads the page. Rejects
   * `ShopperError` (`empty` with no favourites, `unavailable`, `unauthorized`, `rate_limited`, `network`).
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
