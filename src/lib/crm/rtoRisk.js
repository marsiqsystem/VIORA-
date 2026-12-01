// RUNTIME RTO RISK LOOKUP — reads the baked rto-segments-data.json (produced by
// scripts/rto-analyze.mjs from the Velocity order history) and answers: for a
// given delivery area, how likely is this order to RTO / be refused / cancelled?
//
// Returns the Bayesian-SMOOTHED rate at the most granular level that has enough
// local sample (pincode -> city -> state -> national). "Bad" in the model =
// RTO + Rejected + Cancelled (owner's rule: a cancel is also a risky signal).
//
// This is ADVISORY data; the COD gate (codPolicy.js) decides what to do with it.

import data from "./rto-segments-data.json";

// Minimum resolved orders before we TRUST a level's own rate over its parent's.
const MIN_PIN = 4;
const MIN_CITY = 8;

const STATE_ALIAS = {
  CHATTISGARH: "CHHATTISGARH", ORISSA: "ODISHA", PONDICHERRY: "PUDUCHERRY",
  UTTARANCHAL: "UTTARAKHAND", "JAMMU AND KASHMIR": "JAMMU & KASHMIR",
};
const normState = (s) => {
  let x = String(s || "").trim().toUpperCase().replace(/^IN-/, "").replace(/\bAND\b/g, "&").replace(/\s+/g, " ");
  return STATE_ALIAS[x] || x;
};
const normCity = (s) => String(s || "").trim().toUpperCase().replace(/\s+/g, " ");
const normPin = (s) => String(s || "").replace(/\D/g, "").slice(0, 6);

/**
 * Area RTO risk for a delivery address.
 * @param {{pincode?:string, city?:string, state?:string}} a
 * @returns {{rate:number, pct:number, level:"pincode"|"city"|"state"|"national",
 *            sample:number, state:string, city:string, pincode:string}}
 */
export function areaRisk(a = {}) {
  const pin = normPin(a.pincode);
  const city = normCity(a.city);
  const state = normState(a.state);
  const nat = data.national?.rate ?? 0.65;

  // Pincode level (own rate trusted only with enough sample; the baked `smoothed`
  // already blends toward city/state, so a thin pincode is never trusted blindly).
  const p = pin.length === 6 ? data.pincodes?.[pin] : null;
  if (p && p.resolved >= MIN_PIN) {
    return { rate: p.smoothed, pct: Math.round(p.smoothed * 100), level: "pincode", sample: p.resolved, state: p.state || state, city: p.city || city, pincode: pin };
  }

  // City level (keyed STATE|CITY).
  const ckey = state && city ? `${state}|${city}` : "";
  const c = ckey ? data.cities?.[ckey] : null;
  if (c && c.resolved >= MIN_CITY) {
    return { rate: c.smoothed, pct: Math.round(c.smoothed * 100), level: "city", sample: c.resolved, state, city, pincode: pin };
  }

  // If the pincode exists at all (but below MIN_PIN), its smoothed value still
  // beats a bare state prior — use it rather than discard the local signal.
  if (p) {
    return { rate: p.smoothed, pct: Math.round(p.smoothed * 100), level: "pincode", sample: p.resolved, state: p.state || state, city: p.city || city, pincode: pin };
  }

  // State level.
  const s = state ? data.states?.[state] : null;
  if (s) {
    return { rate: s.smoothed, pct: Math.round(s.smoothed * 100), level: "state", sample: s.resolved, state, city, pincode: pin };
  }

  // National fallback.
  return { rate: nat, pct: Math.round(nat * 100), level: "national", sample: data.national?.resolved || 0, state, city, pincode: pin };
}

export const nationalRate = () => data.national?.rate ?? 0.65;
export const modelMeta = () => ({ generatedAt: data.generatedAt, sources: data.sources, national: data.national, counts: { states: Object.keys(data.states || {}).length, cities: Object.keys(data.cities || {}).length, pincodes: Object.keys(data.pincodes || {}).length } });
