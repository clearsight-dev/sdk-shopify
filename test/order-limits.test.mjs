// Order limits (0.30.0): the rules on their own, then through the real ShopifyProvider in jsdom with the
// Storefront API stubbed at `fetch`: the 4th unit of a tagged product is refused from an add and from +,
// the tag is read fresh, rapid taps can't slip past, and checkout holds back a cart that broke a rule since.
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { harness, response } from './auth-helpers.mjs';

const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' });
global.window = dom.window;
global.document = dom.window.document;
Object.defineProperty(global, 'navigator', { value: dom.window.navigator, configurable: true });
global.localStorage = dom.window.localStorage;
global.IS_REACT_ACT_ENVIRONMENT = true;

const usd = (amount) => ({ amount: String(amount), currencyCode: 'USD' });
/** v1 and v1b are two variants of p1; `tags` is what Shopify says at this moment. */
const catalogue = {
  v1: { product: 'p1', price: 13.3 }, v1b: { product: 'p1', price: 13.3 },
  v2: { product: 'p2', price: 5 }, v3: { product: 'p3', price: 5 },
};
const tags = { p1: ['Limite-3'], p2: ['limite-3', 'max-1'], p3: [] };
let lines = [];
let nextLine = 0;
const server = { reads: 0, readFails: false, addDelay: 0 };
const cartPayload = () => ({
  id: 'gid://shopify/Cart/1', checkoutUrl: 'https://shop/checkout',
  totalQuantity: lines.reduce((n, l) => n + l.quantity, 0),
  lines: { nodes: lines.map((l) => ({ id: l.id, quantity: l.quantity, attributes: [], sellingPlanAllocation: null,
    merchandise: { id: l.merchandiseId, title: 'S', price: usd(catalogue[l.merchandiseId].price), product: { id: catalogue[l.merchandiseId].product, title: `Product ${catalogue[l.merchandiseId].product}`, handle: 'h' } },
    cost: { totalAmount: usd(1), amountPerQuantity: usd(catalogue[l.merchandiseId].price), compareAtAmountPerQuantity: null } })) },
  cost: { subtotalAmount: usd(lines.reduce((n, l) => n + l.quantity * catalogue[l.merchandiseId].price, 0)), totalAmount: usd(1) },
  discountCodes: [], appliedGiftCards: [], attributes: [], createdAt: '', updatedAt: '',
});
const wire = [];
global.fetch = async (_url, init) => {
  const { query, variables } = JSON.parse(init.body);
  const name = /(?:mutation|query) (\w+)/.exec(query)?.[1] ?? 'anon';
  if (query.includes('shop {')) {
    return response(200, { data: { shop: { moneyFormat: '${{amount}}', paymentSettings: { currencyCode: 'USD' } }, localization: { country: { isoCode: 'US' } } } });
  }
  if (name === 'VariantNodes') {
    server.reads += 1;
    if (server.readFails) return response(503, 'down');
    return response(200, { data: { nodes: variables.ids.map((id) => ({
      __typename: 'ProductVariant', id, title: 'S', sku: null, availableForSale: true, quantityAvailable: 50, selectedOptions: [],
      price: usd(catalogue[id].price), compareAtPrice: usd(28.95), image: null,
      product: { id: catalogue[id].product, title: `Product ${catalogue[id].product}`, handle: 'h', tags: tags[catalogue[id].product], featuredImage: { url: 'https://cdn/p.jpg', altText: null, width: 1, height: 1 }, media: { nodes: [] } },
    })) } });
  }
  if (name === 'CartCreate') return response(200, { data: { cartCreate: { cart: cartPayload(), userErrors: [] } } });
  if (name === 'CartLinesAdd') {
    wire.push(...variables.lines);
    if (server.addDelay) await new Promise((r) => setTimeout(r, server.addDelay));
    for (const l of variables.lines) {
      const same = lines.find((one) => one.merchandiseId === l.merchandiseId);
      if (same) same.quantity += l.quantity;
      else lines.push({ id: `line/${nextLine++}`, merchandiseId: l.merchandiseId, quantity: l.quantity });
    }
    return response(200, { data: { cartLinesAdd: { cart: cartPayload(), userErrors: [] } } });
  }
  if (name === 'CartLinesUpdate') {
    for (const u of variables.lines) lines.find((l) => l.id === u.id).quantity = u.quantity;
    return response(200, { data: { cartLinesUpdate: { cart: cartPayload(), userErrors: [] } } });
  }
  if (name === 'CartGet' || query.includes('cart(id:')) return response(200, { data: { cart: cartPayload() } });
  return response(200, { data: {} });
};

