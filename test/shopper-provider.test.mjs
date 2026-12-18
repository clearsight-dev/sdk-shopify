// `useShopperProfile`, `useWishlistShare`, `useSharedWishlist` and `getShopperAuthHeaders` inside ShopifyProvider
// (jsdom, 0.28.0, 0.29.0): without `profileApi` nothing reaches Apptile; the photo comes with the profile for both
// kinds of session (the `apptile.profile_photo` metafield); a password session can't write; a Shopify sign-in
// syncs the favourites with the account (merged by Apptile's shopper-actions service), shares them on the store's
// site, uploads a photo as RN FormData; anyone reads a shared wishlist from its code; sign-out clears it all.
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { counterRandom, harness, jwt, keychain, memoryStorage, response } from './auth-helpers.mjs';

const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' });
global.window = dom.window;
global.document = dom.window.document;
Object.defineProperty(global, 'navigator', { value: dom.window.navigator, configurable: true });
global.IS_REACT_ACT_ENVIRONMENT = true;

class FakeFormData {
  constructor() { this.parts = []; }
  append(name, value, filename) { this.parts.push(filename === undefined ? { name, value } : { name, value, filename }); }
}
global.FormData = FakeFormData;

const SHOP_ID = '68843864220';
const SERVICE = 'https://shopper-actions.apptile.io';
const CODE = '7-AbCdEfGhIjKl';
const LINK = `https://skandi.example/pages/wishlist?wishlistshare=${CODE}`;
const gid = (n) => `gid://shopify/Product/${n}`;
const numeric = (id) => String(id).replace('gid://shopify/Product/', '');
const photoValue = (customer, version) => ({
  pic: `${SHOP_ID}/${customer}/${version}`,
  urls: { 96: `https://bcdn.apptile.io/${SHOP_ID}/profileImages/${customer}/${version}/96.webp`, 256: 'u256', 512: 'u512' },
  updatedAt: '2026-12-16T10:00:00Z',
});
const money = { amount: '10.00', currencyCode: 'USD' };
const cart = { id: 'gid://shopify/Cart/1', checkoutUrl: 'https://shop/checkout', totalQuantity: 0, lines: { nodes: [] },
  cost: { subtotalAmount: money, totalAmount: money }, discountCodes: [], appliedGiftCards: [], createdAt: '', updatedAt: '' };
/** The store's products; anything else answers null, as Shopify's `nodes(ids:)` does. */
const CATALOGUE = { 1: 'ring', 2: 'band', 3: 'charm', 4: 'chain' };
const productNode = (id) => ({
  __typename: 'Product', id, handle: CATALOGUE[numeric(id)], title: CATALOGUE[numeric(id)].toUpperCase(), availableForSale: true,
  priceRange: { minVariantPrice: money, maxVariantPrice: money },
  compareAtPriceRange: { minVariantPrice: { amount: '0.00', currencyCode: 'USD' }, maxVariantPrice: { amount: '0.00', currencyCode: 'USD' } },
  featuredImage: { url: `https://cdn.shopify.com/${CATALOGUE[numeric(id)]}.jpg`, altText: null, width: 1, height: 1 },
  images: { nodes: [] }, media: { nodes: [] }, variants: { nodes: [] }, options: [], tags: [],
});

