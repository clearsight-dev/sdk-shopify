// `useShopperProfile`, `useWishlistShare` and `getShopperAuthHeaders` inside ShopifyProvider (jsdom, 0.28.0): without
// `shopperApi` / `profileApi` nothing reaches Apptile; the photo comes with the profile for both kinds of session
// (the `apptile.profile_photo` metafield); with the configs the headers gain the app id, an upload goes to the photo
// service as RN FormData, a share publishes the wishlist in its order; sign-out clears it all.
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
const photoValue = (customer, version) => ({
  pic: `${SHOP_ID}/${customer}/${version}`,
  urls: { 96: `https://bcdn.apptile.io/${SHOP_ID}/profileImages/${customer}/${version}/96.webp`, 256: 'u256', 512: 'u512' },
  updatedAt: '2026-12-16T10:00:00Z',
});
const money = { amount: '10.00', currencyCode: 'USD' };
const cart = { id: 'gid://shopify/Cart/1', checkoutUrl: 'https://shop/checkout', totalQuantity: 0, lines: { nodes: [] },
  cost: { subtotalAmount: money, totalAmount: money }, discountCodes: [], appliedGiftCards: [], createdAt: '', updatedAt: '' };

let authorize = null;
const calls = [];
let storefrontPhoto = photoValue('9', 'pwpwpwpw');
let accountPhoto = photoValue('7', 'acacacac');
let uploaded = photoValue('9', 'upupupup');
let server = null;
const sentProfileQueries = [];
global.fetch = async (url, init = {}) => {
  url = String(url);
  calls.push({ url, method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body });
  if (url.startsWith('https://api.apptile.io/shopify-app-proxy/shopper-profile/photo')) {
    return init.method === 'DELETE' ? response(200, { photo: null }) : response(200, { photo: uploaded });
  }
  if (url.startsWith('https://live-selling.apptile.io/live-streaming/shopper/wishlist-share')) {
    if (init.method === 'PUT') {
      server = { slug: 's'.repeat(22), url: `https://live-selling.apptile.io/live-streaming/shopper/w/${'s'.repeat(22)}`, updatedAt: 'now', itemCount: JSON.parse(init.body).productIds.length };
      return response(200, server);
    }
    if (init.method === 'DELETE') { server = null; return response(200, { revoked: true }); }
    return server ? response(200, server) : response(404, { error: 'not_found' });
  }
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
  const { query } = JSON.parse(init.body);
  const name = /(?:query|mutation) (\w+)/.exec(query)?.[1] ?? 'anon';
  if (query.includes('shop {')) {
    return response(200, { data: { shop: { moneyFormat: '${{amount}}', paymentSettings: { currencyCode: 'USD' } }, localization: { country: { isoCode: 'US' } } } });
  }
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

const React = (await import('react')).default;
const { createRoot } = await import('react-dom/client');
const TestUtils = await import('react-dom/test-utils');
const runAct = React.act ?? TestUtils.act ?? TestUtils.default.act;
const { ShopifyProvider, useShopify, useShopperProfile, useWishlistShare, getShopperAuthHeaders, ShopperError } = await import('../dist/index.js');

const t = harness('shopper profile and shared wishlist in ShopifyProvider');
let api = null;
let profile = null;
let sharing = null;
function Screen() {
  api = useShopify();
  profile = useShopperProfile();
  sharing = useWishlistShare();
  return null;
}
const openAuthSession = async (url, redirectUri) => {
  authorize = Object.fromEntries(new URL(url).searchParams);
  return { type: 'success', url: `${redirectUri}?code=c&state=${authorize.state}` };
};
const storage = memoryStorage();
const root = createRoot(document.getElementById('root'));
const settle = () => runAct(async () => { await new Promise((r) => setTimeout(r, 30)); });
const auth = { method: 'password', secureStorage: keychain(), openAuthSession, random: counterRandom(), customerAccount: { shopId: SHOP_ID, clientId: 'client-1' } };
const config = { storeDomain: 'skandi-apparel.myshopify.com', storefrontAccessToken: 'sf_public', apiVersion: '2026-07' };
async function render(props = {}) {
  await runAct(async () => {
    root.render(React.createElement(ShopifyProvider, { config, storage, auth, ...props }, React.createElement(Screen)));
  });
  await settle();
}
async function rejectsWith(promise, code) {
  await assert.rejects(promise, (error) => error instanceof ShopperError && error.code === code);
}

await render();
t.section('no shopperApi, no profileApi');
await t.check('signed out: the photo is signedOut, sharing is unavailable, no headers', async () => {
  assert.equal(profile.status, 'signedOut');
  assert.equal(profile.photo, null);
  assert.equal(profile.avatarUrl(96), null);
  assert.equal(sharing.status, 'unavailable');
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

t.section('with shopperApi, profileApi and avatarCdnUrl');
const services = {
  shopperApi: { baseUrl: 'https://live-selling.apptile.io/live-streaming' },
  profileApi: { baseUrl: 'https://api.apptile.io/shopify-app-proxy' },
  avatarCdnUrl: 'https://img.example.com/',
};
await render(services);
await t.check('the share is read (GET) and there is none', async () => {
  const gets = apptileCalls().filter((c) => c.method === 'GET');
  assert.equal(gets.length, 1);
  assert.equal(gets[0].url, 'https://live-selling.apptile.io/live-streaming/shopper/wishlist-share');
  assert.equal(sharing.status, 'ready');
  assert.equal(sharing.share, null);
  assert.equal(profile.avatarUrl(256), `https://img.example.com/${SHOP_ID}/profileImages/9/pwpwpwpw/256.webp`);
});
await t.check('a password session can’t change the photo (the service writes with a Customer Account token): canEdit false', () => {
  assert.equal(profile.canEdit, false);
  assert.equal(apptileCalls().filter((c) => c.url.includes('shopper-profile')).length, 0);
});
await t.check('shareWishlist publishes the wishlist’s product ids newest first, and answers the link', async () => {
  await runAct(async () => {
    await api.wishlist.add('gid://shopify/Product/1');
    await api.wishlist.add('gid://shopify/Product/2');
  });
  await settle();
  let link;
  await runAct(async () => { link = await sharing.shareWishlist(); });
  const put = apptileCalls().filter((c) => c.method === 'PUT' && c.url.includes('wishlist-share')).at(-1);
  assert.deepEqual(JSON.parse(put.body).productIds, ['gid://shopify/Product/2', 'gid://shopify/Product/1']);
  assert.equal(link.url, `https://live-selling.apptile.io/live-streaming/shopper/w/${'s'.repeat(22)}`);
  assert.equal(sharing.share.url, link.url);
});
await t.check('stopSharing: DELETE, and the share is gone', async () => {
  await runAct(async () => { await sharing.stopSharing(); });
  assert.equal(apptileCalls().filter((c) => c.method === 'DELETE' && c.url.includes('wishlist-share')).length, 1);
  assert.equal(sharing.share, null);
});
t.section('sign-out, and a Shopify sign-in');
await runAct(async () => { await api.customer.logout(); });
await settle();
await t.check('signing out clears the photo, its cache and the headers', async () => {
  assert.equal(profile.status, 'signedOut');
  assert.equal(profile.photo, null);
  assert.equal(sharing.status, 'signedOut');
  assert.equal(await getShopperAuthHeaders(), null);
  assert.deepEqual(Object.keys(storage.dump()).filter((k) => k.startsWith('tile:shopify:shopperProfile')), []);
});
await render({ ...services, auth: { ...auth, method: 'shopify' } });
await runAct(async () => { await api.customer.signIn(); });
await settle();
await t.check('a Shopify sign-in: the photo from the Customer Account profile, and kind customer-account', async () => {
  assert.ok(sentProfileQueries.at(-1).includes('apptileProfilePhoto: metafield(namespace: "apptile", key: "profile_photo")'));
  assert.equal(profile.pic, `${SHOP_ID}/7/acacacac`);
  const headers = await getShopperAuthHeaders();
  assert.equal(headers['X-Shopper-Token'], 'at_1');
  assert.equal(headers['X-Shopper-Token-Kind'], 'customer-account');
  assert.equal(headers['X-Shopify-Shop-Id'], SHOP_ID);
});
uploaded = photoValue('7', 'upupupup');
await t.check('setPhoto: PUT to the photo service as RN FormData, with the shop id, the Customer Account token and no Content-Type; the photo at once', async () => {
  assert.equal(profile.canEdit, true);
  let answer;
  await runAct(async () => { answer = await profile.setPhoto('file:///var/mobile/IMG_0001.HEIC', 'image/heic'); });
  const put = apptileCalls().filter((c) => c.method === 'PUT' && c.url.includes('shopper-profile')).at(-1);
  assert.equal(put.url, 'https://api.apptile.io/shopify-app-proxy/shopper-profile/photo');
  assert.deepEqual(put.body.parts, [{ name: 'photo', value: { uri: 'file:///var/mobile/IMG_0001.HEIC', name: 'photo.heic', type: 'image/heic' } }]);
  assert.ok(!Object.keys(put.headers).some((h) => h.toLowerCase() === 'content-type'));
  assert.equal(put.headers['X-Shopify-Shop-Id'], SHOP_ID);
  assert.equal(put.headers['X-Shopper-Token-Kind'], 'customer-account');
  assert.deepEqual(answer, uploaded);
  assert.equal(profile.pic, uploaded.pic);
  assert.equal(profile.status, 'ready');
});
await t.check('removePhoto: DELETE to the photo service, and no photo', async () => {
  await runAct(async () => { await profile.removePhoto(); });
  assert.equal(apptileCalls().filter((c) => c.method === 'DELETE' && c.url.includes('shopper-profile')).length, 1);
  assert.equal(profile.photo, null);
  assert.equal(profile.avatarUrl(96), null);
});

t.section('outside a provider');
await runAct(async () => { root.unmount(); });
await t.check('the headers are null once the provider has unmounted', async () => {
  assert.equal(await getShopperAuthHeaders(), null);
});
let outside = null;
function Outside() {
  outside = { profile: useShopperProfile(), sharing: useWishlistShare() };
  return null;
}
const other = createRoot(document.createElement('div'));
await runAct(async () => { other.render(React.createElement(Outside)); });
await t.check('both hooks answer unavailable instead of throwing', async () => {
  assert.equal(outside.profile.status, 'unavailable');
  assert.equal(outside.profile.pic, null);
  assert.equal(outside.sharing.status, 'unavailable');
  await rejectsWith(outside.profile.setPhoto('file:///p.jpg'), 'unavailable');
  await rejectsWith(outside.sharing.shareWishlist(), 'unavailable');
});
await runAct(async () => { other.unmount(); });

t.done();
