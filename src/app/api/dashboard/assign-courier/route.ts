// Assign a courier to an order from the dashboard picker.
//
//   POST /api/dashboard/assign-courier?key=<INBOX_SECRET>
//     body: { orderId, courier, ship?: boolean }
//   -> { ok, order }
//
// courier === "velocity": actually creates the order in Velocity — create-only by
//   default (lands in Velocity "New Orders", no AWB/wallet), or a full shipment
//   (AWB + label) when ship:true. The store is updated with courier + ids + status.
// courier === anything else (e.g. "ithink"): the API link is still PENDING, so we
//   only RECORD the chosen courier + status "created" so the operator can ship it
//   in that courier's own dashboard for now.

import { NextRequest, NextResponse } from "next/server";
import { authOk, authConfigured, keyFromRequest } from "@/lib/crm/inbox-store";
import * as ordersStore from "@/lib/crm/orders-store";
import * as velocity from "@/lib/crm/velocity";
import * as shiprocket from "@/lib/crm/shiprocket";
import * as ithink from "@/lib/crm/ithink";
import * as dtdc from "@/lib/crm/dtdc";
import { processOrder } from "@/lib/crm/addressPipeline";
import { chooseRail } from "@/lib/crm/courierRouting";
import { estimateDeliveryDate } from "@/lib/crm/dtdc-rates";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const EDD_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** Format an epoch (ms) as "26 Dec 2026" for the stored EDD estimate. */
function fmtEddDate(ms: number): string {
  const d = new Date(Number(ms) || Date.now());
  return `${d.getDate()} ${EDD_MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

export async function POST(req: NextRequest) {
  if (!authConfigured()) return NextResponse.json({ ok: false, error: "INBOX_SECRET not set" }, { status: 503 });
  if (!authOk(keyFromRequest(req))) return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });

  let body: any = {};
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, error: "bad JSON" }, { status: 400 }); }
  const orderId = String(body?.orderId || "").trim();
  let courier = String(body?.courier || "").trim().toLowerCase();
  if (!orderId || !courier) return NextResponse.json({ ok: false, error: "orderId and courier required" }, { status: 400 });

  let order = await ordersStore.getOrder(orderId);
  if (!order) return NextResponse.json({ ok: false, error: "order not found in store" }, { status: 404 });

  // AUTO rail: owner's cascade — DTDC franchise (where it serves the pincode),
  // else Velocity, else iThink. Resolves to a concrete rail before anything is
  // created. Safe: with no DTDC coverage loaded this always picks Velocity, i.e.
  // exactly the previous behaviour.
  let routingReason = "";
  if (courier === "auto") {
    const r = chooseRail({ pincode: order.address?.postalCode });
    courier = r.rail;
    routingReason = r.reason;
  }

  // Couriers with a real API link: velocity, shiprocket, ithink and DTDC (our own
  // franchise, booked direct via the softdata API — no aggregator / wallet).
  const KNOWN = new Set(["velocity", "shiprocket", "ithink", "dtdc"]);

  // Operator override for the pre-ship address guard below (the UI's "Ship anyway").
  const force = body?.force === true;

  // GUARANTEE the AI-enhanced address goes to the courier. Address formatting normally
  // happens async (Wix ingest + hourly cron), so an order shipped before that ran — or
  // whose AI call failed — could still carry the raw address. Right before creating on
  // the courier we run the AI pipeline synchronously (formatAddress is cached per
  // order+fingerprint, so it's cheap when it already ran) and KEEP its verdict. It
  // rewrites the address only when the AI is confident (route=ship + improved).
  //
  // RETRY: if the AI call itself failed to yield a verdict (threw, or verdict UNKNOWN —
  // pin unresolved + model silent), try ONCE more before giving up, so a cold/transient
  // model hiccup doesn't push a raw address to the courier.
  let addressReview: any = null;
  if (KNOWN.has(courier)) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const r = await processOrder(order, { apply: true });
        addressReview = r?.review || null;
        const refreshed = await ordersStore.getOrder(orderId);
        if (refreshed) order = refreshed;
      } catch (e) {
        console.warn(`[assign-courier] address enhance attempt ${attempt} failed for ${orderId}:`, (e as any)?.message || e);
        addressReview = null;
      }
      const aiFailed = !addressReview || addressReview.verdict === "UNKNOWN";
      if (!aiFailed) break;
      if (attempt === 1) await new Promise((res) => setTimeout(res, 500)); // brief backoff, then one retry
    }
  }

  // HARD-STOP before an AWB is generated on a confirmed-bad address. A courier that
  // books instantly — DTDC franchise (direct), iThink, or a full Velocity ship — CANNOT
  // edit the consignment once it's booked. So if the AI found a real problem the courier
  // would choke on (wrong / invalid / missing pincode, or a street too thin to deliver),
  // we REFUSE the ship and tell the operator to fix the address first. They can still
  // override deliberately — the UI's "Ship anyway" resends with force:true. Only on
  // ship===true (an actual AWB); create-only (lands in New Orders, still editable) is
  // never blocked.
  if (body?.ship === true && !force) {
    // Address problems the AI flagged. These 4 block EVERY courier. DTDC is both
    // non-editable AND non-refundable once the AWB exists, so for DTDC we ALSO block
    // a soft "ai-confirm" (the AI isn't fully sure) — a doubtful address must be
    // human-verified before we spend a charge we can't claw back.
    const HARD = new Set(["pin-mismatch", "invalid-pin", "no-pin", "address-incomplete"]);
    if (courier === "dtdc") HARD.add("ai-confirm");
    const blockers: string[] = addressReview ? (addressReview.problems || []).filter((p: string) => HARD.has(p)) : [];

    // Phone: a courier can't deliver (and DTDC won't even accept) a junk / short
    // number, and nothing is editable after booking. Block when NEITHER the primary
    // nor the alternate is a valid 10-digit Indian mobile.
    if (!isValidMobile(order.phone) && !isValidMobile((order as any).altPhone)) blockers.push("bad-phone");

    if (blockers.length) {
      const nice: Record<string, string> = {
        "pin-mismatch": "the pincode doesn't match the address area",
        "invalid-pin": "the pincode is invalid",
        "no-pin": "the pincode is missing",
        "address-incomplete": "the street / house part looks incomplete",
        "ai-confirm": "the AI isn't fully sure about this address — confirm with the customer first",
        "bad-phone": "the phone number isn't a valid 10-digit mobile",
      };
      const reasons = blockers.map((b) => nice[b] || b).join("; ");
      const pinMsg = addressReview?.suggestedPincode ? ` Suggested pincode: ${addressReview.suggestedPincode}.` : "";
      return NextResponse.json(
        {
          ok: false,
          code: "ADDRESS_NEEDS_FIX",
          warning:
            `#${orderId} needs a fix before shipping — ${reasons}.${pinMsg}\n\n` +
            `${courier.toUpperCase()} can't edit the parcel once it's booked${courier === "dtdc" ? " and the charge isn't refundable" : ""}, so please fix it first. ` +
            `Only "Ship anyway" if you're sure it's deliverable as-is.`,
          problems: blockers,
          pinIssue: addressReview?.pinIssue || "",
          suggestedPincode: addressReview?.suggestedPincode || "",
          verdict: addressReview?.verdict || "",
          reason: addressReview?.reason || "",
          courier,
        },
        { status: 409 }
      );
    }
  }

  // Unknown couriers (e.g. a future one before its API is wired): just record
  // the choice so the operator can ship it in that courier's own dashboard.
  if (!KNOWN.has(courier)) {
    await ordersStore.updateOrder(orderId, { courier, routingReason, status: "created", statusAt: Date.now() });
    const updated = await ordersStore.getOrder(orderId);
    const note =
      courier === "dtdc"
        ? `Routed to your DTDC franchise${routingReason ? ` — ${routingReason}` : ""}. Book it in the DTDC portal (direct, no aggregator / wallet charge). Wire the DTDC booking API to auto-create here.`
        : `${courier} API link pending — order marked, ship it in ${courier} for now.`;
    return NextResponse.json({ ok: true, order: updated, rail: courier, routingReason, note });
  }

  // The line items to ship. Prefer the REAL breakdown persisted from the Wix
  // webhook (each product + its quantity) so the courier scales parcel weight and
  // dimensions correctly and shows every product with its price. Excel-backfilled
  // orders have no per-item data, so fall back to a single line reconstructed from
  // product + qty + total (still carries the right quantity for weight scaling).
  // Without this the assign path used to send items:undefined → every courier
  // treated it as 1 unit: weight/dims never scaled and multi-product orders
  // collapsed to a single line. This bug hit Velocity/Shiprocket too, not just iThink.
  const items = (
    Array.isArray(order.items) && order.items.length
      ? order.items
      : [
          {
            name: order.product || order.dCode || "Jewellery",
            sku: order.dCode || undefined,
            quantity: Number(order.qty) || 1,
            price: Number(order.sellingPrice) || 0,
          },
        ]
  ).map((it: any) => ({
    ...it,
    // Ship the REAL SKU. Prefer the item's own SKU (from Wix); when a line has
    // none, fall back to the order's D-code so the courier never gets a made-up
    // "SKU-1" (which showed up as "1"). Blank only if we truly have no code.
    sku: it?.sku || order.dCode || "",
  }));

  // iThink ONLY: which carrier the operator picked in the rate-compare table.
  // Passed straight through to iThink's add.json so the AWB is created on the
  // chosen courier (e.g. Shadowfax) instead of the fixed default (Delhivery).
  // These come from the compare option: `logistics` = its logistic_name,
  // `serviceType` = its logistic_service_type. Ignored by Velocity/Shiprocket.
  const chosenLogistics = String(body?.logistics || "").trim();
  const chosenServiceType = String(body?.serviceType || "").trim();

  // DTDC rejects a re-book that reuses a consignment's customer_reference_number
  // ("CONSIGNMENT_ALREADY_COMPLETE"). So each DTDC booking carries a per-order
  // sequence: the first is clean ("VJ-#<id>"); every re-book appends "-<n>" (which
  // wix.findOrderByNumber strips back to the order number, so the webhook still
  // correlates). An explicit body.refSuffix overrides it. Harmless for other couriers.
  const dtdcSeq = (Number((order as any).dtdcBookSeq) || 0) + 1;
  const refSuffix =
    body?.refSuffix != null && String(body.refSuffix).trim() !== ""
      ? String(body.refSuffix).replace(/\D/g, "")
      : dtdcSeq > 1 ? String(dtdcSeq) : "";

  // Build the shipment input from the stored order (same shape for all couriers).
  const input = {
    orderId: order.orderId,
    orderGuid: order.orderGuid,
    name: order.name,
    phone: order.phone,
    altPhone: order.altPhone,
    email: order.email,
    amount: order.sellingPrice,
    paymentMode: order.paymentMode,
    product: order.product || order.dCode,
    dCode: order.dCode,
    address: order.address,
    items,
    // Partial COD: the non-refundable advance paid online. `amount` (sellingPrice) is
    // already the REMAINDER the courier collects; this carries the split through so the
    // DTDC label can print "Rs.X ADVANCE PAID - COLLECT Rs.Y". From the stored order,
    // overridable via the request body (e.g. to stamp it on an order placed before the
    // field was persisted). Harmless for other couriers (they ignore it).
    partialCodAdvance:
      Number(body?.partialCodAdvance ?? (order as any).partialCodAdvance) || 0,
    ...(chosenLogistics ? { logistics: chosenLogistics } : {}),
    ...(chosenServiceType ? { serviceType: chosenServiceType } : {}),
    ...(refSuffix ? { refSuffix } : {}),
  };

  const carrier =
    courier === "shiprocket" ? shiprocket
    : courier === "ithink" ? ithink
    : courier === "dtdc" ? dtdc
    : velocity;
  // Velocity's create-only returns `velocityOrderId`; Shiprocket/iThink/DTDC `courierOrderId`.
  const orderIdOf = (r: any) => r?.courierOrderId ?? r?.velocityOrderId ?? "";

  if (body?.ship === true) {
    const res: any = await carrier.createShipment(input);
    if (!res.ok) return NextResponse.json({ ok: false, error: res.error || `${courier} ship failed`, raw: res.raw }, { status: 502 });
    await ordersStore.updateOrder(orderId, {
      courier,
      // The actual carrier the AWB was booked on (e.g. "shadowfax") — for iThink
      // this is the operator's chosen courier; blank for others.
      courierService: res.courierName || chosenLogistics || "",
      courierOrderId: orderIdOf(res),
      awb: res.awb || "",
      trackingUrl: res.trackingUrl || "",
      status: "dispatched",
      statusAt: Date.now(),
      // Freight: DTDC has no freight in its API response, so use the rate-card
      // estimate (res.finance.freightTotal); other couriers expose it in the raw.
      freight: res.finance?.freightTotal ?? pickFreight(res.raw) ?? order.freight ?? null,
      // DTDC financial breakdown (delivery/COD/GST + remittance owed, RTO filled
      // later) — recorded so it can be pulled into the master sales-report Excel.
      ...(res.finance ? { dtdcFinance: res.finance } : {}),
      // Remember how many times this order was booked on DTDC so the next re-book
      // takes a fresh reference suffix (never collides with a cancelled consignment).
      ...(courier === "dtdc" ? { dtdcBookSeq: Math.max(dtdcSeq, Number(refSuffix) || 0) } : {}),
    });

    // DTDC: compute + store a zone-aware estimated delivery date, keyed by AWB, so the
    // public tracking page can show "expected delivery" from the moment it's booked —
    // long before DTDC's pull API publishes its own EDD. Best-effort; a failure here
    // must never fail the ship (the AWB already exists).
    if (courier === "dtdc" && res.awb) {
      try {
        const est = estimateDeliveryDate(Date.now(), order.address || {}, chosenServiceType || "ground");
        await ordersStore.setDtdcEdd(res.awb, {
          eddText: fmtEddDate(est.ms),
          eddMs: est.ms,
          zone: est.zone,
          service: chosenServiceType || "ground",
        });
      } catch (e) {
        console.warn(`[assign-courier] DTDC EDD estimate failed for ${orderId}:`, (e as any)?.message || e);
      }
    }
  } else {
    const res: any = await carrier.createOrderOnly(input);
    if (!res.ok) return NextResponse.json({ ok: false, error: res.error || `${courier} create failed`, raw: res.raw }, { status: 502 });
    await ordersStore.updateOrder(orderId, {
      courier,
      courierOrderId: orderIdOf(res),
      // iThink's create-only already generates an AWB (no "New Orders" state), so
      // capture it here; Velocity/Shiprocket create-only leave these blank.
      awb: res.awb || "",
      trackingUrl: res.trackingUrl || "",
      status: res.awb ? "dispatched" : "created",
      statusAt: Date.now(),
    });
  }

  const updated = await ordersStore.getOrder(orderId);
  return NextResponse.json({ ok: true, order: updated, rail: courier, routingReason });
}

// A valid Indian mobile: 10 digits starting 6-9, after stripping +91 / leading 0 /
// spaces / punctuation. Used to block a ship on an undeliverable number (can't be
// fixed once an AWB is booked).
function isValidMobile(raw: any): boolean {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.length > 10) d = d.slice(-10);
  return /^[6-9]\d{9}$/.test(d);
}

// Best-effort: dig a freight/shipping charge out of a Velocity API response.
function pickFreight(raw: any): number | null {
  const p = raw?.payload || raw || {};
  const cand = p.freight_charge ?? p.freight ?? p.shipping_charge ?? p.total_freight ?? p.charges;
  const n = Number(cand);
  return Number.isFinite(n) && n > 0 ? n : null;
}
