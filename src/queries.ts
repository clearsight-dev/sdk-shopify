import {
  cartMetafieldSelection,
  customerMetafieldSelection,
  extraMetafieldsKey,
  memoizeQuery,
  metafieldSelection,
  variantMetafieldSelection,
  type ExtraMetafields,
} from './metafields';
import { RATING_METAFIELDS_SELECTION } from './ratings';
import { PROFILE_PHOTO_SELECTION } from './profilePhoto';

export const MONEY_FRAGMENT = /* GraphQL */ `
  fragment MoneyFields on MoneyV2 {
    amount
    currencyCode
  }
`;

export const IMAGE_FRAGMENT = /* GraphQL */ `
  fragment ImageFields on Image {
    # A null $imageTransform (the default) returns the original; request() declares the variable.
    url(transform: $imageTransform)
    altText
    width
    height
  }
`;

export const VARIANT_FRAGMENT = /* GraphQL */ `
  ${MONEY_FRAGMENT}
  ${IMAGE_FRAGMENT}
  fragment VariantFields on ProductVariant {
    id
    title
    sku
    availableForSale
    quantityAvailable
    price { ...MoneyFields }
    compareAtPrice { ...MoneyFields }
    selectedOptions { name value }
    image { ...ImageFields }
  }
`;

/**
 * Every product field except media, which is where the card and gallery selections diverge.
 *
 * Built on demand rather than held as a const: the metafield selection depends on what the app
 * configured, which happens after this module is imported.
 *
 * Each variant carries its first selling-plan allocation (`variant.sellingPlan`, its pre-order plan):
 * one is all a page adds with, and every product read carries it, so a page opened from a card knows
 * it in its first frame. It isn't in `VariantFields`, which the cart shares: a cart line has its own.
 *
 * Each product also carries its star rating's two review metafields (`ratingMetafields`, 0.20.0): a
 * card shows the stars, so every product read asks for them (`ratings.ts`).
 */
const productCoreFragment = (extra?: ExtraMetafields) => /* GraphQL */ `
  ${VARIANT_FRAGMENT}
  fragment ProductCoreFields on Product {
    ${metafieldSelection(extra)}
    ${RATING_METAFIELDS_SELECTION}
    id
    handle
    title
    description
    descriptionHtml
    vendor
    productType
    tags
    totalInventory
    availableForSale
    priceRange {
      minVariantPrice { ...MoneyFields }
      maxVariantPrice { ...MoneyFields }
    }
    compareAtPriceRange {
      minVariantPrice { ...MoneyFields }
      maxVariantPrice { ...MoneyFields }
    }
    options { id name values }
    variants(first: 100) {
      nodes {
        ...VariantFields
        sellingPlanAllocations(first: 1) { nodes { sellingPlan { id name } } }
        ${variantMetafieldSelection(extra)}
      }
    }
    images(first: 20) { nodes { ...ImageFields } }
    featuredImage { ...ImageFields }
    onlineStoreUrl
    updatedAt
    createdAt
  }
`;

/**
 * For the card-only paths — collection products, search, `byIds`, recommendations. Media is
 * reduced to content types, which is all a grid asks of it (the play badge), rather than every
 * product in the grid carrying video sources and preview images. `ProductFields` has both.
 */
export const productCardFragment = () => /* GraphQL */ `
  ${productCoreFragment()}
  fragment ProductCardFields on Product {
    ...ProductCoreFields
    media(first: 250) { nodes { mediaContentType } }
  }
`;

