// COD ELIGIBILITY POLICY — decides, per order, whether Cash-on-Delivery is
// offered or the customer is pushed to prepaid-only. Built on two signals:
//
//   1. AREA RTO risk      (rtoRisk.areaRisk — baked from order history, granular
//                          pincode -> city -> state, so a good customer in a bad
//                          CITY isn't punished when their PINCODE is fine).
//   2. THIS customer's own history (runtime Wix/orders-store lookup by phone).
//
// Owner's rules (2026-12-01, extended 2026-12-13):
//   - A proven-good returning customer (delivered before, never failed) KEEPS COD
//     even in a high-RTO area.  ("don't punish good customers")
//   - A customer who refused / RTO'd / cancelled before loses COD EVERYWHERE.
//   - A fixed set of worst-performing "RED" states (owner-named: J&K, Haryana,
//     Punjab, Delhi, Rajasthan, UP) is COD-blocked for everyone else, regardless
//     of future data drift — full COD off, prepaid + partial-COD remain.
//   - Everyone else: COD only if their granular AREA RTO is below the threshold
//     (now 0.70, so other equally-bad states block dynamically on each refresh).
//   - A GOOD pincode/city inside a RED state still earns COD once it has enough
//     local sample (the granular area lookup beats the state label).
//
// Everything is best-effort and fail-OPEN on infra errors (a KV hiccup never
// blocks a sale) — but the whole gate is dark unless COD_GATE_ENABLED=1.

import { areaRisk } from "./rtoRisk";
import * as ordersStore from "./orders-store";

// COD gate is ACTIVE by default. Kill switch: set COD_GATE_OFF=1 to disable
// instantly (area/customer COD gating stops; everyone can use COD again).
export const codGateEnabled = () => String(process.env.COD_GATE_OFF || "").trim() !== "1";
// Hard block (owner 12-13): any area at or above this RTO rate loses full COD
// (prepaid + partial-COD remain). Default 0.70 captures the worst tier of states
// — all six owner-named RED states (J&K 78 / Haryana 79 / Punjab 76 / Delhi 73 /
// Rajasthan 73 / UP 71) plus equally-bad ones (Assam, MP, Manipur, A&N, Daman,
// Chandigarh). A proven-good customer keeps COD even here; a prior refuser loses
// it anywhere. Retune with COD_RTO_BLOCK_THRESHOLD.
const threshold = () => {
  const t = Number(process.env.COD_RTO_BLOCK_THRESHOLD);
  return Number.isFinite(t) && t > 0 && t <= 1 ? t : 0.70;
};

const last10 = (p) => String(p || "").replace(/\D/g, "").slice(-10);

// Secondary area threshold for the "risky area + weak address" compound rule
// (below the hard COD_RTO_BLOCK_THRESHOLD). Env COD_RTO_SOFT_THRESHOLD, default 0.62
// so mid-tier states (Bihar/Maharashtra/WB/Kerala/Telangana/Karnataka/Odisha ~61-65%)
// lose full COD only when the address also lacks a house/flat number.
const softThreshold = () => {
  const t = Number(process.env.COD_RTO_SOFT_THRESHOLD);
  return Number.isFinite(t) && t > 0 && t <= 1 ? t : 0.62;
};

// Fixed RED states — always COD-blocked (prepaid + partial only) no matter what
// the refreshed data says, because the owner has ruled these unprofitable for COD.
// Normalized to the same form areaRisk() emits ("&", no "IN-" prefix, upper-case).
// Override the whole set with COD_RED_STATES="HARYANA,PUNJAB,..." (names or IN-XX).
const STATE_ALIAS = {
  CHATTISGARH: "CHHATTISGARH", ORISSA: "ODISHA", PONDICHERRY: "PUDUCHERRY",
  UTTARANCHAL: "UTTARAKHAND", "JAMMU AND KASHMIR": "JAMMU & KASHMIR",
};
const normStateName = (s) => {
  const x = String(s || "").trim().toUpperCase().replace(/^IN-/, "").replace(/\bAND\b/g, "&").replace(/\s+/g, " ");
  return STATE_ALIAS[x] || x;
};
const DEFAULT_RED_STATES = [
  "JAMMU & KASHMIR", "HARYANA", "PUNJAB", "DELHI", "RAJASTHAN", "UTTAR PRADESH",
];
const redStates = () => {
  const raw = String(process.env.COD_RED_STATES || "").trim();
  const list = raw ? raw.split(",") : DEFAULT_RED_STATES;
  return new Set(list.map(normStateName).filter(Boolean));
};
/** Is this delivery state on the fixed COD-blocked RED list? */
export const isRedState = (state) => redStates().has(normStateName(state));

