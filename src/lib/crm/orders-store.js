// Persistent ORDERS store for the unified Viora dashboard.
//
// The CRM is otherwise stateless (orders are re-read from Wix on demand), but the
// dashboard needs a durable, queryable order log that carries state Wix does NOT
// hold: which COURIER we chose, the live shipment STATUS, the FREIGHT + RTO cost
// pulled from the courier's payments, and the computed PROFIT. So — exactly like
// lib/crm/inbox-store.js — we keep a tiny Upstash/Vercel-KV (Redis REST) store.
//
// Layout (mirrors inbox-store):
//   orders:index          ZSET   member=orderId   score=createdAtMs   (newest first)
//   orders:<orderId>      STRING JSON blob of the full order record
//
// Transport: Upstash Redis REST via plain fetch — no SDK. One command per POST as
// a JSON array, e.g. ["SET", key, val]; response is { result: ... }.
//
// Env (either name works, set by the Vercel KV / Upstash integration):
//   KV_REST_API_URL   or  UPSTASH_REDIS_REST_URL
//   KV_REST_API_TOKEN or  UPSTASH_REDIS_REST_TOKEN
//
// FAIL-SAFE: every function swallows KV errors and returns a benign value — a
// dashboard/store hiccup must NEVER break the order webhook or a customer
// message. Nothing here throws.

const PREFIX = "orders:";
// The order-id index. We deliberately use a plain Redis SET (SADD/SMEMBERS) under
// a private, versioned key and sort in JS — NOT a ZSET. The earlier "orders:index"
// zset behaved incoherently in this shared KV (ZADD ok + ZSCORE ok, but ZCARD=0
// and ZREVRANGE returned foreign junk like "Count"/"589"), i.e. that key was
// occupied/managed by something outside this codebase. A private SET avoids the
// flaky range/card ops entirely.
const INDEX_KEY = "orders:ids:v1";
const key = (orderId) => `${PREFIX}${orderId}`;

function kvCfg() {
  return {
    url: (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "")
      .trim()
      .replace(/\/$/, ""),
    token: (process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "").trim(),
  };
}

/** True when a Redis KV is actually configured for this deployment. */
function isConfigured() {
  const { url, token } = kvCfg();
  return !!url && !!token;
}

/** POST one Redis command as a JSON array; returns parsed `result` (or throws). */
async function command(args) {
  const { url, token } = kvCfg();
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(args),
    cache: "no-store", // never let Next.js serve a cached KV response
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`kv command failed HTTP ${res.status}`);
    err.data = data;
    throw err;
  }
  return data?.result;
}

// The fields the store tracks. Kept flat + explicit so the dashboard table and the
// Google-Sheet export have a stable schema. `courier`/status/freight/rtoCost/etc
// start empty and get filled later (picker → webhook → payments pull).
function blankRecord() {
  return {
    orderId: "",
    orderGuid: "",
    createdAt: 0, // epoch ms the order was placed (webhook time)
    name: "",
    phone: "",
    email: "",
    product: "", // Wix product name
    productId: "",
    dCode: "", // internal D-00x code (resolved from product; editable)
    colour: "",
    qty: 1,
    // Full line-item breakdown [{name, sku, quantity, price, image, productId}] —
    // kept so the dashboard courier-assign can ship the REAL items (each product +
    // its quantity), which scales the parcel weight/dimensions correctly. Empty on
    // Excel-backfilled orders (no per-item data) — the assign route then falls back
    // to reconstructing a single line from product + qty + sellingPrice.
    items: [],
    sellingPrice: 0, // per-order total selling value
    paymentMode: "", // PREPAID | COD
    partialCodAdvance: 0, // non-refundable advance paid online on a partial-COD order (0 = normal)
    address: null, // { line1, city, state, postalCode, country }
    // --- fulfilment (filled after creation) ---
    courier: "", // "" = not yet assigned (HOLD). e.g. "velocity" | "ithink"
    courierOrderId: "",
    awb: "",
    trackingUrl: "",
    status: "new", // new | created | dispatched | out_for_delivery | delivered | rto | cancelled | on_hold | not_shipped
    statusAt: 0,
    // Raw courier sub-statuses (preserved from historical Excel / future webhooks).
    deliveryStatus: "",
    pickupStatus: "",
    transitStatus: "",
    // --- money (filled from courier payments; freight already includes hidden COD) ---
    freight: null, // combined shipping + hidden COD, from Velocity Payments
    goodsCost: null, // base + ₹30 packaging × qty
    prepaidFee: null, // Razorpay 2% (prepaid only)
    codFee: null, // legacy per-qty COD fee (Velocity folds COD into freight)
    profit: null, // selling − goodsCost − freight − prepaidFee − rtoCost
    rtoCost: null,
    paymentReceived: "", // yes/no (courier remittance received)
    inStock: "",
    source: "", // "wix-webhook" | "backfill-excel" — where the record came from
    updatedAt: 0,
  };
}

