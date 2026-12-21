// DTDC FINANCIALS — compute every shipment charge from Viora's AGREED rate card.
//
// DTDC's booking (softdata) response does NOT return the freight amount, and there
// is no COD-remittance API in the pack. But our rates are a FIXED zonal contract,
// so we compute the expected charges here at booking time and store them on the
// order (dtdcFinance) — ready to pull into the master sales-report Excel later.
//
// Agreed rate card (IQ Systems <- DTDC, 3 Dec 2026):
//   • Two services: GROUND EXPRESS (surface, 7D) and PRIORITY (air, 7X).
//   • Rates are per 500 g slab; +18% GST on the rates.
//   • COD charge = 1.5% of the collectable amount OR ₹30, whichever is HIGHER.
//   • RTO charge = SAME as the forward charge.
//   • Risk coverage up to ₹1000 is free (Viora parcels are < ₹1000 -> no surcharge).
//   • Chargeable = higher of gross vs volumetric (Surface L*B*H/4750, Air /5000).
//
// Zones (per the card): City = Kolkata 700001-700108; Region = West Bengal;
//   Zone = Bihar/Jharkhand/Odisha; Metro = Bengaluru/Chennai/Delhi/Mumbai/Hyderabad
//   city area; Spl Destn = North-East/J&K/Ladakh/Andaman/Leh; ROI = rest of India.
//
// NOTE: zone is derived from the destination pincode/state/city — an ESTIMATE that
// matches the card's definitions. The actual DTDC invoice is the source of truth;
// these figures let us record + reconcile without waiting for it.

import { PACKAGE_BOX, parcelWeightKg } from "./packageBox";

const GST_RATE = 0.18;
const COD_PCT = 0.015; // 1.5%
const COD_MIN = 30; // ₹30 floor
const RISK_FREE_UPTO = 1000; // declared value <= ₹1000 -> no risk surcharge

// Rate tables — [base 500 g, each additional 500 g, per kg beyond 5 kg] by zone.
const ZONES = ["city", "region", "zone", "metro", "roi", "spl"];
const RATES = {
  ground: {
    base: { city: 35, region: 36, zone: 38, metro: 50, roi: 56, spl: 63 },
    addl: { city: 26, region: 30, zone: 31, metro: 35, roi: 40, spl: 48 },
    perKg: { city: 32, region: 35, zone: 38, metro: 43, roi: 50, spl: 60 },
  },
  air: {
    base: { city: 48, region: 53, zone: 58, metro: 78, roi: 80, spl: 95 },
    addl: { city: 33, region: 40, zone: 43, metro: 63, roi: 68, spl: 80 },
    perKg: { city: 45, region: 48, zone: 63, metro: 110, roi: 115, spl: 130 },
  },
};

const ZONE_LABELS = {
  city: "City (Kolkata)",
  region: "Region (West Bengal)",
  zone: "Zone (Bihar/Jharkhand/Odisha)",
  metro: "Metro",
  roi: "Rest of India",
  spl: "Special (NE/J&K/Andaman/Leh)",
};

const NE_STATES = new Set([
  "assam", "arunachal pradesh", "arunachal", "manipur", "meghalaya", "mizoram",
  "nagaland", "tripura", "sikkim",
]);
const METRO_CITIES = new Set([
  "mumbai", "navi mumbai", "delhi", "new delhi", "bangalore", "bengaluru",
  "chennai", "hyderabad", "secunderabad",
]);

const norm = (s) => String(s || "").trim().toLowerCase();
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Classify a destination into a DTDC rate zone.
 * @param {{pincode?:string, state?:string, city?:string}} dest
 * @returns {{zone:string, zoneLabel:string}}
 */
export function zoneFor(dest = {}) {
  const pin = String(dest.pincode || "").replace(/\D/g, "").slice(0, 6);
  const state = norm(dest.state);
  const city = norm(dest.city);

  // City = Kolkata municipal range 700001-700108.
  const pinN = Number(pin);
  if (pin.length === 6 && pinN >= 700001 && pinN <= 700108) return { zone: "city", zoneLabel: ZONE_LABELS.city };

  // Special destinations (check before Metro/Region/ROI).
  if (
    NE_STATES.has(state) ||
    /jammu|kashmir|j&k|j & k/.test(state) ||
    /ladakh|leh/.test(state) ||
    /andaman|nicobar/.test(state)
  ) {
    return { zone: "spl", zoneLabel: ZONE_LABELS.spl };
  }

  // Metro city area.
  if (METRO_CITIES.has(city) || state === "delhi" || /new delhi/.test(state)) {
    return { zone: "metro", zoneLabel: ZONE_LABELS.metro };
  }

  // Zone states.
  if (/bihar|jharkhand|odisha|orissa/.test(state)) return { zone: "zone", zoneLabel: ZONE_LABELS.zone };

  // Region = rest of West Bengal (outside Kolkata city range).
  if (/west bengal|w\.b\.|wb\b/.test(state)) return { zone: "region", zoneLabel: ZONE_LABELS.region };

  // Everything else = Rest of India.
  return { zone: "roi", zoneLabel: ZONE_LABELS.roi };
}