// ---- FREE junk-input signals (no API, near-zero false positives) ------------
/** Obvious fake / bot phone: all-same digit, <=2 distinct digits, or a straight run (9876543210). */
export function isSuspiciousPhone(phone) {
  const d = last10(phone);
  if (d.length !== 10) return false; // invalid numbers are caught by field validation
  if (new Set(d).size <= 2) return true;
  let asc = true, desc = true;
  for (let i = 1; i < d.length; i++) {
    if (+d[i] !== +d[i - 1] + 1) asc = false;
    if (+d[i] !== +d[i - 1] - 1) desc = false;
  }
  return asc || desc;
}

const DISPOSABLE_EMAIL_DOMAINS = new Set([
  "mailinator.com", "tempmail.com", "temp-mail.org", "10minutemail.com", "guerrillamail.com",
  "yopmail.com", "trashmail.com", "sharklasers.com", "getnada.com", "throwawaymail.com",
  "fakeinbox.com", "maildrop.cc", "dispostable.com", "mailnesia.com", "mohmal.com",
  "tempmailo.com", "emailondeck.com", "mintemail.com", "spamgourmet.com", "temp-mail.io",
]);
/** Throwaway / temp-mail domain — a strong fraud signal on a COD order. */
export function isDisposableEmail(email) {
  const dom = String(email || "").toLowerCase().trim().split("@")[1] || "";
  return DISPOSABLE_EMAIL_DOMAINS.has(dom);
}