const L = await import('../dist/orderLimits.js');
const A = await import('../dist/alertSettings.js');
const React = (await import('react')).default;
const { createRoot } = await import('react-dom/client');
const TestUtils = await import('react-dom/test-utils');
const runAct = React.act ?? TestUtils.act ?? TestUtils.default.act;
const { ShopifyProvider, useShopify, useAlertSettings } = await import('../dist/index.js');

const t = harness('order limits');

t.section('reading the setting');
await t.check('empty, zero, junk and half-typed values are rules that are off', () => {
  for (const off of [undefined, null, 'x', [], {}, { maxOrderItems: '' }, { maxOrderItems: 0, maxPerVariant: 0.5, maxOrderValue: -1 },
    { byTag: [{ tag: '', max: 3 }, { tag: 'a' }, { tag: 'a', max: '' }, null, 7] }, { byTag: 'limite-3' }]) {
    assert.equal(L.readOrderLimits(off), null);
  }
});
await t.check('numbers may arrive as text, and tags are trimmed', () => {
  assert.deepEqual(L.readOrderLimits({ maxOrderValue: '500.50', maxOrderItems: '20', maxPerVariant: 4, byTag: [{ tag: ' limite-3 ', max: '3' }] }),
    { maxOrderValue: 500.5, maxOrderItems: 20, maxPerVariant: 4, byTag: [{ tag: 'limite-3', max: 3 }] });
});
await t.check('the cart policy carries it, and stays as it was without it', () => {
  assert.deepEqual(A.readCartPolicy('5'), { maxLineItems: 5 });
  assert.deepEqual(A.readCartPolicy(null, { maxPerVariant: 2 }), { orderLimits: { maxPerVariant: 2 } });
});

t.section('the rules');
const line = (id, quantity) => ({ id: `l-${id}`, quantity, attributes: [], sellingPlanId: null,
  merchandise: { id, price: usd(catalogue[id].price) }, product: { id: catalogue[id].product, title: 'P', handle: 'h' },
  cost: { totalAmount: usd(0), amountPerQuantity: usd(catalogue[id].price), compareAtAmountPerQuantity: null } });
const cartOf = (...held) => ({ lines: held, cost: { subtotalAmount: usd(held.reduce((n, l) => n + l.quantity * Number(l.cost.amountPerQuantity.amount), 0)) } });
const read = (...ids) => new Map(ids.map((id) => [id, { id, price: usd(catalogue[id].price), compareAtPrice: null, image: null,
  product: { id: catalogue[id].product, title: 'P', handle: 'h', tags: tags[catalogue[id].product] } }]));
const byTag = { byTag: [{ tag: 'limite-3', max: 3 }, { tag: 'max-1', max: 1 }] };

