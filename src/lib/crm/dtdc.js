// Single place that talks to the DTDC (Shipsy) shipping API — Viora's own DTDC
// franchise account (direct, no aggregator / wallet). Deliberately mirrors
// lib/crm/ithink.js / velocity.js / shiprocket.js so all couriers are
// interchangeable behind the dashboard picker / assign-courier route:
//   - createShipment(o)   -> book the consignment AND get the AWB in one call
//                            (DTDC "softdata" upload — this is the real booking;
//                            billed on the monthly franchise invoice, NOT a wallet).
//   - createOrderOnly(o)  -> SAFE NO-OP: DTDC has no draft state (softdata books
//                            immediately), so create-only records the choice WITHOUT
//                            calling the API. The order is booked later via the
//                            explicit "Book on DTDC" button (createShipment).
//   - getLabel(awb)       -> 4x6 shipping-label PDF bytes (authenticated GET).
//   - cancelShipment(awb) -> cancel a booked consignment.
//   - trackShipment(awb)  -> live pull tracking for the storefront timeline
//                            (auth token -> getTrackDetails).
//   - parseStatusWebhook  -> map DTDC's PUSH tracking JSON to our internal enum.
//   - normalizeStatus     -> map a DTDC status code/description to our enum.
//
// AUTH: booking/label/cancel send the api-key in the `api-key` header. Pull
// tracking is a two-step DTDC flow (GET authenticate -> x-access-token, then POST
// getTrackDetails). Base hosts are overridable via env.
//
// Two safety gates mirror the other couriers so nothing hits DTDC by accident:
//   DTDC_MOCK=true     -> never call the network; return a fake AWB so the whole
//                         pipeline (book -> WhatsApp -> tracking) runs dry.
//   DTDC_ENABLED=false -> even if not mocking, treat as a dry run.
//
// Docs: Order Upload/Booking (softdata), Shipping Label, Cancellation, Tracking
// Pull & Push (Tracking 2.0 status codes) — DTDC API pack, 3 Dec 2026.

import { withRetry } from "./reliability";
import { PACKAGE_BOX, parcelWeightKg, parcelHeightCm } from "./packageBox";
import { estimateCharges } from "./dtdc-rates";
import { fetchWithTimeout } from "../fetchWithTimeout";

