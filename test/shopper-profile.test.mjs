// Shopper profile photo, synced favourites and shared wishlists (0.28.0, 0.29.0), without React: `avatarUrlFor`,
// the identity headers for both kinds of session, the photo metafield, the error mapping, the photo client (the
// upload's FormData shape, over fetch and over XMLHttpRequest with its one retry), the profile store (cache per
// customer, launch, the 10-minute floor, writes, sign-out), the share store against shopper-actions (create,
// load, stop, the 10 s debounced re-publish on a fake clock), the favourites sync store (debounce, merge, a
// change made while a sync is on its way, stopping) and reading someone's shared wishlist.
import assert from 'node:assert/strict';
import { harness, memoryStorage, response, deferred, jwt } from './auth-helpers.mjs';

/** React Native's FormData keeps `{ uri, name, type }` file parts as given; this one records them. */
class FakeFormData {
  constructor() { this.parts = []; }
  append(name, value, filename) { this.parts.push(filename === undefined ? { name, value } : { name, value, filename }); }
}
global.FormData = FakeFormData;

const calls = [];
let route = () => response(404, { error: 'not_found' });
global.fetch = async (url, init = {}) => {
  calls.push({ url: String(url), method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body });
  return route(String(url), init);
};
const apptileCalls = () => calls.filter((c) => /apptile\.io/.test(c.url));

const sdk = await import('../dist/index.js');
const {
  avatarUrlFor, isShopperPic, parseProfilePhoto, getShopperAuthHeaders, connectShopperSession, shopperErrorFor,
  ShopperError, createProfilePhotoClient, createWishlistClients, createShopperProfileStore, createWishlistShareStore,
  shareableProductIds, photoFileFor, createCustomerSession, SHOPPER_PROFILE_REFRESH_MS, SHOPPER_PROFILE_STORAGE_PREFIX,
  SHOPPER_PROFILE_CURRENT_KEY, WISHLIST_SHARE_DEBOUNCE_MS, WISHLIST_SHARE_STORAGE_PREFIX, WISHLIST_SHARE_MAX_ITEMS,
  DEFAULT_AVATAR_CDN_URL, createWishlistSyncStore, WISHLIST_SYNC_DEBOUNCE_MS, WISHLIST_SYNC_STALE_MS, toSyncedWishlist,
  WISHLIST_SHARE_PARAM, isWishlistShareCode, wishlistShareCodeFrom, toSharedWishlist, fetchSharedWishlist,
} = sdk;
const { featureStatus } = await import('../dist/shopperProfile.js');
const { wishlistShareStatus } = await import('../dist/wishlistShare.js');

const t = harness('shopper profile photo and shared wishlists (core)');

const photo = (version, customer = '7') => ({
  pic: `68843864220/${customer}/${version}`,
  urls: { 96: `https://bcdn.apptile.io/68843864220/profileImages/${customer}/${version}/96.webp`, 256: 'u256', 512: 'u512' },
  updatedAt: '2026-12-16T10:00:00Z',
});
const P1 = photo('aaaaaaaa');
const P2 = photo('bbbbbbbb');
const P3 = photo('cccccccc');
const STORE = { storeDomain: 'skandi-apparel.myshopify.com', storefrontAccessToken: 'sf_public' };
async function rejectsWith(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof ShopperError, `a ShopperError, got ${error}`);
    assert.equal(error.code, code);
    return true;
  });
}
const headerNames = (headers) => Object.keys(headers).map((h) => h.toLowerCase());

// ── avatarUrlFor ────────────────────────────────────────────────────────────
t.section('avatarUrlFor');
await t.check('a photo key gives the CDN URL for each kept size', () => {
  assert.equal(avatarUrlFor('68843864220/7/abcdefgh', 96), 'https://bcdn.apptile.io/68843864220/profileImages/7/abcdefgh/96.webp');
  assert.equal(avatarUrlFor('1/2/abcdefgh', 256), 'https://bcdn.apptile.io/1/profileImages/2/abcdefgh/256.webp');
  assert.equal(avatarUrlFor('1/2/abcdefgh', 512), 'https://bcdn.apptile.io/1/profileImages/2/abcdefgh/512.webp');
  assert.equal(avatarUrlFor('1/2/abcdefgh'), 'https://bcdn.apptile.io/1/profileImages/2/abcdefgh/96.webp', 'default 96');
  assert.equal(DEFAULT_AVATAR_CDN_URL, 'https://bcdn.apptile.io');
});
await t.check('another size gets the next kept size up, 512 at most; a bad size is null', () => {
  assert.match(avatarUrlFor('1/2/abcdefgh', 28), /\/96\.webp$/);
  assert.match(avatarUrlFor('1/2/abcdefgh', 97), /\/256\.webp$/);
  assert.match(avatarUrlFor('1/2/abcdefgh', 300), /\/512\.webp$/);
  assert.match(avatarUrlFor('1/2/abcdefgh', 4000), /\/512\.webp$/);
  for (const size of [0, -96, Number.NaN, Infinity, '96']) assert.equal(avatarUrlFor('1/2/abcdefgh', size), null, String(size));
});
await t.check('anything that is not a photo key is null: never a URL from bad input', () => {
  const bad = [null, undefined, '', 42, 'https://evil.example/x.png', '1/2/ABCDEFGH', '1/2/abcdefg', '1/2/abcdefghijklmnopq',
    '1/2/abcdefgh/extra', '../1/2/abcdefgh', 'a/2/abcdefgh', '1/b/abcdefgh', `${'1'.repeat(21)}/2/abcdefgh`, '1/2/abcd-efgh',
    ' 1/2/abcdefgh', '1/2/abcdefgh\n', '1//abcdefgh'];
  for (const pic of bad) {
    assert.equal(avatarUrlFor(pic, 96), null, JSON.stringify(pic));
    assert.equal(isShopperPic(pic), false, JSON.stringify(pic));
  }
  assert.equal(isShopperPic(`${'1'.repeat(20)}/${'2'.repeat(20)}/${'z'.repeat(16)}`), true, 'the longest valid key');
});
await t.check('a CDN passed in is used without its trailing slash; one that is not http(s) falls back', () => {
  assert.equal(avatarUrlFor('1/2/abcdefgh', 96, 'https://img.example.com/'), 'https://img.example.com/1/profileImages/2/abcdefgh/96.webp');
  assert.equal(avatarUrlFor('1/2/abcdefgh', 96, 'javascript:alert(1)'), 'https://bcdn.apptile.io/1/profileImages/2/abcdefgh/96.webp');
});

// ── The metafield ──────────────────────────────────────────────────────────
t.section('the apptile.profile_photo metafield');
await t.check('a JSON value with a valid pic is the photo; anything else is no photo', () => {
  assert.deepEqual(parseProfilePhoto(JSON.stringify(P1)), P1);
  assert.deepEqual(parseProfilePhoto(JSON.stringify({ pic: '1/2/abcdefgh' })), { pic: '1/2/abcdefgh', urls: { 96: '', 256: '', 512: '' }, updatedAt: '' });
  for (const value of [null, undefined, '', '{not json', '"1/2/abcdefgh"', JSON.stringify({ pic: 'https://evil.example/x.png' }), JSON.stringify({ urls: P1.urls }), 7]) {
    assert.equal(parseProfilePhoto(value), null, String(value));
  }
});

