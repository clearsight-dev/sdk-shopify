// Shopper profile photo and shared wishlists (0.28.0), without React: `avatarUrlFor`, the identity headers for
// both kinds of session, the photo metafield, the error mapping, the two HTTP clients (the upload's FormData
// shape), the profile store (cache per customer, launch, the 10-minute floor, writes, sign-out) and the share
// store (create, load, stop, and the 10 s debounced re-publish on a fake clock).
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
  ShopperError, createProfilePhotoClient, createWishlistShareClient, createShopperProfileStore, createWishlistShareStore,
  shareableProductIds, photoFileFor, createCustomerSession, SHOPPER_PROFILE_REFRESH_MS, SHOPPER_PROFILE_STORAGE_PREFIX,
  SHOPPER_PROFILE_CURRENT_KEY, WISHLIST_SHARE_DEBOUNCE_MS, WISHLIST_SHARE_STORAGE_PREFIX, DEFAULT_AVATAR_CDN_URL,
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
  off = connectShopperSession(fakeSession('password'), () => ({ ...STORE, shopId: '../7770001', apptileAppId: 'app-123' }));
  const without = await getShopperAuthHeaders();
  assert.equal(Object.keys(without).length, 4, 'no shop id, and the old app id is not sent');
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

// ── The share store ────────────────────────────────────────────────────────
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
let server = null; // the share the backend holds
let shareStatus = null; // forces an answer for PUT
let holdPut = null;
const shareRoute = async (url, init) => {
  if (!url.startsWith('https://live-selling.apptile.io/live-streaming/shopper/wishlist-share')) return response(404, {});
  if (init.method === 'PUT') {
    if (holdPut) await holdPut;
    if (shareStatus) return response(shareStatus, { error: shareStatus === 429 ? 'rate_limited' : 'boom' });
    const body = JSON.parse(init.body);
    server = { slug: 'Ab3dEf6hIj9kLm2nOp5qRs', url: 'https://live-selling.apptile.io/live-streaming/shopper/w/Ab3dEf6hIj9kLm2nOp5qRs', updatedAt: `t${calls.length}`, itemCount: body.productIds.length, sent: body };
    return response(200, { slug: server.slug, url: server.url, updatedAt: server.updatedAt, itemCount: server.itemCount });
  }
  if (init.method === 'DELETE') { server = null; return response(200, { revoked: true }); }
  return server ? response(200, { slug: server.slug, url: server.url, updatedAt: server.updatedAt, itemCount: server.itemCount }) : response(404, { error: 'not_found' });
};
route = shareRoute;
const puts = () => calls.filter((c) => c.method === 'PUT' && c.url.includes('wishlist-share'));
const putIds = (i) => JSON.parse(puts()[i].body).productIds;
offSession = connectShopperSession(fakeSession('shopify', ['at_1']), () => STORE);
let shareClient = null;
const timers = fakeClock();
const shareStorage = memoryStorage();
const shareErrors = [];
const makeShareStore = (storage = shareStorage) => createWishlistShareStore({
  client: () => shareClient,
  storage: () => storage,
  setTimer: timers.setTimer,
  clearTimer: timers.clearTimer,
  onError: (e) => shareErrors.push(e),
});
let share = makeShareStore();
calls.length = 0;