/** The whole product (a product page); `extra`: that page's own metafields, on top of the configured ones. */
export const productFragment = (extra?: ExtraMetafields) => /* GraphQL */ `
  ${productCoreFragment(extra)}
  fragment ProductFields on Product {
    ...ProductCoreFields
    # Videos are appended after images, so a small window misses them entirely.
    media(first: 250) {
      nodes {
        mediaContentType
        alt
        # width/height are the original's, whatever the transform: a viewer sizes the photo from them.
        previewImage { url(transform: $imageTransform) width height }
        ... on MediaImage { id image { url(transform: $imageTransform) altText width height } }
        # mimeType tells the usable mp4s from the HLS/DASH manifests Shopify also returns.
        ... on Video { id sources { url mimeType width height } }
        ... on ExternalVideo { id embeddedUrl host }
      }
    }
  }
`;

export const COLLECTION_FRAGMENT = /* GraphQL */ `
  ${IMAGE_FRAGMENT}
  fragment CollectionFields on Collection {
    id
    handle
    title
    description
    descriptionHtml
    image { ...ImageFields }
  }
`;

export const CART_FRAGMENT = /* GraphQL */ `
  ${VARIANT_FRAGMENT}
  ${MONEY_FRAGMENT}
  fragment CartFields on Cart {
    id
    checkoutUrl
    totalQuantity
    note
    attributes { key value }
    buyerIdentity { countryCode email phone }
    cost {
      subtotalAmount { ...MoneyFields }
      totalAmount { ...MoneyFields }
      totalTaxAmount { ...MoneyFields }
      checkoutChargeAmount { ...MoneyFields }
    }
    discountCodes { code applicable }
    # Discounts on the whole cart (an order discount); a line's own are on the line.
    discountAllocations {
      discountedAmount { ...MoneyFields }
      targetType
      ... on CartCodeDiscountAllocation { code }
      ... on CartAutomaticDiscountAllocation { title }
      ... on CartCustomDiscountAllocation { title }
    }
    appliedGiftCards {
      id
      lastCharacters
      presentmentAmountUsed { ...MoneyFields }
      balance { ...MoneyFields }
      amountUsed { ...MoneyFields }
    }
    createdAt
    updatedAt
    lines(first: 250) {
      nodes {
        id
        quantity
        attributes { key value }
        # The plan the line was bought on, and what checkout takes now and later for it. Shopify
        # gives the two amounts per unit (normalize multiplies them by the quantity).
        sellingPlanAllocation {
          sellingPlan { id name }
          checkoutChargeAmount { ...MoneyFields }
          remainingBalanceChargeAmount { ...MoneyFields }
        }
        cost {
          totalAmount { ...MoneyFields }
          amountPerQuantity { ...MoneyFields }
          compareAtAmountPerQuantity { ...MoneyFields }
        }
        # What each discount takes off the line, and the code (or name) it came from. One code's value
        # can be spread over several lines: a giveaway code over two lines of its size (2026-10-08).
        discountAllocations {
          discountedAmount { ...MoneyFields }
          targetType
          ... on CartCodeDiscountAllocation { code }
          ... on CartAutomaticDiscountAllocation { title }
          ... on CartCustomDiscountAllocation { title }
        }
        merchandise {
          ... on ProductVariant {
            ...VariantFields
            product { id title handle }
          }
        }
      }
    }
  }
`;

/**
 * `query` with the configured cart metafields (0.23.0, `cartMetafields`) in its `CartFields`, read back as
 * `cart.metafields`. The same text when none are configured.
 */
export function withCartMetafields(query: string): string {
  const selection = cartMetafieldSelection();
  return selection ? query.replace('fragment CartFields on Cart {', `fragment CartFields on Cart {\n    ${selection}`) : query;
}

export const ADDRESS_FRAGMENT = /* GraphQL */ `
  fragment AddressFields on MailingAddress {
    id
    firstName
    lastName
    address1
    address2
    city
    province
    country
    zip
    phone
  }
`;

export const CUSTOMER_FRAGMENT = /* GraphQL */ `
  ${ADDRESS_FRAGMENT}
  fragment CustomerFields on Customer {
    id
    email
    firstName
    lastName
    phone
    acceptsMarketing
    defaultAddress { ...AddressFields }
    ${PROFILE_PHOTO_SELECTION}
  }
`;