/** Does the address carry an identifiable house / flat / plot number? (never invents one) */
export function addressHasHouseNumber(line1, landmark) {
  const t = `${line1 || ""} ${landmark || ""}`;
  return (
    /(?:^|[\s,])(?:h\.?\s*no|house\s*no|flat\s*no|plot\s*no|door\s*no|#)\.?\s*[-:]?\s*\w+/i.test(t) ||
    /(?:^|[\s,])\d{1,5}[a-z]?(?:[/-]\d{1,5}[a-z]?)?(?:,|\s|$)/i.test(t)
  );
}

// Which stored statuses count as a completed-bad vs good outcome.
const isBadStatus = (s) => /^(rto|cancel)/i.test(String(s || ""));
const isGoodStatus = (s) => /^deliver/i.test(String(s || ""));

/**
 * This phone's past-order outcomes from the dashboard order store. Best-effort:
 * returns a zeroed record if the store is unreachable (fail-open).
 * @returns {Promise<{known:boolean, orders:number, delivered:number, failed:number, pending:number, priorFail:boolean, provenGood:boolean}>}
 */
export async function getPhoneRtoHistory(phone) {
  const tail = last10(phone);
  const empty = { known: false, orders: 0, delivered: 0, failed: 0, pending: 0, priorFail: false, provenGood: false };
  if (tail.length !== 10 || !ordersStore.isConfigured?.()) return empty;
  try {
    const { orders } = await ordersStore.listOrders({ limit: 5000 });
    const mine = (orders || []).filter((o) => last10(o.phone) === tail || last10(o.waPhone) === tail);
    let delivered = 0, failed = 0, pending = 0;
    for (const o of mine) {
      if (isGoodStatus(o.status)) delivered++;
      else if (isBadStatus(o.status)) failed++;
      else pending++;
    }
    return {
      known: mine.length > 0,
      orders: mine.length,
      delivered, failed, pending,
      priorFail: failed >= 1,
      provenGood: delivered >= 1 && failed === 0,
    };
  } catch (e) {
    console.warn("[cod-policy] phone history lookup failed:", e?.message || e);
    return empty;
  }
}

/**
 * Decide COD eligibility. Pure given its inputs (fetch phoneHistory via
 * getPhoneRtoHistory first, or pass null to skip the per-customer layer).
 * @param {{pincode?:string, city?:string, state?:string}} address
 * @param {object|null} phoneHistory  result of getPhoneRtoHistory (optional)
 * @returns {{codAllowed:boolean, forcePrepaid:boolean, reason:string, message:string,
 *            area:object, threshold:number, phone:object|null}}
 */
export function decideCod(address = {}, phoneHistory = null, extra = {}) {
  const area = areaRisk(address);
  const T = threshold();
  const base = { area: { pct: area.pct, level: area.level, sample: area.sample, state: area.state, city: area.city, pincode: area.pincode }, threshold: T, phone: phoneHistory || null };

  // Gate off -> COD always allowed (dark mode).
  if (!codGateEnabled()) {
    return { codAllowed: true, forcePrepaid: false, reason: "gate-off", message: "", ...base };
  }

  // 1. Serial refuser / prior non-receipt -> prepaid only, everywhere.
  if (phoneHistory && phoneHistory.priorFail) {
    return { codAllowed: false, forcePrepaid: true, reason: "prior-order-not-received",
      message: "A previous order on this number was returned, so this order is online-payment only. Pay now and enjoy free delivery + extra savings.", ...base };
  }

  // 2. Obvious fake / junk phone (all-same, straight run) -> prepaid only.
  if (extra.phone && isSuspiciousPhone(extra.phone)) {
    return { codAllowed: false, forcePrepaid: true, reason: "suspicious-phone",
      message: "Please enter your real mobile number to use Cash on Delivery, or pay online to continue.", ...base };
  }

  // 3. Throwaway / temp email on a COD order -> prepaid only.
  if (extra.email && isDisposableEmail(extra.email)) {
    return { codAllowed: false, forcePrepaid: true, reason: "disposable-email",
      message: "Please use a valid email for your invoice to pay on delivery, or pay online to continue.", ...base };
  }

  // 4. Proven-good returning customer -> keep COD even in a risky area.
  if (phoneHistory && phoneHistory.provenGood) {
    return { codAllowed: true, forcePrepaid: false, reason: "trusted-returning-customer", message: "", ...base };
  }

  // 5. Fixed RED state (owner-named worst performers) -> prepaid + partial only.
  //    Skipped when a GOOD granular area (pincode/city with enough local sample)
  //    proves this specific spot performs below the hard threshold — don't punish
  //    a good pincode for its state's label.
  const areaProvenGood = (area.level === "pincode" || area.level === "city") && area.rate < T;
  if (isRedState(area.state) && !areaProvenGood) {
    return { codAllowed: false, forcePrepaid: true, reason: "red-zone-state",
      message: "Cash on delivery isn't available for your area right now. Pay online to place your order — free delivery and extra savings included.", ...base };
  }

  // 6. New / unknown / mixed -> gate on the granular AREA RTO (high-RTO areas).
  if (area.rate >= T) {
    return { codAllowed: false, forcePrepaid: true, reason: "high-rto-area",
      message: "Cash on delivery isn't available for your area right now. Pay online to place your order — free delivery and extra savings included.", ...base };
  }

  // 7. Risky area + weak address (no house/flat number) -> prepaid only, with a
  //    nudge to improve the address. Surgical: only fires above the soft threshold.
  if (area.rate >= softThreshold() && (extra.line1 || extra.landmark) && !addressHasHouseNumber(extra.line1, extra.landmark)) {
    return { codAllowed: false, forcePrepaid: true, reason: "risky-area-weak-address",
      message: "To use Cash on Delivery for your area, please add your house/flat number and a nearby landmark — or pay online now (free delivery + extra savings).", ...base };
  }

  // 8. Low-risk, no bad signals -> COD allowed.
  return { codAllowed: true, forcePrepaid: false, reason: "ok", message: "", ...base };
}

/** Convenience: fetch this phone's history and decide in one call. */
export async function assessCodEligibility(address = {}, phone = "", extra = {}) {
  const phoneHistory = codGateEnabled() ? await getPhoneRtoHistory(phone) : null;
  return decideCod(address, phoneHistory, { phone, ...extra });
}
