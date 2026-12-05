// Workflow dispatch layer: turns an order into the correct WhatsApp template
// call for each of the 5 workflows. This is the ONLY place that knows how our
// order fields line up with each template's {{1}}, {{2}}… variables and button
// suffixes — so if a template's variable order changes, it changes here alone.
//
// Every function returns the sender's result object
// ({ ok, dryRun, ... }) and never throws — callers decide what to do with it
// (record idempotency only on a real send, log on failure, etc.).

import { sendTemplate } from "./whatsapp";
import { recordOutbound } from "./inbox-store";
import { renderTemplateBody } from "./templateText";
import { applyOverride } from "./orderOverride";
import T from "./templates";
import { lookupPincode } from "./pincode";
import { codSoftGateFires } from "./carrierEngine";

/** Normalize a SQLite order row (snake_case) into the shape used below. */
function fromRow(row) {
  return {
    orderId: row.order_id,
    phone: row.phone,
    name: row.name || "Customer",
    product: row.product || "your order",
    amount: row.amount || "",
    paymentMode: row.payment_mode || "",
    awb: row.awb || "",
    trackingUrl: row.tracking_url || "",
  };
}

// Customer-facing payment label. Our order carries "PREPAID" / "COD"; the
// message reads better as words.
const prettyPayment = (m) =>
  String(m || "").toUpperCase() === "PREPAID" ? "Paid Online" : "Cash on Delivery";

// Prefix a bare number with the rupee sign so bubbles read "₹899", but leave a
// value that already carries a currency symbol (or is empty) untouched.
const money = (v) => {
  const s = String(v ?? "").trim();
  if (!s) return "";
  return /^\d/.test(s) ? `₹${s}` : s;
};

// --- INBOX MIRROR -------------------------------------------------------------
// Each of the 6 automated templates below also gets written into the two-way
// inbox store (`recordOutbound`) so an operator sees the SAME timeline a
// customer sees — order confirmed → out for delivery → delivered → review —
// interleaved with the customer's own replies, exactly like WhatsApp.
//
// The thread stores the REAL approved template body (fetched from Meta by
// `renderTemplateBody` and filled with the params we sent), so it matches what
// the customer received word-for-word. The `render.*` map below is only a
// FALLBACK used if Meta can't be reached — never the primary text.
// Build the customer-facing tracking link from the AWB, matching Velocity's
// track base (same default as lib/crm/velocity.js). Falls back to the site.
// Customer tracking page — the Viora-branded tracking page configured in the
// Velocity portal at viorajewel.velocityshipping.in/track/<AWB> (set 2026-08-17).
// brandTrack() forces every tracking URL onto that branded host so links are
// consistent WITHOUT any Vercel env edit: it rewrites the old wrong hosts
// (shipfast.in / the shipfastt.in typo) and the generic www.velocityshipping.in
// host (whether it comes from a stale VELOCITY_TRACK_URL_BASE env var or from a
// tracking_url returned by the Velocity webhook) up to the branded subdomain.
const BRAND_TRACK_HOST = "https://viorajewel.velocityshipping.in";
const brandTrack = (url) =>
  String(url || "")
    .replace(/https?:\/\/(www\.)?shipfastt?\.in/gi, "https://www.velocityshipping.in")
    .replace(/https?:\/\/(www\.)?velocityshipping\.in/gi, BRAND_TRACK_HOST);
const TRACK_BASE = brandTrack(process.env.VELOCITY_TRACK_URL_BASE || `${BRAND_TRACK_HOST}/track`)
  .replace(/\/$/, "");
const trackingLink = (o) =>
  brandTrack(String(o.trackingUrl || "").trim()) ||
  // No AWB yet: the order-number + phone lookup works without an account
  // (/orders needed a login, which guest buyers don't have).
  (o.awb ? `${TRACK_BASE}/${o.awb}` : `https://viorajewel.in/track${o.orderId ? `?order=${o.orderId}` : ""}`);