/**
 * `query` with the configured customer metafields (0.23.0, `customerMetafields`) in its `CustomerFields`,
 * read back as `customer.metafields`. The same text when none are configured.
 */
export function withCustomerMetafields(query: string): string {
  const selection = customerMetafieldSelection();
  return selection ? query.replace('fragment CustomerFields on Customer {', `fragment CustomerFields on Customer {\n    ${selection}`) : query;
}

// Operations

export const productsListQuery = memoizeQuery(() => /* GraphQL */ `
  ${productFragment()}
  query Products($first: Int!, $after: String, $query: String, $sortKey: ProductSortKeys, $reverse: Boolean) {
    products(first: $first, after: $after, query: $query, sortKey: $sortKey, reverse: $reverse) {
      nodes { ...ProductFields }
      pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
    }
  }
`);

const productByHandleText = (extra?: ExtraMetafields) => /* GraphQL */ `
  ${productFragment(extra)}
  query ProductByHandle($handle: String!) {
    product(handle: $handle) { ...ProductFields }
  }
`;
const productByIdText = (extra?: ExtraMetafields) => /* GraphQL */ `
  ${productFragment(extra)}
  query ProductById($id: ID!) {
    product(id: $id) { ...ProductFields }
  }
`;
const productByHandleConfigured = memoizeQuery(() => productByHandleText());
const productByIdConfigured = memoizeQuery(() => productByIdText());

/** A whole product by handle; with a page's own metafields (0.23.0) when `extra` names any. */
export const productByHandleQuery = (extra?: ExtraMetafields): string =>
  extraMetafieldsKey(extra) ? productByHandleText(extra) : productByHandleConfigured();

/** A whole product by id; with a page's own metafields (0.23.0) when `extra` names any. */
export const productByIdQuery = (extra?: ExtraMetafields): string =>
  extraMetafieldsKey(extra) ? productByIdText(extra) : productByIdConfigured();

export const productRecommendationsQuery = memoizeQuery(() => /* GraphQL */ `
  ${productCardFragment()}
  query Recommended($productId: ID!) {
    productRecommendations(productId: $productId) { ...ProductCardFields }
  }
`);

export const COLLECTIONS_LIST_QUERY = /* GraphQL */ `
  ${COLLECTION_FRAGMENT}
  query Collections($first: Int!, $after: String, $query: String, $sortKey: CollectionSortKeys, $reverse: Boolean) {
    collections(first: $first, after: $after, query: $query, sortKey: $sortKey, reverse: $reverse) {
      nodes { ...CollectionFields }
      pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
    }
  }
`;

export const COLLECTION_BY_HANDLE_QUERY = /* GraphQL */ `
  ${COLLECTION_FRAGMENT}
  query CollectionByHandle($handle: String!) {
    collection(handle: $handle) { ...CollectionFields }
  }
`;

export const collectionProductsQuery = memoizeQuery(() => /* GraphQL */ `
  ${productCardFragment()}
  query CollectionProducts($handle: String!, $first: Int!, $after: String, $sortKey: ProductCollectionSortKeys, $reverse: Boolean, $filters: [ProductFilter!]) {
    collection(handle: $handle) {
      handle
      title
      products(first: $first, after: $after, sortKey: $sortKey, reverse: $reverse, filters: $filters) {
        nodes { ...ProductCardFields }
        pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
        filters {
          id
          label
          type
          values { id label count input }
        }
      }
    }
  }
`);

export const searchProductsQuery = memoizeQuery(() => /* GraphQL */ `
  ${productCardFragment()}
  query SearchProducts(
    $query: String!
    $first: Int!
    $after: String
    $productFilters: [ProductFilter!]
    # SearchSortKeys, NOT ProductSortKeys — only RELEVANCE and PRICE exist here.
    $sortKey: SearchSortKeys
    $reverse: Boolean
  ) {
    search(
      query: $query
      first: $first
      after: $after
      types: [PRODUCT]
      productFilters: $productFilters
      sortKey: $sortKey
      reverse: $reverse
    ) {
      totalCount
      nodes {
        ... on Product { ...ProductCardFields }
      }
      pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
      productFilters {
        id
        label
        type
        values { id label count input }
      }
    }
  }
`);