function cfg() {
  const base = (process.env.DTDC_BASE_URL || "https://pxapi.dtdc.in").replace(/\/$/, "");
  return {
    // Booking / label / cancel host (Shipsy). Production default; override with the
    // staging host (https://demodashboardapi.shipsy.in) while testing.
    baseUrl: base,
    apiKey: (process.env.DTDC_API_KEY || "").trim(),
    // LIVE customer code GL22863 (IQ Systems / Viora, franchise KF1855) as default;
    // override with DTDC_CUSTOMER_CODE (e.g. GL018 for the Shipsy demo env).
    customerCode: (process.env.DTDC_CUSTOMER_CODE || "GL22863").trim(),

    // service_type_id strings for our contract, CONFIRMED for live account GL22863
    // by DTDC integration support (Himanshu Bhatt, 4 Dec 2026):
    //   Ground (surface, 7D+9, cheapest) -> "B2C SMART EXPRESS"
    //   Air    (priority, 7X+9, faster)  -> "B2C PRIORITY"
    // (The old "GROUND EXPRESS"/"PRIORITY" were the Shipsy demo-env strings.)
    serviceGround: (process.env.DTDC_SERVICE_GROUND || "B2C SMART EXPRESS").trim(),
    serviceAir: (process.env.DTDC_SERVICE_AIR || "B2C PRIORITY").trim(),
    // Which one to use when the caller doesn't specify: ground (surface) by default
    // because it's the cheapest and fine for Viora's light jewellery parcels.
    defaultService: (process.env.DTDC_DEFAULT_SERVICE || "ground").trim().toLowerCase(),

    // commodity_id — DTDC accepts either an ID from their list or a plain name.
    commodityId: (process.env.DTDC_COMMODITY_ID || "Jewellery").trim(),

    // Pull-tracking host (separate from the booking host): GET authenticate ->
    // x-access-token, then POST getTrackDetails. Production default.
    trackApiBase: (process.env.DTDC_TRACK_API_BASE || "https://blktracksvc.dtdc.com").replace(/\/$/, ""),
    trackUser: (process.env.DTDC_TRACK_USER || "").trim(),
    trackPass: (process.env.DTDC_TRACK_PASS || "").trim(),
    // A pre-issued x-access-token can be used instead of user/pass (the test pack
    // ships one). When set we skip the authenticate call.
    trackToken: (process.env.DTDC_TRACK_TOKEN || "").trim(),

    // Customer-facing tracking page for the WhatsApp/timeline link.
    trackBase: (process.env.DTDC_TRACK_URL_BASE || "https://www.aftership.com/track/dtdc").replace(/\/$/, ""),

    labelCode: (process.env.DTDC_LABEL_CODE || "SHIP_LABEL_4X6").trim(),

    // PICKUP / origin — DTDC requires full origin_details on every booking (unlike
    // Velocity, which keeps the warehouse in its panel). Defaults are Viora's REAL
    // pickup (38C B.T. Road, Kolkata 700056 — the same physical address as the
    // Velocity "Viora Jewels" pickup, but DTDC uses customer_code GL22863 + this
    // address, NOT Velocity's warehouse id). All env-overridable.
    // NOTE: Velocity warehouse id WHH5L9 is NOT used here — DTDC has no warehouse id.
    origin: {
      name: (process.env.DTDC_ORIGIN_NAME || "Viora Jewels").trim(),
      phone: (process.env.DTDC_ORIGIN_PHONE || "8100460566").trim(),
      altPhone: (process.env.DTDC_ORIGIN_ALT_PHONE || "").trim(),
      address1: (process.env.DTDC_ORIGIN_ADDRESS1 || "38C B.T. Road (Kalpana Apartment), 1st Floor, Flat - 1A").trim(),
      address2: (process.env.DTDC_ORIGIN_ADDRESS2 || "near Balaji Tiles & Marbles").trim(),
      pincode: (process.env.DTDC_ORIGIN_PINCODE || "700056").trim(),
      city: (process.env.DTDC_ORIGIN_CITY || "Kolkata").trim(),
      state: (process.env.DTDC_ORIGIN_STATE || "West Bengal").trim(),
      email: (process.env.DTDC_ORIGIN_EMAIL || "mail@viorajewel.in").trim(),
    },
    // RETURN address — defaults to the pickup/origin when not set separately.
    ret: {
      name: (process.env.DTDC_RETURN_NAME || process.env.DTDC_ORIGIN_NAME || "Viora Jewels").trim(),
      phone: (process.env.DTDC_RETURN_PHONE || process.env.DTDC_ORIGIN_PHONE || "8100460566").trim(),
      altPhone: (process.env.DTDC_RETURN_ALT_PHONE || process.env.DTDC_ORIGIN_ALT_PHONE || "").trim(),
      address1: (process.env.DTDC_RETURN_ADDRESS1 || process.env.DTDC_ORIGIN_ADDRESS1 || "38C B.T. Road (Kalpana Apartment), 1st Floor, Flat - 1A").trim(),
      address2: (process.env.DTDC_RETURN_ADDRESS2 || process.env.DTDC_ORIGIN_ADDRESS2 || "near Balaji Tiles & Marbles").trim(),
      pincode: (process.env.DTDC_RETURN_PINCODE || process.env.DTDC_ORIGIN_PINCODE || "700056").trim(),
      city: (process.env.DTDC_RETURN_CITY || process.env.DTDC_ORIGIN_CITY || "Kolkata").trim(),
      state: (process.env.DTDC_RETURN_STATE || process.env.DTDC_ORIGIN_STATE || "West Bengal").trim(),
      email: (process.env.DTDC_RETURN_EMAIL || process.env.DTDC_ORIGIN_EMAIL || "mail@viorajewel.in").trim(),
    },

    dims: { ...PACKAGE_BOX },
    enabled: String(process.env.DTDC_ENABLED).trim().toLowerCase() === "true",
    mock: String(process.env.DTDC_MOCK).trim().toLowerCase() === "true",
  };
}

// ===========================================================================
// HELPERS
// ===========================================================================

/** DTDC wants a bare 10-digit Indian mobile — strip +91 / 91 / 0 prefixes. */
function tenDigitPhone(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  if (digits.length > 10) return digits.slice(-10);
  return digits;
}

/** Total shippable units on an order (drops the COD fee line). Mirrors the others. */
function unitsOf(o) {
  const isFeeItem = (it) => {
    const nm = String(it?.name || "").toLowerCase();
    return nm.includes("cod charge") || nm.includes("delivery + cod") || nm.includes("delivery and cod");
  };
  const productItems = Array.isArray(o?.items) ? o.items.filter((it) => !isFeeItem(it)) : [];
  return (productItems.length ? productItems.reduce((s, it) => s + (Number(it.quantity) || 1), 0) : 1) || 1;
}

