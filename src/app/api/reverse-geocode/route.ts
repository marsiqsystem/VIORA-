// GET /api/reverse-geocode?lat=..&lon=..
// -> { ok, pincode, city, state (Wix "IN-XX" code), stateName, area, road }
//
// Turns the shopper's live GPS position into an address, for the checkout
// "Use my current location" button. Uses the FREE OpenStreetMap Nominatim
// reverse geocoder (same provider the shipping address engine already uses) —
// no Google Maps key / billing required.

import { NextRequest, NextResponse } from "next/server";
import { stateCodeFromName } from "@/lib/indiaStates";

export const runtime = "nodejs";

// Generic client name per Nominatim usage policy (no personal / project-owner data).
const UA = "viora-checkout-address/1.0 (+https://viorajewel.in)";

export async function GET(req: NextRequest) {
  const lat = Number(req.nextUrl.searchParams.get("lat"));
  const lon = Number(req.nextUrl.searchParams.get("lon"));
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return NextResponse.json({ ok: false, error: "Invalid coordinates" }, { status: 400 });
  }

  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lon}&addressdetails=1&zoom=18`;
    const res = await fetch(url, {
      headers: { "User-Agent": UA, "Accept-Language": "en" },
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) throw new Error(`nominatim ${res.status}`);
    const data = await res.json();
    const a = data?.address || {};
    const stateName = String(a.state || "");
    const city = String(a.city || a.town || a.village || a.municipality || a.state_district || a.county || "");
    const area = String(a.suburb || a.neighbourhood || a.quarter || a.village || a.hamlet || a.city_district || "");
    const road = String(a.road || a.pedestrian || "");
    const pincode = String(a.postcode || "").replace(/\D/g, "").slice(0, 6);

    return NextResponse.json(
      {
        ok: true,
        pincode: /^[1-9]\d{5}$/.test(pincode) ? pincode : "",
        city,
        stateName,
        state: stateCodeFromName(stateName) || "",
        area,
        road,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err: any) {
    console.warn("[reverse-geocode] failed:", err?.message || err);
    return NextResponse.json({ ok: false }, { status: 502 });
  }
}