/** Read one order record, or null. Never throws. */
async function getOrder(orderId) {
  if (!isConfigured() || !orderId) return null;
  try {
    const raw = await command(["GET", key(orderId)]);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    console.warn("[orders-store] getOrder failed:", e?.message || e);
    return null;
  }
}

/**
 * Record an order at placement time (called from the Wix webhook). Idempotent
 * UPSERT: if the order already exists, base fields are refreshed but fulfilment
 * state already set (courier/awb/status/freight/rtoCost) is PRESERVED — a
 * duplicate webhook must never wipe a courier assignment. Never throws.
 * @returns {Promise<{ok:boolean, created?:boolean}>}
 */
async function recordOrder(order) {
  if (!isConfigured() || !order?.orderId) return { ok: false };
  try {
    const existing = await getOrder(order.orderId);
    const now = Date.now();
    const base = existing || blankRecord();
    const rec = {
      ...base,
      orderId: String(order.orderId),
      orderGuid: order.orderGuid || base.orderGuid || "",
      createdAt: base.createdAt || now,
      name: order.name || base.name || "",
      phone: order.phone || base.phone || "",
      email: order.email || base.email || "",
      product: order.product || base.product || "",
      productId: order.productId || base.productId || "",
      dCode: order.dCode || base.dCode || "",
      colour: order.colour || base.colour || "",
      qty: Number(order.qty ?? order.quantity ?? base.qty) || 1,
      // Keep the real line items so a later courier-assign ships every product with
      // its quantity (correct weight/box). Don't let a duplicate webhook wipe items
      // we already stored — fall back to the existing ones if this call has none.
      items:
        Array.isArray(order.items) && order.items.length
          ? order.items
          : base.items || [],
      sellingPrice: Number(order.sellingPrice ?? order.amount ?? base.sellingPrice) || 0,
      paymentMode: order.paymentMode || base.paymentMode || "",
      // Partial COD: non-refundable advance paid online (0/undefined on a normal
      // order). Preserve it if a duplicate webhook arrives without it.
      partialCodAdvance:
        order.partialCodAdvance != null
          ? Number(order.partialCodAdvance) || 0
          : base.partialCodAdvance ?? 0,
      address: order.address || base.address || null,
      updatedAt: now,
    };
    await command(["SET", key(rec.orderId), JSON.stringify(rec)]);
    await command(["SADD", INDEX_KEY, rec.orderId]);
    return { ok: true, created: !existing };
  } catch (e) {
    console.warn("[orders-store] recordOrder failed:", e?.message || e);
    return { ok: false };
  }
}

/**
 * Merge a patch into an existing order (courier assignment, status update,
 * freight/RTO from payments, etc). Creates a blank record if the order isn't
 * stored yet (so a webhook status can land even before the order was recorded).
 * Never throws. @returns {Promise<{ok:boolean}>}
 */