// ── Identity headers ────────────────────────────────────────────────────────
t.section('getShopperAuthHeaders');
function fakeSession(kind, tokens = ['tok']) {
  const state = { kind };
  const session = {
    gets: 0,
    getState: () => state,
    getAccessToken: async () => tokens[Math.min(session.gets++, tokens.length - 1)],
    renewAccessToken: async () => 'renewed',
    state,
  };
  return session;
}
await t.check('nothing connected: null', async () => {
  assert.equal(await getShopperAuthHeaders(), null);
});
await t.check('a password session: the four headers, kind storefront, the store domain bare', async () => {
  const s = fakeSession('password', ['tok_pw']);
  const off = connectShopperSession(s, () => ({ storeDomain: 'HTTPS://Skandi-Apparel.myshopify.com/', storefrontAccessToken: 'sf_public' }));
  assert.deepEqual(await getShopperAuthHeaders(), {
    'X-Shopify-Store-Domain': 'skandi-apparel.myshopify.com',
    'X-Shopify-Storefront-Token': 'sf_public',
    'X-Shopper-Token': 'tok_pw',
    'X-Shopper-Token-Kind': 'storefront',
  });
  off();
});
await t.check('a Shopify sign-in: kind customer-account, with the token asked for each time (fresh)', async () => {
  const s = fakeSession('shopify', ['at_1', 'at_2']);
  const off = connectShopperSession(s, () => STORE);
  assert.equal((await getShopperAuthHeaders())['X-Shopper-Token'], 'at_1');
  const second = await getShopperAuthHeaders();
  assert.equal(second['X-Shopper-Token'], 'at_2', 'never a token kept from before');
  assert.equal(second['X-Shopper-Token-Kind'], 'customer-account');
  assert.equal(s.gets, 2);
  off();
});
await t.check('signed out: null, and no token is asked for', async () => {
  const s = fakeSession(null);
  const off = connectShopperSession(s, () => STORE);
  assert.equal(await getShopperAuthHeaders(), null);
  assert.equal(s.gets, 0);
  off();
});
await t.check('with the shop’s id: X-Shopify-Shop-Id as well; one that isn’t numeric is left out', async () => {
  let off = connectShopperSession(fakeSession('password'), () => ({ ...STORE, shopId: ' 7770001 ' }));
  const headers = await getShopperAuthHeaders();
  assert.equal(headers['X-Shopify-Shop-Id'], '7770001');
  assert.equal(Object.keys(headers).length, 5);
  off();
  off = connectShopperSession(fakeSession('password'), () => ({ ...STORE, shopId: '../7770001' }));
  const without = await getShopperAuthHeaders();
  assert.equal(without['X-Shopify-Shop-Id'], undefined);
  assert.equal(Object.keys(without).length, 4);
  off();
});
await t.check('with the app’s Apptile id: X-Shopify-App-Id (the service sets up a store with it); blank is left out', async () => {
  let off = connectShopperSession(fakeSession('password'), () => ({ ...STORE, shopId: '7770001', apptileAppId: ' app-123 ' }));
  const headers = await getShopperAuthHeaders();
  assert.equal(headers['X-Shopify-App-Id'], 'app-123');
  assert.equal(Object.keys(headers).length, 6);
  off();
  off = connectShopperSession(fakeSession('password'), () => ({ ...STORE, apptileAppId: '  ' }));
  assert.equal((await getShopperAuthHeaders())['X-Shopify-App-Id'], undefined);
  off();
});
await t.check('a token that cannot be refreshed (offline) is null, never a throw; signed out meanwhile is null', async () => {
  const offline = { getState: () => ({ kind: 'shopify' }), getAccessToken: async () => { throw new TypeError('Network request failed'); } };
  let off = connectShopperSession(offline, () => STORE);
  assert.equal(await getShopperAuthHeaders(), null);
  off();
  const state = { kind: 'shopify' };
  const leaving = { getState: () => state, getAccessToken: async () => { state.kind = null; return 'at_old'; } };
  off = connectShopperSession(leaving, () => STORE);
  assert.equal(await getShopperAuthHeaders(), null);
  off();
});
await t.check('an old disconnect does not disconnect the session that replaced it', async () => {
  const offA = connectShopperSession(fakeSession('password', ['a']), () => STORE);
  const offB = connectShopperSession(fakeSession('password', ['b']), () => STORE);
  offA();
  assert.equal((await getShopperAuthHeaders())['X-Shopper-Token'], 'b');
  offB();
  assert.equal(await getShopperAuthHeaders(), null);
});
await t.check('a real Customer Account session about to expire is refreshed before its token is sent', async () => {
  let clock = 1_800_000_000_000;
  const storage = memoryStorage({ 'auth.token': 'at_old', 'auth.refreshToken': 'rt_1', 'auth.expiresAt': String(clock + 3_600_000) });
  route = (url) => {
    if (url.endsWith('/oauth/token')) return response(200, { access_token: 'at_new', refresh_token: 'rt_2', expires_in: 3600, id_token: jwt({}) });
    if (url.includes('/account/customer/api/')) {
      return response(200, { data: { customer: { id: 'gid://shopify/Customer/7', firstName: 'A', lastName: null, emailAddress: null, phoneNumber: null, defaultAddress: null, apptileProfilePhoto: null } } });
    }
    return response(404, {});
  };
  const session = createCustomerSession({
    storage: () => storage,
    options: () => ({ customerAccount: { shopId: '68843864220', clientId: 'client-1' } }),
    emit: () => undefined,
    now: () => clock,
  });
  await session.restore();
  const off = connectShopperSession(session, () => STORE);
  assert.equal((await getShopperAuthHeaders())['X-Shopper-Token'], 'at_old', 'still valid');
  clock += 3_600_000; // past the expiry
  const headers = await getShopperAuthHeaders();
  assert.equal(headers['X-Shopper-Token'], 'at_new');
  assert.equal(headers['X-Shopper-Token-Kind'], 'customer-account');
  assert.equal(calls.filter((c) => c.url.endsWith('/oauth/token')).length, 1);
  off();
});

// ── Error mapping ───────────────────────────────────────────────────────────
t.section('errors');
await t.check('the services’ codes and statuses map to the typed errors', () => {
  const cases = [
    [401, { error: 'shopper_unauthorized' }, 'photo', 'unauthorized'],
    [401, null, 'share', 'unauthorized'],
    [403, { error: 'photo_blocked' }, 'photo', 'photo_blocked'],
    [403, null, 'photo', 'photo_blocked'],
    [403, null, 'share', 'unauthorized'],
    [413, null, 'photo', 'too_large'],
    [413, { error: 'too_large' }, 'photo', 'too_large'],
    [400, { error: 'not_image' }, 'photo', 'not_image'],
    [400, null, 'photo', 'not_image'],
    [415, null, 'photo', 'not_image'],
    [400, { error: 'too_large' }, 'photo', 'too_large'],
    [429, { error: 'rate_limited' }, 'photo', 'rate_limited'],
    [429, null, 'share', 'rate_limited'],
    [404, null, 'share', 'unavailable'],
    [500, null, 'photo', 'network'],
    [502, { message: 'Bad gateway' }, 'share', 'network'],
    [400, null, 'share', 'network'],
    [400, { message: 'Validation failed', errors: [] }, 'share', 'network'],
    [503, { error: 'shopify_unavailable' }, 'share', 'network'],
    [503, { error: 'shopify_unavailable' }, 'photo', 'network'],
    // A store that can't keep photos or favourites, or make its Wishlist page: the feature isn't offered there.
    [403, { error: 'photos_not_enabled' }, 'photo', 'unavailable'],
    [403, { error: 'wishlist_not_enabled' }, 'wishlist', 'unavailable'],
    [403, { error: 'sharing_not_enabled' }, 'share', 'unavailable'],
    // A share of favourites the store no longer sells.
    [400, { error: 'bad_request' }, 'share', 'empty'],
    [400, { error: 'bad_request' }, 'wishlist', 'network'],
    [403, null, 'wishlist', 'unauthorized'],
  ];
  for (const [status, body, kind, code] of cases) {
    const error = shopperErrorFor(status, body, kind);
    assert.ok(error instanceof ShopperError);
    assert.equal(error.code, code, `${status} ${JSON.stringify(body)} ${kind}`);
    assert.equal(error.status, status);
  }
});