export const CART_CREATE_MUTATION = /* GraphQL */ `
  ${CART_FRAGMENT}
  mutation CartCreate($input: CartInput) {
    cartCreate(input: $input) {
      cart { ...CartFields }
      userErrors { field message code }
    }
  }
`;

export const CART_GET_QUERY = /* GraphQL */ `
  ${CART_FRAGMENT}
  query CartGet($id: ID!) {
    cart(id: $id) { ...CartFields }
  }
`;

export const CART_LINES_ADD_MUTATION = /* GraphQL */ `
  ${CART_FRAGMENT}
  mutation CartLinesAdd($cartId: ID!, $lines: [CartLineInput!]!) {
    cartLinesAdd(cartId: $cartId, lines: $lines) {
      cart { ...CartFields }
      userErrors { field message code }
    }
  }
`;

export const CART_LINES_UPDATE_MUTATION = /* GraphQL */ `
  ${CART_FRAGMENT}
  mutation CartLinesUpdate($cartId: ID!, $lines: [CartLineUpdateInput!]!) {
    cartLinesUpdate(cartId: $cartId, lines: $lines) {
      cart { ...CartFields }
      userErrors { field message code }
    }
  }
`;

export const CART_LINES_REMOVE_MUTATION = /* GraphQL */ `
  ${CART_FRAGMENT}
  mutation CartLinesRemove($cartId: ID!, $lineIds: [ID!]!) {
    cartLinesRemove(cartId: $cartId, lineIds: $lineIds) {
      cart { ...CartFields }
      userErrors { field message code }
    }
  }
`;

/**
 * The cart's discount codes — the whole set, not an addition: this REPLACES whatever the cart
 * carries, so a caller adding one has to send the existing ones back alongside it.
 *
 * **`discountCodes` is `[String!]!`, not `[String!]`.** Same trap as `$note` below, and it bit
 * harder because it is less obviously a required field: a nullable variable is rejected outright
 * with `Nullability mismatch on variable $discountCodes and argument discountCodes
 * ([String!] / [String!]!)`, and Shopify refuses the document before reading its variables — so
 * EVERY code failed, valid or not, on every app built on this SDK. Clearing the set is `[]`, which
 * is a value rather than a null, so nothing is lost by requiring it.
 */
export const CART_DISCOUNT_CODES_UPDATE_MUTATION = /* GraphQL */ `
  ${CART_FRAGMENT}
  mutation CartDiscountCodesUpdate($cartId: ID!, $discountCodes: [String!]!) {
    cartDiscountCodesUpdate(cartId: $cartId, discountCodes: $discountCodes) {
      cart { ...CartFields }
      userErrors { field message code }
    }
  }
`;

/**
 * The shopper's order note. It rides the cart to the order, where the merchant reads it beside the
 * line items — so it is content, not a cart attribute, and Shopify gives it its own mutation.
 *
 * **`note` is `String!`, not `String`.** Declaring the variable nullable is rejected outright with
 * `Nullability mismatch on variable $note and argument note` — the whole mutation fails, so this is
 * not a case that only shows up when clearing. Clearing is the empty string, which is also what a
 * cart with no note reads back as.
 */
export const CART_ATTRIBUTES_UPDATE_MUTATION = /* GraphQL */ `
  ${CART_FRAGMENT}
  mutation CartAttributesUpdate($cartId: ID!, $attributes: [AttributeInput!]!) {
    cartAttributesUpdate(cartId: $cartId, attributes: $attributes) {
      cart { ...CartFields }
      userErrors { field message code }
    }
  }
`;