// ── The shopper-actions service, as the customer's account sees it ──────────
const started = Date.now();
/** The favourites on the customer: product 3 saved on another phone a minute ago, product 1 removed there later. */
let account = { items: [{ id: '3', handle: 'charm', addedAt: started - 60_000 }], removed: [{ id: '1', at: started + 60_000 }] };
/** Product by product, the latest add or removal wins; a removal wins a tie. */
function mergeIntoAccount(sent) {
  const removedAt = new Map();
  for (const r of [...account.removed, ...sent.removed]) removedAt.set(numeric(r.id), Math.max(removedAt.get(numeric(r.id)) ?? 0, r.at));
  const latest = new Map();
  for (const item of [...account.items, ...sent.items]) {
    const id = numeric(item.id);
    if (!latest.has(id) || item.addedAt > latest.get(id).addedAt) latest.set(id, { id, handle: item.handle ?? null, addedAt: item.addedAt });
  }
  const items = [...latest.values()].filter((item) => !((removedAt.get(item.id) ?? -1) >= item.addedAt)).sort((a, b) => b.addedAt - a.addedAt);
  const removed = [...removedAt].filter(([id]) => !items.some((item) => item.id === id)).map(([id, at]) => ({ id, at }));
  account = { items, removed };
  return { ...account, updatedAt: new Date().toISOString() };
}
let share = null;
const SNAPSHOT = {
  v: 1, code: CODE, shopId: SHOP_ID, name: 'Amber', photo: null, createdAt: 'c', updatedAt: 'u',
  items: [
    { id: '3', handle: 'charm', title: 'Charm (then)', image: 'old.jpg', price: { amount: '12.0', currencyCode: 'USD' }, compareAtPrice: null, available: true, onWeb: true, variants: [] },
    { id: '5', handle: 'gone', title: 'Gone since', image: null, price: { amount: '9.0', currencyCode: 'USD' }, compareAtPrice: null, available: true, onWeb: false, variants: [] },
  ],
};
function service(url, init) {
  const path = url.slice(SERVICE.length);
  const method = init.method ?? 'GET';
  if (path === '/shopper-profile/photo') return method === 'DELETE' ? response(200, { photo: null }) : response(200, { photo: uploaded });
  if (path === '/shopper-profile/wishlist' && method === 'GET') return response(200, { wishlist: { ...account, updatedAt: '' }, share });
  if (path === '/shopper-profile/wishlist' && method === 'PUT') return response(200, { wishlist: mergeIntoAccount(JSON.parse(init.body)), share });
  if (path === '/shopper-profile/wishlist/share' && method === 'POST') {
    const wishlist = mergeIntoAccount(JSON.parse(init.body));
    share = { code: CODE, url: LINK, createdAt: 'c', updatedAt: 'u', itemCount: wishlist.items.length };
    return response(200, { share, wishlist });
  }
  if (path === '/shopper-profile/wishlist/share' && method === 'DELETE') { share = null; return response(200, { share: null }); }
  if (path === `/wishlist-shares/${SHOP_ID}/${CODE}`) return response(200, { wishlist: SNAPSHOT });
  return response(404, { error: 'not_found' });
}

let authorize = null;
const calls = [];
let storefrontPhoto = photoValue('9', 'pwpwpwpw');
let accountPhoto = photoValue('7', 'acacacac');
let uploaded = photoValue('9', 'upupupup');
const sentProfileQueries = [];
global.fetch = async (url, init = {}) => {
  url = String(url);
  calls.push({ url, method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body });
  if (url.startsWith(SERVICE)) return service(url, init);
  if (url.endsWith('/oauth/token')) {
    return response(200, { access_token: 'at_1', refresh_token: 'rt_1', expires_in: 3600, id_token: jwt({ nonce: authorize.nonce }) });
  }
  if (url.includes('/account/customer/api/')) {
    const { query } = JSON.parse(init.body);
    sentProfileQueries.push(query);
    return response(200, { data: { customer: { id: 'gid://shopify/Customer/7', firstName: 'Amber', lastName: 'Marie',
      emailAddress: { emailAddress: 'amber@example.com', marketingState: 'NOT_SUBSCRIBED' }, phoneNumber: null, defaultAddress: null,
      apptileProfilePhoto: { value: JSON.stringify(accountPhoto) } } } });
  }
  if (url.includes('/logout?')) return response(302, '');
  const { query, variables } = JSON.parse(init.body);
  const name = /(?:query|mutation) (\w+)/.exec(query)?.[1] ?? 'anon';
  if (query.includes('shop {')) {
    return response(200, { data: { shop: { moneyFormat: '${{amount}}', paymentSettings: { currencyCode: 'USD' } }, localization: { country: { isoCode: 'US' } } } });
  }
  if (name === 'WishlistNodes') return response(200, { data: { nodes: variables.ids.map((id) => (CATALOGUE[numeric(id)] ? productNode(id) : null)) } });
  if (name === 'CartCreate') return response(200, { data: { cartCreate: { cart, userErrors: [] } } });
  if (name === 'CartGet' || query.includes('cart(id:')) return response(200, { data: { cart } });
  if (name === 'CustomerAccessTokenCreate') {
    return response(200, { data: { customerAccessTokenCreate: { customerAccessToken: { accessToken: 'tok_pw', expiresAt: '2030-01-01T00:00:00Z' }, customerUserErrors: [] } } });
  }
  if (name === 'Customer') {
    sentProfileQueries.push(query);
    return response(200, { data: { customer: { id: 'gid://shopify/Customer/9', email: 'pw@example.com', firstName: 'Pass', lastName: 'Word',
      phone: null, defaultAddress: null, acceptsMarketing: false,
      apptileProfilePhoto: storefrontPhoto ? { value: JSON.stringify(storefrontPhoto) } : null } } });
  }
  return response(200, { data: {} });
};
const apptileCalls = () => calls.filter((c) => /apptile\.io/.test(c.url));
const serviceCalls = (method, path) => calls.filter((c) => c.method === method && c.url === `${SERVICE}${path}`);