await t.check("a product's variants count together", () => {
  const [verdict] = L.judgeAdds(cartOf(line('v1', 2), line('v1b', 1)), [{ merchandiseId: 'v1', quantity: 1 }], byTag, read('v1'));
  assert.equal(verdict.allowed, 0);
  assert.deepEqual([verdict.hit.kind, verdict.hit.max, verdict.hit.tag, verdict.hit.inCart], ['tag', 3, 'limite-3', 3]);
});
await t.check('the strictest tag wins, and an untagged product is free', () => {
  assert.equal(L.judgeAdds(cartOf(line('v2', 1)), [{ merchandiseId: 'v2', quantity: 1 }], byTag, read('v2'))[0].hit.max, 1);
  assert.equal(L.judgeAdds(cartOf(line('v3', 9)), [{ merchandiseId: 'v3', quantity: 9 }], byTag, read('v3'))[0].hit, null);
});
await t.check('each add of a batch counts the ones before it', () => {
  const verdicts = L.judgeAdds(cartOf(), [{ merchandiseId: 'v1', quantity: 2 }, { merchandiseId: 'v1b', quantity: 2 }], byTag, read('v1', 'v1b'));
  assert.deepEqual(verdicts.map((v) => v.allowed), [2, 1]);
});
await t.check('per variant, per order and by value', () => {
  assert.equal(L.judgeAdds(cartOf(line('v3', 2)), [{ merchandiseId: 'v3', quantity: 1 }], { maxPerVariant: 2 }, new Map())[0].hit.kind, 'variant');
  assert.equal(L.judgeAdds(cartOf(line('v3', 5)), [{ merchandiseId: 'v1', quantity: 1 }], { maxOrderItems: 5 }, new Map())[0].hit.kind, 'items');
  // 3 × 13.30 is exactly 39.90, so the third fits and the fourth doesn't.
  assert.equal(L.judgeAdds(cartOf(line('v1', 2)), [{ merchandiseId: 'v1', quantity: 1 }], { maxOrderValue: 39.9 }, new Map())[0].hit, null);
  assert.equal(L.judgeAdds(cartOf(line('v1', 3)), [{ merchandiseId: 'v1', quantity: 1 }], { maxOrderValue: 39.9 }, new Map())[0].hit.kind, 'value');
});
await t.check('Shopify is asked only when an add could pass the limit', () => {
  const add = (merchandiseId, productId) => [{ merchandiseId, quantity: 1, productId }];
  const only3 = { byTag: [{ tag: 'limite-3', max: 3 }] };
  assert.deepEqual(L.variantsToRead(cartOf(line('v1', 2)), add('v1'), only3), []);
  assert.deepEqual(L.variantsToRead(cartOf(line('v1', 3)), add('v1'), only3), ['v1']);
  assert.deepEqual(L.variantsToRead(cartOf(line('v1', 3)), add('v3', 'p3'), only3), []);
  assert.deepEqual(L.variantsToRead(cartOf(line('v1', 3)), add('v1b'), only3), ['v1b'], 'its product is not known, so it may be more of p1');
});

t.section('through the provider');
let api = null;
const events = [];
const sheets = [];
const toasts = [];
function App({ orderLimits, alerts }) {
  const { onEvent, ...props } = useAlertSettings({ alerts, orderLimits, show: (text) => toasts.push(text), showOrderLimit: (hit, text) => sheets.push({ hit, text }) });
  return React.createElement(ShopifyProvider, {
    config: { storeDomain: 'shop.myshopify.com', storefrontAccessToken: 't' }, ...props,
    onEvent: (event) => { events.push(event); onEvent(event); },
  }, React.createElement(Probe));
}
function Probe() { api = useShopify(); return null; }
const root = createRoot(document.getElementById('root'));
const limite3 = { byTag: [{ tag: 'limite-3', max: 3 }] };
async function render(orderLimits, alerts) {
  await runAct(async () => { root.render(React.createElement(App, { orderLimits, alerts })); });
  await runAct(async () => { await new Promise((r) => setTimeout(r, 40)); });
}
const act = async (work) => { let out; await runAct(async () => { out = await work(); }); return out; };
const quantity = () => lines.reduce((n, l) => n + l.quantity, 0);
const clear = () => { events.length = 0; sheets.length = 0; toasts.length = 0; server.reads = 0; };
/** Empties the cart in Shopify and in the app. */
const empty = async () => { lines = []; await act(() => api.cart.refresh()); clear(); };