/** Charge breakdown (freight/COD/GST/remittance) for an order, from the rate card. */
function chargesFor(o) {
  return estimateCharges({
    amount: o.amount,
    paymentMode: o.paymentMode,
    serviceType: o.serviceType,
    units: unitsOf(o),
    address: o.address,
  });
}

/**
 * Resolve the caller's requested service to a DTDC service_type_id string.
 * Accepts "air"/"priority"/"7x" -> air, "ground"/"surface"/"7d" -> ground, or a
 * literal DTDC service string (passed through). Falls back to the account default.
 */
function resolveService(serviceType) {
  const c = cfg();
  const s = String(serviceType || "").trim().toLowerCase();
  if (!s) return c.defaultService === "air" ? c.serviceAir : c.serviceGround;
  if (/(air|priorit|7x|express.*air|^px$)/.test(s)) return c.serviceAir;
  if (/(ground|surface|7d|ground.*express)/.test(s)) return c.serviceGround;
  // An explicit DTDC string (e.g. "B2C PRIORITY") — honour it verbatim.
  return String(serviceType).trim();
}

/** Human label for the chosen service, for the dashboard store (courierService). */
function serviceLabel(serviceType) {
  const c = cfg();
  const resolved = resolveService(serviceType);
  if (resolved === c.serviceAir) return "DTDC Air";
  if (resolved === c.serviceGround) return "DTDC Ground";
  return `DTDC ${resolved}`;
}

// ===========================================================================
// PAYLOAD BUILDER  (consignment "softdata")
// ===========================================================================

/**
 * Map OUR normalized order -> DTDC softdata `consignments[0]`.
 * @param {{orderId,orderGuid,name,phone,email,amount,paymentMode,product,dCode,address,items,serviceType,partialCodAdvance?}} o
 */
function buildBookingPayload(o) {
  const c = cfg();
  const address = o.address || {};
  const isCOD = o.paymentMode !== "PREPAID";
  const amount = Number(o.amount) || 0;

  // Drop the COD "Delivery + COD Charges" service line so it isn't counted as a
  // shippable unit (mirrors the other couriers).
  const isFeeItem = (it) => {
    const nm = String(it?.name || "").toLowerCase();
    return nm.includes("cod charge") || nm.includes("delivery + cod") || nm.includes("delivery and cod");
  };
  const productItems = Array.isArray(o.items) ? o.items.filter((it) => !isFeeItem(it)) : [];
  const totalUnits = unitsOf(o);

  // Order reference = "VJ-#<Wix number>" so the DTDC dashboard id matches the
  // Wix/site/email order and the push webhook (strRefNo) correlates back via
  // wix.findOrderByNumber. Falls back to the GUID.
  // A re-book appends a numeric suffix ("VJ-#11301-2") so DTDC doesn't reject it for
  // reusing a cancelled consignment's reference. wix.findOrderByNumber strips a
  // trailing "-<n>" back to the bare order number, so the push webhook still correlates.
  const orderRef = o.orderId
    ? `VJ-#${o.orderId}${o.refSuffix ? `-${String(o.refSuffix).replace(/\D/g, "")}` : ""}`
    : o.orderGuid;

  // Partial COD: the customer already paid a non-refundable advance online, so the
  // courier collects only the REMAINDER (= `amount` / cod_amount below). DTDC's 4x6
  // label is rendered by DTDC from this softdata, and the item description is the one
  // free-text field that prints on it — so append a plain reminder of the split for
  // the delivery agent and the operator. The COD amount itself is UNCHANGED (still the
  // remainder); this is only a human-readable note. "Rs." (not the ₹ glyph) renders
  // reliably in DTDC's label font.
  const advancePaid = Number(o.partialCodAdvance) || 0;
  const baseDescription =
    (productItems[0]?.name || o.product || "Imitation jewellery").toString();
  const description = (
    isCOD && advancePaid > 0
      ? `${baseDescription} (Rs.${advancePaid} ADVANCE PAID - COLLECT Rs.${amount})`
      : baseDescription
  ).slice(0, 250);

  const consignment = {
    customer_code: c.customerCode,
    service_type_id: resolveService(o.serviceType),
    load_type: "NON-DOCUMENT",
    consignment_type: "Forward",
    description,
    dimension_unit: "cm",
    length: String(c.dims.length),
    width: String(c.dims.breadth),
    height: String(parcelHeightCm(totalUnits)),
    weight_unit: "kg",
    weight: String(parcelWeightKg(totalUnits)),
    declared_value: String(amount || 0),
    num_pieces: "1",
    origin_details: {
      name: c.origin.name,
      phone: tenDigitPhone(c.origin.phone),
      alternate_phone: tenDigitPhone(c.origin.altPhone),
      address_line_1: c.origin.address1,
      address_line_2: c.origin.address2,
      pincode: c.origin.pincode,
      city: c.origin.city,
      state: c.origin.state,
      email: c.origin.email,
    },
    destination_details: {
      name: (o.name || "Customer").trim(),
      phone: tenDigitPhone(o.phone),
      // Customer's alternate contact (from the order, when the operator captured a
      // second number) — DTDC's delivery agent can try it if the primary doesn't pick up.
      alternate_phone: tenDigitPhone(o.altPhone || ""),
      address_line_1: [address.line1, address.line2].filter(Boolean).join(", ") || address.line1 || "",
      address_line_2: address.line3 || "",
      pincode: address.postalCode || "",
      city: address.city || "",
      state: address.state || "",
      email: o.email || "",
    },
    // return_details uses DTDC's city_name/state_name keys (different from origin).
    return_details: {
      name: c.ret.name,
      phone: tenDigitPhone(c.ret.phone),
      alternate_phone: tenDigitPhone(c.ret.altPhone),
      address_line_1: c.ret.address1,
      address_line_2: c.ret.address2,
      pincode: c.ret.pincode,
      city_name: c.ret.city,
      state_name: c.ret.state,
      email: c.ret.email,
    },
    customer_reference_number: orderRef,
    // COD: collect the full order amount in cash; prepaid collects nothing.
    cod_collection_mode: isCOD ? "CASH" : "",
    cod_amount: isCOD ? String(amount) : "",
    commodity_id: c.commodityId,
    // Risk cover up to ₹1000 is free on the contract; our parcels are < ₹1000 so
    // no risk surcharge. (Boolean-as-string, matching DTDC's samples.)
    is_risk_surcharge_applicable: "false",
    invoice_number: "",
    invoice_date: "",
    reference_number: "", // blank -> DTDC generates the AWB
  };

  return { consignments: [consignment] };
}