async function updateOrder(orderId, patch) {
  if (!isConfigured() || !orderId) return { ok: false };
  try {
    const base = (await getOrder(orderId)) || { ...blankRecord(), orderId: String(orderId), createdAt: Date.now() };
    const rec = { ...base, ...patch, orderId: String(orderId), updatedAt: Date.now() };
    // Did this patch move the order INTO a bad-terminal state (cancelled / rto)
    // for the first time? If so, the coins side needs to be unwound (below).
    const becameDead =
      (patch?.status === "cancelled" || patch?.status === "rto") &&
      base.status !== "cancelled" &&
      base.status !== "rto";
    await command(["SET", key(rec.orderId), JSON.stringify(rec)]);
    // Ensure it's in the index even if this update arrived before recordOrder.
    await command(["SADD", INDEX_KEY, rec.orderId]);
    // Viora Coins integrity: one chokepoint for EVERY cancel path (dashboard
    // cancel calls updateOrder directly; courier webhooks via applyCourierStatus).
    // Idempotent + best-effort, so it never blocks or breaks the status write.
    if (becameDead && process.env.COINS_ENABLED === "1") {
      await clawbackCoinsOnCancel(rec.orderId, rec);
    }
    return { ok: true };
  } catch (e) {
    console.warn("[orders-store] updateOrder failed:", e?.message || e);
    return { ok: false };
  }
}

/**
 * Viora Coins integrity — when an order is cancelled or RTO'd, (1) give back any
 * coins the customer SPENT on it, and (2) claw back the prepaid "+30 earn" so a
 * place-then-cancel loop can't farm coins. COD orders earn only ON DELIVERY, so a
 * cancelled COD never earned anything to reverse. All ids resolve from the Wix
 * order (buyerInfo.contactId) — the same source the earn hooks use. Idempotent
 * (refund + reverseEarn are both claim-once) and never throws.
 */
async function clawbackCoinsOnCancel(orderId, order) {
  if (process.env.COINS_ENABLED !== "1" || !order?.orderGuid) return;
  try {
    const { wixAdminClientServer } = await import("@/lib/wixAdminClientServer");
    const wo = await wixAdminClientServer().orders.getOrder(order.orderGuid);
    const contactId = wo?.buyerInfo?.contactId || "";
    if (!contactId) return;
    const [{ refund, reverseEarn }, { VIORA_COINS }] = await Promise.all([
      import("./vioraCoins"),
      import("@/lib/checkoutPricing"),
    ]);
    // (1) Return coins the customer spent on this order (no-op if none).
    await refund({ contactId, orderId });
    // (2) Reverse the prepaid earn (COD never earned pre-delivery).
    if (String(order?.paymentMode || "").toUpperCase() !== "COD") {
      await reverseEarn({ contactId, reasonKey: `prepaid:${orderId}`, amount: VIORA_COINS.prepaid });
    }
  } catch (e) {
    console.warn("[viora-coins] cancel clawback failed (non-blocking):", e?.message || e);
  }
}

// A courier webhook reports a CANONICAL status (velocity/shiprocket/ithink share
// the same vocabulary). Map it to our flat store vocabulary. UNDELIVERED / OTHER
// are intentionally absent — a failed attempt must NOT rewind the timeline, so we
// leave the last real status in place.
const CANON_TO_STORE = {
  DISPATCHED: "dispatched",
  OUT_FOR_DELIVERY: "out_for_delivery",
  DELIVERED: "delivered",
  RTO: "rto",
  CANCELLED: "cancelled",
};

// Forward progress rank, so a late/duplicate courier event (e.g. a "dispatched"
// arriving after "delivered") can never DOWNGRADE the customer-facing status.
const STATUS_RANK = { new: 0, created: 1, dispatched: 2, out_for_delivery: 3, delivered: 4 };

/**
 * Persist a courier status update from a status webhook onto the stored order, so
 * the storefront order-tracking page advances in lock-step with the WhatsApp
 * updates. (Before this, the webhooks only messaged the customer and left the
 * store — hence the tracking page — stuck at "Confirmed" while WhatsApp already
 * said "out for delivery".) Maps the canonical status to our vocabulary, refuses
 * to downgrade a non-terminal status, and opportunistically fills awb/trackingUrl/
 * courier without clobbering values already set. Never throws.
 * @param {string} orderId  the human order NUMBER (the store key)
 * @param {string} canonical DISPATCHED|OUT_FOR_DELIVERY|DELIVERED|RTO|CANCELLED|…
 * @param {{awb?:string, trackingUrl?:string, courier?:string}} [extra]
 * @returns {Promise<{ok:boolean, status?:string}>}
 */