const React = (await import('react')).default;
const { createRoot } = await import('react-dom/client');
const TestUtils = await import('react-dom/test-utils');
const runAct = React.act ?? TestUtils.act ?? TestUtils.default.act;
const {
  ShopifyProvider, useShopify, useShopperProfile, useWishlistShare, useSharedWishlist, getShopperAuthHeaders, ShopperError,
  WISHLIST_SYNC_DEBOUNCE_MS,
} = await import('../dist/index.js');

const t = harness('shopper profile, synced favourites and shared wishlists in ShopifyProvider');
let api = null;
let profile = null;
let sharing = null;
let shared = null;
let sharedCode = null;
function Screen() {
  api = useShopify();
  profile = useShopperProfile();
  sharing = useWishlistShare();
  shared = useSharedWishlist(sharedCode);
  return null;
}
const openAuthSession = async (url, redirectUri) => {
  authorize = Object.fromEntries(new URL(url).searchParams);
  return { type: 'success', url: `${redirectUri}?code=c&state=${authorize.state}` };
};
const storage = memoryStorage();
const root = createRoot(document.getElementById('root'));
const settle = (ms = 30) => runAct(async () => { await new Promise((r) => setTimeout(r, ms)); });
const auth = { method: 'password', secureStorage: keychain(), openAuthSession, random: counterRandom(), customerAccount: { shopId: SHOP_ID, clientId: 'client-1' } };
const config = { storeDomain: 'skandi-apparel.myshopify.com', storefrontAccessToken: 'sf_public', apiVersion: '2026-07' };
let props = {};
async function render(next = {}) {
  props = next;
  await runAct(async () => {
    root.render(React.createElement(ShopifyProvider, { config, storage, auth, ...props }, React.createElement(Screen)));
  });
  await settle();
}
async function rejectsWith(promise, code) {
  await assert.rejects(promise, (error) => error instanceof ShopperError && error.code === code);
}
const favouriteIds = () => api.wishlist.items.map((item) => item.productId);