// ── The photo service client ────────────────────────────────────────────────
t.section('profileApi client');
let offSession = connectShopperSession(fakeSession('shopify', ['at_1']), () => ({ ...STORE, shopId: '7770001' }));
const photoClient = createProfilePhotoClient({ baseUrl: 'https://api.apptile.io/shopify-app-proxy/' });
let photoAnswer = () => response(200, { photo: P1 });
route = (url, init) => (url.includes('/shopper-profile/photo') ? photoAnswer(url, init) : response(404, {}));
calls.length = 0;

await t.check('upload: PUT /shopper-profile/photo, one RN FormData part { uri, name, type }, the headers, no Content-Type', async () => {
  const answer = await photoClient.uploadPhoto('file:///var/mobile/picked.jpg', 'image/jpeg');
  assert.deepEqual(answer, P1);
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.url, 'https://api.apptile.io/shopify-app-proxy/shopper-profile/photo');
  assert.equal(call.method, 'PUT');
  assert.ok(call.body instanceof FakeFormData);
  assert.deepEqual(call.body.parts, [{ name: 'photo', value: { uri: 'file:///var/mobile/picked.jpg', name: 'photo.jpg', type: 'image/jpeg' } }]);
  assert.ok(!headerNames(call.headers).includes('content-type'), 'fetch writes the multipart boundary itself');
  assert.equal(call.headers['X-Shopify-Shop-Id'], '7770001');
  assert.equal(call.headers['X-Shopper-Token'], 'at_1');
  assert.equal(call.headers['X-Shopper-Token-Kind'], 'customer-account');
  assert.equal(call.headers['X-Shopify-Store-Domain'], 'skandi-apparel.myshopify.com');
  assert.equal(call.headers['X-Shopify-Storefront-Token'], 'sf_public');
});
await t.check('the file type: from mimeType, else the extension, else JPEG; a type the service refuses is not sent', async () => {
  assert.deepEqual(photoFileFor('file:///x/IMG_1.HEIC'), { type: 'image/heic', name: 'photo.heic' });
  assert.deepEqual(photoFileFor('file:///x/a.png?v=1'), { type: 'image/png', name: 'photo.png' });
  assert.deepEqual(photoFileFor('file:///x/a', 'image/jpg'), { type: 'image/jpeg', name: 'photo.jpg' });
  assert.deepEqual(photoFileFor('ph://ABC-123'), { type: 'image/jpeg', name: 'photo.jpg' });
  assert.deepEqual(photoFileFor('file:///x/a.webp', 'IMAGE/WEBP'), { type: 'image/webp', name: 'photo.webp' });
  assert.equal(photoFileFor('file:///x/a.gif'), null);
  calls.length = 0;
  await rejectsWith(photoClient.uploadPhoto('file:///x/a.gif', 'image/gif'), 'not_image');
  assert.equal(calls.length, 0);
});
await t.check('the service’s refusals are typed: 413 too_large, 400 not_image, 429 rate_limited, 401 unauthorized', async () => {
  for (const [status, body, code] of [[413, { error: 'too_large' }, 'too_large'], [400, { error: 'not_image' }, 'not_image'],
    [429, { error: 'rate_limited' }, 'rate_limited'], [401, { error: 'shopper_unauthorized' }, 'unauthorized'],
    [503, { error: 'shopify_unavailable' }, 'network'], [503, '', 'network']]) {
    photoAnswer = () => response(status, body);
    await rejectsWith(photoClient.uploadPhoto('file:///p.jpg', 'image/jpeg'), code);
  }
  photoAnswer = () => { throw new TypeError('Network request failed'); };
  await rejectsWith(photoClient.uploadPhoto('file:///p.jpg', 'image/jpeg'), 'network');
});
await t.check('a 401 renews a Shopify sign-in once and sends a new form with the new token', async () => {
  offSession();
  const state = { kind: 'shopify' };
  let token = 'at_stale';
  offSession = connectShopperSession({ getState: () => state, getAccessToken: async () => token, renewAccessToken: async () => (token = 'at_fresh') }, () => ({ ...STORE, apptileAppId: 'app-123' }));
  photoAnswer = (url, init) => (init.headers['X-Shopper-Token'] === 'at_fresh' ? response(200, { photo: P2 }) : response(401, { error: 'shopper_unauthorized' }));
  calls.length = 0;
  assert.deepEqual(await photoClient.uploadPhoto('file:///p.jpg'), P2);
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].body, calls[1].body, 'a part is not sent twice');
});
await t.check('remove: DELETE /shopper-profile/photo', async () => {
  photoAnswer = () => response(200, { photo: null });
  calls.length = 0;
  await photoClient.removePhoto();
  assert.equal(calls[0].method, 'DELETE');
  assert.equal(calls[0].url, 'https://api.apptile.io/shopify-app-proxy/shopper-profile/photo');
});
await t.check('signed out: unauthorized, and nothing is sent', async () => {
  offSession();
  offSession = connectShopperSession(fakeSession(null), () => STORE);
  calls.length = 0;
  await rejectsWith(photoClient.uploadPhoto('file:///p.jpg'), 'unauthorized');
  assert.equal(calls.length, 0);
  offSession();
});

// ── The upload over XMLHttpRequest (React Native under Expo, 0.28.4) ───────
t.section('the upload over XMLHttpRequest');
/** React Native's XMLHttpRequest, answering from `plan`: `'error'` is a failed connection, else `{ status, body }`. */
class FakeXHR {
  static plan = [];
  static sent = [];
  constructor() { this.headers = {}; }
  open(method, url) { this.method = method; this.url = url; }
  setRequestHeader(name, value) { this.headers[name] = value; }
  send(body) {
    FakeXHR.sent.push({ method: this.method, url: this.url, headers: this.headers, body, timeout: this.timeout });
    const next = FakeXHR.plan.shift() ?? { status: 200, body: { photo: P1 } };
    setImmediate(() => {
      if (next === 'error') { this.onerror?.(); return; }
      this.status = next.status;
      this.responseText = JSON.stringify(next.body);
      this.onload?.();
    });
  }
}
global.XMLHttpRequest = FakeXHR;
offSession = connectShopperSession(fakeSession('shopify', ['at_x']), () => ({ ...STORE, shopId: '7770001', apptileAppId: 'app-123' }));
await t.check('the photo goes through XMLHttpRequest, not fetch (Expo’s fetch refuses the file part), with the headers', async () => {
  calls.length = 0;
  FakeXHR.sent.length = 0;
  assert.deepEqual(await photoClient.uploadPhoto('file:///var/mobile/picked.jpg', 'image/jpeg'), P1);
  assert.equal(calls.length, 0, 'not fetch');
  assert.equal(FakeXHR.sent.length, 1);
  const [sent] = FakeXHR.sent;
  assert.equal(sent.method, 'PUT');
  assert.equal(sent.url, 'https://api.apptile.io/shopify-app-proxy/shopper-profile/photo');
  assert.deepEqual(sent.body.parts, [{ name: 'photo', value: { uri: 'file:///var/mobile/picked.jpg', name: 'photo.jpg', type: 'image/jpeg' } }]);
  assert.ok(!headerNames(sent.headers).includes('content-type'), 'XMLHttpRequest writes the multipart boundary itself');
  assert.equal(sent.headers['X-Shopper-Token'], 'at_x');
  assert.equal(sent.headers['X-Shopify-App-Id'], 'app-123');
  assert.equal(sent.timeout, 60_000, 'an upload gets a minute');
});
await t.check('a connection that fails (iOS’s idle HTTP/3, POSIX 40) is tried once more, on a new request', async () => {
  FakeXHR.sent.length = 0;
  FakeXHR.plan = ['error', { status: 200, body: { photo: P2 } }];
  assert.deepEqual(await photoClient.uploadPhoto('file:///p.jpg', 'image/jpeg'), P2);
  assert.equal(FakeXHR.sent.length, 2);
});
await t.check('failing twice is network; a refusal is not retried', async () => {
  FakeXHR.sent.length = 0;
  FakeXHR.plan = ['error', 'error'];
  await rejectsWith(photoClient.uploadPhoto('file:///p.jpg', 'image/jpeg'), 'network');
  assert.equal(FakeXHR.sent.length, 2);
  FakeXHR.sent.length = 0;
  FakeXHR.plan = [{ status: 413, body: { error: 'too_large' } }];
  await rejectsWith(photoClient.uploadPhoto('file:///p.jpg', 'image/jpeg'), 'too_large');
  assert.equal(FakeXHR.sent.length, 1);
});
await t.check('a JSON call (no file) still goes through fetch', async () => {
  calls.length = 0;
  FakeXHR.sent.length = 0;
  photoAnswer = () => response(200, { photo: null });
  route = (url, init) => (url.includes('/shopper-profile/photo') ? photoAnswer(url, init) : response(404, {}));
  await photoClient.removePhoto();
  assert.equal(calls.length, 1);
  assert.equal(FakeXHR.sent.length, 0);
});
offSession();
delete global.XMLHttpRequest;

