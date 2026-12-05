// Extracts the bits we care about (phone, order id, name) from a Wix webhook
// body, and normalises the phone into WhatsApp's required format.
//
// Wix can deliver order/lead data in several shapes depending on how you set it
// up (native eCommerce "Order Created" webhook vs. a Wix Automation "call a
// webhook" step with a custom payload). Rather than hard-code one path, we look
// through the common locations defensively. Pure functions — no I/O — so they
// can be tested against sample payloads.

import { COD_CHARGE, COD_SWITCH_DISCOUNT_LABEL } from "../checkoutPricing";
import { verifyPaymentSeal } from "./paymentSeal";

/**
 * Turn whatever Wix gives us into digits-only international format for WhatsApp.
 * If the number has no country code, prepend defaultCountryCode.
 * Returns null if there aren't enough digits to be a real number.
 */
function normalizePhone(raw, defaultCountryCode = "91") {
  if (!raw) return null;
  let digits = String(raw).replace(/[^\d]/g, ""); // strip +, spaces, dashes
  if (!digits) return null;

  // Strip a leading 00 international prefix (e.g. 0091… -> 91…).
  if (digits.startsWith("00")) digits = digits.slice(2);

  // A bare 10-digit number (typical Indian mobile) has no country code — add it.
  // (Once a country code is present the length is >= 11, so we leave it alone.)
  if (digits.length === 10) digits = `${defaultCountryCode}${digits}`;

  // Strip a domestic trunk "0" that sometimes precedes the country code path,
  // e.g. "091..." -> "91...". Only when it clearly isn't part of the number.
  if (digits.length > 11 && digits.startsWith("0")) digits = digits.replace(/^0+/, "");

  return digits.length >= 11 && digits.length <= 15 ? digits : null;
}

const firstDefined = (...vals) => vals.find((v) => v !== undefined && v !== null && v !== "");

/**
 * Walk an object graph (bounded depth, cycle-safe) and return the first value
 * `predicate` yields non-undefined for. Used as a LAST-RESORT fallback: a Wix
 * Automation "Send via webhook" action can nest the order under keys we don't
 * anticipate (or wrap it in a custom shape), so rather than enumerate every
 * possible path we locate the signal (a priceSummary/total, a lineItems array,
 * a paymentStatus) wherever it actually lives in the payload.
 */
function deepFind(obj, predicate, maxDepth = 6) {
  const seen = new Set();
  const walk = (node, depth) => {
    if (node == null || typeof node !== "object" || depth > maxDepth || seen.has(node)) return undefined;
    seen.add(node);
    const hit = predicate(node);
    if (hit !== undefined) return hit;
    for (const key of Object.keys(node)) {
      const r = walk(node[key], depth + 1);
      if (r !== undefined) return r;
    }
    return undefined;
  };
  return walk(obj, 0);
}

/**
 * Read the scalar out of a Wix money object. Wix eCom uses `{ value, currency }`
 * (e.g. priceSummary.total.value = "579.00"); older/other shapes use `amount` or
 * `formattedAmount`. Accepts a plain number/string too.
 */
function moneyValue(m) {
  if (m == null) return undefined;
  if (typeof m === "object") return firstDefined(m.value, m.amount, m.formattedAmount);
  return m;
}

/**
 * Read a Wix order customField value by a fuzzy title match. Our checkout writes
 * these at updateCheckout (BEFORE the order is created), so they are present and
 * correct on the order from t=0 — unlike paymentStatus/total, which only settle
 * a few seconds later. Wix stores them as [{ title, value }]. Also tolerates a
 * `customFields` object map keyed by title. Returns undefined when absent.
 */