// ===========================================================================
// HTTP
// ===========================================================================

/** POST JSON to a DTDC (Shipsy) booking-host endpoint. Returns { res, data }. */
async function postJson(path, body) {
  const c = cfg();
  const res = await fetch(`${c.baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "api-key": c.apiKey },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

// ===========================================================================
// CREATE SHIPMENT  (softdata -> consignment + AWB)
// ===========================================================================

/**
 * Pull the per-consignment result out of DTDC's softdata response. Shape:
 *   { status:"OK", data:[ { success:true, reference_number:"<AWB>", ... } ] }
 * Returns { ok, awb, refnum, remark, raw }.
 */
function readBookResult(data) {
  const first = Array.isArray(data?.data) ? data.data[0] : null;
  const ok = Boolean(first?.success && first?.reference_number);
  return {
    ok,
    awb: first?.reference_number ? String(first.reference_number) : null,
    refnum: first?.customer_reference_number || null,
    // DTDC puts the failure reason on the item when success:false.
    remark: first?.reason || first?.message || first?.error || data?.message || data?.error || null,
    raw: data,
  };
}

// DTDC's softdata rejects an undeliverable destination with a terse code (most
// often "WRONG_INPUT"). Our payload is already phone/address-validated BEFORE this
// call (assign-courier's pre-ship guard), so at this point such a code almost
// always means the pincode simply isn't on this franchise's delivery network.
// Translate those into a clear operator message so the dashboard shows
// "Not serviceable on DTDC" instead of a raw API code. A genuinely different
// validation reason (e.g. an invalid-phone code) is passed through unchanged.
function friendlyBookError(remark, pincode) {
  const r = String(remark || "").trim();
  const pin = String(pincode || "").replace(/\D/g, "");
  const nonServ = /wrong[\s_-]*input|non[\s_-]*servic|not[\s_-]*servic|unservic|no[\s_-]*servic|serviceab|destination.*not|pin(code)?.*not.*serv|\bNSZ\b|out of.*network/i;
  if (!r || nonServ.test(r)) {
    return `Not serviceable on DTDC${pin ? ` for ${pin}` : ""} — ship via Velocity`;
  }
  return r;
}

/**
 * Book the consignment AND generate its AWB (DTDC softdata). Never throws.
 * Returns { ok, dryRun, awb, courierName, trackingUrl, courierOrderId, raw }.
 */
async function createShipment(o) {
  const c = cfg();
  const body = buildBookingPayload(o);

  // Charge breakdown from the agreed rate card — recorded on the order (dtdcFinance)
  // so delivery/COD/GST (and later RTO) are captured for the sales-report Excel.
  const finance = chargesFor(o);

  if (c.mock || !c.enabled) {
    const awb = `MOCK-DTDC-${o.orderId}`;
    console.log(`[dtdc] MOCK createShipment (DTDC_MOCK/ENABLED gate) -> awb=${awb}, service=${body.consignments[0].service_type_id}, est freight ₹${finance.freightTotal} (${finance.zoneLabel})`);
    console.log("[dtdc] would POST /api/customer/integration/consignment/softdata:", JSON.stringify(body, null, 2));
    return { ok: true, dryRun: true, awb, courierName: serviceLabel(o.serviceType), trackingUrl: `${c.trackBase}/${awb}`, finance, raw: { mock: true } };
  }

  if (!c.apiKey || !c.customerCode) {
    console.error("[dtdc] DTDC_API_KEY / DTDC_CUSTOMER_CODE not set.");
    return { ok: false, dryRun: false, error: "dtdc not configured (need DTDC_API_KEY + DTDC_CUSTOMER_CODE)" };
  }

  try {
    return await withRetry(
      async () => {
        const { res, data } = await postJson("/api/customer/integration/consignment/softdata", body);
        if (!res.ok) {
          const err = new Error(`dtdc softdata failed HTTP ${res.status}`);
          err.status = res.status;
          err.data = data;
          throw err; // withRetry: 5xx/429 retried, 4xx not
        }
        const result = readBookResult(data);
        if (!result.ok) {
          console.error("[dtdc] softdata returned no AWB:", JSON.stringify(data).slice(0, 500));
          return {
            ok: false,
            dryRun: false,
            error: friendlyBookError(result.remark, o?.address?.postalCode),
            raw: data,
          };
        }
        // Prefer DTDC's own chargeable weight when the response carries it.
        const first = Array.isArray(data?.data) ? data.data[0] : null;
        const cw = Number(first?.chargeable_weight);
        const financeOut = Number.isFinite(cw) && cw > 0 ? { ...finance, chargeableWeightKg: cw } : finance;
        return {
          ok: true,
          dryRun: false,
          awb: result.awb,
          courierName: serviceLabel(o.serviceType),
          courierOrderId: result.refnum || (o.orderId ? `VJ-#${o.orderId}` : ""),
          trackingUrl: `${c.trackBase}/${result.awb}`,
          finance: financeOut,
          raw: data,
        };
      },
      { label: "dtdc.createShipment", retries: 3 }
    );
  } catch (err) {
    console.error("[dtdc] createShipment failed:", err?.message || err);
    return { ok: false, dryRun: false, error: err?.message || String(err), data: err?.data };
  }
}

