// RTO SEGMENT ANALYSIS — bakes the customer/area RTO model that drives the
// checkout COD gate (prepaid-only for high-RTO areas). Mirrors carrier-analyze.mjs'
// robust Velocity-CSV parsing + order dedup.
//
//   node scripts/rto-analyze.mjs <csv...>
//
// Emits src/lib/crm/rto-segments-data.json: national / per-state / per-city /
// per-pincode RTO rates, Bayesian-smoothed up the geography so a thin pincode
// (1-2 orders) is blended with its city/state instead of trusted blindly.
//
// "Bad" (non-completion, = risky-customer signal) INCLUDES Cancelled + Rejected
// per the owner's rule (someone who ordered then cancelled is also risky).
// In-transit + courier-Lost are excluded (outcome unknown / not customer-driven).
//
// Refresh monthly: export the Velocity "All orders" report and re-run on it.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function parseCSV(txt){const rows=[];let f=[],cur="",q=false;for(let i=0;i<txt.length;i++){const c=txt[i];if(q){if(c==='"'){if(txt[i+1]==='"'){cur+='"';i++;}else q=false;}else cur+=c;}else{if(c==='"')q=true;else if(c===","){f.push(cur);cur="";}else if(c==="\n"){f.push(cur);rows.push(f);f=[];cur="";}else if(c==="\r"){}else cur+=c;}}if(cur.length||f.length){f.push(cur);rows.push(f);}return rows;}

const STATE_ALIAS={"CHATTISGARH":"CHHATTISGARH","ORISSA":"ODISHA","PONDICHERRY":"PUDUCHERRY","UTTARANCHAL":"UTTARAKHAND","JAMMU AND KASHMIR":"JAMMU & KASHMIR"};
const normState = s => { let x=String(s||"").trim().toUpperCase().replace(/^IN-/,"").replace(/\bAND\b/g,"&").replace(/\s+/g," "); return STATE_ALIAS[x]||x; };
const normCity = s => String(s||"").trim().toUpperCase().replace(/\s+/g," ");
const normPin = s => String(s||"").replace(/\D/g,"").slice(0,6);

function outcome(status){const s=String(status||"").toUpperCase();
  if(s.includes("RTO")||s.includes("RETURN"))return"RTO"; if(s.includes("DELIVERED"))return"DELIVERED";
  if(s.includes("CANCEL")||s.includes("REJECT"))return"CANCELLED"; if(s.includes("LOST")||s.includes("DAMAG"))return"LOST";
  return"INTRANSIT";}

// Dedup: keep the most-progressed row per Order ID.
const RANK = { DELIVERED:5, RTO:4, LOST:4, CANCELLED:3, INTRANSIT:2, "":0 };
const files = process.argv.slice(2);
if(!files.length){ console.error("usage: node scripts/rto-analyze.mjs <csv...>"); process.exit(1); }

const byId = new Map();
for (const fp of files){
  const rows = parseCSV(fs.readFileSync(fp,"utf8"));
  const hdr = rows[0]||[];
  const idx = {}; hdr.forEach((h,i)=>{ idx[String(h||"").trim().toLowerCase()]=i; });
  const col = (r,...names)=>{ for(const nm of names){const i=idx[nm.toLowerCase()]; if(i!=null && r[i]!=null && r[i]!=="") return r[i];} return ""; };
  for(let i=1;i<rows.length;i++){ const r=rows[i]; if(!r||!r.length) continue;
    const id=String(col(r,"Order ID")||"").trim(); if(!id) continue;
    const status=col(r,"Order Status","3PL status and description");
    const rec={ id, outcome:outcome(status),
      pin:normPin(col(r,"Customer Pincode")), city:normCity(col(r,"Customer City")), state:normState(col(r,"Customer State")),
      payment:/cod/i.test(col(r,"Payment Method"))?"COD":"PREPAID",
      risk:String(col(r,"RTO Risk Score")||"").trim() };
    const prev=byId.get(id);
    if(!prev || (RANK[rec.outcome]||0) >= (RANK[prev.outcome]||0)) byId.set(id, rec);
  }
}
const all=[...byId.values()];

// bad = non-completion (RTO + Cancelled/Rejected); good = Delivered; exclude Lost + Intransit.
const isBad = o => o==="RTO" || o==="CANCELLED";
const isResolved = o => o==="DELIVERED" || isBad(o);