/** Normalize a service hint to "ground" | "air". */
function svcKey(service) {
  const s = norm(service);
  if (/air|priorit|7x|^px$/.test(s)) return "air";
  return "ground"; // default/surface/anything else
}

// Rough door-to-door transit windows (calendar days) by zone, surface vs air, from
// the Kolkata origin hub. ESTIMATES for the customer tracking page's "expected
// delivery" only — DTDC's own published EDD, when it has one, always wins. Picked a
// touch conservative so we under-promise, over-deliver.
const TRANSIT_DAYS = {
  ground: { city: [1, 2], region: [2, 3], zone: [3, 4], metro: [3, 5], roi: [4, 6], spl: [5, 8] },
  air:    { city: [1, 2], region: [1, 2], zone: [2, 3], metro: [2, 3], roi: [3, 4], spl: [4, 6] },
};

/**
 * Estimated transit window (calendar days) for a destination + service.
 * @param {{pincode?:string, state?:string, city?:string}} dest
 * @returns {{zone:string, minDays:number, maxDays:number}}
 */
export function estimateTransitDays(dest = {}, service) {
  const svc = svcKey(service);
  const { zone } = zoneFor(dest);
  const win = (TRANSIT_DAYS[svc] && TRANSIT_DAYS[svc][zone]) || TRANSIT_DAYS.ground.roi;
  return { zone, minDays: win[0], maxDays: win[1] };
}

/**
 * Estimated delivery date = `fromMs` + the upper bound of the transit window (so the
 * customer sees a safe "by <date>"). `fromMs` is the booking/pickup time.
 * @returns {{ms:number, zone:string, minDays:number, maxDays:number}}
 */
export function estimateDeliveryDate(fromMs, dest = {}, service) {
  const { zone, minDays, maxDays } = estimateTransitDays(dest, service);
  const base = Number(fromMs) || Date.now();
  const ms = base + maxDays * 24 * 60 * 60 * 1000;
  return { ms, zone, minDays, maxDays };
}

/**
 * Volumetric weight (kg) for the standard box at a given unit height, per the
 * card's divisors. Tiny for Viora's parcels, so gross weight almost always wins.
 */
function volumetricKg(service, heightCm) {
  const div = svcKey(service) === "air" ? 5000 : 4750;
  const l = PACKAGE_BOX.length, b = PACKAGE_BOX.breadth, h = Number(heightCm) || PACKAGE_BOX.height;
  return round2((l * b * h) / div);
}

/** Forward freight (pre-GST, pre-COD) for a chargeable weight in a zone + service. */
export function forwardFreight(weightKg, zone, service) {
  const svc = svcKey(service);
  const z = ZONES.includes(zone) ? zone : "roi";
  const t = RATES[svc];
  const w = Math.max(0.001, Number(weightKg) || 0.5);
  if (w <= 0.5) return t.base[z];
  if (w <= 5) {
    const extraBlocks = Math.ceil((w - 0.5) / 0.5);
    return t.base[z] + extraBlocks * t.addl[z];
  }
  // > 5 kg: base covers first 500 g, 9 half-kg blocks up to 5 kg, then per-kg.
  const over = Math.ceil(w - 5);
  return t.base[z] + 9 * t.addl[z] + over * t.perKg[z];
}

/**
 * Full charge breakdown for an order — the object we persist as `dtdcFinance` and
 * later read into the Excel. All ₹, GST included where noted.
 * @param {{amount, paymentMode, serviceType, units?, address?}} o
 */
