/**
 * Order limits (0.30.0): how much of something one order may hold, set by the merchant. Four rules, each off
 * until it is given a value:
 *
 * - `byTag`: at most `max` units of each product carrying `tag`. A product's variants and cart lines count
 *   together, two products with the same tag count apart. The tag may come and go through the day, so it is
 *   read from Shopify at the moment it matters, never from a product the app already holds.
 * - `maxPerVariant`: units of one variant.
 * - `maxOrderItems`: units in the whole cart.
 * - `maxOrderValue`: the cart's subtotal, in the store's currency.
 *
 * When several apply, the strictest wins. The provider asks before every add and increase, and once more
 * before checkout; a decrease is never refused.
 *
 * This is the app's own check. It says nothing about the store's website, and a tag that can't be read
 * (offline) lets the write through: a rule that must always hold also needs a Shopify checkout validation.
 *
 * Pure: no React, no network.
 */
import type { Cart, CartLine, Money, OrderLimitHit, OrderLimits, OrderLimitTagRule, StandaloneVariant } from './types';

/** The Live Layer subtree the rules are published at. */
export const ORDER_LIMITS_SETTING_PATH = ['settings', 'cart', 'orderLimits'] as const;

/** Units a shopper wants to add. `productId` saves a read when the variant isn't in the cart yet. */
export interface OrderLimitAdd {
  merchandiseId: string;
  quantity: number;
  productId?: string | null;
}

/** Freshly read variants, by id. A variant missing from it is one that couldn't be read. */
export type OrderLimitVariants = ReadonlyMap<string, StandaloneVariant>;