await t.check('without shopperApi: unavailable, nothing sent, and every call rejects unavailable', async () => {
  share.setSession(signedIn('gid://shopify/Customer/7'));
  share.favouritesChanged([gid(1)]);
  await share.settled();
  assert.equal(wishlistShareStatus(share.getState()), 'unavailable');
  await rejectsWith(share.shareWishlist(), 'unavailable');
  await rejectsWith(share.stopSharing(), 'unavailable');
  assert.equal(calls.length, 0);
});
await t.check('with shopperApi: the existing share is read (GET); none is ready with share null', async () => {
  shareClient = createWishlistShareClient({ baseUrl: 'https://live-selling.apptile.io/live-streaming' });
  share.setAvailable(true);
  await share.settled();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].url, 'https://live-selling.apptile.io/live-streaming/shopper/wishlist-share');
  assert.equal(calls[0].headers['X-Shopper-Token-Kind'], 'customer-account');
  assert.equal(wishlistShareStatus(share.getState()), 'ready');
  assert.equal(share.getState().share, null);
});
await t.check('not shared: a favourites change sends nothing', async () => {
  share.favouritesChanged([gid(3), gid(2), gid(1)]);
  await timers.advance(WISHLIST_SHARE_DEBOUNCE_MS * 2);
  assert.equal(puts().length, 0);
});
await t.check('shareWishlist publishes the favourites’ product ids in their order and answers the link', async () => {
  share.favouritesChanged([gid(3), '2', gid(3), 'gid://shopify/Collection/5', gid(1)]);
  const { url } = await share.shareWishlist();
  assert.equal(url, 'https://live-selling.apptile.io/live-streaming/shopper/w/Ab3dEf6hIj9kLm2nOp5qRs');
  assert.equal(puts().length, 1);
  assert.deepEqual(putIds(0), [gid(3), gid(2), gid(1)], 'GIDs only, each once, in order');
  assert.equal(puts()[0].headers['Content-Type'], 'application/json');
  assert.equal(share.getState().share.url, url);
  assert.equal(wishlistShareStatus(share.getState()), 'ready');
  await share.settled();
  assert.deepEqual(JSON.parse(shareStorage.map.get(`${WISHLIST_SHARE_STORAGE_PREFIX}7`)).ids, [gid(3), gid(2), gid(1)]);
});
await t.check('a favourites change re-publishes 10 s after the last change, once, with the newest list', async () => {
  share.favouritesChanged([gid(4), gid(3), gid(2), gid(1)]);
  await timers.advance(9_000);
  assert.equal(puts().length, 1, 'not yet');
  share.favouritesChanged([gid(5), gid(4), gid(3), gid(2), gid(1)]);
  await timers.advance(9_999);
  assert.equal(puts().length, 1, 'the second change restarted the 10 s');
  await timers.advance(1);
  await share.settled();
  assert.equal(puts().length, 2);
  assert.deepEqual(putIds(1), [gid(5), gid(4), gid(3), gid(2), gid(1)]);
  await timers.advance(WISHLIST_SHARE_DEBOUNCE_MS * 3);
  assert.equal(puts().length, 2, 'nothing more');
});
await t.check('the same list again, or an empty one, sends nothing; favourites again re-publish', async () => {
  share.favouritesChanged([gid(5), gid(4), gid(3), gid(2), gid(1)]);
  share.favouritesChanged([]);
  await timers.advance(WISHLIST_SHARE_DEBOUNCE_MS * 2);
  assert.equal(puts().length, 2);
  share.favouritesChanged([gid(6)]);
  await timers.advance(WISHLIST_SHARE_DEBOUNCE_MS);
  await share.settled();
  assert.equal(puts().length, 3);
  assert.deepEqual(putIds(2), [gid(6)]);
});
await t.check('a re-publish that fails is tried again when the app comes back to the foreground', async () => {
  shareStatus = 500;
  share.favouritesChanged([gid(7), gid(6)]);
  await timers.advance(WISHLIST_SHARE_DEBOUNCE_MS);
  await share.settled();
  assert.equal(puts().length, 4);
  assert.equal(shareErrors.at(-1).code, 'network');
  assert.equal(share.getState().share.url.endsWith('/w/Ab3dEf6hIj9kLm2nOp5qRs'), true, 'the share stays');
  shareStatus = null;
  share.foreground();
  await timers.advance(WISHLIST_SHARE_DEBOUNCE_MS);
  await share.settled();
  assert.equal(puts().length, 5);
  assert.deepEqual(putIds(4), [gid(7), gid(6)]);
});
await t.check('stopSharing cancels a pending re-publish, DELETEs, and nothing is published after', async () => {
  share.favouritesChanged([gid(8), gid(7), gid(6)]);
  const stopping = share.stopSharing();
  assert.equal(wishlistShareStatus(share.getState()), 'saving');
  await stopping;
  const deletes = calls.filter((c) => c.method === 'DELETE');
  assert.equal(deletes.length, 1);
  assert.equal(share.getState().share, null);
  assert.equal(wishlistShareStatus(share.getState()), 'ready');
  await timers.advance(WISHLIST_SHARE_DEBOUNCE_MS * 2);
  await share.settled();
  assert.equal(puts().length, 5);
  assert.equal(shareStorage.map.has(`${WISHLIST_SHARE_STORAGE_PREFIX}7`), false);
});
await t.check('a stop is never overtaken by a re-publish already on its way', async () => {
  await share.shareWishlist();
  share.favouritesChanged([gid(9), gid(8)]);
  let release;
  holdPut = new Promise((r) => { release = r; });
  await timers.advance(WISHLIST_SHARE_DEBOUNCE_MS); // the re-publish is sent, and held
  const stopped = share.stopSharing();
  release();
  holdPut = null;
  await stopped;
  await share.settled();
  assert.equal(server, null, 'the DELETE went after the PUT');
  assert.equal(share.getState().share, null);
});
await t.check('no favourites: shareWishlist rejects empty and sends nothing', async () => {
  share.favouritesChanged([]);
  const before = puts().length;
  await rejectsWith(share.shareWishlist(), 'empty');
  assert.equal(puts().length, before);
});
await t.check('a refused share rejects typed (429 rate_limited)', async () => {
  share.favouritesChanged([gid(1)]);
  shareStatus = 429;
  await rejectsWith(share.shareWishlist(), 'rate_limited');
  shareStatus = null;
  assert.equal(share.getState().share, null);
});
await t.check('a change made before the app closed is published at the next launch, after the GET', async () => {
  await share.shareWishlist(); // shared [1]
  await share.settled();
  // The shopper saves another product, and the app is closed inside the 10 s.
  share.favouritesChanged([gid(2), gid(1)]);
  share.dispose();
  const before = puts().length;
  const next = makeShareStore();
  next.setAvailable(true);
  next.favouritesChanged([gid(2), gid(1)]);
  next.setSession({ signedIn: false, restoring: true, customerId: null });
  next.setSession(signedIn('gid://shopify/Customer/7'));
  await next.settled();
  assert.equal(next.getState().share.url.endsWith('/w/Ab3dEf6hIj9kLm2nOp5qRs'), true);
  await timers.advance(WISHLIST_SHARE_DEBOUNCE_MS);
  await next.settled();
  assert.equal(puts().length, before + 1);
  assert.deepEqual(putIds(before), [gid(2), gid(1)]);
  share = next;
});
await t.check('signing out forgets the share on this device (it stays shared) and cancels a pending re-publish', async () => {
  share.favouritesChanged([gid(3), gid(2), gid(1)]);
  const deletesBefore = calls.filter((c) => c.method === 'DELETE').length;
  const putsBefore = puts().length;
  share.setSession({ signedIn: false, restoring: false, customerId: null });
  await timers.advance(WISHLIST_SHARE_DEBOUNCE_MS * 2);
  await share.settled();
  assert.equal(wishlistShareStatus(share.getState()), 'signedOut');
  assert.equal(share.getState().share, null);
  assert.equal(puts().length, putsBefore);
  assert.equal(calls.filter((c) => c.method === 'DELETE').length, deletesBefore);
  assert.ok(server, 'still shared on the backend');
  assert.equal(shareStorage.map.has(`${WISHLIST_SHARE_STORAGE_PREFIX}7`), false);
  await rejectsWith(share.shareWishlist(), 'unauthorized');
});
await t.check('shareableProductIds: numeric ids become GIDs, repeats and other GIDs go, at most 200', () => {
  assert.deepEqual(shareableProductIds(['12', gid(12), gid(13), 'x', null]), [gid(12), gid(13)]);
  const many = Array.from({ length: 250 }, (_, i) => gid(i + 1));
  const kept = shareableProductIds(many);
  assert.equal(kept.length, 200);
  assert.equal(kept[0], gid(1));
  assert.equal(kept[199], gid(200));
});
offSession();

t.done();