async function applyCourierStatus(orderId, canonical, extra = {}) {
  const next = CANON_TO_STORE[String(canonical || "").toUpperCase()];
  if (!isConfigured() || !orderId || !next) return { ok: false };
  try {
    const existing = await getOrder(orderId);
    const cur = String(existing?.status || "").toLowerCase();
    const patch = { statusAt: Date.now() };
    // Fill what the webhook learned, but never overwrite a value already stored.
    if (extra.awb && !existing?.awb) patch.awb = String(extra.awb);
    if (extra.trackingUrl && !existing?.trackingUrl) patch.trackingUrl = String(extra.trackingUrl);
    if (extra.courier && !existing?.courier) patch.courier = String(extra.courier).toLowerCase();
    // rto/cancelled are terminal — always record them. Otherwise only move FORWARD,
    // and never override an already-terminal state with a lower one.
    const nextTerminal = next === "rto" || next === "cancelled";
    const curTerminal = cur === "delivered" || cur === "cancelled" || cur === "rto";
    if (nextTerminal) {
      patch.status = next;
    } else if (!curTerminal && (STATUS_RANK[next] ?? 0) >= (STATUS_RANK[cur] ?? 0)) {
      patch.status = next;
    }
    await updateOrder(orderId, patch);

    // Viora Coins: the FIRST time a COD order reaches "delivered", credit 20
    // coins to the member who placed it. On delivery (not on order), per the
    // spec. Keyed per orderId so a duplicate/late webhook never grants twice.
    // All dynamic + gated on COINS_ENABLED so webhooks are untouched when off,
    // and fully best-effort (a failure never affects the status update).
    if (
      patch.status === "delivered" &&
      cur !== "delivered" &&
      String(existing?.paymentMode || "").toUpperCase() === "COD" &&
      process.env.COINS_ENABLED === "1" &&
      existing?.orderGuid
    ) {
      try {
        const { wixAdminClientServer } = await import("@/lib/wixAdminClientServer");
        const wo = await wixAdminClientServer().orders.getOrder(existing.orderGuid);
        const contactId = wo?.buyerInfo?.contactId || "";
        if (contactId) {
          const [{ earn }, { VIORA_COINS }] = await Promise.all([
            import("./vioraCoins"),
            import("@/lib/checkoutPricing"),
          ]);
          await earn({
            contactId,
            amount: VIORA_COINS.codDelivered,
            reasonKey: `coddeliv:${orderId}`,
            note: "COD order delivered",
          });
        }
      } catch (e) {
        console.warn("[viora-coins] COD-delivered grant failed (non-blocking):", e?.message || e);
      }
    }

    return { ok: true, status: patch.status || cur };
  } catch (e) {
    console.warn("[orders-store] applyCourierStatus failed:", e?.message || e);
    return { ok: false };
  }
}

// ---------------------------------------------------------------------------
// COURIER SCAN HISTORY (per AWB) — fed by the DTDC push webhook so the public
// tracking page can show a scan the moment DTDC pushes it, even before DTDC's
// slower pull Track API publishes the same scan. Keyed by AWB, PII-free.
// ---------------------------------------------------------------------------
const SCAN_KEY = (awb) => `dtdc:scans:${String(awb || "").trim()}`;

/** Append one courier scan event for an AWB. Best-effort; never throws. */
async function appendCourierScan(awb, scan) {
  const a = String(awb || "").trim();
  if (!a || !isConfigured() || !scan) return;
  try {
    const key = SCAN_KEY(a);
    await command(["RPUSH", key, JSON.stringify({ ...scan, ts: scan.ts || Date.now() })]);
    await command(["LTRIM", key, -80, -1]); // keep the last 80 scans
    await command(["EXPIRE", key, 60 * 60 * 24 * 120]); // 120-day TTL
  } catch (e) {
    console.warn("[orders-store] appendCourierScan failed:", e?.message || e);
  }
}

// Estimated delivery date for an AWB, computed + stored at booking (zone-aware) so
// the public tracking page can show "expected delivery" even before DTDC publishes
// its own EDD. Keyed by AWB, PII-free. { eddText, eddMs, zone, service }.
const EDD_KEY = (awb) => `dtdc:edd:${String(awb || "").trim()}`;