function agg(records, keyFn){
  const m=new Map();
  for(const r of records){ if(!isResolved(r.outcome)) continue; const k=keyFn(r); if(k==null||k==="") continue;
    const e=m.get(k)||{resolved:0,bad:0}; e.resolved++; if(isBad(r.outcome)) e.bad++; m.set(k,e); }
  return m;
}

// ---- national ----
const natResolved = all.filter(r=>isResolved(r.outcome)).length;
const natBad = all.filter(r=>isBad(r.outcome)).length;
const r0 = natBad/Math.max(1,natResolved);

// ---- shrink helper: smoothed = (bad + K*prior)/(resolved + K) ----
const shrink = (bad,res,prior,K) => (bad + K*prior)/(res + K);
const K_STATE=8, K_CITY=6, K_PIN=5;

const stateM = agg(all, r=>r.state);
const states={};
for(const [st,e] of stateM){ const sm=shrink(e.bad,e.resolved,r0,K_STATE);
  states[st]={resolved:e.resolved,bad:e.bad,raw:+(e.bad/e.resolved).toFixed(4),smoothed:+sm.toFixed(4)}; }

const cityM = agg(all, r=> r.state&&r.city ? r.state+"|"+r.city : "");
const cities={};
for(const [key,e] of cityM){ const st=key.split("|")[0]; const prior=states[st]?states[st].smoothed:r0;
  const sm=shrink(e.bad,e.resolved,prior,K_CITY);
  cities[key]={resolved:e.resolved,bad:e.bad,raw:+(e.bad/e.resolved).toFixed(4),smoothed:+sm.toFixed(4)}; }

const pinM = agg(all, r=> r.pin.length===6 ? r.pin : "");
// map pin -> its dominant city/state (from records)
const pinGeo=new Map();
for(const r of all){ if(r.pin.length!==6) continue; const g=pinGeo.get(r.pin)||{}; if(r.state)g.state=r.state; if(r.city)g.city=r.city; pinGeo.set(r.pin,g); }
const pincodes={};
for(const [pin,e] of pinM){ const g=pinGeo.get(pin)||{}; const ckey=g.state&&g.city?g.state+"|"+g.city:"";
  const prior = cities[ckey]?cities[ckey].smoothed : (states[g.state]?states[g.state].smoothed:r0);
  const sm=shrink(e.bad,e.resolved,prior,K_PIN);
  pincodes[pin]={resolved:e.resolved,bad:e.bad,raw:+(e.bad/e.resolved).toFixed(4),smoothed:+sm.toFixed(4),city:g.city||"",state:g.state||""}; }

const out={ generatedAt:new Date().toISOString(), sources:files.map(f=>path.basename(f)),
  national:{resolved:natResolved,bad:natBad,rate:+r0.toFixed(4)},
  smoothing:{K_STATE,K_CITY,K_PIN},
  states, cities, pincodes };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dest = path.join(__dirname,"..","src","lib","crm","rto-segments-data.json");
fs.writeFileSync(dest, JSON.stringify(out));
console.log("WROTE", dest);
console.log(`national: ${natResolved} resolved, ${natBad} bad = ${(r0*100).toFixed(1)}% RTO(incl. cancel/reject)`);
console.log(`segments: ${Object.keys(states).length} states, ${Object.keys(cities).length} cities, ${Object.keys(pincodes).length} pincodes`);

// ---- threshold impact: how many RESOLVED orders fall in areas whose smoothed rate >= T,
//      using the most-granular level with enough local sample (pin>=4, else city>=8, else state). ----
const MINPIN=4, MINCITY=8;
function segRateFor(r){
  const p=pincodes[r.pin]; if(p && p.resolved>=MINPIN) return p.smoothed;
  const ck=r.state+"|"+r.city; const c=cities[ck]; if(c && c.resolved>=MINCITY) return c.smoothed;
  const s=states[r.state]; if(s) return s.smoothed; return r0;
}
console.log("\nThreshold impact (share of COD orders that would lose COD / become prepaid-only):");
const cod=all.filter(r=>r.payment==="COD"&&isResolved(r.outcome));
for(const T of [0.60,0.65,0.70,0.75,0.80]){
  const gated=cod.filter(r=>segRateFor(r)>=T);
  const gatedBad=gated.filter(r=>isBad(r.outcome)).length;
  console.log(`  >=${(T*100).toFixed(0)}%: ${gated.length}/${cod.length} COD orders (${(100*gated.length/cod.length).toFixed(0)}%) gated | of those ${gatedBad} (${(100*gatedBad/Math.max(1,gated.length)).toFixed(0)}%) actually failed`);
}