/**
 * CREATE-ONLY — safe, NON-BOOKING action behind the dashboard picker. DTDC's
 * softdata has no draft state (it books immediately), so — exactly like iThink —
 * create-only here does NOT touch the DTDC API: it just records the chosen courier.
 * The order is booked later with the explicit "Book on DTDC" button
 * (createShipment). Returns a benign success with deferred:true and NO awb.
 */
async function createOrderOnly(o) {
  console.log(
    `[dtdc] createOrderOnly is a NO-OP by design (no draft state) — order ${o?.orderId} recorded, NOT booked. Use createShipment to book.`
  );
  return { ok: true, dryRun: false, deferred: true, awb: null };
}

// ===========================================================================
// SHIPPING LABEL  (authenticated GET -> PDF bytes)
// ===========================================================================

/**
 * Fetch the 4x6 shipping-label PDF for an AWB. Returns { ok, buffer, contentType }
 * (buffer is an ArrayBuffer) so a route can stream it back to the browser (the GET
 * needs the api-key header, so the browser can't hit DTDC directly). Never throws.
 */
async function getLabel(awb) {
  const c = cfg();
  if (c.mock || !c.enabled) return { ok: false, dryRun: true, error: "dtdc label unavailable in mock/dry-run" };
  if (!awb) return { ok: false, error: "no awb" };
  if (!c.apiKey) return { ok: false, error: "dtdc not configured" };
  const url =
    `${c.baseUrl}/api/customer/integration/consignment/shippinglabel/stream` +
    `?reference_number=${encodeURIComponent(awb)}&label_code=${encodeURIComponent(c.labelCode)}&label_format=pdf`;
  try {
    const res = await fetch(url, { method: "GET", headers: { "api-key": c.apiKey } });
    if (!res.ok) return { ok: false, error: `dtdc label HTTP ${res.status}` };
    const buffer = await res.arrayBuffer();
    return { ok: true, buffer, contentType: res.headers.get("content-type") || "application/pdf" };
  } catch (err) {
    console.error("[dtdc] getLabel failed:", err?.message || err);
    return { ok: false, error: err?.message || String(err) };
  }
}