// ── The profile store ──────────────────────────────────────────────────────
t.section('the profile store');
let clock = 1_800_000_000_000;
const now = () => clock;
let readAnswer = async () => ({ customerId: 'gid://shopify/Customer/7', photo: P2 });
let reads = 0;
offSession = connectShopperSession(fakeSession('password', ['tok_pw']), () => ({ ...STORE, shopId: '7770001' }));
let writer = createProfilePhotoClient({ baseUrl: 'https://api.apptile.io/shopify-app-proxy' });
const profileStorage = memoryStorage({
  [SHOPPER_PROFILE_CURRENT_KEY]: '99',
  [`${SHOPPER_PROFILE_STORAGE_PREFIX}99`]: JSON.stringify({ customerId: '99', photo: P1, fetchedAt: clock }),
});
const makeProfileStore = (storage = profileStorage) => createShopperProfileStore({
  read: async () => { reads += 1; return readAnswer(); },
  writer: () => writer,
  storage: () => storage,
  now,
});
let profile = makeProfileStore();
profile.setCanEdit(true);
const status = (store) => featureStatus({ ...store.getState(), available: true });
const signedIn = (customerId, extra = {}) => ({ signedIn: true, restoring: false, customerId, ...extra });

await t.check('restoring at launch: loading, not signed out', () => {
  assert.equal(status(profile), 'loading');
});
await t.check('a launch that ends signed out: signedOut, and a cache left from a session that ended is cleared', async () => {
  profile.setSession({ signedIn: false, restoring: false, customerId: null });
  await profile.settled();
  assert.equal(status(profile), 'signedOut');
  assert.deepEqual(profileStorage.dump(), {});
});
await t.check('signing in: the photo comes with the profile, with no read, and is cached for that customer', async () => {
  profile.setSession(signedIn('gid://shopify/Customer/7', { photo: P1 }));
  await profile.settled();
  assert.equal(status(profile), 'ready');
  assert.deepEqual(profile.getState().photo, P1);
  assert.equal(reads, 0);
  assert.deepEqual(JSON.parse(profileStorage.map.get(`${SHOPPER_PROFILE_STORAGE_PREFIX}7`)), { customerId: '7', photo: P1, fetchedAt: clock });
  assert.equal(profileStorage.map.get(SHOPPER_PROFILE_CURRENT_KEY), '7');
});
await t.check('the foreground reads again only once the last read is 10 minutes old', async () => {
  clock += SHOPPER_PROFILE_REFRESH_MS - 1;
  profile.foreground();
  await profile.settled();
  assert.equal(reads, 0);
  clock += 1;
  profile.foreground();
  profile.foreground(); // one read in flight is shared
  await profile.settled();
  assert.equal(reads, 1);
  assert.deepEqual(profile.getState().photo, P2);
  assert.deepEqual(JSON.parse(profileStorage.map.get(`${SHOPPER_PROFILE_STORAGE_PREFIX}7`)).photo, P2);
  profile.foreground();
  await profile.settled();
  assert.equal(reads, 1, 'just read');
});
await t.check('refresh({ force }) reads now; a read answering for another customer is refused and changes nothing', async () => {
  readAnswer = async () => ({ customerId: 'gid://shopify/Customer/9', photo: P3 });
  await rejectsWith(profile.refresh({ force: true }), 'unauthorized');
  assert.deepEqual(profile.getState().photo, P2);
  readAnswer = async () => ({ customerId: 'gid://shopify/Customer/7', photo: P2 });
});
await t.check('the next launch shows the cached photo while the session restores, before any read', async () => {
  const next = makeProfileStore();
  next.setSession({ signedIn: false, restoring: true, customerId: null });
  next.setSession({ signedIn: true, restoring: true, customerId: null });
  await next.settled();
  assert.equal(status(next), 'ready');
  assert.deepEqual(next.getState().photo, P2);
  const before = reads;
  // The profile loads without the metafield field (an older answer): the cache is under 10 minutes old.
  next.setSession(signedIn('gid://shopify/Customer/7'));
  await next.settled();
  assert.equal(reads, before, 'fresh cache: no read');
  // The profile brings a photo changed on another device: it wins.
  next.setSession(signedIn('gid://shopify/Customer/7', { photo: P3 }));
  assert.deepEqual(next.getState().photo, P3);
});
await t.check('setPhoto: saving while it runs, then the answer is the photo at once, and cached', async () => {
  let release;
  const held = new Promise((r) => { release = r; });
  route = async (url) => {
    if (url.endsWith('/shopper-profile/photo')) { await held; return response(200, { photo: P3 }); }
    return response(404, {});
  };
  const upload = profile.setPhoto('file:///p.jpg', 'image/jpeg');
  assert.equal(status(profile), 'saving');
  release();
  assert.deepEqual(await upload, P3);
  assert.equal(status(profile), 'ready');
  assert.deepEqual(profile.getState().photo, P3);
  await profile.settled();
  assert.deepEqual(JSON.parse(profileStorage.map.get(`${SHOPPER_PROFILE_STORAGE_PREFIX}7`)).photo, P3);
});
await t.check('a profile read from before the upload (the old photo) does not put the old photo back', () => {
  profile.setSession(signedIn('gid://shopify/Customer/7', { photo: P1 }));
  assert.deepEqual(profile.getState().photo, P3);
});
await t.check('a read that started before an upload and answers after it does not put the old photo back', async () => {
  const slow = deferred();
  readAnswer = () => slow.promise;
  const reading = profile.refresh({ force: true });
  route = (url) => (url.endsWith('/shopper-profile/photo') ? response(200, { photo: P2 }) : response(404, {}));
  await profile.setPhoto('file:///p2.jpg');
  slow.resolve({ customerId: 'gid://shopify/Customer/7', photo: P3 });
  await reading;
  assert.deepEqual(profile.getState().photo, P2);
  readAnswer = async () => ({ customerId: 'gid://shopify/Customer/7', photo: P2 });
});
await t.check('a refused upload rejects typed and leaves the photo; removePhoto clears it', async () => {
  route = (url, init) => {
    if (!url.endsWith('/shopper-profile/photo')) return response(404, {});
    return init.method === 'PUT' ? response(429, { error: 'rate_limited' }) : response(200, { photo: null });
  };
  await rejectsWith(profile.setPhoto('file:///p.jpg'), 'rate_limited');
  assert.equal(status(profile), 'ready');
  assert.deepEqual(profile.getState().photo, P2);
  await profile.removePhoto();
  assert.equal(profile.getState().photo, null);
  assert.equal(status(profile), 'ready');
  await profile.settled();
  assert.equal(JSON.parse(profileStorage.map.get(`${SHOPPER_PROFILE_STORAGE_PREFIX}7`)).photo, null);
});
await t.check('without profileApi: writes reject unavailable with nothing sent; reading still works', async () => {
  const saved = writer;
  writer = null;
  profile.setCanEdit(false);
  calls.length = 0;
  await rejectsWith(profile.setPhoto('file:///p.jpg'), 'unavailable');
  await rejectsWith(profile.removePhoto(), 'unavailable');
  assert.equal(apptileCalls().length, 0);
  assert.equal(profile.getState().canEdit, false);
  assert.deepEqual(await profile.refresh({ force: true }), P2);
  assert.equal(status(profile), 'ready');
  writer = saved;
  profile.setCanEdit(true);
});
await t.check('another account: that customer’s own photo, never the last one’s', async () => {
  readAnswer = async () => ({ customerId: 'gid://shopify/Customer/8', photo: null });
  profile.setSession(signedIn('gid://shopify/Customer/8'));
  assert.equal(profile.getState().photo, null, 'not 7’s photo, even for a frame');
  assert.equal(status(profile), 'loading');
  await profile.settled();
  assert.equal(status(profile), 'ready');
  assert.equal(profile.getState().photo, null);
  assert.equal(profile.getState().customerId, '8');
});
await t.check('signing out clears the photo and every cached one', async () => {
  profile.setSession({ signedIn: false, restoring: false, customerId: null });
  await profile.settled();
  assert.equal(status(profile), 'signedOut');
  assert.equal(profile.getState().photo, null);
  assert.deepEqual(profileStorage.dump(), {}, 'both customers’ caches and the launch pointer');
  await rejectsWith(profile.setPhoto('file:///p.jpg'), 'unauthorized');
  await rejectsWith(profile.refresh(), 'unauthorized');
});
await t.check('a failed first read with nothing cached is failed; the next foreground tries again', async () => {
  const fresh = makeProfileStore(memoryStorage());
  readAnswer = async () => { throw new TypeError('Network request failed'); };
  fresh.setSession(signedIn('gid://shopify/Customer/7'));
  await fresh.settled();
  assert.equal(status(fresh), 'failed');
  readAnswer = async () => ({ customerId: 'gid://shopify/Customer/7', photo: P1 });
  fresh.foreground();
  await fresh.settled();
  assert.equal(status(fresh), 'ready');
  assert.deepEqual(fresh.getState().photo, P1);
});
offSession();