await render(limite3);
await t.check('three go in without asking Shopify for the tag', async () => {
  for (let i = 0; i < 3; i += 1) assert.equal((await act(() => api.cart.addLine({ merchandiseId: 'v1', productId: 'p1', quantity: 1 }))).ok, true);
  assert.equal(quantity(), 3);
  assert.equal(server.reads, 0);
  assert.equal(wire.some((l) => 'productId' in l), false, 'productId is never sent to Shopify');
});
await t.check('the fourth is refused, with the product for the sheet and no toast', async () => {
  clear();
  const result = await act(() => api.cart.addLine({ merchandiseId: 'v1', quantity: 1 }));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'orderLimit');
  assert.equal(result.message, 'Limited to 3 per order');
  assert.equal(quantity(), 3);
  assert.deepEqual(events.map((e) => [e.type, e.severity]), [['cart:orderLimit', 'error']]);
  assert.equal(sheets.length, 1);
  assert.equal(sheets[0].text, 'Limited to 3 per order');
  assert.deepEqual([sheets[0].hit.at, sheets[0].hit.product.title, sheets[0].hit.price.amount, sheets[0].hit.compareAtPrice.amount, sheets[0].hit.image.url],
    ['add', 'Product p1', '13.3', '28.95', 'https://cdn/p.jpg']);
  assert.deepEqual(toasts, []);
});
await t.check('+ on the cart line is refused, − is not', async () => {
  clear();
  assert.equal(await act(() => api.cart.updateLine(lines[0].id, 4)), false);
  assert.equal(events[0].type, 'cart:orderLimit');
  assert.equal(await act(() => api.cart.updateLine(lines[0].id, 2)), true);
  assert.equal(quantity(), 2);
});
await t.check('the tag is read again each time: gone, the fourth goes in', async () => {
  tags.p1 = [];
  await act(() => api.cart.updateLine(lines[0].id, 3));
  clear();
  assert.equal(await act(() => api.cart.updateLine(lines[0].id, 4)), true);
  assert.equal(server.reads, 1);
  assert.equal(quantity(), 4);
});
await t.check('checkout holds back a cart whose product was tagged since', async () => {
  tags.p1 = ['limite-3'];
  clear();
  assert.equal(await act(() => api.checkout.prepare()), 'overLimit');
  assert.deepEqual([sheets[0].hit.at, sheets[0].hit.inCart, sheets[0].hit.max], ['checkout', 4, 3]);
  await act(() => api.cart.updateLine(lines[0].id, 3));
  assert.equal(await act(() => api.checkout.prepare()), 'ready');
});
await t.check('five quick taps land three', async () => {
  await empty();
  server.addDelay = 5;
  const results = await act(() => Promise.all(Array.from({ length: 5 }, () => api.cart.addLine({ merchandiseId: 'v1', quantity: 1 }))));
  server.addDelay = 0;
  assert.deepEqual(results.map((r) => r.ok), [true, true, true, false, false]);
  assert.equal(quantity(), 3);
});
await t.check('a batch puts in what still fits, and a quiet one says nothing', async () => {
  await empty();
  const result = await act(() => api.cart.addLinesDetailed([{ merchandiseId: 'v1', quantity: 5 }, { merchandiseId: 'v3', quantity: 5 }], { quiet: true }));
  assert.equal(result.ok, true);
  assert.deepEqual(result.lines.map((l) => [l.requestedQuantity, l.landedQuantity]), [[5, 3], [5, 5]]);
  assert.equal(events.some((e) => e.type === 'cart:orderLimit'), false);
  const again = await act(() => api.cart.addLinesDetailed([{ merchandiseId: 'v1', quantity: 1 }]));
  assert.equal(again.reason, 'orderLimit');
  assert.equal(sheets.length, 1);
});
await t.check("tags that can't be read let the add through, and checkout too", async () => {
  server.readFails = true;
  const warn = console.warn; console.warn = () => {};
  const result = await act(() => api.cart.addLine({ merchandiseId: 'v1', quantity: 1 }));
  const checkout = await act(() => api.checkout.prepare());
  console.warn = warn; server.readFails = false;
  assert.equal(result.ok, true);
  assert.equal(checkout, 'ready');
});
await t.check("the merchant's words, by rule, and a cleared one silences its alert", async () => {
  await empty();
  await render({ maxOrderItems: 2, maxOrderValue: null }, { cart: { orderItemsLimit: 'Max {max} articles' } });
  assert.equal((await act(() => api.cart.addLine({ merchandiseId: 'v3', quantity: 3 }))).message, 'Max 2 articles');
  await render({ maxOrderValue: 12 });
  assert.equal((await act(() => api.cart.addLine({ merchandiseId: 'v3', quantity: 3 }))).message, 'An order can come to $12.00 at most');
  await render(limite3, { cart: { productLimit: '' } });
  clear();
  await act(() => api.cart.addLine({ merchandiseId: 'v1', quantity: 4 }));
  assert.equal(events.length, 1);
  assert.equal(sheets.length + toasts.length, 0);
});
await t.check('no rules: nothing is asked and nothing is refused', async () => {
  await empty();
  await render(undefined);
  assert.equal((await act(() => api.cart.addLine({ merchandiseId: 'v1', quantity: 9 }))).ok, true);
  assert.equal(await act(() => api.checkout.prepare()), 'ready');
  assert.equal(server.reads, 0);
});

await runAct(async () => { root.unmount(); });
t.done();