// ===========================================================================
// CANCEL
// ===========================================================================

/** Cancel a booked consignment by AWB. Never throws. Returns { ok, raw }. */
async function cancelShipment(awb) {
  const c = cfg();
  if (c.mock || !c.enabled) {
    console.log(`[dtdc] MOCK cancelShipment -> ${awb}`);
    return { ok: true, dryRun: true };
  }
  if (!awb) return { ok: false, error: "no awb" };
  if (!c.apiKey || !c.customerCode) return { ok: false, error: "dtdc not configured" };
  try {
    const { res, data } = await postJson("/api/customer/integration/consignment/cancel", {
      AWBNo: [String(awb)],
      customerCode: c.customerCode,
    });
    if (!res.ok) return { ok: false, error: `dtdc cancel HTTP ${res.status}`, raw: data };
    // DTDC returns a per-AWB result; treat an explicit failure flag as not-ok.
    const first = Array.isArray(data?.data) ? data.data[0] : data;
    const failed = first && (first.success === false || /fail|error/i.test(String(first.status || first.message || "")));
    return { ok: !failed, raw: data, error: failed ? first?.message || first?.reason || "cancel rejected" : undefined };
  } catch (err) {
    console.error("[dtdc] cancelShipment failed:", err?.message || err);
    return { ok: false, error: err?.message || String(err) };
  }
}

// ===========================================================================
// PULL TRACKING  (authenticate -> getTrackDetails)
// ===========================================================================

let _trackToken = null;
let _trackTokenAt = 0;
const TRACK_TOKEN_TTL_MS = 30 * 60 * 1000; // re-auth every ~30 min

async function getTrackToken() {
  const c = cfg();
  if (c.trackToken) return c.trackToken; // pre-issued token wins
  if (_trackToken && Date.now() - _trackTokenAt < TRACK_TOKEN_TTL_MS) return _trackToken;
  if (!c.trackUser || !c.trackPass) return null;
  const url =
    `${c.trackApiBase}/dtdc-api/api/dtdc/authenticate` +
    `?username=${encodeURIComponent(c.trackUser)}&password=${encodeURIComponent(c.trackPass)}`;
  try {
    const res = await fetch(url, { method: "GET" });
    const text = await res.text();
    if (!res.ok) {
      console.warn(`[dtdc] track authenticate HTTP ${res.status}: ${text.slice(0, 120)}`);
      return null;
    }
    // Response is the raw token string (sometimes wrapped in JSON).
    let token = text.trim();
    try {
      const j = JSON.parse(text);
      token = j?.token || j?.access_token || j?.data || token;
    } catch {
      /* plain token string */
    }
    token = String(token).trim();
    if (token) {
      _trackToken = token;
      _trackTokenAt = Date.now();
    }
    return _trackToken;
  } catch (e) {
    console.warn("[dtdc] getTrackToken failed:", e?.message || e);
    return null;
  }
}

/**
 * Live pull tracking for the storefront timeline. Never throws.
 * Returns { ok, status, activities, trackUrl, edd }.
 */