function customFieldValue(source = {}, titleIncludes) {
  const list = source.customFields || source.customField;
  const want = String(titleIncludes).toLowerCase();
  if (Array.isArray(list)) {
    const hit = list.find((f) => String(f?.title || f?.name || "").toLowerCase().includes(want));
    return hit ? firstDefined(hit.value, hit.translatedValue) : undefined;
  }
  if (list && typeof list === "object") {
    for (const [k, v] of Object.entries(list)) {
      if (String(k).toLowerCase().includes(want)) {
        return typeof v === "object" ? firstDefined(v.value, v.translatedValue) : v;
      }
    }
  }
  return undefined;
}

/** Normalize a Wix media reference to a public https image URL (or undefined). */
function toWixImageUrl(raw) {
  if (!raw || typeof raw !== "string") return undefined;
  if (raw.startsWith("http://") || raw.startsWith("https://")) return raw;
  if (raw.startsWith("wix:image://")) {
    const m = raw.match(/^wix:image:\/\/v1\/([^/#?]+)/);
    if (m) return `https://static.wixstatic.com/media/${m[1]}`;
  }
  return undefined;
}

/** Deep fallback: the value of any `priceSummary.total` / `total` money object. */
const deepFindAmount = (root) =>
  deepFind(root, (n) => {
    const t = n.priceSummary?.total ?? (n.total && typeof n.total === "object" ? n.total : undefined);
    return t ? moneyValue(t) : undefined;
  });

/** Deep fallback: the first non-empty lineItems/items array in the payload. */
const deepFindItems = (root) =>
  deepFind(root, (n) => {
    if (Array.isArray(n.lineItems) && n.lineItems.length) return n.lineItems;
    if (Array.isArray(n.items) && n.items.length) return n.items;
    return undefined;
  });

// Orders created from this moment on carry a payment seal (see paymentSeal.js).
// A newer order WITHOUT a valid seal was not made by our checkout server (or its
// fields were edited), so its "paid online" / amount custom fields are ignored
// and only what Wix itself records is believed. Older orders keep the old rules.
const SEAL_REQUIRED_FROM = Date.parse("2026-10-02T11:06:00Z");

const cfFrom = (order, body, title) => firstDefined(customFieldValue(order, title), customFieldValue(body, title));

function paymentStatusOf(order = {}, body = {}) {
  return String(
    firstDefined(
      order.paymentStatus,
      order.billingInfo?.paymentStatus,
      body.paymentStatus,
      deepFind(body, (n) => (typeof n.paymentStatus === "string" ? n.paymentStatus : undefined))
    ) || ""
  ).toUpperCase();
}

/** Created before seals existed. Unknown creation date counts as new (strict). */
function isLegacyOrder(order = {}, body = {}) {
  const raw = firstDefined(order._createdDate, order.createdDate, order.dateCreated, body.createdDate, body.dateCreated);
  if (raw == null) return false;
  const t = new Date(raw).getTime();
  return Number.isFinite(t) && t < SEAL_REQUIRED_FROM;
}

/** { mode, amount } stamped and sealed by our checkout server, or null. */
function sealedPayment(order = {}, body = {}) {
  const seal = cfFrom(order, body, "payment seal");
  if (!seal) return null;
  const checkoutId = firstDefined(order.checkoutId, body.checkoutId);
  const method = String(cfFrom(order, body, "payment method") || "");
  const mode = /prepaid|razorpay|online/i.test(method) ? "PREPAID" : "COD";
  const amount = cfFrom(order, body, mode === "PREPAID" ? "amount paid" : "cod amount to collect");
  const paymentId = mode === "PREPAID" ? String(cfFrom(order, body, "razorpay payment id") || "") : "";
  if (!verifyPaymentSeal(String(seal), { checkoutId, mode, amount, paymentId })) return null;
  return { mode, amount: String(amount).replace(/[^\d.]/g, "") };
}

/**
 * A COD order the customer later paid online from the success page (see
 * src/lib/codSwitch.ts). Only our server can add the switch's merchant discount,
 * so look for its label THERE — never anywhere in the order, where a shopper
 * could type it into an address field. Fallback: the order is fully paid with a
 * total exactly COD_CHARGE below the "COD Amount to Collect" stamped at checkout
 * (a COD order marked paid after cash collection keeps its full total).
 */
function isSwitchedToOnline(order = {}, body = {}) {
  const discounts = [order.appliedDiscounts, body.appliedDiscounts].flatMap((d) => (Array.isArray(d) ? d : []));
  if (
    discounts.some((d) =>
      String(d?.merchantDiscount?.description || d?.discountName || "").includes(COD_SWITCH_DISCOUNT_LABEL)
    )
  )
    return true;
  if (paymentStatusOf(order, body) !== "PAID") return false;
  const collect = Number(String(cfFrom(order, body, "cod amount to collect") ?? "").replace(/[^\d.]/g, ""));
  const total = Number(extractAmount(order, body));
  return collect > 0 && Number.isFinite(total) && total <= collect - COD_CHARGE + 0.5;
}

/**
 * Normalise Wix's many payment representations into our two-value enum:
 * PREPAID (collect nothing on delivery) or COD (collect cash).
 */
function normalizePaymentMode(order = {}, body = {}) {
  const status = paymentStatusOf(order, body);

  // 1) SEALED — the "Payment Method" our checkout server stamped before the order
  //    existed. Correct even when the order_placed webhook fires BEFORE Razorpay
  //    settles (a prepaid order would otherwise snapshot as NOT_PAID → COD, and
  //    the courier would try to collect cash the customer already paid).
  const sealed = sealedPayment(order, body);
  if (sealed) {
    if (sealed.mode === "PREPAID") return "PREPAID";
    return isSwitchedToOnline(order, body) ? "PREPAID" : "COD";
  }

  // 2) New order, no valid seal: not from our checkout server, or an underpaid /
  //    unverified prepaid order. Believe only a payment Wix itself recorded
  //    (only the store's own server can record one); everything else is COD.
  if (!isLegacyOrder(order, body)) return status === "PAID" || status === "FULLY_PAID" ? "PREPAID" : "COD";

  // 3) LEGACY (before seals) — the unsealed custom field + buyerNote.
  const cf = cfFrom(order, body, "payment method");
  const note = String(firstDefined(order.buyerNote, body.buyerNote, order.buyer_note, "") || "");
  const definitive = `${cf || ""} ${note}`.toUpperCase();
  if (definitive.includes("PREPAID") || definitive.includes("RAZORPAY") || definitive.includes("ONLINE"))
    return "PREPAID";
  if (definitive.includes("COD") || definitive.includes("CASH")) {
    return isSwitchedToOnline(order, body) ? "PREPAID" : "COD";
  }

  // Explicit paymentMode/paymentMethod fields (other Wix shapes).
  const explicit = firstDefined(
    body.paymentMode,
    order.paymentMode,
    order.paymentMethod,
    deepFind(body, (n) => firstDefined(n.paymentMode, n.paymentMethod))
  );
  if (explicit) {
    const s = String(explicit).toUpperCase();
    if (s.includes("PREPAID") || s.includes("ONLINE") || s.includes("CARD") || s.includes("RAZORPAY"))
      return "PREPAID";
    if (s.includes("COD") || s.includes("CASH")) return "COD";
  }

  // Last resort — a fully-paid order is prepaid, everything else COD.
  return status === "PAID" || status === "FULLY_PAID" ? "PREPAID" : "COD";
}

/**
 * The real amount to bill/collect. For a sealed PREPAID order this is what the
 * customer actually paid online ("Amount Paid (Razorpay)", e.g. ₹574 — ₹599 minus
 * the pay-online discount); for a sealed COD order it is "COD Amount to Collect"
 * (total + ₹49, stamped before the ₹49 fee edit commits). Both are race-proof.
 * Anything unsealed falls back to the total Wix itself computed.
 */
function extractBillableAmount(order = {}, body = {}, paymentMode) {
  const sealed = sealedPayment(order, body);
  if (sealed) {
    if (sealed.mode === paymentMode && sealed.amount) return sealed.amount;
  } else if (isLegacyOrder(order, body)) {
    const field =
      paymentMode === "PREPAID" ? "amount paid" : paymentMode === "COD" ? "cod amount to collect" : "";
    const value = field ? cfFrom(order, body, field) : undefined;
    if (value != null) {
      const cleaned = String(value).replace(/[^\d.]/g, "");
      if (cleaned) return cleaned;
    }
  }
  return extractAmount(order, body);
}

/** Pull a display total from the several places Wix may put it. */
function extractAmount(order = {}, body = {}) {
  const raw = firstDefined(
    moneyValue(order.priceSummary?.total), // Wix eCom: { value, currency }
    moneyValue(order.totals?.total),
    moneyValue(order.balanceSummary?.balance),
    moneyValue(order.total),
    body.amount,
    body.total,
    // Last resort: find a total anywhere in the payload (unknown nesting).
    deepFindAmount(body)
  );
  if (raw == null) return undefined;
  // Strip any currency symbol/commas Wix may have formatted in.
  const cleaned = String(raw).replace(/[^\d.]/g, "");
  return cleaned || undefined;
}

/**
 * A NON-PRODUCT line item — i.e. the "Delivery + COD Charges" fee we add to COD
 * orders via a draft-order edit (a SERVICE-type custom line item, not a shippable
 * good). It must be excluded from the normalized items list so it NEVER counts as
 * a second product on Velocity: otherwise Velocity treats it as an extra unit and
 * inflates totalUnits → volumetric weight/height (0.2→0.4 kg, box 18x12x4→18x12x8)
 * → higher shipping cost. It also mustn't pollute the WhatsApp product name with a
 * bogus "(+1 more)". The COD amount is unaffected — it comes from priceSummary.total,
 * not from summing items. Matched by SERVICE preset OR the fee's name, so it's caught
 * on both the webhook-body path and the fetched-order path.
 */
function isFeeLineItem(li) {
  if (String(li?.itemType?.preset || "").toUpperCase() === "SERVICE") return true;
  const nm = String(
    li?.itemName ||
      li?.productName?.original ||
      li?.productName?.translated ||
      li?.productName ||
      li?.name ||
      ""
  ).toLowerCase();
  return nm.includes("cod charge") || nm.includes("delivery + cod") || nm.includes("delivery and cod");
}

/**
 * Normalize the order's line items into a structured list our pipeline can use
 * everywhere (WhatsApp product name/photo, Velocity order_items). Handles the
 * Wix eCom "order_placed" automation shape (itemName, sku, catalogItemId, image,
 * totalPrice{value}) as well as older productName{original} shapes.
 *
 * The COD delivery/handling fee line is filtered out here (see isFeeLineItem) so
 * it's never shipped as a product nor counted toward volumetric weight.
 *
 * @returns {{name,sku,quantity,productId,image,price}[]}
 */
function extractItems(order = {}, body = {}) {
  const rawAll = order.lineItems || order.items || body.lineItems || deepFindItems(body) || [];
  if (!Array.isArray(rawAll)) return [];
  const raw = rawAll.filter((li) => !isFeeLineItem(li));
  return raw.map((li) => ({
    name:
      li?.itemName || // Wix eCom order_placed automation payload
      li?.productName?.original ||
      li?.productName?.translated ||
      li?.productName ||
      li?.name ||
      li?.catalogReference?.productName ||
      li?.title ||
      "Item",
    sku:
      li?.sku ||
      li?.physicalProperties?.sku ||
      li?.catalogReference?.options?.sku ||
      undefined,
    quantity: Number(li?.quantity) || 1,
    productId:
      li?.catalogItemId ||
      li?.rootCatalogItemId ||
      li?.catalogReference?.catalogItemId ||
      li?.productId ||
      undefined,
    image: toWixImageUrl(li?.image || li?.mediaItem?.url || li?.catalogReference?.options?.image),
    price: moneyValue(li?.totalPrice) || moneyValue(li?.price) || undefined,
  }));
}

/** First line-item name, with "(+N more)" when the order has several items. */
function extractProduct(order = {}, body = {}) {
  const items = extractItems(order, body);
  if (items.length > 0) {
    const first = items[0].name;
    return items.length > 1 ? `${first} (+${items.length - 1} more)` : String(first);
  }
  return firstDefined(body.product, body.productName);
}

/**
 * Pull the shipping/billing address out of the Wix order, defensively across the
 * shapes Wix uses (native eCom order vs. Automation payload). Prefers the
 * shipping destination (where the parcel goes), then billing. Returns a
 * normalized { line1, city, state, postalCode, country } — any field may be "".
 */
function extractAddress(order = {}, body = {}) {
  const a =
    order.shippingInfo?.logistics?.shippingDestination?.address || // Wix eCom order_placed
    order.shippingInfo?.shippingDestination?.address ||
    order.recipientInfo?.address ||
    order.billingInfo?.address ||
    body.address ||
    {};
  const line1 = firstDefined(
    a.addressLine1,
    a.addressLine,
    a.addressLine1WithComment,
    [a.streetAddress?.number, a.streetAddress?.name].filter(Boolean).join(" ") || undefined,
    a.formattedAddress
  );
  // Wix keeps the street / area / landmark on a SECOND line (addressLine2, e.g.
  // "Anant Vishram Nagvekar Marg" or "Vivekanand Puri, Sarai Rohilla"). Earlier
  // this was dropped entirely — only line1 was kept — which shortened the
  // ship-to address and risked "address incomplete" RTOs. Capture it (and the
  // apartment/comment fallbacks) so the FULL address reaches every courier.
  let line2 = firstDefined(
    a.addressLine2,
    a.addressLine2WithComment,
    a.streetAddress?.apt,
    a.streetAddress?.formattedApt
  ) || "";
  // Guard against a source that duplicated line1 into line2.
  if (line2 && line1 && line2.trim().toLowerCase() === String(line1).trim().toLowerCase()) line2 = "";
  return {
    line1: line1 || "",
    line2,
    city: firstDefined(a.city, a.cityName) || "",
    // Wix uses ISO subdivision codes like "IN-DL"; strip the country prefix so
    // Velocity gets a plain state name/code.
    state: String(firstDefined(a.subdivisionFullname, a.subdivision, a.state) || "").replace(
      /^IN-/i,
      ""
    ),
    postalCode: firstDefined(a.postalCode, a.zipCode, a.zip) || "",
    // Prefer the full country name ("India") over the ISO code ("IN").
    country: firstDefined(a.countryFullname, a.country) || "India",
  };
}

/**
 * Pull { eventType, orderId, phone, customerName } out of a Wix webhook body.
 * Any field may come back undefined if it isn't present in the payload.
 *
 * @param {object} body           parsed JSON request body from Wix
 * @param {string} defaultCountryCode
 */
function extractOrderInfo(body, defaultCountryCode = "91") {
  const b = body || {};
  // The actual order object may be at the root, or nested under common keys.
  const order = b.order || b.data?.order || b.entity || b.data || b;
  const contact = b.contact || b.data?.contact || order.buyerInfo || {};

  const eventType =
    firstDefined(b.eventType, b.slug, b.type, b.trigger, order._id ? "order" : undefined) ||
    "unknown";

  const orderId = firstDefined(
    order.number,
    order.orderNumber,
    order._id,
    order.id,
    b.orderId,
    b.orderNumber
  );

  const rawPhone = firstDefined(
    order.buyerInfo?.phone,
    order.billingInfo?.contactDetails?.phone,
    order.billingInfo?.address?.phone,
    order.recipientInfo?.contactDetails?.phone,
    order.shippingInfo?.logistics?.shippingDestination?.contactDetails?.phone,
    order.shippingInfo?.shippingDestination?.contactDetails?.phone,
    contact.phone,
    contact.phones?.[0]?.phone,
    b.phone
  );

  const customerName = firstDefined(
    [order.billingInfo?.contactDetails?.firstName, order.billingInfo?.contactDetails?.lastName]
      .filter(Boolean)
      .join(" ") || undefined,
    [contact.firstName, contact.lastName].filter(Boolean).join(" ") || undefined,
    contact.name,
    b.customerName,
    "Customer"
  );

  const items = extractItems(order, b);
  const first = items[0] || {};
  const product = items.length
    ? items.length > 1
      ? `${first.name} (+${items.length - 1} more)`
      : first.name
    : firstDefined(b.product, b.productName);

  const paymentMode = normalizePaymentMode(order, b);

  return {
    eventType,
    orderId: orderId != null ? String(orderId) : undefined,
    // The Wix order GUID (order.id) — needed to write tracking back to the real
    // Wix order later (pushTracking), distinct from the human order number above.
    orderGuid: firstDefined(order._id, order.id) || undefined,
    phone: normalizePhone(rawPhone, defaultCountryCode),
    rawPhone: rawPhone || undefined,
    customerName,
    email: firstDefined(order.buyerEmail, contact.email, order.billingInfo?.contactDetails?.email) || undefined,
    // For prepaid, this is the online-paid amount (₹549), not the ₹599 subtotal.
    amount: extractBillableAmount(order, b, paymentMode),
    paymentMode,
    // Partial COD: the non-refundable advance already paid online (undefined on a
    // normal order). The order is still COD for the REMAINDER — `amount` above is
    // that remainder — so every courier/collection rule keeps working; this is
    // only extra context for the dashboard and the confirmation message.
    partialCodAdvance: (() => {
      const raw = customFieldValue(order, "partial cod advance") ?? customFieldValue(b, "partial cod advance");
      const n = Number(String(raw ?? "").replace(/[^\d.]/g, ""));
      return Number.isFinite(n) && n > 0 ? n : undefined;
    })(),
    product,
    productId: first.productId,
    productImage: first.image,
    sku: first.sku,
    items,
    address: extractAddress(order, b),
  };
}

/**
 * Pull { phone, customerName, product, value, cartToken, cartUrl } out of a Wix
 * "Abandoned Checkout" webhook body. Defensive across the shapes Wix uses.
 */
function extractAbandonedInfo(body, defaultCountryCode = "91") {
  const b = body || {};
  const co = b.abandonedCheckout || b.checkout || b.data?.checkout || b.data || b;
  const contact = co.buyerInfo || co.contactDetails || b.contact || {};

  const rawPhone = firstDefined(
    contact.phone,
    co.buyerInfo?.phone,
    co.billingInfo?.contactDetails?.phone,
    contact.phones?.[0]?.phone,
    b.phone
  );

  const customerName =
    firstDefined(
      [contact.firstName, contact.lastName].filter(Boolean).join(" ") || undefined,
      contact.name,
      co.buyerInfo?.firstName,
      b.customerName
    ) || "there";

  const value = extractAmount(co, b);
  const product = extractProduct(co, b);

  // Wix exposes a one-click recovery link under various names; the button {{1}}
  // suffix can be the whole URL or just a token, depending on your template.
  const cartUrl = firstDefined(
    co.checkoutUrl,
    co.abandonedCheckoutUrl,
    co.recoverUrl,
    co.recoveryUrl,
    b.cartUrl,
    b.recoverUrl
  );
  const cartToken = firstDefined(co._id, co.checkoutId, co.id, b.cartToken);

  return {
    phone: normalizePhone(rawPhone, defaultCountryCode),
    rawPhone: rawPhone || undefined,
    customerName,
    product,
    value,
    cartUrl: cartUrl || undefined,
    cartToken: cartToken != null ? String(cartToken) : undefined,
  };
}

export {
  extractOrderInfo,
  extractAbandonedInfo,
  extractAddress,
  extractItems,
  normalizePhone,
  normalizePaymentMode,
  extractBillableAmount,
  customFieldValue,
  moneyValue,
  toWixImageUrl,
};