/** Store the estimated delivery date for an AWB. Best-effort; never throws. */
async function setDtdcEdd(awb, data) {
  const a = String(awb || "").trim();
  if (!a || !isConfigured() || !data) return;
  try {
    await command(["SET", EDD_KEY(a), JSON.stringify(data)]);
    await command(["EXPIRE", EDD_KEY(a), 60 * 60 * 24 * 120]); // 120-day TTL
  } catch (e) {
    console.warn("[orders-store] setDtdcEdd failed:", e?.message || e);
  }
}

/** Read the stored EDD estimate for an AWB, or null. Best-effort. */
async function getDtdcEdd(awb) {
  const a = String(awb || "").trim();
  if (!a || !isConfigured()) return null;
  try {
    const raw = await command(["GET", EDD_KEY(a)]);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    console.warn("[orders-store] getDtdcEdd failed:", e?.message || e);
    return null;
  }
}

/** All stored scan events for an AWB (oldest-first). Best-effort; returns []. */
async function getCourierScans(awb) {
  const a = String(awb || "").trim();
  if (!a || !isConfigured()) return [];
  try {
    const raw = (await command(["LRANGE", SCAN_KEY(a), 0, -1])) || [];
    return raw
      .map((s) => { try { return JSON.parse(s); } catch { return null; } })
      .filter(Boolean);
  } catch (e) {
    console.warn("[orders-store] getCourierScans failed:", e?.message || e);
    return [];
  }
}

/**
 * List orders newest-first for the dashboard table.
 * @param {{limit?:number, offset?:number}} opts
 * @returns {Promise<{orders:Array, total:number}>}
 */
async function listOrders({ limit = 200, offset = 0 } = {}) {
  if (!isConfigured()) return { orders: [], total: 0 };
  try {
    const ids = (await command(["SMEMBERS", INDEX_KEY])) || [];
    if (!ids.length) return { orders: [], total: 0 };
    // MGET every blob, then sort newest-first IN JS (avoids the flaky zset range).
    const blobs = (await command(["MGET", ...ids.map(key)])) || [];
    const all = blobs
      .map((b) => {
        try {
          return b ? JSON.parse(b) : null;
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    all.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
    const total = all.length;
    const orders = all.slice(offset, offset + Math.max(0, limit));
    return { orders, total };
  } catch (e) {
    console.warn("[orders-store] listOrders failed:", e?.message || e);
    return { orders: [], total: 0 };
  }
}

// Last-10-digit view of a phone, so "+91 90067…", "9190067…" and "090067…" all
// compare equal. Returns "" when there aren't 10 usable digits.
function phoneTail(p) {
  const d = String(p || "").replace(/\D/g, "");
  return d.length >= 10 ? d.slice(-10) : "";
}

/**
 * Find the order a customer's WhatsApp number most likely refers to — used when
 * a Confirm / Cancel / Change-address button tap gives us only the sender's
 * phone, not an order id. Matches on either the courier/calling number (`phone`)
 * or the WhatsApp-override number (`waPhone`), compared on the last 10 digits.
 * Prefers a still-open order (not delivered/cancelled/rto) and, among those,
 * the newest one placed. Returns null when nothing matches. Never throws.
 */
async function findLatestOrderByPhone(phone) {
  const tail = phoneTail(phone);
  if (!tail) return null;
  try {
    const { orders } = await listOrders({ limit: 5000 });
    const matches = orders.filter(
      (o) => phoneTail(o.phone) === tail || phoneTail(o.waPhone) === tail
    );
    if (!matches.length) return null;
    const terminal = (s) => s === "delivered" || s === "cancelled" || s === "rto";
    const open = matches.filter((o) => !terminal(o.status));
    const pool = open.length ? open : matches;
    // listOrders already sorts newest-first by createdAt, so the first survivor
    // is the most recent.
    return pool[0] || null;
  } catch (e) {
    console.warn("[orders-store] findLatestOrderByPhone failed:", e?.message || e);
    return null;
  }
}

export { recordOrder, updateOrder, applyCourierStatus, getOrder, listOrders, findLatestOrderByPhone, isConfigured, blankRecord, appendCourierScan, getCourierScans, setDtdcEdd, getDtdcEdd };