// ── The share store (shopper-actions, 0.29.0) ──────────────────────────────
t.section('the share store');
/** Timers that run only when the test moves the clock. */
function fakeClock() {
  let time = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    setTimer: (run, ms) => { const id = nextId++; timers.set(id, { at: time + ms, run }); return id; },
    clearTimer: (id) => timers.delete(id),
    async advance(ms) {
      const until = time + ms;
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        time = due[1].at;
        due[1].run();
        await new Promise((resolve) => setImmediate(resolve));
      }
      time = until;
      await new Promise((resolve) => setImmediate(resolve));
    },
    pending: () => timers.size,
  };
}
const gid = (n) => `gid://shopify/Product/${n}`;
const numeric = (id) => String(id).replace('gid://shopify/Product/', '');
const BASE = 'https://shopper-actions.apptile.io';
const CODE = '7-AbCdEfGhIjKl';
const LINK = `https://skandi.example/pages/wishlist?${WISHLIST_SHARE_PARAM}=${CODE}`;
/** The service answers lists with numeric ids, as it stores them. */
const asStored = (list) => ({
  items: list.items.map((item) => ({ ...item, id: numeric(item.id) })),
  removed: list.removed.map((removal) => ({ ...removal, id: numeric(removal.id) })),
  updatedAt: '2026-12-18T00:00:00.000Z',
});
/** This phone's favourites and removals, as `wishlist.syncState()` gives them. */
let phone = { items: [], removed: [] };
let server = null; // the share the service holds
let shareAnswer = null; // forces an answer for POST
let holdPost = null;
const shareRoute = async (url, init) => {
  if (url === `${BASE}/shopper-profile/wishlist/share` && init.method === 'POST') {
    if (holdPost) await holdPost;
    if (shareAnswer) return response(shareAnswer.status, shareAnswer.body);
    const body = JSON.parse(init.body);
    server = { code: CODE, url: LINK, createdAt: 'c', updatedAt: `u${calls.length}`, itemCount: body.items.length };
    return response(200, { share: server, wishlist: asStored(body) });
  }
  if (url === `${BASE}/shopper-profile/wishlist/share` && init.method === 'DELETE') { server = null; return response(200, { share: null }); }
  if (url === `${BASE}/shopper-profile/wishlist` && init.method === 'GET') {
    return response(200, { wishlist: { items: [], removed: [], updatedAt: '1970-01-01T00:00:00.000Z' }, share: server });
  }
  return response(404, { error: 'not_found' });
};
route = shareRoute;
const posts = () => calls.filter((c) => c.method === 'POST' && c.url.endsWith('/shopper-profile/wishlist/share'));
const postIds = (i) => JSON.parse(posts()[i].body).items.map((item) => item.id);
offSession = connectShopperSession(fakeSession('shopify', ['at_1']), () => ({ ...STORE, shopId: '7770001' }));
let shareClient = null;
const timers = fakeClock();
const shareStorage = memoryStorage();
const shareErrors = [];
const applied = [];
const makeShareStore = (storage = shareStorage) => createWishlistShareStore({
  client: () => shareClient,
  list: () => phone,
  applySynced: (list) => applied.push(list),
  storage: () => storage,
  setTimer: timers.setTimer,
  clearTimer: timers.clearTimer,
  onError: (e) => shareErrors.push(e),
});
/** The favourites changed on this phone: the list the store sends, and the ids it follows. */
function favourites(store, ids) {
  phone = { items: ids.map((id, i) => ({ productId: id, handle: `h${numeric(id)}`, addedAt: 1_000 - i })), removed: phone.removed };
  store.favouritesChanged(ids);
}
let share = makeShareStore();
calls.length = 0;