async function trackShipment(awb) {
  const c = cfg();
  if (c.mock || !c.enabled) {
    return { ok: true, dryRun: true, status: "In Transit", activities: [], trackUrl: `${c.trackBase}/${awb}` };
  }
  if (!awb) return { ok: false, error: "no awb" };
  const token = await getTrackToken();
  if (!token) return { ok: false, error: "dtdc tracking not configured (need DTDC_TRACK_USER/PASS or DTDC_TRACK_TOKEN)" };

  try {
    return await withRetry(
      async () => {
        const res = await fetchWithTimeout(`${c.trackApiBase}/dtdc-api/rest/JSONCnTrk/getTrackDetails`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-access-token": token },
          body: JSON.stringify({ trkType: "cnno", strcnno: String(awb), addtnlDtl: "Y" }),
          // Never let Next/Vercel cache a tracking response — every page load must
          // pull the live scan list, or the customer sees a frozen timeline.
          cache: "no-store",
          // Idempotent READ: cap it so a hung DTDC API can't freeze the tracking
          // page (withRetry handles the TimeoutError like any other failure).
          timeoutMs: 8000,
        });
        if (!res.ok) {
          const e = new Error(`dtdc track HTTP ${res.status}`);
          e.status = res.status;
          throw e;
        }
        const data = await res.json().catch(() => ({}));
        const header = data?.trackHeader || data?.header || {};
        const details = data?.trackDetails || data?.details || [];
        // Latest scan is typically the last element; be defensive either way.
        const latest = Array.isArray(details) && details.length ? details[details.length - 1] : null;
        const rawStatus =
          header?.strStatus || latest?.strAction || latest?.strActionDesc || header?.strStatusCode || null;
        const activities = (Array.isArray(details) ? details : []).map((d) => ({
          activity: d.strAction || d.strActionDesc || "",
          location: d.strOrigin || d.strDestination || "",
          date: [d.strActionDate, d.strActionTime].filter(Boolean).join(" "),
        }));
        return {
          ok: true,
          dryRun: false,
          status: rawStatus,
          activities: activities.reverse(), // newest first (matches iThink/velocity)
          trackUrl: `${c.trackBase}/${awb}`,
          // DTDC's OWN expected-delivery date. It exposes TWO header fields: the
          // original (strExpectedDeliveryDate) and a REVISED one it updates as the
          // parcel moves (strRevExpectedDeliveryDate) — prefer the revised so the
          // customer sees DTDC's latest promise. Both are blank until DTDC assigns an
          // EDD (not before pickup), so this is null early on, by design.
          edd: header?.strRevExpectedDeliveryDate || header?.strExpectedDeliveryDate || null,
          raw: data,
        };
      },
      { label: "dtdc.trackShipment", retries: 2 }
    );
  } catch (err) {
    console.error("[dtdc] trackShipment failed:", err?.message || err);
    return { ok: false, error: err?.message || String(err) };
  }
}

// ===========================================================================
// STATUS MAPPING + PUSH WEBHOOK
// ===========================================================================

/**
 * Map a DTDC status CODE (strAction, e.g. "DLV", "NONDLV", "RTOINIT") or a plain
 * description to our internal enum. Code-first (what the push webhook sends).
 * @returns {"DISPATCHED"|"OUT_FOR_DELIVERY"|"DELIVERED"|"UNDELIVERED"|"RTO"|"CANCELLED"|"OTHER"}
 */
function normalizeStatus(raw) {
  const s = String(raw || "").toUpperCase().replace(/[\s-]+/g, "_");
  if (!s) return "OTHER";

  // RTO family first (RTOINIT, RTOAPRD, RTOBKD, RTO*, RTODLV, FC_RTODELIVERED, …).
  // From the customer's side any return-to-origin is "cancelled/returned" — RTO.
  if (s.startsWith("RTO") || s.includes("RTODLV") || s.includes("FC_RTO") || s.includes("_RTO")) return "RTO";

  // Delivered (DLV, FC_DELIVERED). Guard: not an RTO (handled above).
  if (s === "DLV" || s.startsWith("FC_DELIVERED") || (s.includes("DELIVERED") && !s.includes("UNDELIVERED") && !s.includes("NON")))
    return "DELIVERED";

  // Undelivered / NDR (NONDLV, "Not Delivered", "Undelivered").
  if (s === "NONDLV" || s.includes("UNDELIVER") || s.includes("NOT_DELIVERED") || s === "NON_DLV")
    return "UNDELIVERED";

  // Out for delivery.
  if (s === "OUTDLV" || s.includes("OUT_FOR_DELIVERY")) return "OUT_FOR_DELIVERY";

  // Cancelled / stopped (CAN, PCAN, STOPDLV, PCUP cancelled, …).
  if (s === "CAN" || s === "PCAN" || s === "STOPDLV" || s === "PCNO" || s.includes("CANCELLED") || s.includes("CANCELED"))
    return "CANCELLED";

  // Everything in the forward in-transit / pickup / booked / processing / reached
  // family -> DISPATCHED (shows "Shipped" on the timeline + fires the WF1 message).
  if (
    s === "SPL" || s === "PCUP" || s === "BKD" || s === "INSCAN" || s === "HSRT" ||
    s === "PREPERD" || s === "FDMA" || s === "FDMR" || s === "OUTSCAN" ||
    s.startsWith("IPMF") || s.startsWith("OPMF") || s.startsWith("IBMD") || s.startsWith("OBMD") ||
    s.startsWith("IBMN") || s.startsWith("OBMN") || s.startsWith("IMBM") || s.startsWith("OMBM") ||
    s.startsWith("CDIN") || s.startsWith("CDOUT") || s.startsWith("RADCDIN") ||
    s.includes("IN_TRANSIT") || s.includes("INTRANSIT") || s.includes("TRANSIT") ||
    s.includes("PICKED") || s.includes("BOOKED") || s.includes("REACHED") ||
    s.includes("PROCESSING") || s.includes("SCHEDULED_FOR_DELIVERY") || s.includes("DISPATCH")
  ) {
    return "DISPATCHED";
  }

  return "OTHER";
}