export const CART_NOTE_UPDATE_MUTATION = /* GraphQL */ `
  ${CART_FRAGMENT}
  mutation CartNoteUpdate($cartId: ID!, $note: String!) {
    cartNoteUpdate(cartId: $cartId, note: $note) {
      cart { ...CartFields }
      userErrors { field message code }
    }
  }
`;

export const CART_BUYER_IDENTITY_UPDATE_MUTATION = /* GraphQL */ `
  ${CART_FRAGMENT}
  mutation CartBuyerIdentityUpdate($cartId: ID!, $buyerIdentity: CartBuyerIdentityInput!) {
    cartBuyerIdentityUpdate(cartId: $cartId, buyerIdentity: $buyerIdentity) {
      cart { ...CartFields }
      userErrors { field message code }
    }
  }
`;

// Gift cards are a payment tender in Shopify (not a discount), so they stack
// past `combinesWith` rules. Apply requires `buyerIdentity.countryCode` on
// the cart — otherwise Shopify returns INVALID_PAYMENT.
//
// UPDATE replaces every gift card on the cart with the codes sent; ADD keeps
// the ones already there. Adding a card is ADD.
export const CART_GIFT_CARD_CODES_ADD_MUTATION = /* GraphQL */ `
  ${CART_FRAGMENT}
  mutation CartGiftCardCodesAdd($cartId: ID!, $giftCardCodes: [String!]!) {
    cartGiftCardCodesAdd(cartId: $cartId, giftCardCodes: $giftCardCodes) {
      cart { ...CartFields }
      userErrors { field message code }
    }
  }
`;

export const CART_GIFT_CARD_CODES_UPDATE_MUTATION = /* GraphQL */ `
  ${CART_FRAGMENT}
  mutation CartGiftCardCodesUpdate($cartId: ID!, $giftCardCodes: [String!]!) {
    cartGiftCardCodesUpdate(cartId: $cartId, giftCardCodes: $giftCardCodes) {
      cart { ...CartFields }
      userErrors { field message code }
    }
  }
`;

export const CART_GIFT_CARD_CODES_REMOVE_MUTATION = /* GraphQL */ `
  ${CART_FRAGMENT}
  mutation CartGiftCardCodesRemove($cartId: ID!, $appliedGiftCardIds: [ID!]!) {
    cartGiftCardCodesRemove(cartId: $cartId, appliedGiftCardIds: $appliedGiftCardIds) {
      cart { ...CartFields }
      userErrors { field message code }
    }
  }
`;

/** Shop's IP-localized country (e.g. `"US"`). We use this as the fallback
 *  countryCode when applying a gift card so the cart has a payment tender. */
export const SHOP_LOCALIZATION_QUERY = /* GraphQL */ `
  query ShopLocalization {
    localization {
      country { isoCode name }
    }
  }
`;

export const CUSTOMER_CREATE_MUTATION = /* GraphQL */ `
  ${CUSTOMER_FRAGMENT}
  mutation CustomerCreate($input: CustomerCreateInput!) {
    customerCreate(input: $input) {
      customer { ...CustomerFields }
      customerUserErrors { field message code }
    }
  }
`;

export const CUSTOMER_ACCESS_TOKEN_CREATE_MUTATION = /* GraphQL */ `
  mutation CustomerAccessTokenCreate($input: CustomerAccessTokenCreateInput!) {
    customerAccessTokenCreate(input: $input) {
      customerAccessToken { accessToken expiresAt }
      customerUserErrors { field message code }
    }
  }
`;

export const CUSTOMER_ACCESS_TOKEN_DELETE_MUTATION = /* GraphQL */ `
  mutation CustomerAccessTokenDelete($customerAccessToken: String!) {
    customerAccessTokenDelete(customerAccessToken: $customerAccessToken) {
      deletedAccessToken
      userErrors { field message }
    }
  }
`;