await render();
t.section('no profileApi');
await t.check('signed out: the photo is signedOut, sharing is unavailable, no headers', async () => {
  assert.equal(profile.status, 'signedOut');
  assert.equal(profile.photo, null);
  assert.equal(profile.avatarUrl(96), null);
  assert.equal(sharing.status, 'unavailable');
  assert.equal(shared.status, 'unavailable', 'a shared wishlist is read from profileApi');
  assert.equal(await getShopperAuthHeaders(), null);
});
await runAct(async () => { await api.customer.login('pw@example.com', 'secret'); });
await settle();
await t.check('a password sign-in brings the photo from the Storefront profile’s metafield', () => {
  assert.ok(sentProfileQueries.at(-1).includes('apptileProfilePhoto: metafield(namespace: "apptile", key: "profile_photo") { value }'));
  assert.equal(profile.status, 'ready');
  assert.equal(profile.pic, `${SHOP_ID}/9/pwpwpwpw`);
  assert.equal(profile.avatarUrl(96), `https://bcdn.apptile.io/${SHOP_ID}/profileImages/9/pwpwpwpw/96.webp`);
  assert.deepEqual(api.customer.customer.profilePhoto, storefrontPhoto);
  assert.equal('apptileProfilePhoto' in api.customer.customer, false, 'the alias is not left on the customer');
});
await t.check('getShopperAuthHeaders: the headers, kind storefront, with the shop’s id from auth.customerAccount', async () => {
  assert.deepEqual(await getShopperAuthHeaders(), {
    'X-Shopify-Store-Domain': 'skandi-apparel.myshopify.com',
    'X-Shopify-Storefront-Token': 'sf_public',
    'X-Shopper-Token': 'tok_pw',
    'X-Shopper-Token-Kind': 'storefront',
    'X-Shopify-Shop-Id': SHOP_ID,
  });
});
await t.check('photo writes and sharing reject unavailable, and nothing has reached Apptile', async () => {
  assert.equal(profile.canEdit, false);
  await rejectsWith(profile.setPhoto('file:///p.jpg', 'image/jpeg'), 'unavailable');
  await rejectsWith(profile.removePhoto(), 'unavailable');
  await rejectsWith(sharing.shareWishlist(), 'unavailable');
  assert.equal(sharing.status, 'unavailable');
  assert.equal(apptileCalls().length, 0);
});
await t.check('the photo is cached for this customer in the provider’s storage', () => {
  assert.equal(JSON.parse(storage.map.get('tile:shopify:shopperProfile:v1:9')).photo.pic, `${SHOP_ID}/9/pwpwpwpw`);
  assert.equal(storage.map.get('tile:shopify:shopperProfile:v1:current'), '9');
});

t.section('profileApi, with a password sign-in');
const services = {
  profileApi: { baseUrl: `${SERVICE}/`, apptileAppId: ' app-1 ' },
  avatarCdnUrl: 'https://img.example.com/',
};
await render(services);
await t.check('the service writes with a Customer Account token: no photo writes, no sharing, no sync', async () => {
  await runAct(async () => { await api.wishlist.add(gid(4)); });
  await settle();
  assert.equal(profile.canEdit, false);
  assert.equal(sharing.status, 'unavailable');
  await rejectsWith(sharing.shareWishlist(), 'unavailable');
  assert.equal(calls.filter((c) => c.url.startsWith(SERVICE)).length, 0);
  assert.equal(profile.avatarUrl(256), `https://img.example.com/${SHOP_ID}/profileImages/9/pwpwpwpw/256.webp`);
});
await t.check('the headers carry the app’s Apptile id (X-Shopify-App-Id)', async () => {
  assert.equal((await getShopperAuthHeaders())['X-Shopify-App-Id'], 'app-1');
});