await t.check('without profileApi: unavailable, nothing sent, and every call rejects unavailable', async () => {
  share.setSession(signedIn('gid://shopify/Customer/7'));
  favourites(share, [gid(1)]);
  await share.settled();
  assert.equal(wishlistShareStatus(share.getState()), 'unavailable');
  await rejectsWith(share.shareWishlist(), 'unavailable');
  await rejectsWith(share.stopSharing(), 'unavailable');
  assert.equal(calls.length, 0);
});
await t.check('with profileApi: the share is read (GET /shopper-profile/wishlist); none is ready with share null', async () => {
  shareClient = createWishlistClients({ baseUrl: `${BASE}/` }).share;
  share.setAvailable(true);
  await share.settled();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].url, `${BASE}/shopper-profile/wishlist`);
  assert.equal(calls[0].headers['X-Shopper-Token-Kind'], 'customer-account');
  assert.equal(calls[0].headers['X-Shopify-Shop-Id'], '7770001');
  assert.equal(wishlistShareStatus(share.getState()), 'ready');
  assert.equal(share.getState().share, null);
});
await t.check('not shared: a favourites change sends nothing', async () => {
  favourites(share, [gid(3), gid(2), gid(1)]);
  await timers.advance(WISHLIST_SHARE_DEBOUNCE_MS * 2);
  assert.equal(posts().length, 0);
});
await t.check('shareWishlist POSTs this phone’s whole list and removals, and answers the link on the store’s site', async () => {
  phone.removed = [{ productId: gid(9), at: 500 }];
  favourites(share, [gid(3), gid(2), gid(1)]);
  const { url } = await share.shareWishlist();
  assert.equal(url, LINK);
  assert.equal(posts().length, 1);
  assert.deepEqual(JSON.parse(posts()[0].body), {
    items: [{ id: gid(3), handle: 'h3', addedAt: 1000 }, { id: gid(2), handle: 'h2', addedAt: 999 }, { id: gid(1), handle: 'h1', addedAt: 998 }],
    removed: [{ id: gid(9), at: 500 }],
  });
  assert.equal(posts()[0].headers['Content-Type'], 'application/json');
  assert.equal(share.getState().share.url, LINK);
  assert.equal(share.getState().share.slug, CODE, 'the code, as the slug');
  assert.equal(wishlistShareStatus(share.getState()), 'ready');
  await share.settled();
  assert.deepEqual(JSON.parse(shareStorage.map.get(`${WISHLIST_SHARE_STORAGE_PREFIX}7`)).ids, [gid(3), gid(2), gid(1)]);
});
await t.check('the merged list the share answers becomes this phone’s, with the service’s numeric ids as GIDs', () => {
  assert.deepEqual(applied.at(-1), {
    items: [{ productId: gid(3), handle: 'h3', addedAt: 1000 }, { productId: gid(2), handle: 'h2', addedAt: 999 }, { productId: gid(1), handle: 'h1', addedAt: 998 }],
    removed: [{ productId: gid(9), at: 500 }],
  });
});
await t.check('a favourites change re-publishes 10 s after the last change, once, with the newest list', async () => {
  favourites(share, [gid(4), gid(3), gid(2), gid(1)]);
  await timers.advance(9_000);
  assert.equal(posts().length, 1, 'not yet');
  favourites(share, [gid(5), gid(4), gid(3), gid(2), gid(1)]);
  await timers.advance(9_999);
  assert.equal(posts().length, 1, 'the second change restarted the 10 s');
  await timers.advance(1);
  await share.settled();
  assert.equal(posts().length, 2);
  assert.deepEqual(postIds(1), [gid(5), gid(4), gid(3), gid(2), gid(1)]);
  await timers.advance(WISHLIST_SHARE_DEBOUNCE_MS * 3);
  assert.equal(posts().length, 2, 'nothing more');
});
await t.check('the same list again, or an empty one, sends nothing; favourites again re-publish', async () => {
  favourites(share, [gid(5), gid(4), gid(3), gid(2), gid(1)]);
  favourites(share, []);
  await timers.advance(WISHLIST_SHARE_DEBOUNCE_MS * 2);
  assert.equal(posts().length, 2);
  favourites(share, [gid(6)]);
  await timers.advance(WISHLIST_SHARE_DEBOUNCE_MS);
  await share.settled();
  assert.equal(posts().length, 3);
  assert.deepEqual(postIds(2), [gid(6)]);
});
await t.check('favourites changed while a share is on its way: its answer is not taken (it would undo the change)', async () => {
  const appliedBefore = applied.length;
  let release;
  holdPost = new Promise((r) => { release = r; });
  favourites(share, [gid(7), gid(6)]);
  const sharing = share.shareWishlist();
  await new Promise((r) => setImmediate(r));
  favourites(share, [gid(8), gid(7), gid(6)]); // saved while the POST is held
  release();
  holdPost = null;
  await sharing;
  assert.equal(applied.length, appliedBefore, 'the answer lacks 8: not taken');
  await timers.advance(WISHLIST_SHARE_DEBOUNCE_MS);
  await share.settled();
  assert.deepEqual(postIds(posts().length - 1), [gid(8), gid(7), gid(6)], 'the newer list follows');
  assert.equal(applied.length, appliedBefore + 1, 'and its answer is taken');
});
await t.check('a re-publish that fails is tried again when the app comes back to the foreground', async () => {
  const before = posts().length;
  shareAnswer = { status: 500, body: { error: 'boom' } };
  favourites(share, [gid(9), gid(8)]);
  await timers.advance(WISHLIST_SHARE_DEBOUNCE_MS);
  await share.settled();
  assert.equal(posts().length, before + 1);
  assert.equal(shareErrors.at(-1).code, 'network');
  assert.equal(share.getState().share.url, LINK, 'the share stays');
  shareAnswer = null;
  share.foreground();
  await timers.advance(WISHLIST_SHARE_DEBOUNCE_MS);
  await share.settled();
  assert.equal(posts().length, before + 2);
  assert.deepEqual(postIds(before + 1), [gid(9), gid(8)]);
});
await t.check('stopSharing cancels a pending re-publish, DELETEs, and nothing is published after', async () => {
  const before = posts().length;
  favourites(share, [gid(10), gid(9), gid(8)]);
  const stopping = share.stopSharing();
  assert.equal(wishlistShareStatus(share.getState()), 'saving');
  await stopping;
  const deletes = calls.filter((c) => c.method === 'DELETE');
  assert.equal(deletes.length, 1);
  assert.equal(deletes[0].url, `${BASE}/shopper-profile/wishlist/share`);
  assert.equal(share.getState().share, null);
  assert.equal(wishlistShareStatus(share.getState()), 'ready');
  await timers.advance(WISHLIST_SHARE_DEBOUNCE_MS * 2);
  await share.settled();
  assert.equal(posts().length, before);
  assert.equal(shareStorage.map.has(`${WISHLIST_SHARE_STORAGE_PREFIX}7`), false);
});
await t.check('a stop is never overtaken by a re-publish already on its way', async () => {
  await share.shareWishlist();
  favourites(share, [gid(11), gid(10)]);
  let release;
  holdPost = new Promise((r) => { release = r; });
  await timers.advance(WISHLIST_SHARE_DEBOUNCE_MS); // the re-publish is sent, and held
  const stopped = share.stopSharing();
  release();
  holdPost = null;
  await stopped;
  await share.settled();
  assert.equal(server, null, 'the DELETE went after the POST');
  assert.equal(share.getState().share, null);
});
await t.check('no favourites: shareWishlist rejects empty and sends nothing', async () => {
  favourites(share, []);
  const before = posts().length;
  await rejectsWith(share.shareWishlist(), 'empty');
  assert.equal(posts().length, before);
});
await t.check('refusals are typed: none still on sale empty, a store without a Wishlist page unavailable, 429 rate_limited', async () => {
  favourites(share, [gid(1)]);
  for (const [status, body, code] of [[400, { error: 'bad_request' }, 'empty'], [403, { error: 'sharing_not_enabled' }, 'unavailable'],
    [429, { error: 'rate_limited' }, 'rate_limited'], [403, { error: 'wishlist_not_enabled' }, 'unavailable']]) {
    shareAnswer = { status, body };
    await rejectsWith(share.shareWishlist(), code);
  }
  shareAnswer = null;
  assert.equal(share.getState().share, null);
});
await t.check('a change made before the app closed is published at the next launch, after the GET', async () => {
  await share.shareWishlist(); // shared [1]
  await share.settled();
  // The shopper saves another product, and the app is closed inside the 10 s.
  favourites(share, [gid(2), gid(1)]);
  share.dispose();
  const before = posts().length;
  const next = makeShareStore();
  next.setAvailable(true);
  favourites(next, [gid(2), gid(1)]);
  next.setSession({ signedIn: false, restoring: true, customerId: null });
  next.setSession(signedIn('gid://shopify/Customer/7'));
  await next.settled();
  assert.equal(next.getState().share.url, LINK);
  await timers.advance(WISHLIST_SHARE_DEBOUNCE_MS);
  await next.settled();
  assert.equal(posts().length, before + 1);
  assert.deepEqual(postIds(before), [gid(2), gid(1)]);
  share = next;
});
await t.check('signing out forgets the share on this device (it stays shared) and cancels a pending re-publish', async () => {
  favourites(share, [gid(3), gid(2), gid(1)]);
  const deletesBefore = calls.filter((c) => c.method === 'DELETE').length;
  const postsBefore = posts().length;
  share.setSession({ signedIn: false, restoring: false, customerId: null });
  await timers.advance(WISHLIST_SHARE_DEBOUNCE_MS * 2);
  await share.settled();
  assert.equal(wishlistShareStatus(share.getState()), 'signedOut');
  assert.equal(share.getState().share, null);
  assert.equal(posts().length, postsBefore);
  assert.equal(calls.filter((c) => c.method === 'DELETE').length, deletesBefore);
  assert.ok(server, 'still shared on the service');
  assert.equal(shareStorage.map.has(`${WISHLIST_SHARE_STORAGE_PREFIX}7`), false);
  await rejectsWith(share.shareWishlist(), 'unauthorized');
});
await t.check('shareableProductIds: numeric ids become GIDs, repeats and other GIDs go, at most 100 (the service’s limit)', () => {
  assert.equal(WISHLIST_SHARE_MAX_ITEMS, 100);
  assert.deepEqual(shareableProductIds(['12', gid(12), gid(13), 'x', null]), [gid(12), gid(13)]);
  const many = Array.from({ length: 250 }, (_, i) => gid(i + 1));
  const kept = shareableProductIds(many);
  assert.equal(kept.length, 100);
  assert.equal(kept[0], gid(1));
  assert.equal(kept[99], gid(100));
});
offSession();