const render = {
  orderConfirmation: (o) =>
    `✅ Hi ${o.name}, your Viora order #${o.orderId} for ${money(o.amount)} (${o.paymentMode || "—"}) is confirmed! 💛 Tap *Confirm* to lock it in, or *Cancel* if you've changed your mind.`,
  dispatched: (o) =>
    `🚚 Hi ${o.name}, great news! Your Viora Jewels order #${o.orderId} has been packed and *dispatched* and is on its way to you. Track it here: ${trackingLink(o)} 💎`,
  outForDelivery: (o) =>
    `🚚 Hi ${o.name}, your order #${o.orderId} (${o.product}) worth ${money(o.amount)} is *out for delivery* today! Tap *Track Order* to follow it live.`,
  delivered: (o) =>
    `📦 Hi ${o.name}, your order #${o.orderId} has been *delivered*! We hope you love it 💛`,
  reviewRequest: (o) =>
    `Hi ${o.name}, thank you for your order #${o.orderId} from Viora Jewels. We'd love your feedback on this order — it helps us improve our service. Tap the button below to share a quick review.`,
  abandonedCart: (o) =>
    `🛍️ Hi ${o.name}, you left *${o.product}* (${money(o.amount)}) in your cart. Complete your order before it's gone — tap below to check out!`,
  orderCancelled: (o) =>
    `❌ Hi ${o.name}, your order #${o.orderId} (${o.product}, ${money(o.amount)}, ${prettyPayment(o.paymentMode)}) has been cancelled. If this was a mistake, just reply here and we'll help. 💛`,
  deliveryReattempt: (o) =>
    `📦 Hi ${o.name}, our courier tried to deliver your Viora order #${o.orderId} (${o.product}) today but couldn't reach you. Don't worry — a re-attempt will be made tomorrow. Please keep ${money(o.amount)} ready for Cash on Delivery. 💛`,
};

/**
 * Mirror a successful template send into the inbox thread. Best-effort and
 * fully swallowed — the inbox is a convenience, and a store hiccup must NEVER
 * break (or slow past its own try/catch) the customer message that just sent.
 *
 * Only real, delivered sends are recorded (`res.ok && !res.dryRun`), so the
 * inbox stays truthful — it shows what WhatsApp actually shows, no dry-run or
 * failed sends. The Meta message id enables delivery ticks (sent/delivered/read).
 */
async function logOutbound(phone, text, res, name, imageUrl) {
  try {
    if (!res || res.ok !== true || res.dryRun === true) return;
    const wamid = res?.data?.messages?.[0]?.id;
    // Tag the chat with the real order name — but never with the "Customer"
    // placeholder fromRow() falls back to, which would overwrite a good name.
    const nm = String(name ?? "").trim();
    const cleanName = nm && nm.toLowerCase() !== "customer" ? nm : undefined;
    // A template with an IMAGE header (order confirmation / cancelled) shows the
    // same photo the customer got, with the body text as the caption.
    const url = String(imageUrl ?? "").trim();
    await recordOutbound({
      to: phone,
      text,
      wamid,
      name: cleanName,
      template: true, // every automated notify.js send is an approved template
      ...(url ? { type: "image", imageUrl: url } : {}),
    });
  } catch {
    /* inbox mirror is best-effort; never surface here */
  }
}

// Resolve the REAL approved body text for a template send (falls back to the
// hand-written `render.*` line only if Meta can't be reached).
async function realText(name, lang, params, fallback) {
  const real = await renderTemplateBody(name, lang, params);
  return real || fallback;
}