t.section('sign-out, and a Shopify sign-in');
await runAct(async () => { await api.customer.logout(); });
await settle();
await t.check('signing out clears the photo, its cache and the headers; the favourites stay on the phone', async () => {
  assert.equal(profile.status, 'signedOut');
  assert.equal(profile.photo, null);
  assert.equal(sharing.status, 'signedOut');
  assert.equal(await getShopperAuthHeaders(), null);
  assert.deepEqual(Object.keys(storage.dump()).filter((k) => k.startsWith('tile:shopify:shopperProfile')), []);
  assert.deepEqual(favouriteIds(), [gid(4)]);
});
await runAct(async () => {
  await api.wishlist.remove(gid(4));
  await api.wishlist.add(gid(1));
  await api.wishlist.add(gid(2));
});
await settle();
await t.check('signed out, favourites change on the phone only', () => {
  assert.deepEqual(favouriteIds(), [gid(2), gid(1)]);
  assert.equal(calls.filter((c) => c.url.startsWith(SERVICE)).length, 0);
});
await render({ ...services, auth: { ...auth, method: 'shopify' } });
await runAct(async () => { await api.customer.signIn(); });
await settle(60);
await t.check('a Shopify sign-in: the photo from the Customer Account profile, and kind customer-account', async () => {
  assert.ok(sentProfileQueries.at(-1).includes('apptileProfilePhoto: metafield(namespace: "apptile", key: "profile_photo")'));
  assert.equal(profile.pic, `${SHOP_ID}/7/acacacac`);
  const headers = await getShopperAuthHeaders();
  assert.equal(headers['X-Shopper-Token'], 'at_1');
  assert.equal(headers['X-Shopper-Token-Kind'], 'customer-account');
  assert.equal(headers['X-Shopify-Shop-Id'], SHOP_ID);
  assert.equal(headers['X-Shopify-App-Id'], 'app-1');
});
await t.check('signing in syncs the favourites at once: PUT /shopper-profile/wishlist with the phone’s list and removals', () => {
  const puts = serviceCalls('PUT', '/shopper-profile/wishlist');
  assert.equal(puts.length, 1);
  const body = JSON.parse(puts[0].body);
  assert.deepEqual(body.items.map((item) => item.id), [gid(2), gid(1)]);
  assert.ok(body.removed.some((removal) => removal.id === gid(4)), 'product 4, removed on this phone');
  assert.equal(puts[0].headers['X-Shopper-Token-Kind'], 'customer-account');
  assert.equal(puts[0].headers['X-Shopify-App-Id'], 'app-1');
});
await t.check('the account’s list comes back: 3 from another phone is added and read from the store, 1 removed there goes', () => {
  assert.deepEqual(favouriteIds(), [gid(2), gid(3)], 'newest first');
  const charm = api.wishlist.items.find((item) => item.productId === gid(3));
  assert.equal(charm.product?.title, 'CHARM', 'read from the store');
});
await t.check('a favourite saved syncs 2 s later, with the account’s list as it stands', async () => {
  await runAct(async () => { await api.wishlist.add(gid(4)); });
  await settle(WISHLIST_SYNC_DEBOUNCE_MS + 200);
  const puts = serviceCalls('PUT', '/shopper-profile/wishlist');
  assert.equal(puts.length, 2);
  assert.deepEqual(JSON.parse(puts[1].body).items.map((item) => item.id), [gid(4), gid(2), gid(3)]);
  assert.deepEqual(account.items.map((item) => item.id), ['4', '2', '3']);
  assert.deepEqual(favouriteIds(), [gid(4), gid(2), gid(3)]);
});
await t.check('the share is read (GET /shopper-profile/wishlist) and there is none', () => {
  assert.ok(serviceCalls('GET', '/shopper-profile/wishlist').length >= 1);
  assert.equal(sharing.status, 'ready');
  assert.equal(sharing.share, null);
});
await t.check('shareWishlist: POST with the favourites, and the link on the store’s own site', async () => {
  let link;
  await runAct(async () => { link = await sharing.shareWishlist(); });
  const post = serviceCalls('POST', '/shopper-profile/wishlist/share').at(-1);
  assert.deepEqual(JSON.parse(post.body).items.map((item) => item.id), [gid(4), gid(2), gid(3)]);
  assert.equal(link.url, LINK);
  assert.equal(sharing.share.url, LINK);
});
await t.check('stopSharing: DELETE, and the share is gone', async () => {
  await runAct(async () => { await sharing.stopSharing(); });
  assert.equal(serviceCalls('DELETE', '/shopper-profile/wishlist/share').length, 1);
  assert.equal(sharing.share, null);
});
uploaded = photoValue('7', 'upupupup');
await t.check('setPhoto: PUT to the service as RN FormData, with the shop id, the Customer Account token and no Content-Type', async () => {
  assert.equal(profile.canEdit, true);
  let answer;
  await runAct(async () => { answer = await profile.setPhoto('file:///var/mobile/IMG_0001.HEIC', 'image/heic'); });
  const put = serviceCalls('PUT', '/shopper-profile/photo').at(-1);
  assert.deepEqual(put.body.parts, [{ name: 'photo', value: { uri: 'file:///var/mobile/IMG_0001.HEIC', name: 'photo.heic', type: 'image/heic' } }]);
  assert.ok(!Object.keys(put.headers).some((h) => h.toLowerCase() === 'content-type'));
  assert.equal(put.headers['X-Shopify-Shop-Id'], SHOP_ID);
  assert.equal(put.headers['X-Shopper-Token-Kind'], 'customer-account');
  assert.deepEqual(answer, uploaded);
  assert.equal(profile.pic, uploaded.pic);
  assert.equal(profile.status, 'ready');
});
await t.check('removePhoto: DELETE to the service, and no photo', async () => {
  await runAct(async () => { await profile.removePhoto(); });
  assert.equal(serviceCalls('DELETE', '/shopper-profile/photo').length, 1);
  assert.equal(profile.photo, null);
  assert.equal(profile.avatarUrl(96), null);
});