// ── The favourites sync (0.29.0) ───────────────────────────────────────────
t.section('the favourites sync');
let syncNow = 1_900_000_000_000;
const syncTimers = fakeClock();
/** How the service merges what a phone sends (default: it keeps what was sent). */
let merge = (body) => body;
let syncAnswer = null;
let holdSync = null; // held once: the next PUT waits for it
route = async (url, init) => {
  if (url !== `${BASE}/shopper-profile/wishlist` || init.method !== 'PUT') return response(404, { error: 'not_found' });
  if (holdSync) { const held = holdSync; holdSync = null; await held; }
  if (syncAnswer) return response(syncAnswer.status, syncAnswer.body);
  return response(200, { wishlist: asStored(merge(JSON.parse(init.body))), share: null });
};
const syncPuts = () => calls.filter((c) => c.method === 'PUT' && c.url === `${BASE}/shopper-profile/wishlist`);
const syncedIds = (i) => JSON.parse(syncPuts()[i].body).items.map((item) => item.id);
offSession = connectShopperSession(fakeSession('shopify', ['at_s']), () => ({ ...STORE, shopId: '7770001', apptileAppId: 'app-123' }));
let ready = false;
let device = { items: [], removed: [] };
const taken = [];
const syncErrors = [];
let syncClient = createWishlistClients({ baseUrl: BASE }).sync;
const makeSyncStore = () => createWishlistSyncStore({
  client: () => syncClient,
  ready: () => ready,
  list: () => device,
  apply: async (list) => { taken.push(list); device = { items: list.items.slice(), removed: list.removed.slice() }; },
  now: () => syncNow,
  setTimer: syncTimers.setTimer,
  clearTimer: syncTimers.clearTimer,
  onError: (e) => syncErrors.push(e),
});
const item = (n, addedAt) => ({ productId: gid(n), handle: `h${n}`, addedAt });
/** A favourite saved on this phone, newest first. */
function save(sync, n) {
  device = { items: [item(n, syncNow), ...device.items.filter((i) => i.productId !== gid(n))], removed: device.removed };
  syncNow += 1;
  sync.changed();
}
let sync = makeSyncStore();
calls.length = 0;

await t.check('toSyncedWishlist: numeric ids become GIDs; entries without an id or a time are dropped', () => {
  assert.deepEqual(toSyncedWishlist({ items: [{ id: '5', handle: 'h5', addedAt: 9 }, { id: gid(6), addedAt: 8 }, { id: 'x', addedAt: 1 }, { id: '7' }], removed: [{ id: '8', at: 3 }, { id: '9' }] }), {
    items: [{ productId: gid(5), handle: 'h5', addedAt: 9 }, { productId: gid(6), handle: null, addedAt: 8 }],
    removed: [{ productId: gid(8), at: 3 }],
  });
  assert.equal(toSyncedWishlist(null), null);
  assert.equal(toSyncedWishlist({ removed: [] }), null);
});
await t.check('signed in, but the favourites aren’t read from the device yet: nothing is sent (an empty list would go up)', async () => {
  sync.setAvailable(true);
  sync.setSession(signedIn('gid://shopify/Customer/7'));
  sync.changed();
  await syncTimers.advance(WISHLIST_SYNC_DEBOUNCE_MS * 2);
  await sync.settled();
  assert.equal(syncPuts().length, 0);
});
await t.check('once read, a change syncs 2 s later: PUT /shopper-profile/wishlist with the whole list and the removals', async () => {
  ready = true;
  device = { items: [item(1, 100)], removed: [{ productId: gid(5), at: 50 }] };
  // Another device saved product 2: the service merges it in.
  merge = (body) => ({ items: [{ id: gid(2), handle: 'h2', addedAt: 200 }, ...body.items], removed: body.removed });
  sync.changed();
  await syncTimers.advance(WISHLIST_SYNC_DEBOUNCE_MS - 1);
  assert.equal(syncPuts().length, 0, 'not yet');
  await syncTimers.advance(1);
  await sync.settled();
  assert.equal(syncPuts().length, 1);
  const [put] = syncPuts();
  assert.deepEqual(JSON.parse(put.body), { items: [{ id: gid(1), handle: 'h1', addedAt: 100 }], removed: [{ id: gid(5), at: 50 }] });
  assert.equal(put.headers['Content-Type'], 'application/json');
  assert.equal(put.headers['X-Shopper-Token-Kind'], 'customer-account');
  assert.equal(put.headers['X-Shopify-App-Id'], 'app-123', 'the service sets the store’s field up with it, the first time');
});
await t.check('the merged answer becomes this phone’s list, and taking it is not sent back', async () => {
  assert.deepEqual(taken.at(-1), { items: [item(2, 200), item(1, 100)], removed: [{ productId: gid(5), at: 50 }] });
  assert.equal(sync.getState().lastSyncedAt, syncNow);
  merge = (body) => body;
  sync.changed(); // what the provider does when the favourites it took change
  await syncTimers.advance(WISHLIST_SYNC_DEBOUNCE_MS * 2);
  await sync.settled();
  assert.equal(syncPuts().length, 1);
});
await t.check('changes sync 2 s after the last one, once, with the newest list', async () => {
  save(sync, 3);
  await syncTimers.advance(1_500);
  save(sync, 4);
  await syncTimers.advance(WISHLIST_SYNC_DEBOUNCE_MS - 1);
  assert.equal(syncPuts().length, 1, 'the second change restarted the 2 s');
  await syncTimers.advance(1);
  await sync.settled();
  assert.equal(syncPuts().length, 2);
  assert.deepEqual(syncedIds(1), [gid(4), gid(3), gid(2), gid(1)]);
});
await t.check('a favourite saved while a sync is on its way is not undone by its answer, and is sent next', async () => {
  let release;
  holdSync = new Promise((r) => { release = r; });
  save(sync, 6);
  await syncTimers.advance(WISHLIST_SYNC_DEBOUNCE_MS); // sent, and held
  assert.equal(syncPuts().length, 3);
  const takenBefore = taken.length;
  save(sync, 7); // while it is on its way
  await syncTimers.advance(WISHLIST_SYNC_DEBOUNCE_MS);
  assert.equal(syncPuts().length, 3, 'one sync at a time');
  release();
  await sync.settled();
  assert.equal(taken.length, takenBefore, 'the answer without 7 is not taken');
  assert.equal(device.items[0].productId, gid(7), 'still on the phone');
  await syncTimers.advance(WISHLIST_SYNC_DEBOUNCE_MS);
  await sync.settled();
  assert.equal(syncPuts().length, 4);
  assert.deepEqual(syncedIds(3).slice(0, 2), [gid(7), gid(6)]);
  assert.equal(taken.length, takenBefore + 1);
  assert.equal(sync.getState().syncing, false);
});
await t.check('back in the foreground: syncs again only once the last sync is 5 minutes old', async () => {
  syncNow += WISHLIST_SYNC_STALE_MS - 10;
  sync.foreground();
  await sync.settled();
  assert.equal(syncPuts().length, 4);
  syncNow += 10;
  sync.foreground();
  await sync.settled();
  assert.equal(syncPuts().length, 5, 'another device may have changed the list');
});
await t.check('a failure that isn’t the store’s or the token’s (503) is tried again on the next change', async () => {
  syncAnswer = { status: 503, body: { error: 'shopify_unavailable' } };
  save(sync, 8);
  await syncTimers.advance(WISHLIST_SYNC_DEBOUNCE_MS);
  await sync.settled();
  assert.equal(syncPuts().length, 6);
  assert.equal(syncErrors.at(-1).code, 'network');
  assert.equal(sync.getState().stopped, false);
  syncAnswer = null;
  save(sync, 9);
  await syncTimers.advance(WISHLIST_SYNC_DEBOUNCE_MS);
  await sync.settled();
  assert.equal(syncPuts().length, 7);
  assert.deepEqual(syncedIds(6).slice(0, 2), [gid(9), gid(8)]);
});
await t.check('a store that can’t keep favourites (wishlist_not_enabled) stops syncing until the next sign-in', async () => {
  syncAnswer = { status: 403, body: { error: 'wishlist_not_enabled' } };
  save(sync, 10);
  await syncTimers.advance(WISHLIST_SYNC_DEBOUNCE_MS);
  await sync.settled();
  assert.equal(syncPuts().length, 8);
  assert.equal(syncErrors.at(-1).code, 'unavailable');
  assert.equal(sync.getState().stopped, true);
  save(sync, 11);
  sync.foreground();
  await syncTimers.advance(WISHLIST_SYNC_DEBOUNCE_MS * 2);
  await sync.settled();
  assert.equal(syncPuts().length, 8, 'nothing more');
  syncAnswer = null;
  sync.setSession(signedIn('gid://shopify/Customer/8'));
  await sync.settled();
  assert.equal(sync.getState().stopped, false);
  assert.equal(syncPuts().length, 9, 'a sign-in syncs at once');
});
await t.check('another customer: a sync on its way for the last one is not taken', async () => {
  let release;
  holdSync = new Promise((r) => { release = r; });
  save(sync, 12);
  await syncTimers.advance(WISHLIST_SYNC_DEBOUNCE_MS); // for customer 8, held
  const takenBefore = taken.length;
  sync.setSession(signedIn('gid://shopify/Customer/9')); // syncs for 9 at once
  release();
  await sync.settled();
  assert.equal(syncPuts().length, 11);
  assert.equal(taken.length, takenBefore + 1, 'only 9’s answer');
  assert.equal(sync.getState().customerId, '9');
});
await t.check('signed out: nothing syncs; syncNow rejects unauthorized, and without profileApi unavailable', async () => {
  sync.setSession({ signedIn: false, restoring: false, customerId: null });
  save(sync, 13);
  await syncTimers.advance(WISHLIST_SYNC_DEBOUNCE_MS * 2);
  await sync.settled();
  assert.equal(syncPuts().length, 11);
  await rejectsWith(sync.syncNow(), 'unauthorized');
  syncClient = null;
  await rejectsWith(sync.syncNow(), 'unavailable');
  sync.dispose();
});
offSession();