export const CUSTOMER_ACCESS_TOKEN_RENEW_MUTATION = /* GraphQL */ `
  mutation CustomerAccessTokenRenew($customerAccessToken: String!) {
    customerAccessTokenRenew(customerAccessToken: $customerAccessToken) {
      customerAccessToken { accessToken expiresAt }
      userErrors { field message }
    }
  }
`;

export const CUSTOMER_QUERY = /* GraphQL */ `
  ${CUSTOMER_FRAGMENT}
  query Customer($accessToken: String!) {
    customer(customerAccessToken: $accessToken) { ...CustomerFields }
  }
`;

export const CUSTOMER_RECOVER_MUTATION = /* GraphQL */ `
  mutation CustomerRecover($email: String!) {
    customerRecover(email: $email) {
      customerUserErrors { field message code }
    }
  }
`;

export const CUSTOMER_UPDATE_MUTATION = /* GraphQL */ `
  ${CUSTOMER_FRAGMENT}
  mutation CustomerUpdate($accessToken: String!, $customer: CustomerUpdateInput!) {
    customerUpdate(customerAccessToken: $accessToken, customer: $customer) {
      customer { ...CustomerFields }
      customerUserErrors { field message code }
    }
  }
`;

// Orders

export const ORDER_FRAGMENT = /* GraphQL */ `
  ${MONEY_FRAGMENT}
  ${IMAGE_FRAGMENT}
  ${ADDRESS_FRAGMENT}
  fragment OrderFields on Order {
    id
    orderNumber
    name
    processedAt
    fulfillmentStatus
    financialStatus
    statusUrl
    currencyCode
    email
    phone
    totalPrice { ...MoneyFields }
    subtotalPrice { ...MoneyFields }
    totalShippingPrice { ...MoneyFields }
    totalTax { ...MoneyFields }
    totalRefunded { ...MoneyFields }
    shippingAddress { ...AddressFields }
    lineItems(first: 50) {
      nodes {
        title
        quantity
        originalTotalPrice { ...MoneyFields }
        discountedTotalPrice { ...MoneyFields }
        variant {
          id
          title
          sku
          availableForSale
          quantityAvailable
          price { ...MoneyFields }
          compareAtPrice { ...MoneyFields }
          selectedOptions { name value }
          image { ...ImageFields }
        }
      }
    }
  }
`;

export const CUSTOMER_ORDERS_QUERY = /* GraphQL */ `
  ${ORDER_FRAGMENT}
  query CustomerOrders($accessToken: String!, $first: Int!, $after: String) {
    customer(customerAccessToken: $accessToken) {
      orders(first: $first, after: $after, sortKey: PROCESSED_AT, reverse: true) {
        nodes { ...OrderFields }
        pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
      }
    }
  }
`;

export const CUSTOMER_ORDER_BY_ID_QUERY = /* GraphQL */ `
  ${ORDER_FRAGMENT}
  query CustomerOrderById($accessToken: String!) {
    customer(customerAccessToken: $accessToken) {
      orders(first: 250, sortKey: PROCESSED_AT, reverse: true) {
        nodes { ...OrderFields }
      }
    }
  }
`;

// Blogs / Articles

export const BLOG_FRAGMENT = /* GraphQL */ `
  fragment BlogFields on Blog {
    id
    handle
    title
  }
`;

export const ARTICLE_FRAGMENT = /* GraphQL */ `
  ${IMAGE_FRAGMENT}
  ${BLOG_FRAGMENT}
  fragment ArticleFields on Article {
    id
    handle
    title
    content
    contentHtml
    excerpt
    excerptHtml
    publishedAt
    tags
    image { ...ImageFields }
    authorV2 {
      name
      email
      bio
    }
    blog { ...BlogFields }
  }
`;