t.section('someone’s shared wishlist (useSharedWishlist)');
await t.check('no code (or not a code): notFound, and nothing is read', async () => {
  const before = calls.length;
  sharedCode = 'not-a-code';
  await render(props);
  assert.equal(shared.status, 'notFound');
  assert.equal(calls.slice(before).filter((c) => c.url.includes('/wishlist-shares/')).length, 0);
});
await t.check('a code: the snapshot at once (who shared it, a card per product), read without the shopper’s token', async () => {
  sharedCode = CODE;
  await render(props);
  await settle();
  assert.equal(shared.status, 'ready');
  assert.equal(shared.wishlist.name, 'Amber');
  assert.deepEqual(shared.wishlist.items.map((card) => [card.id, card.title, card.onWeb]), [[gid(3), 'Charm (then)', true], [gid(5), 'Gone since', false]]);
  const read = calls.filter((c) => c.url === `${SERVICE}/wishlist-shares/${SHOP_ID}/${CODE}`).at(-1);
  assert.ok(read);
  assert.ok(!Object.keys(read.headers).some((h) => h.toLowerCase().startsWith('x-shopper')));
});
await t.check('then the products live from the store: current ones to show, null for one it no longer sells', () => {
  assert.equal(shared.products[gid(3)].title, 'CHARM');
  assert.equal(shared.products[gid(5)], null);
});
await t.check('a code nobody shares (stopped): notFound', async () => {
  sharedCode = '7-ZZZZZZZZZZZZ';
  await render(props);
  await settle();
  assert.equal(shared.status, 'notFound');
  assert.equal(shared.wishlist, null);
});

t.section('outside a provider');
await runAct(async () => { root.unmount(); });
await t.check('the headers are null once the provider has unmounted', async () => {
  assert.equal(await getShopperAuthHeaders(), null);
});
let outside = null;
function Outside() {
  outside = { profile: useShopperProfile(), sharing: useWishlistShare(), shared: useSharedWishlist(CODE) };
  return null;
}
const other = createRoot(document.createElement('div'));
await runAct(async () => { other.render(React.createElement(Outside)); });
await t.check('the hooks answer unavailable instead of throwing', async () => {
  assert.equal(outside.profile.status, 'unavailable');
  assert.equal(outside.profile.pic, null);
  assert.equal(outside.sharing.status, 'unavailable');
  assert.equal(outside.shared.status, 'unavailable');
  await rejectsWith(outside.profile.setPhoto('file:///p.jpg'), 'unavailable');
  await rejectsWith(outside.sharing.shareWishlist(), 'unavailable');
});
await runAct(async () => { other.unmount(); });

t.done();