export function estimateCharges(o = {}) {
  const service = svcKey(o.serviceType);
  const units = Math.max(1, Number(o.units) || 1);
  const grossKg = parcelWeightKg(units);
  const heightCm = PACKAGE_BOX.height * units;
  const volKg = volumetricKg(service, heightCm);
  const chargeableWeightKg = round2(Math.max(grossKg, volKg));

  const { zone, zoneLabel } = zoneFor(o.address || {});
  const amount = Number(o.amount) || 0;
  const isCOD = String(o.paymentMode || "").toUpperCase() !== "PREPAID";

  const freightBase = round2(forwardFreight(chargeableWeightKg, zone, service));
  const codCharge = isCOD ? round2(Math.max(amount * COD_PCT, COD_MIN)) : 0;
  const riskSurcharge = amount > RISK_FREE_UPTO ? 0 : 0; // documented: free <= ₹1000
  const taxable = freightBase + codCharge + riskSurcharge;
  const gst = round2(taxable * GST_RATE);
  const freightTotal = round2(taxable + gst); // forward delivery cost incl COD fee + GST

  return {
    currency: "INR",
    service, // "ground" | "air"
    serviceLabel: service === "air" ? "DTDC Air (Priority)" : "DTDC Ground (Surface)",
    zone,
    zoneLabel,
    paymentMode: isCOD ? "COD" : "PREPAID",
    chargeableWeightKg,
    grossWeightKg: grossKg,
    volumetricWeightKg: volKg,
    // forward
    freightBase,
    codCharge,
    riskSurcharge,
    gstRate: GST_RATE,
    gst,
    freightTotal, // <-- the forward delivery charge we book (incl GST + COD fee)
    // COD remittance we are OWED when delivered (DTDC remits this back to us)
    codRemittance: isCOD ? amount : 0,
    // RTO (filled in only if/when the shipment returns): same as forward charge.
    rtoCharge: 0, // pre-GST, set on RTO = freightBase
    rtoGst: 0,
    rtoTotal: 0, // freightBase * 1.18, set on RTO
    estimatedFrom: "DTDC agreed rate card 2026-12-03",
    estimatedAt: Date.now(),
  };
}

/**
 * Given an existing dtdcFinance (from booking), return the RTO charge block to
 * merge when the shipment is returned. RTO charge = forward charge (per contract).
 */
export function rtoChargeFor(finance = {}) {
  const base = Number(finance.freightBase) || 0;
  const rtoGst = round2(base * GST_RATE);
  return {
    rtoCharge: base,
    rtoGst,
    rtoTotal: round2(base + rtoGst),
    rtoAt: Date.now(),
  };
}

/**
 * Net REMITTANCE for one order, given its stored dtdcFinance + current status.
 *
 * DTDC is a direct franchise: there is no wallet. Every charge (forward freight +
 * COD fee + GST, and the RTO charge on a return) is DEDUCTED from the COD cash DTDC
 * collects on our behalf and remits back. So the money we actually receive per order
 * is: COD collected (only once DELIVERED) − all DTDC charges.
 *
 *   • COD delivered  -> + (amount − forwardCharge)              = receivable
 *   • COD returned   -> − (forwardCharge + rtoCharge)           = payable (netted from other remittances)
 *   • Prepaid        -> − forwardCharge (billed, no COD to net) = payable
 *   • In transit     -> net not realised yet                    = pending
 *   • Cancelled pre-dispatch -> no charge                       = none
 *
 * Charges apply only once the parcel actually moves (status dispatched or later),
 * so a booking cancelled before pickup costs ₹0 — matching DTDC's billing.
 *
 * @param {object} finance  the stored dtdcFinance (freightTotal, codRemittance, rtoTotal, paymentMode)
 * @param {string} status   our order status (delivered|rto|dispatched|out_for_delivery|cancelled|…)
 */
export function netRemittanceFor(finance = {}, status = "") {
  const s = String(status || "").toLowerCase();
  const isCOD = String(finance.paymentMode || "").toUpperCase() === "COD";
  const collectable = Number(finance.codRemittance) || 0; // COD amount to collect
  const forward = Number(finance.freightTotal) || 0;      // forward freight + COD fee + GST
  const rtoTotal = Number(finance.rtoTotal) || 0;         // RTO charge + GST (set on return)

  const delivered = s === "delivered";
  const returned = s === "rto";
  const shipped = ["dispatched", "out_for_delivery", "delivered", "rto"].includes(s);
  const preDispatch = !shipped; // new/created/on_hold/not_shipped/cancelled/""

  const forwardCharge = shipped ? forward : 0;
  const rtoCharge = returned ? rtoTotal : 0;
  const totalCharges = round2(forwardCharge + rtoCharge);
  const codCollected = delivered && isCOD ? collectable : 0;
  const net = round2(codCollected - totalCharges);

  let state = "pending";
  if (preDispatch) state = s === "cancelled" ? "cancelled" : "none";
  else if (delivered) state = net >= 0 ? "receivable" : "payable";
  else if (returned) state = "payable";

  return { paymentMode: isCOD ? "COD" : "PREPAID", codCollected, forwardCharge, rtoCharge, totalCharges, net, state };
}

export const DTDC_RATE_META = { GST_RATE, COD_PCT, COD_MIN, RISK_FREE_UPTO, RATES, ZONE_LABELS };