/** What the limits leave of one add: the units that fit, and the rule that cut it when they are fewer. */
export interface OrderLimitVerdict {
  allowed: number;
  hit: OrderLimitHit | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function positiveNumber(value: unknown): number | null {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null;
}

/** A whole number of units, 1 or more. */
function units(value: unknown): number | null {
  const n = positiveNumber(value);
  return n !== null && n >= 1 ? Math.floor(n) : null;
}

/** Shopify's tags ignore case. */
const sameTag = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The rules from what the Live Layer publishes. A field that is empty, zero or not a number is that rule off,
 * and a tag rule missing its tag or its number is dropped: a half-typed setting must never block every add.
 * Null when no rule is left.
 */
export function readOrderLimits(published: unknown): OrderLimits | null {
  if (!isRecord(published)) return null;
  const limits: OrderLimits = {};
  const value = positiveNumber(published.maxOrderValue);
  const items = units(published.maxOrderItems);
  const perVariant = units(published.maxPerVariant);
  if (value !== null) limits.maxOrderValue = value;
  if (items !== null) limits.maxOrderItems = items;
  if (perVariant !== null) limits.maxPerVariant = perVariant;
  const byTag = (Array.isArray(published.byTag) ? published.byTag : []).flatMap((rule): OrderLimitTagRule[] => {
    if (!isRecord(rule) || typeof rule.tag !== 'string' || !rule.tag.trim()) return [];
    const max = units(rule.max);
    return max === null ? [] : [{ tag: rule.tag.trim(), max }];
  });
  if (byTag.length) limits.byTag = byTag;
  return Object.keys(limits).length ? limits : null;
}

const lineOf = (cart: Cart, variantId: string): CartLine | undefined =>
  cart.lines.find((line) => line.merchandise?.id === variantId);

function count(cart: Cart, matches: (line: CartLine) => boolean): number {
  return cart.lines.reduce((sum, line) => (matches(line) ? sum + line.quantity : sum), 0);
}

function unitsByProduct(cart: Cart): Map<string, number> {
  const held = new Map<string, number>();
  for (const line of cart.lines) {
    if (line.product) held.set(line.product.id, (held.get(line.product.id) ?? 0) + line.quantity);
  }
  return held;
}

/** The lowest `max` of the tag rules: no product at or under it can break one. */
const lowestTagMax = (limits: OrderLimits): number | null =>
  limits.byTag?.length ? Math.min(...limits.byTag.map((rule) => rule.max)) : null;

/** The tag rule a product falls under: the strictest when it carries several of the tags. */
function tagRuleFor(limits: OrderLimits, tags: readonly string[]): OrderLimitTagRule | null {
  const matching = (limits.byTag ?? []).filter((rule) => tags.some((tag) => sameTag(tag, rule.tag)));
  return matching.reduce<OrderLimitTagRule | null>((strictest, rule) => (!strictest || rule.max < strictest.max ? rule : strictest), null);
}

/**
 * The variants that must be read before these adds can be judged; most adds need none. A tag matters only
 * once a product would pass the lowest tag limit, and a price only for a limit on the order's value.
 */
export function variantsToRead(cart: Cart, adds: readonly OrderLimitAdd[], limits: OrderLimits): string[] {
  const lowest = lowestTagMax(limits);
  const held = unitsByProduct(cart);
  const productOf = (add: OrderLimitAdd) => lineOf(cart, add.merchandiseId)?.product?.id ?? add.productId ?? null;
  // An add whose product isn't known could be more of any product here.
  const unknownUnits = adds.reduce((sum, add) => (productOf(add) ? sum : sum + add.quantity), 0);
  const mostHeld = Math.max(0, ...held.values());
  const needed = adds.filter((add) => {
    if (limits.maxOrderValue != null && !lineOf(cart, add.merchandiseId)) return true;
    if (lowest === null) return false;
    const product = productOf(add);
    if (!product) {
      const allAdded = adds.reduce((sum, one) => sum + one.quantity, 0);
      return mostHeld + allAdded > lowest;
    }
    const added = adds.reduce((sum, one) => (productOf(one) === product ? sum + one.quantity : sum), 0);
    return (held.get(product) ?? 0) + added + unknownUnits > lowest;
  });
  return [...new Set(needed.map((add) => add.merchandiseId))];
}

/** What a sheet shows of the product: from the fresh read, else from the line it is on. */
function describe(cart: Cart, variantId: string, read: OrderLimitVariants): Pick<OrderLimitHit, 'variantId' | 'product' | 'image' | 'price' | 'compareAtPrice'> {
  const fresh = read.get(variantId);
  const line = lineOf(cart, variantId);
  const product = fresh?.product ?? line?.product ?? null;
  return {
    variantId,
    product: product ? { id: product.id, title: product.title, handle: product.handle } : null,
    image: fresh?.image ?? line?.merchandise.image ?? null,
    price: fresh?.price ?? line?.cost.amountPerQuantity ?? null,
    compareAtPrice: fresh?.compareAtPrice ?? line?.cost.compareAtAmountPerQuantity ?? null,
  };
}

const amountOf = (money: Money | null | undefined): number => Number(money?.amount) || 0;

/**
 * What the limits leave of each add, in order, each judged with the ones before it already in the cart. A tag
 * rule is skipped for a variant that couldn't be read.
 */
export function judgeAdds(
  cart: Cart,
  adds: readonly OrderLimitAdd[],
  limits: OrderLimits,
  read: OrderLimitVariants,
): OrderLimitVerdict[] {
  const byProduct = unitsByProduct(cart);
  const byVariant = new Map<string, number>();
  let items = count(cart, () => true);
  let value = amountOf(cart.cost?.subtotalAmount);

  return adds.map((add) => {
    const fresh = read.get(add.merchandiseId);
    const line = lineOf(cart, add.merchandiseId);
    const productId = fresh?.product.id ?? line?.product?.id ?? add.productId ?? null;
    const ofProduct = productId ? byProduct.get(productId) ?? 0 : 0;
    const ofVariant = byVariant.get(add.merchandiseId) ?? count(cart, (one) => one.merchandise?.id === add.merchandiseId);
    const price = amountOf(fresh?.price ?? line?.cost.amountPerQuantity);

    const rules: Pick<OrderLimitHit, 'kind' | 'max' | 'tag' | 'inCart'>[] = [];
    const left: number[] = [];
    const rule = (hit: (typeof rules)[number], room: number) => {
      rules.push(hit);
      left.push(Math.max(0, room));
    };
    const tagged = fresh ? tagRuleFor(limits, fresh.product.tags ?? []) : null;
    if (tagged) rule({ kind: 'tag', max: tagged.max, tag: tagged.tag, inCart: ofProduct }, tagged.max - ofProduct);
    if (limits.maxPerVariant != null) {
      rule({ kind: 'variant', max: limits.maxPerVariant, tag: null, inCart: ofVariant }, limits.maxPerVariant - ofVariant);
    }
    if (limits.maxOrderItems != null) {
      rule({ kind: 'items', max: limits.maxOrderItems, tag: null, inCart: items }, limits.maxOrderItems - items);
    }
    if (limits.maxOrderValue != null && price > 0) {
      // In cents: 3 × 13.30 is 39.900000000000006 otherwise.
      const room = Math.round((limits.maxOrderValue - value) * 100) / Math.round(price * 100);
      rule({ kind: 'value', max: limits.maxOrderValue, tag: null, inCart: items }, Math.floor(room));
    }

    const strictest = left.reduce((best, room, index) => (best < 0 || room < left[best] ? index : best), -1);
    const allowed = strictest < 0 ? add.quantity : Math.min(add.quantity, left[strictest]);
    const hit: OrderLimitHit | null = allowed < add.quantity
      ? { ...rules[strictest], at: 'add', requested: add.quantity, ...describe(cart, add.merchandiseId, read) }
      : null;

    if (productId) byProduct.set(productId, ofProduct + allowed);
    byVariant.set(add.merchandiseId, ofVariant + allowed);
    items += allowed;
    value += allowed * price;
    return { allowed, hit };
  });
}

/** The variants to read before a cart can be judged at checkout: those of products past the lowest tag limit. */
export function variantsToReadAtCheckout(cart: Cart, limits: OrderLimits): string[] {
  const lowest = lowestTagMax(limits);
  if (lowest === null) return [];
  const held = unitsByProduct(cart);
  const seen = new Set<string>();
  return cart.lines.flatMap((line) => {
    const product = line.product?.id;
    if (!product || seen.has(product) || (held.get(product) ?? 0) <= lowest) return [];
    seen.add(product);
    return [line.merchandise.id];
  });
}

/**
 * The first rule a cart breaks as it stands, or null: a tag that arrived after the units did, a limit the
 * merchant has just lowered, or a cart merged from another phone.
 */
export function limitBrokenBy(cart: Cart, limits: OrderLimits, read: OrderLimitVariants): OrderLimitHit | null {
  const held = unitsByProduct(cart);
  const broken = (
    rule: Pick<OrderLimitHit, 'kind' | 'max' | 'tag' | 'inCart'>,
    variantId?: string,
  ): OrderLimitHit => ({
    ...rule,
    at: 'checkout',
    requested: 0,
    ...(variantId ? describe(cart, variantId, read) : { variantId: null, product: null, image: null, price: null, compareAtPrice: null }),
  });
  for (const [variantId, fresh] of read) {
    const rule = tagRuleFor(limits, fresh.product.tags ?? []);
    const inCart = held.get(fresh.product.id) ?? 0;
    if (rule && inCart > rule.max) return broken({ kind: 'tag', max: rule.max, tag: rule.tag, inCart }, variantId);
  }
  if (limits.maxPerVariant != null) {
    for (const line of cart.lines) {
      const inCart = count(cart, (one) => one.merchandise?.id === line.merchandise?.id);
      if (inCart > limits.maxPerVariant) return broken({ kind: 'variant', max: limits.maxPerVariant, tag: null, inCart }, line.merchandise.id);
    }
  }
  const items = count(cart, () => true);
  if (limits.maxOrderItems != null && items > limits.maxOrderItems) {
    return broken({ kind: 'items', max: limits.maxOrderItems, tag: null, inCart: items });
  }
  if (limits.maxOrderValue != null && amountOf(cart.cost?.subtotalAmount) > limits.maxOrderValue) {
    return broken({ kind: 'value', max: limits.maxOrderValue, tag: null, inCart: items });
  }
  return null;
}