export const BLOGS_LIST_QUERY = /* GraphQL */ `
  ${BLOG_FRAGMENT}
  query Blogs($first: Int!, $after: String, $query: String, $sortKey: BlogSortKeys, $reverse: Boolean) {
    blogs(first: $first, after: $after, query: $query, sortKey: $sortKey, reverse: $reverse) {
      nodes { ...BlogFields }
      pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
    }
  }
`;

// Metaobjects: a merchant's own content entries (a hero's words, picture and link)

/** Each field's value, the picture's URL when it refers to an image, the handle when it refers to a collection. */
export const METAOBJECT_BY_ID_QUERY = /* GraphQL */ `
  query MetaobjectById($id: ID!) {
    metaobject(id: $id) {
      id
      type
      fields {
        key
        value
        reference {
          ... on MediaImage { image { url } }
          ... on Collection { handle }
        }
      }
    }
  }
`;

export const BLOG_BY_HANDLE_QUERY = /* GraphQL */ `
  ${BLOG_FRAGMENT}
  query BlogByHandle($handle: String!) {
    blog(handle: $handle) { ...BlogFields }
  }
`;

/** The blog's own id, handle and title come with its articles (0.18.0): a blog's page needs its title. */
export const BLOG_ARTICLES_QUERY = /* GraphQL */ `
  ${ARTICLE_FRAGMENT}
  query BlogArticles($handle: String!, $first: Int!, $after: String, $sortKey: ArticleSortKeys, $reverse: Boolean) {
    blog(handle: $handle) {
      ...BlogFields
      articles(first: $first, after: $after, sortKey: $sortKey, reverse: $reverse) {
        nodes { ...ArticleFields }
        pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
      }
    }
  }
`;

/**
 * Every blog with its newest articles, in one request (0.18.0): `Blog.articles` is a connection, so
 * each blog's first articles come in the same answer as the blogs.
 */
export const BLOGS_WITH_ARTICLES_QUERY = /* GraphQL */ `
  ${ARTICLE_FRAGMENT}
  query BlogsWithArticles($first: Int!, $after: String, $articlesPerBlog: Int!) {
    blogs(first: $first, after: $after) {
      nodes {
        ...BlogFields
        articles(first: $articlesPerBlog, sortKey: PUBLISHED_AT, reverse: true) {
          nodes { ...ArticleFields }
          pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
        }
      }
      pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
    }
  }
`;

export const BLOG_ARTICLE_BY_HANDLE_QUERY = /* GraphQL */ `
  ${ARTICLE_FRAGMENT}
  query BlogArticleByHandle($blogHandle: String!, $articleHandle: String!) {
    blog(handle: $blogHandle) {
      articleByHandle(handle: $articleHandle) { ...ArticleFields }
    }
  }
`;

// Wishlist — batch product hydration by ID

/** Deleted or access-denied products come back as `null`, position-preserved. */
export const nodesAsProductsQuery = memoizeQuery(() => /* GraphQL */ `
  ${productCardFragment()}
  query WishlistNodes($ids: [ID!]!) {
    nodes(ids: $ids) {
      __typename
      ... on Product { ...ProductCardFields }
    }
  }
`);

export const SHOP_QUERY = /* GraphQL */ `
  query ShopInfo {
    shop {
      name
      moneyFormat
      paymentSettings {
        currencyCode
      }
    }
  }
`;

/** Each variant carries enough of its parent product to render a card without a second trip. */
export const NODES_AS_VARIANTS_QUERY = /* GraphQL */ `
  ${VARIANT_FRAGMENT}
  query VariantNodes($ids: [ID!]!) {
    nodes(ids: $ids) {
      __typename
      ... on ProductVariant {
        ...VariantFields
        sellingPlanAllocations(first: 1) {
          nodes {
            sellingPlan { id name }
            remainingBalanceChargeAmount { ...MoneyFields }
          }
        }
        product {
          id
          title
          handle
          tags
          featuredImage { ...ImageFields }
          media(first: 250) { nodes { mediaContentType } }
        }
      }
    }
  }
`;