// ── Someone's shared wishlist (0.29.0) ─────────────────────────────────────
t.section('someone’s shared wishlist');
const usd = (amount) => ({ amount, currencyCode: 'USD' });
const SNAPSHOT = {
  v: 1, code: CODE, shopId: '7770001', name: ' Angie ', photo: { 96: 'p96', 256: 'p256', 512: 'p512' },
  items: [
    { id: '11', handle: 'cardigan', title: 'Cardigan', image: 'i11', price: usd('35.0'), compareAtPrice: usd('40.0'), available: true, onWeb: true,
      variants: [{ id: '111', title: 'S', image: 'v111', price: usd('35.0'), available: true }, { id: 'x', title: 'bad' }] },
    { id: '12', handle: 'sweater', title: 'Sweater', image: null, price: usd('29.0'), compareAtPrice: null, available: false, onWeb: false, variants: [] },
    { id: '13', handle: 'cap', title: 'Cap', image: 'i13', price: usd('10.0'), compareAtPrice: null, available: true, variants: [] },
    { id: 'nope', title: 'no id' },
  ],
  createdAt: 'c', updatedAt: 'u',
};
await t.check('wishlistShareCodeFrom: the code from a store’s link (any host or path); anything else is null', () => {
  assert.equal(wishlistShareCodeFrom(LINK), CODE);
  assert.equal(wishlistShareCodeFrom(`https://shop.example.com/pages/shared-wishlist?utm=x&wishlistshare=${CODE}#top`), CODE);
  assert.equal(wishlistShareCodeFrom(`amore://wishlist?wishlistshare=${encodeURIComponent(CODE)}`), CODE);
  for (const url of [null, '', 'https://shop.example.com/pages/wishlist', 'https://x.example/?wishlistshare=../../etc',
    'https://x.example/?wishlistshare=7-short', 'https://x.example/?wishlistshare=%E0%A4%A', `https://x.example/?mywishlistshare=${CODE}`]) {
    assert.equal(wishlistShareCodeFrom(url), null, String(url));
  }
  assert.equal(isWishlistShareCode(CODE), true);
  assert.equal(isWishlistShareCode('2gs36rh2z-SfeCzQ4nxE26'), true, 'one the service made');
});
await t.check('toSharedWishlist: ids as GIDs, the name trimmed, bad cards and variants dropped, onWeb kept (absent: true)', () => {
  const w = toSharedWishlist(SNAPSHOT);
  assert.equal(w.code, CODE);
  assert.equal(w.name, 'Angie');
  assert.deepEqual(w.photo, { 96: 'p96', 256: 'p256', 512: 'p512' });
  assert.deepEqual(w.items.map((p) => [p.id, p.onWeb]), [[gid(11), true], [gid(12), false], [gid(13), true]]);
  assert.deepEqual(w.items[0].variants, [{ id: 'gid://shopify/ProductVariant/111', title: 'S', image: 'v111', price: usd('35.0'), available: true }]);
  assert.deepEqual(w.items[0].compareAtPrice, usd('40.0'));
  assert.equal(w.items[1].available, false);
  assert.equal(toSharedWishlist({ ...SNAPSHOT, code: 'nope' }), null);
  assert.equal(toSharedWishlist({ ...SNAPSHOT, name: '  ', photo: { 96: 'only' } }).name, null);
});
await t.check('fetchSharedWishlist: GET {base}/wishlist-shares/{shopId}/{code}, no sign-in; stopped is null; a failure throws', async () => {
  route = (url) => {
    if (url === `${BASE}/wishlist-shares/7770001/${CODE}`) return response(200, { wishlist: SNAPSHOT });
    if (url.includes('/wishlist-shares/7770001/7-ZZZZZZZZZZZZ')) return response(404, { error: 'not_found' });
    return response(500, { error: 'boom' });
  };
  calls.length = 0;
  const w = await fetchSharedWishlist(CODE, { baseUrl: `${BASE}/`, shopId: '7770001' });
  assert.equal(w.name, 'Angie');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.ok(!headerNames(calls[0].headers).some((h) => h.startsWith('x-shopper')), 'no shopper token');
  assert.equal(await fetchSharedWishlist('7-ZZZZZZZZZZZZ', { baseUrl: BASE, shopId: '7770001' }), null);
  await assert.rejects(fetchSharedWishlist('7-EEEEEEEEEEEE', { baseUrl: BASE, shopId: '7770001' }), /HTTP 500/);
  calls.length = 0;
  assert.equal(await fetchSharedWishlist('../x', { baseUrl: BASE, shopId: '7770001' }), null);
  assert.equal(calls.length, 0, 'a bad code sends nothing');
});

t.done();