// Turn a product name into a URL-safe slug for the review-link button suffix.
// Placeholder until we wire the real Wix product slug through the pipeline.
const slugify = (s) =>
  String(s || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

// 2-letter / IN-XX state code -> full name, to compare the customer's state with
// what their pincode actually maps to (India Post). Loose — only to spot a clear mismatch.
const ST2 = { CT:"CHHATTISGARH",HR:"HARYANA",JK:"JAMMU AND KASHMIR",MP:"MADHYA PRADESH",KA:"KARNATAKA",MH:"MAHARASHTRA",UP:"UTTAR PRADESH",RJ:"RAJASTHAN",AP:"ANDHRA PRADESH",AS:"ASSAM",PB:"PUNJAB",TN:"TAMIL NADU",TG:"TELANGANA",TS:"TELANGANA",WB:"WEST BENGAL",GJ:"GUJARAT",BR:"BIHAR",JH:"JHARKHAND",KL:"KERALA",OD:"ODISHA",OR:"ODISHA",UK:"UTTARAKHAND",UT:"UTTARAKHAND",HP:"HIMACHAL PRADESH",DL:"DELHI",GA:"GOA",ML:"MEGHALAYA",NL:"NAGALAND",AR:"ARUNACHAL PRADESH",MN:"MANIPUR",MZ:"MIZORAM",TR:"TRIPURA",SK:"SIKKIM",CH:"CHANDIGARH",AN:"ANDAMAN AND NICOBAR ISLANDS",PY:"PUDUCHERRY" };
const normStateName = (s) => {
  const x = String(s || "").trim().toUpperCase().replace(/^IN-/, "");
  return ST2[x] || x.replace(/\s+/g, " ");
};

// Build the 8 body params for order_confirmation_v2. {{8}} is the per-order
// "smart check": it asks the customer to fix the one thing wrong with their
// address (bad/mismatched pincode, or a thin / landmark-less address), and
// otherwise reassures them it looks fine. Never empty (Meta rejects empty
// variables) and never throws (a pincode-lookup blip just skips that check).
async function buildConfirmV2Params(o) {
  const a = o.address || {};
  // Total quantity must count EVERY line item, not just the first. A "4 sets"
  // order comes through as 4 line items (product shows "… (+3 more)") but o.qty
  // is only the first item's quantity — so a naive Number(o.qty) read showed
  // "Qty: 1" for a 4-set order and never asked the customer to confirm all of
  // them. Sum the real items; fall back to o.qty when items aren't present.
  const items = Array.isArray(o.items) ? o.items : [];
  const totalQty = items.length
    ? items.reduce((s, it) => s + (Number(it.quantity) || 1), 0)
    : Number(o.qty) || 1;
  const multiItem = items.length > 1;
  // For a multi-item order the single o.colour is only the FIRST item's colour —
  // appending "- Red" wrongly implies every set is red. The product already
  // carries "(+N more)", so show it without a colour when there are several.
  const item =
    (multiItem ? o.product : [o.product, o.colour].filter(Boolean).join(" - ")) ||
    o.product ||
    "your order";
  const qtyText =
    totalQty >= 2
      ? `${totalQty} — please confirm you want ${multiItem ? `all ${totalQty} sets` : `${totalQty} pieces`}`
      : String(totalQty);
  const amt = Number(String(o.amount).replace(/[^\d.]/g, "")) || 0;
  const amtText = amt ? amt.toLocaleString("en-IN") : String(o.amount || "");
  const pin = String(a.postalCode || "").replace(/\D/g, "");
  const addrText =
    [a.line1, a.line2, a.city, normStateName(a.state), pin].filter(Boolean).join(", ") || "your saved address";

  const issues = [];
  if (pin.length !== 6) {
    issues.push("reply with your correct 6-digit pincode");
  } else {
    let resolved = { city: "", state: "" };
    try { resolved = await lookupPincode(pin); } catch { /* lookup blip — skip */ }
    if (resolved && resolved.state) {
      const want = normStateName(a.state), got = normStateName(resolved.state);
      if (want && got && want !== got && !want.includes(got) && !got.includes(want)) {
        issues.push(`confirm your pincode ${pin} — we have it in ${resolved.city}, ${resolved.state}; reply with the right one if this is wrong`);
      }
    } else {
      issues.push(`confirm your pincode ${pin} is correct`);
    }
  }
  const line = [a.line1, a.line2, a.line3].filter(Boolean).join(" ").trim();
  if (line.length < 12 || /^(near|bus stand|market|chowk|main road)\b/i.test(line)) {
    issues.push("share a nearby landmark along with your address for a smooth delivery");
  }
  // Partial COD: the customer already paid a non-refundable advance online, and
  // the amount above (o.amount) is the REMAINDER collected on delivery. Lead the
  // smart-check line with that context so the confirmation is unambiguous.
  const advance = Number(String(o.partialCodAdvance ?? "").replace(/[^\d.]/g, "")) || 0;
  const partialNote = advance > 0
    ? `💳 ₹${advance.toLocaleString("en-IN")} already paid online (non-refundable) — please keep ₹${amtText} ready for delivery. `
    : "";
  const smart = partialNote + (issues.length
    ? "🔎 Quick check before we ship — please " + issues.join(", and ") + "."
    : "✅ Your address looks complete — just tap Confirm to proceed.");

  return [o.name, o.orderId, item, qtyText, amtText, prettyPayment(o.paymentMode), addrText, smart];
}

// --- Workflow 1: order placed -------------------------------------------------
// v1: {{1}} name, {{2}} order id, {{3}} amount, {{4}} payment mode.
// v2 (order_confirmation_v2): {{1}} name, {{2}} order id, {{3}} item, {{4}} qty,
//   {{5}} amount, {{6}} payment, {{7}} address, {{8}} smart-check — with
//   Confirm / Cancel / Change-address quick replies. Switch by setting
//   TPL_ORDER_CONFIRMATION=order_confirmation_v2 (no code change needed to flip).
async function sendOrderConfirmation(o) {
  // Apply any operator product override (customer changed colour/variant after
  // ordering — item edited in Velocity but Wix still holds the old product). This
  // is the ONE choke point every WhatsApp template send passes through, so every
  // message for that order — now and in future — shows the corrected name+photo.
  // No-op when no override is stored. See src/lib/crm/orderOverride.js.
  await applyOverride(o);
  // COD soft-gate: a COD order into a high-RTO state gets the FIRMER confirm
  // template instead of the normal one (it still ships — this only asks the
  // customer to actively confirm, which cuts RTO). No-op unless COD_SOFTGATE_ENABLED.
  try {
    let st = o.address?.state || o.state || "";
    if (!st && o.address?.postalCode) {
      const r = await lookupPincode(String(o.address.postalCode));
      st = r?.state || "";
    }
    const gate = codSoftGateFires(o.paymentMode, st);
    if (gate.fire) return await sendCodConfirm(o, gate);
  } catch {
    /* on any gate error, fall through to the normal confirmation */
  }
  const isV2 = /v2$/i.test(T.orderConfirmation.name || "");
  const bodyParams = isV2
    ? await buildConfirmV2Params(o)
    : [o.name, o.orderId, o.amount, o.paymentMode];
  const headerImageUrl = o.productImage || T.orderConfirmation.headerImageUrl;
  const res = await sendTemplate({
    to: o.waPhone || o.phone,
    templateName: T.orderConfirmation.name,
    languageCode: T.orderConfirmation.lang,
    // The template's IMAGE header: use this order's product photo when we have
    // it, else the Viora logo. (A header image is required — never send empty.)
    headerImageUrl,
    bodyParams,
  });
  const text = await realText(T.orderConfirmation.name, T.orderConfirmation.lang, bodyParams, render.orderConfirmation(o));
  await logOutbound(o.waPhone || o.phone, text, res, o.name, headerImageUrl);
  return res;
}

// --- COD soft-gate confirm (fires for COD orders into high-RTO states) --------
// Header-less UTILITY template cod_confirm_prepaid_v1 with ✅ Confirm / ❌ Cancel
// quick-replies (the same taps autoReply already handles). body {{1}} name,
// {{2}} order id, {{3}} product, {{4}} COD amount. Called from sendOrderConfirmation
// in place of the normal confirmation when the gate fires.
async function sendCodConfirm(o, gate) {
  const bodyParams = [o.name, o.orderId, o.product || "your order", o.amount ?? ""];
  const headerImageUrl = o.productImage || T.codConfirm.headerImageUrl;
  const res = await sendTemplate({
    to: o.waPhone || o.phone,
    templateName: T.codConfirm.name,
    languageCode: T.codConfirm.lang,
    ...(headerImageUrl ? { headerImageUrl } : {}),
    bodyParams,
  });
  const text = await realText(T.codConfirm.name, T.codConfirm.lang, bodyParams, render.orderConfirmation(o));
  await logOutbound(o.waPhone || o.phone, text, res, o.name, headerImageUrl);
  try {
    console.log(`[cod-softgate] firmer confirm sent for #${o.orderId} (${gate?.state} RTO ${gate?.rtoPct}%).`);
  } catch { /* logging only */ }
  return res;
}

// --- Workflow: order dispatched (fires when Velocity marks it in-transit) ------
// body {{1}} name, {{2}} order id, {{3}} tracking URL. IMAGE header, NO button.
async function sendDispatched(o) {
  await applyOverride(o);
  const bodyParams = [o.name, o.orderId, trackingLink(o)];
  const headerImageUrl = o.productImage || T.dispatched.headerImageUrl;
  const res = await sendTemplate({
    to: o.waPhone || o.phone,
    templateName: T.dispatched.name,
    languageCode: T.dispatched.lang,
    headerImageUrl,
    bodyParams,
  });
  const text = await realText(T.dispatched.name, T.dispatched.lang, bodyParams, render.dispatched(o));
  await logOutbound(o.waPhone || o.phone, text, res, o.name, headerImageUrl);
  return res;
}

// --- Workflow 2: out for delivery --------------------------------------------
// IMAGE header ; body {{1}} name, {{2}} order id, {{3}} product, {{4}} amount. NO button.
async function sendOutForDelivery(o) {
  await applyOverride(o);
  // {{4}} is the amount to collect on delivery. For PREPAID the customer has
  // already paid online, so there is nothing to collect — show ₹0 instead of
  // the order value (which looked like a second charge / caused confusion).
  const isPrepaid = String(o.paymentMode || "").toUpperCase() === "PREPAID";
  const amountParam = isPrepaid ? "₹0 — already paid online ✅" : o.amount;
  const bodyParams = [o.name, o.orderId, o.product, amountParam];
  const headerImageUrl = o.productImage || T.outForDelivery.headerImageUrl;
  const res = await sendTemplate({
    to: o.waPhone || o.phone,
    templateName: T.outForDelivery.name,
    languageCode: T.outForDelivery.lang,
    headerImageUrl,
    bodyParams,
  });
  const text = await realText(T.outForDelivery.name, T.outForDelivery.lang, bodyParams, render.outForDelivery(o));
  await logOutbound(o.waPhone || o.phone, text, res, o.name, headerImageUrl);
  return res;
}

// --- Workflow 3: delivered ----------------------------------------------------
// IMAGE header ; body {{1}} name, {{2}} order id.
async function sendDelivered(o) {
  await applyOverride(o);
  const bodyParams = [o.name, o.orderId];
  const headerImageUrl = o.productImage || T.delivered.headerImageUrl;
  const res = await sendTemplate({
    to: o.waPhone || o.phone,
    templateName: T.delivered.name,
    languageCode: T.delivered.lang,
    headerImageUrl,
    bodyParams,
  });
  const text = await realText(T.delivered.name, T.delivered.lang, bodyParams, render.delivered(o));
  await logOutbound(o.waPhone || o.phone, text, res, o.name, headerImageUrl);
  return res;
}

// --- Workflow 4: review request (2-3 days post-delivery) ---------------------
// IMAGE header ; body {{1}} name, {{2}} order id ; button url {{1}} product slug.
async function sendReviewRequest(o, opts = {}) {
  await applyOverride(o);
  const bodyParams = [o.name, o.orderId];
  // Default to the configured review template; a caller can override it per-send
  // (e.g. force the UTILITY review_request_util_v1 to reach customers the MARKETING
  // photo template got frequency-capped on). opts.templateName wins when given.
  const templateName = opts.templateName || T.reviewRequest.name;
  // review_request_util_v1 (UTILITY) is HEADER-LESS → no header (an image header to a
  // header-less template gives Meta's "header: Format mismatch" error). The MARKETING
  // photo template HAS an image header that must ALWAYS be the fixed "how to review"
  // instruction card. So: send the configured header image UNLESS this is a *_util_*
  // template, which is header-less by definition.
  const isUtil = /_util_?/i.test(templateName) || /util/i.test(templateName);
  const headerImageUrl = isUtil ? undefined : (T.reviewRequest.headerImageUrl || undefined);
  const res = await sendTemplate({
    to: o.waPhone || o.phone,
    templateName,
    languageCode: T.reviewRequest.lang,
    ...(headerImageUrl ? { headerImageUrl } : {}),
    bodyParams,
    // TODO: pass the real Wix product slug through the store instead of slugifying the name.
    urlButtons: [{ index: "0", param: slugify(o.product) }],
  });
  const text = await realText(templateName, T.reviewRequest.lang, bodyParams, render.reviewRequest(o));
  await logOutbound(o.waPhone || o.phone, text, res, o.name, headerImageUrl);
  return res;
}

// --- Workflow 5: abandoned cart ----------------------------------------------
// IMAGE header ; body {{1}} name, {{2}} product, {{3}} value ; button url {{1}} cart recovery token.
async function sendAbandonedCart(o) {
  await applyOverride(o);
  const bodyParams = [o.name, o.product, o.amount];
  const headerImageUrl = o.productImage || T.abandonedCart.headerImageUrl;
  const res = await sendTemplate({
    to: o.waPhone || o.phone,
    templateName: T.abandonedCart.name,
    languageCode: T.abandonedCart.lang,
    headerImageUrl,
    bodyParams,
    urlButtons: [{ index: "0", param: o.cartToken }],
  });
  const text = await realText(T.abandonedCart.name, T.abandonedCart.lang, bodyParams, render.abandonedCart(o));
  await logOutbound(o.waPhone || o.phone, text, res, o.name, headerImageUrl);
  return res;
}

// --- Order cancelled (fired when the order is cancelled in Wix or Velocity) ---
// body {{1}} name, {{2}} order id, {{3}} product, {{4}} amount, {{5}} payment mode.
// One template covers both reasons (customer request / couldn't connect on call);
// the approved body text mentions both, so no reason variable is needed.
async function sendOrderCancelled(o) {
  await applyOverride(o);
  const bodyParams = [o.name, o.orderId, o.product, o.amount, prettyPayment(o.paymentMode)];
  const headerImageUrl = o.productImage || T.orderCancelled.headerImageUrl;
  const res = await sendTemplate({
    to: o.waPhone || o.phone,
    templateName: T.orderCancelled.name,
    languageCode: T.orderCancelled.lang,
    // Same as confirmation: this order's product photo when we have it, else the logo.
    headerImageUrl,
    bodyParams,
  });
  const text = await realText(T.orderCancelled.name, T.orderCancelled.lang, bodyParams, render.orderCancelled(o));
  await logOutbound(o.waPhone || o.phone, text, res, o.name, headerImageUrl);
  return res;
}

// --- Delivery re-attempt (fires on each failed COD delivery attempt / NDR) -----
// IMAGE header ; body {{1}} name, {{2}} order id, {{3}} product, {{4}} COD amount.
// Static Track quick-reply button (no send-time param). COD-ONLY — the caller
// (reattempt.js) gates on payment mode, since the body says "keep COD ready".
async function sendReattempt(o) {
  await applyOverride(o);
  const bodyParams = [o.name, o.orderId, o.product, o.amount];
  const headerImageUrl = o.productImage || T.deliveryReattempt.headerImageUrl;
  const res = await sendTemplate({
    to: o.waPhone || o.phone,
    templateName: T.deliveryReattempt.name,
    languageCode: T.deliveryReattempt.lang,
    headerImageUrl,
    bodyParams,
  });
  const text = await realText(T.deliveryReattempt.name, T.deliveryReattempt.lang, bodyParams, render.deliveryReattempt(o));
  await logOutbound(o.waPhone || o.phone, text, res, o.name, headerImageUrl);
  return res;
}

export {
  fromRow,
  slugify,
  prettyPayment,
  buildConfirmV2Params,
  sendOrderConfirmation,
  sendCodConfirm,
  sendDispatched,
  sendOutForDelivery,
  sendDelivered,
  sendReviewRequest,
  sendAbandonedCart,
  sendOrderCancelled,
  sendReattempt,
};