/**
 * Pull { references[], awb, status, rawStatus, ... } out of a DTDC PUSH tracking
 * webhook body. DTDC format:
 *   { shipment:{ strShipmentNo:"<AWB>", strRefNo:"<our VJ-#...>", strRtoNumber,
 *                strExpectedDeliveryDate, ... },
 *     shipmentStatus:[ { strAction:"DLV", strActionDesc, strRemarks:"PRF|...",
 *                        strActionDate, strActionTime, strOrigin, ... } ] }
 * Incremental — usually one status; we take the latest. Correlates by our ref
 * (strRefNo, echoed from customer_reference_number) then by AWB (strShipmentNo).
 */
function parseStatusWebhook(body) {
  const b = body || {};
  const ship = b.shipment || b.Shipment || {};
  const statuses = Array.isArray(b.shipmentStatus) ? b.shipmentStatus : b.shipmentStatus ? [b.shipmentStatus] : [];

  // Latest event: the one with the greatest date+time, else the last element.
  const toKey = (e) => `${e?.strActionDate || ""}${e?.strActionTime || ""}`;
  const latest =
    statuses.length > 1
      ? [...statuses].sort((a, z) => toKey(a).localeCompare(toKey(z))).pop()
      : statuses[0] || {};

  const clean = (v) => {
    const s = v == null ? "" : String(v).trim();
    return !s || s.toLowerCase() === "null" ? "" : s;
  };

  const awb = clean(ship.strShipmentNo) || clean(ship.strShipMentNo) || null;
  const references = [clean(ship.strRefNo)].filter(Boolean); // our "VJ-#<number>"
  const rawStatus = clean(latest.strAction) || clean(latest.strActionDesc) || null;
  // NDR reason is "CODE|DESCRIPTION" (e.g. "PRF|RECEIVER REFUSED DELIVERY(CIR)").
  const remarks = clean(latest.strRemarks);

  return {
    references,
    reference: references[0] || null,
    awb,
    rtoNumber: clean(ship.strRtoNumber) || null,
    trackingUrl: null, // DTDC push carries no URL; the handler builds one from the AWB
    remarks: remarks || null,
    edd: clean(ship.strRevExpectedDeliveryDate) || clean(ship.strExpectedDeliveryDate) || null,
    // DTDC push gives no attempt counter; pass null (reattempt dedupes per order).
    attempt: null,
    rawStatus,
    status: normalizeStatus(rawStatus),
    // Scan metadata for the public timeline (so a pushed scan shows even when
    // DTDC's slower pull-API hasn't published it yet).
    activityDesc: clean(latest.strActionDesc) || rawStatus || "",
    location: clean(latest.strOrigin) || clean(latest.strDestination) || clean(latest.strActionLocation) || "",
    scanDate: [clean(latest.strActionDate), clean(latest.strActionTime)].filter(Boolean).join(" "),
  };
}

/**
 * Verify a DTDC push webhook is genuine.
 *
 * DTDC's Shipsy push (Tracking 2.0) is registered as a bare callback URL and sends
 * NO custom auth header/token — so a strict "token must equal secret" check silently
 * drops EVERY live scan event (that bug stopped all dispatched/OFD/NDR/delivered/RTO
 * WhatsApps on 17 Dec 2026). So:
 *   - no secret configured            -> accept (scaffold / probe-safe)
 *   - a token IS supplied             -> it must match the secret (reject imposters)
 *   - no token supplied               -> ACCEPT (genuine DTDC push). Safe because the
 *     handler only acts on events that resolve to a REAL Wix order/AWB and every
 *     customer message is idempotent (one per milestone).
 * To re-tighten later, register the callback WITH the token and flip the no-token
 * branch back to `return false`:  https://<site>/api/dtdc-webhook?token=<secret>
 */
function verifyWebhook(secretHeader) {
  const secret = process.env.DTDC_WEBHOOK_SECRET;
  if (!secret) return true;              // no secret configured -> accept all
  if (!secretHeader) return true;        // DTDC push carries no token -> accept genuine push
  return secretHeader === secret;        // a token was sent -> it must match
}

export {
  createOrderOnly,
  createShipment,
  buildBookingPayload,
  resolveService,
  serviceLabel,
  getLabel,
  cancelShipment,
  getTrackToken,
  trackShipment,
  normalizeStatus,
  parseStatusWebhook,
  verifyWebhook,
};
