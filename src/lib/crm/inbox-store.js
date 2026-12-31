// Two-way WhatsApp INBOX storage seam.
//
// The single module that persists WhatsApp conversations so an operator can
// READ customer replies and REPLY to them from an in-site dashboard (/inbox).
// Everything the inbox needs goes through the ~6 functions below, so the
// underlying store can be swapped without touching the API routes or the UI.
//
// STORE: the same Upstash Redis REST API already used by idempotency.js — one
// command POSTed as a JSON array, response `{ result }`. NO SDK dependency.
// Env (either name works): KV_REST_API_URL / UPSTASH_REDIS_REST_URL and
// KV_REST_API_TOKEN / UPSTASH_REDIS_REST_TOKEN.
//
// SENDING IS NOT TOUCHED. This module only records what was sent/received and
// reads it back. Delivery still happens in whatsapp.js exactly as before.
//
// NON-THROWING: every export catches its own errors and degrades gracefully
// (returns [] / null / {ok:false}). A store outage must never crash the webhook
// that also delivers real order messages.
//
// KEY LAYOUT (all under the `wa:` prefix):
//   wa:index                ZSET  member=phone            score=lastActivityMs   (conversation ordering, newest first)
//   wa:conv:<phone>         STR   JSON conversation meta  {phone,name,lastText,lastTs,unread,lastInboundTs,lastOutboundTs}
//   wa:msgs:<phone>         LIST  JSON message            {id,dir:'in'|'out',text,ts,type}   (capped, oldest→newest)
//   wa:st:<phone>           HASH  field=wamid             value='sent'|'delivered'|'read'|'failed'   (outbound delivery ticks)

const PREFIX = "wa:";
const INDEX_KEY = `${PREFIX}index`;
const MSG_CAP = 300; // keep at most this many messages per conversation
const WINDOW_MS = 24 * 60 * 60 * 1000; // WhatsApp free-form service window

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

/** POST one Redis command as a JSON array; returns the parsed `result` (or throws). */
async function command(args) {
  const { url, token } = kvCfg();
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(args),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`kv command failed HTTP ${res.status}`);
    err.data = data;
    throw err;
  }
  return data?.result;
}

// --- helpers -----------------------------------------------------------------

/**
 * Canonical conversation key for a phone number. Meta gives no "+", and
 * different code paths hand us the SAME human number in different shapes:
 *   - inbound webhooks & the order pipeline give the full wa_id "91XXXXXXXXXX"
 *   - a broadcast/admin send often gets a bare 10-digit "XXXXXXXXXX" pasted in
 *   - some sources carry a trunk "0" or a "00" international prefix
 * Keying by raw digits made each shape its OWN chat, so one customer showed up
 * as 2–3 separate conversations (one per shape, each with a different name).
 * Canonicalising to a single international-digits form (India default, override
 * via DEFAULT_COUNTRY_CODE) means every shape of the same number maps to ONE
 * key — so one person is always one chat. Mirrors wixOrder.normalizePhone.
 * Empty string when there are no digits.
 */
function normPhone(p) {
  let d = String(p || "").replace(/[^\d]/g, "");
  if (!d) return "";
  const cc = String(process.env.DEFAULT_COUNTRY_CODE || "91").replace(/\D/g, "") || "91";
  if (d.startsWith("00")) d = d.slice(2); // 0091… -> 91…
  if (d.length === 10) return cc + d; // bare national mobile -> add country code
  if (d.length === 11 && d.startsWith("0")) return cc + d.slice(1); // 0XXXXXXXXXX -> ccXXXXXXXXXX
  if (d.length > 11 && d.startsWith("0")) d = d.replace(/^0+/, ""); // 091… -> 91…
  return d;
}

function convKey(phone) {
  return `${PREFIX}conv:${phone}`;
}
function msgsKey(phone) {
  return `${PREFIX}msgs:${phone}`;
}
function statusKey(phone) {
  return `${PREFIX}st:${phone}`;
}
// Per-conversation map of wamid -> the Meta error (code/title/details) for a
// FAILED outbound message, so the inbox can show WHY a send failed instead of a
// bare "Failed". TTL'd so it can't grow forever.
function errKey(phone) {
  return `${PREFIX}er:${phone}`;
}
const ERR_TTL_S = 60 * 60 * 24 * 45;

/**
 * Store the Meta failure reason for one outbound message. `err` is the first
 * entry of a status webhook's `errors[]`. Best-effort; never throws.
 */
async function recordSendError(phone, wamid, err) {
  if (!wamid || !err) return;
  try {
    const payload = JSON.stringify({
      code: err.code ?? null,
      title: err.title || "",
      details: err.error_data?.details || err.message || "",
    });
    await command(["HSET", errKey(phone), wamid, payload]);
    await command(["EXPIRE", errKey(phone), String(ERR_TTL_S)]);
  } catch {
    /* best-effort */
  }
}

function safeParse(str, fallback) {
  if (str == null) return fallback;
  if (typeof str === "object") return str; // some REST results are pre-parsed
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

/** Read a conversation meta blob (or a fresh default). Never throws. */
async function readConv(phone) {
  const base = {
    phone,
    name: "",
    lastText: "",
    lastTs: 0,
    unread: 0,
    lastInboundTs: 0,
    lastOutboundTs: 0,
  };
  try {
    const raw = await command(["GET", convKey(phone)]);
    return { ...base, ...safeParse(raw, {}) };
  } catch {
    return base;
  }
}

/** Persist a conversation meta blob and bump its position in the index. */
async function writeConv(conv) {
  await command(["SET", convKey(conv.phone), JSON.stringify(conv)]);
  await command(["ZADD", INDEX_KEY, conv.lastTs || Date.now(), conv.phone]);
}

/** Append a message to a conversation's list and cap the list length. */
async function pushMessage(phone, message) {
  await command(["RPUSH", msgsKey(phone), JSON.stringify(message)]);
  // Keep only the most recent MSG_CAP messages (negative indexes = from the end).
  await command(["LTRIM", msgsKey(phone), -MSG_CAP, -1]);
}

// --- inbound dedupe (Meta webhooks are at-least-once) ------------------------
// If our 200 ACK is slow (a cold start), Meta REDELIVERS the same event, which
// would RPUSH the customer's message twice. Claim the provider message id once
// (SET NX) before storing so a redelivery is skipped. TTL because status updates
// always arrive within minutes — 3 days is very safe and keeps KV from growing.
const SEEN_TTL_S = 60 * 60 * 24 * 3;
async function claimInbound(wamid) {
  if (!wamid) return true; // no id to dedupe on — let it through
  try {
    const r = await command(["SET", `${PREFIX}seen:${wamid}`, "1", "NX", "EX", String(SEEN_TTL_S)]);
    return r === "OK"; // "OK" = first time (store it); null = duplicate (skip)
  } catch {
    return true; // fail-open: a store hiccup must never drop a real message
  }
}

// --- delivery-status ranking (never downgrade; failed is terminal) -----------
// Out-of-order webhooks (Meta doesn't guarantee ordering) could otherwise flip a
// "read" bubble back to "delivered". Rank the states and only ever move forward.
const STATUS_RANK = { pending: 0, sent: 1, delivered: 2, read: 3 };
async function applyStatus(phone, wamid, status) {
  if (!wamid || !status) return;
  try {
    const cur = await command(["HGET", statusKey(phone), wamid]);
    if (cur === "failed") return; // failed sticks — never overwrite it
    if (status === "failed") {
      // Only mark failed if it hasn't already been delivered/read (can't un-deliver).
      if ((STATUS_RANK[cur] ?? -1) >= STATUS_RANK.delivered) return;
      await command(["HSET", statusKey(phone), wamid, "failed"]);
      return;
    }
    const curRank = STATUS_RANK[cur] ?? -1;
    const newRank = STATUS_RANK[status] ?? -1;
    if (newRank > curRank) await command(["HSET", statusKey(phone), wamid, status]);
  } catch {
    /* best-effort tick update */
  }
}

// --- INGEST (inbound customer messages + delivery statuses) ------------------

/**
 * Extract text from any supported inbound message type (mirrors whatsappInbound).
 */
function inboundText(msg) {
  switch (msg?.type) {
    case "text":
      return msg.text?.body || "";
    case "button":
      return msg.button?.text || "";
    case "interactive":
      return (
        msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title || ""
      );
    case "image":
      return msg.image?.caption ? `📷 ${msg.image.caption}` : "📷 Photo";
    case "video":
      return msg.video?.caption ? `🎥 ${msg.video.caption}` : "🎥 Video";
    case "audio":
      return "🎵 Audio";
    case "document":
      return `📄 ${msg.document?.filename || "Document"}`;
    case "sticker":
      return "🌟 Sticker";
    case "location":
      return "📍 Location";
    case "reaction":
      // Customer tapped an emoji reaction on one of our messages. Meta sends the
      // chosen emoji in msg.reaction.emoji (empty string when the reaction is
      // removed). Show the emoji itself instead of a bare "[reaction]" label.
      return msg.reaction?.emoji ? `Reacted ${msg.reaction.emoji}` : "↩️ Removed reaction";
    case "contacts": {
      // Customer shared one or more contact (vCard) cards.
      const list = Array.isArray(msg.contacts) ? msg.contacts : [];
      const first = list[0];
      const nm =
        first?.name?.formatted_name ||
        [first?.name?.first_name, first?.name?.last_name].filter(Boolean).join(" ") ||
        first?.phones?.[0]?.phone ||
        "Contact";
      return list.length > 1 ? `👤 ${nm} +${list.length - 1} more` : `👤 ${nm}`;
    }
    case "order":
      // WhatsApp cart/order message (product enquiry). Summarise item count.
      return `🛒 Order (${(msg.order?.product_items || []).length || "?"} item${
        (msg.order?.product_items || []).length === 1 ? "" : "s"
      })`;
    case "system":
      // Account-level notice (e.g. customer changed their WhatsApp number).
      return msg.system?.body ? `ℹ️ ${msg.system.body}` : "ℹ️ System message";
    case "request_welcome":
      return "👋 Opened the chat";
    default: {
      // Any type the Cloud API can't deliver the content of (polls, view-once,
      // newer features, etc.) arrives as type "unsupported". WhatsApp attaches an
      // errors[] reason — surface it so the chat shows WHY, plus a hint to open the
      // native app where the real content (the poll / view-once photo) is visible.
      const reason = msg?.errors?.[0]?.title || msg?.errors?.[0]?.message || "";
      const clean = reason.replace(/\s*\([^)]*\)\s*$/, "").trim(); // drop trailing "(…)" noise
      return clean
        ? `⚠️ ${clean} — open in WhatsApp app`
        : "⚠️ Unsupported message — open in WhatsApp app";
    }
  }
}

/**
 * Extract shared contact (vCard) cards off an inbound `contacts` message so the
 * inbox can render a tappable contact card (name + phone + call/message).
 * Returns null for any non-contacts message.
 */
function inboundContacts(msg) {
  if (msg?.type !== "contacts" || !Array.isArray(msg.contacts) || !msg.contacts.length) return null;
  const cards = msg.contacts
    .map((c) => {
      const name =
        c?.name?.formatted_name ||
        [c?.name?.first_name, c?.name?.last_name].filter(Boolean).join(" ") ||
        "";
      const phones = (c?.phones || [])
        .map((p) => ({ phone: p?.phone || "", waId: p?.wa_id || "", type: p?.type || "" }))
        .filter((p) => p.phone);
      return { name: name || phones[0]?.phone || "Contact", phones };
    })
    .filter((c) => c.phones.length || c.name);
  return cards.length ? cards : null;
}

/**
 * Pull the media handle off any media-bearing inbound message, so the inbox can
 * render the photo inline (image/sticker) or offer a download (video/doc/audio)
 * via the auth'd media proxy. Returns null for plain text/button messages.
 */
function inboundMedia(msg) {
  const m = msg?.[msg?.type];
  if (!m || !m.id) return null;
  return {
    mediaId: m.id,
    mime: m.mime_type || "",
    filename: m.filename || "",
  };
}

/**
 * Pull the Click-to-WhatsApp AD REFERRAL off an inbound message. When a customer
 * taps a Facebook/Instagram "Click to WhatsApp" ad (or a post CTA) and messages
 * us, Meta attaches a `referral` object naming EXACTLY which ad/post they came
 * from. Capturing it is what lets the operator see "this reply came from Ad X"
 * instead of guessing. Returns null for an ordinary (non-ad) message.
 *
 * Fields kept (all optional in Meta's payload):
 *   source_type  'ad' | 'post'
 *   source_id    the ad / post id  (matches Ads Manager)
 *   source_url   fb.me/… deep link back to the ad/post
 *   headline     the ad's headline text   ← the human-readable "which ad"
 *   body         the ad's body text
 *   media_type   'image' | 'video'
 *   image_url / video_url / thumbnail_url   the creative preview
 *   ctwa_clid    click id (for Meta CAPI attribution, if ever wired)
 */
function inboundReferral(msg) {
  const r = msg?.referral;
  if (!r || typeof r !== "object") return null;
  const out = {
    sourceType: r.source_type || "",
    sourceId: r.source_id || "",
    sourceUrl: r.source_url || "",
    headline: r.headline || "",
    body: r.body || "",
    mediaType: r.media_type || "",
    imageUrl: r.image_url || "",
    videoUrl: r.video_url || "",
    thumbUrl: r.thumbnail_url || "",
    ctwaClid: r.ctwa_clid || "",
  };
  // Ignore an empty shell (no id AND no text tells us nothing).
  if (!out.sourceId && !out.headline && !out.sourceUrl && !out.body) return null;
  return out;
}

/**
 * Pull latitude/longitude (+ optional name/address) off an inbound location
 * message so the inbox can render a tappable Google-Maps card. Returns null for
 * any non-location message.
 */
function inboundLocation(msg) {
  if (msg?.type !== "location" || !msg.location) return null;
  const { latitude, longitude, name, address } = msg.location;
  if (latitude == null || longitude == null) return null;
  return {
    lat: Number(latitude),
    long: Number(longitude),
    name: name || "",
    address: address || "",
  };
}

/**
 * Ingest a raw Meta webhook body into the inbox store: saves every inbound
 * customer message and applies every outbound delivery/read status.
 *
 * Purely additive to the existing autoReply pipeline — call it alongside
 * handleInbound. Never throws; returns a small summary for logging.
 *
 * @returns {Promise<{inbound:number, statuses:number, stored:boolean}>}
 */
async function ingestWebhook(body) {
  if (!isConfigured()) return { inbound: 0, statuses: 0, stored: false };

  let inbound = 0;
  let statuses = 0;

  try {
    for (const entry of body?.entry || []) {
      for (const change of entry?.changes || []) {
        const value = change?.value || {};

        // wa_id -> profile name
        const nameByWaId = {};
        for (const c of value.contacts || []) {
          if (c?.wa_id) nameByWaId[c.wa_id] = c?.profile?.name || "";
        }

        // 1) inbound customer messages
        for (const msg of value.messages || []) {
          const phone = normPhone(msg.from);
          if (!phone) continue;
          // Skip a Meta redelivery of a message we've already stored.
          if (!(await claimInbound(msg.id))) continue;
          const tsMs = msg.timestamp ? Number(msg.timestamp) * 1000 : Date.now();
          const text = inboundText(msg);
          const media = inboundMedia(msg);
          const location = inboundLocation(msg);
          const contacts = inboundContacts(msg);
          // Click-to-WhatsApp ad attribution: when present, this message is the
          // moment the customer arrived FROM a Facebook/Instagram ad or post.
          const referral = inboundReferral(msg);
          // When the customer swipe-replies to one of our messages, Meta echoes
          // the quoted message's id in msg.context.id — store it so the inbox can
          // render "in reply to …" by looking that id up in the thread.
          const quotedId = msg.context?.id || "";

          await pushMessage(phone, {
            id: msg.id || `in_${tsMs}`,
            dir: "in",
            text,
            ts: tsMs,
            type: msg.type || "text",
            ...(media
              ? { mediaId: media.mediaId, mime: media.mime, filename: media.filename }
              : {}),
            ...(location ? { location } : {}),
            ...(contacts ? { contacts } : {}),
            ...(quotedId ? { quotedId } : {}),
            ...(referral ? { referral } : {}),
          });

          const conv = await readConv(phone);
          // Keep an already-known name (the authoritative order/consignee name set
          // by recordOutbound) — only fall back to the WhatsApp profile name when
          // we don't yet have one, so a real reply never downgrades the title.
          conv.name = conv.name || nameByWaId[phone] || "";
          conv.lastText = text;
          conv.lastTs = tsMs;
          conv.lastInboundTs = tsMs;
          conv.unread = (Number(conv.unread) || 0) + 1;
          // First-touch ad attribution: remember the FIRST ad that brought this
          // customer so the chat list can badge "From ad: <headline>". A later ad
          // click still shows per-message in the thread, but the conversation's
          // acquisition source stays fixed. `firstReplyTs` on the referral marks
          // when they first messaged from it.
          if (referral && !conv.referral) {
            conv.referral = { ...referral, firstReplyTs: tsMs };
          }
          await writeConv(conv);
          inbound++;
        }

        // 2) delivery/read statuses for messages WE sent (keyed by wamid).
        // Ranked so an out-of-order webhook never downgrades a tick.
        for (const st of value.statuses || []) {
          const phone = normPhone(st.recipient_id);
          const wamid = st.id;
          const status = st.status; // sent | delivered | read | failed
          if (!phone || !wamid || !status) continue;
          await applyStatus(phone, wamid, status);
          // On a failure, keep Meta's error (code + reason) so the inbox — and we
          // — can see exactly WHY it failed, not just that it did.
          if (status === "failed") {
            const err = Array.isArray(st.errors) && st.errors.length ? st.errors[0] : null;
            if (err) {
              console.error(
                `[whatsapp] send FAILED to ${phone} wamid=${wamid}: code=${err.code} title="${err.title}" details="${err.error_data?.details || err.message || ""}"`
              );
              await recordSendError(phone, wamid, err);
            }
          }
          statuses++;
        }
      }
    }
    return { inbound, statuses, stored: true };
  } catch (e) {
    console.warn("[inbox] ingestWebhook error (ignored):", e?.message || e);
    return { inbound, statuses, stored: false };
  }
}

// --- RECORD OUTBOUND (a reply we send: manual, auto-reply, etc.) -------------

/**
 * Record a message we sent so it appears in the inbox thread. Call after a
 * successful (or dry-run) send. Never throws.
 *
 * @param {object} p
 * @param {string} p.to     recipient phone (any format; normalized here)
 * @param {string} p.text   the message body shown in the thread
 * @param {string} [p.wamid] the Meta message id (enables delivery ticks)
 * @param {number} [p.ts]   epoch ms (defaults now)
 * @param {string} [p.status] initial status (default 'sent'; 'pending' for dry-run)
 * @param {string} [p.name]  the customer's REAL name from the order (e.g. the
 *                           Velocity/Wix consignee name). When given it becomes
 *                           the conversation title — authoritative over the
 *                           WhatsApp profile name — so an operator sees
 *                           "Zeeshan Shamim", not a bare number.
 * @param {string} [p.type]  message kind: 'text' (default), 'image' or 'document'.
 * @param {string} [p.mediaId] Meta media id (uploaded photo/doc) — renders via the media proxy.
 * @param {string} [p.imageUrl] public image URL (e.g. a template's header image) — rendered directly.
 * @param {string} [p.filename] document file name (for a 'document' message).
 * @param {boolean} [p.template] true if this was an approved-template send (shows a TEMPLATE tag).
 * @param {{id:string,text:string,dir:string}} [p.quoted] snapshot of the message this reply quotes.
 */
async function recordOutbound({ to, text, wamid, ts, status = "sent", name, type = "text", mediaId, imageUrl, filename, template, quoted } = {}) {
  if (!isConfigured()) return { ok: false };
  const phone = normPhone(to);
  if (!phone) return { ok: false };
  const tsMs = ts || Date.now();
  const id = wamid || `out_${tsMs}_${Math.random().toString(36).slice(2, 8)}`;
  try {
    await pushMessage(phone, {
      id,
      dir: "out",
      text: String(text ?? ""),
      ts: tsMs,
      type,
      ...(mediaId ? { mediaId } : {}),
      ...(imageUrl ? { imageUrl } : {}),
      ...(filename ? { filename } : {}),
      ...(template ? { template: true } : {}),
      // A snapshot { id, text, dir } of the message this reply quotes, so the
      // bubble can show the quoted preview without a lookup.
      ...(quoted && quoted.id ? { quoted } : {}),
    });
    if (wamid) await applyStatus(phone, wamid, status);
    const conv = await readConv(phone);
    // A real order name is authoritative — it labels the chat so the operator can
    // tell at a glance who was messaged (no digging by number / order id).
    const nm = String(name ?? "").trim();
    if (nm) conv.name = nm;
    conv.lastText = String(text ?? "");
    conv.lastTs = tsMs;
    conv.lastOutboundTs = tsMs;
    // Operator answered → nothing new for them to read.
    conv.unread = 0;
    await writeConv(conv);
    return { ok: true, id };
  } catch (e) {
    console.warn("[inbox] recordOutbound error (ignored):", e?.message || e);
    return { ok: false };
  }
}

// --- READ (feeds the UI) -----------------------------------------------------

function withinWindow(conv, now = Date.now()) {
  return !!conv?.lastInboundTs && now - Number(conv.lastInboundTs) < WINDOW_MS;
}

/**
 * List conversations, newest activity first.
 * @returns {Promise<Array<{phone,name,lastText,lastTs,unread,withinWindow}>>}
 */
async function getConversations(limit = 100) {
  if (!isConfigured()) return [];
  try {
    const phones = (await command(["ZREVRANGE", INDEX_KEY, 0, Math.max(0, limit - 1)])) || [];
    if (!phones.length) return [];
    const keys = phones.map(convKey);
    const blobs = (await command(["MGET", ...keys])) || [];
    const now = Date.now();
    return phones.map((phone, i) => {
      const conv = { phone, name: "", lastText: "", lastTs: 0, unread: 0, ...safeParse(blobs[i], {}) };
      return {
        phone,
        name: conv.name || "",
        lastText: conv.lastText || "",
        lastTs: Number(conv.lastTs) || 0,
        unread: Number(conv.unread) || 0,
        withinWindow: withinWindow(conv, now),
        // Click-to-WhatsApp ad this customer arrived from (first-touch), or null.
        referral: conv.referral || null,
      };
    });
  } catch (e) {
    console.warn("[inbox] getConversations error:", e?.message || e);
    return [];
  }
}

/** Flatten Upstash's HGETALL array [f1,v1,f2,v2,...] into an object. */
function hashToObj(arr) {
  const out = {};
  if (Array.isArray(arr)) {
    for (let i = 0; i + 1 < arr.length; i += 2) out[arr[i]] = arr[i + 1];
  } else if (arr && typeof arr === "object") {
    Object.assign(out, arr);
  }
  return out;
}

/**
 * Full thread for one conversation: meta + ordered messages with ticks.
 * @returns {Promise<{phone,name,withinWindow,messages:Array}>}
 */
async function getMessages(phone) {
  const p = normPhone(phone);
  const empty = { phone: p, name: "", withinWindow: false, messages: [] };
  if (!isConfigured() || !p) return empty;
  try {
    const [rawList, rawStatus, rawErrors, conv] = await Promise.all([
      command(["LRANGE", msgsKey(p), 0, -1]).catch(() => []),
      command(["HGETALL", statusKey(p)]).catch(() => ({})),
      command(["HGETALL", errKey(p)]).catch(() => ({})),
      readConv(p),
    ]);
    const statuses = hashToObj(rawStatus);
    const errors = hashToObj(rawErrors);
    const messages = (rawList || [])
      .map((m) => safeParse(m, null))
      .filter(Boolean)
      .map((m) => {
        if (m.dir !== "out") return m;
        const withStatus = statuses[m.id] ? { ...m, status: statuses[m.id] } : m;
        // Surface the failure reason on a failed bubble so the inbox shows WHY.
        if (statuses[m.id] === "failed" && errors[m.id]) {
          return { ...withStatus, error: safeParse(errors[m.id], null) };
        }
        return withStatus;
      });
    return {
      phone: p,
      name: conv.name || "",
      withinWindow: withinWindow(conv),
      lastInboundTs: Number(conv.lastInboundTs) || 0,
      // First-touch Click-to-WhatsApp ad, so the thread header can banner it.
      referral: conv.referral || null,
      messages,
    };
  } catch (e) {
    console.warn("[inbox] getMessages error:", e?.message || e);
    return empty;
  }
}

/**
 * Delete ONE message from a conversation (WhatsApp "delete for me"). Rewrites the
 * capped list without that message id and refreshes the conversation preview.
 * This only removes it from OUR inbox — it cannot unsend it on the customer's
 * WhatsApp. Never throws.
 */
async function deleteMessage(phone, id) {
  if (!isConfigured()) return { ok: false };
  const p = normPhone(phone);
  if (!p || !id) return { ok: false };
  try {
    const raw = await command(["LRANGE", msgsKey(p), 0, -1]).catch(() => []);
    const msgs = (raw || []).map((m) => safeParse(m, null)).filter(Boolean);
    const kept = msgs.filter((m) => m.id !== id);
    if (kept.length === msgs.length) return { ok: true }; // nothing matched
    await command(["DEL", msgsKey(p)]);
    if (kept.length) await command(["RPUSH", msgsKey(p), ...kept.map((m) => JSON.stringify(m))]);
    const conv = await readConv(p);
    const last = kept[kept.length - 1];
    conv.lastText = last ? String(last.text || "") : "";
    if (last) conv.lastTs = Number(last.ts) || conv.lastTs;
    await command(["SET", convKey(p), JSON.stringify(conv)]);
    return { ok: true };
  } catch (e) {
    console.warn("[inbox] deleteMessage error:", e?.message || e);
    return { ok: false };
  }
}

/**
 * Delete an ENTIRE conversation (WhatsApp "delete chat") — removes its meta,
 * messages, delivery ticks and its place in the index. Only clears OUR inbox,
 * not the customer's WhatsApp. Never throws.
 */
async function deleteConversation(phone) {
  if (!isConfigured()) return { ok: false };
  const p = normPhone(phone);
  if (!p) return { ok: false };
  try {
    await command(["DEL", convKey(p)]);
    await command(["DEL", msgsKey(p)]);
    await command(["DEL", statusKey(p)]);
    await command(["ZREM", INDEX_KEY, p]);
    return { ok: true };
  } catch (e) {
    console.warn("[inbox] deleteConversation error:", e?.message || e);
    return { ok: false };
  }
}

/** Clear the unread badge for a conversation (operator opened it). */
async function markRead(phone) {
  if (!isConfigured()) return { ok: false };
  const p = normPhone(phone);
  if (!p) return { ok: false };
  try {
    const conv = await readConv(p);
    if (conv.unread) {
      conv.unread = 0;
      await command(["SET", convKey(p), JSON.stringify(conv)]);
    }
    return { ok: true };
  } catch (e) {
    console.warn("[inbox] markRead error:", e?.message || e);
    return { ok: false };
  }
}

// --- MERGE DUPLICATE CONVERSATIONS (one-time repair) -------------------------
//
// Before normPhone canonicalised numbers, the same customer could end up under
// several keys (e.g. "919876543210" from inbound + "9876543210" from a broadcast
// send). This consolidates every group of index members that now canonicalise to
// the SAME key into one conversation: messages concatenated (deduped by id,
// re-sorted oldest→newest, capped), delivery ticks + error reasons merged, the
// best name kept, counters combined. Stale keys are removed and the index is left
// with one member per real number.
//
// `apply=false` (default) is a DRY RUN: it reports what WOULD merge and writes
// nothing. Never throws; returns a summary for the admin route to show.

/** Prefer a human name (has a letter) over a numeric/blank one; longer wins ties. */
function pickBestName(names) {
  const clean = names.map((n) => String(n || "").trim()).filter(Boolean);
  if (!clean.length) return "";
  const alpha = clean.filter((n) => /[a-z]/i.test(n));
  const pool = alpha.length ? alpha : clean;
  return pool.sort((a, b) => b.length - a.length)[0];
}

async function mergeDuplicates({ apply = false } = {}) {
  if (!isConfigured()) return { ok: false, error: "KV not configured" };
  try {
    const members = (await command(["ZRANGE", INDEX_KEY, 0, -1])) || [];
    // Group current index members by their canonical key.
    const groups = new Map(); // canonical -> [rawMember, ...]
    for (const m of members) {
      const canon = normPhone(m);
      if (!canon) continue;
      if (!groups.has(canon)) groups.set(canon, []);
      groups.get(canon).push(m);
    }

    const plan = [];
    for (const [canon, raws] of groups.entries()) {
      // A merge is needed when >1 member collapses here, OR the single member is
      // not already stored under its canonical key.
      const needs = raws.length > 1 || raws[0] !== canon;
      if (needs) plan.push({ canon, sources: raws });
    }

    const summary = {
      ok: true,
      apply,
      indexMembers: members.length,
      groupsToMerge: plan.length,
      conversationsRemoved: 0,
      details: [],
    };

    for (const { canon, sources } of plan) {
      // Gather every source conversation's data.
      const convs = [];
      const allMsgs = [];
      const statusMerged = {};
      const errMerged = {};
      for (const src of sources) {
        const conv = await readConv(src);
        convs.push(conv);
        const rawList = (await command(["LRANGE", msgsKey(src), 0, -1]).catch(() => [])) || [];
        for (const r of rawList) {
          const mm = safeParse(r, null);
          if (mm) allMsgs.push(mm);
        }
        const st = hashToObj(await command(["HGETALL", statusKey(src)]).catch(() => ({})));
        for (const [wamid, s] of Object.entries(st)) {
          const cur = statusMerged[wamid];
          if (cur === "failed") continue;
          if (s === "failed" && (STATUS_RANK[cur] ?? -1) >= STATUS_RANK.delivered) continue;
          if (s === "failed" || cur == null || (STATUS_RANK[s] ?? -1) > (STATUS_RANK[cur] ?? -1)) {
            statusMerged[wamid] = s;
          }
        }
        const er = hashToObj(await command(["HGETALL", errKey(src)]).catch(() => ({})));
        Object.assign(errMerged, er);
      }

      // Dedupe messages by id, re-sort oldest→newest, cap.
      const seen = new Set();
      const msgs = allMsgs
        .filter((m) => {
          const id = m.id || `${m.dir}_${m.ts}`;
          if (seen.has(id)) return false;
          seen.add(id);
          return true;
        })
        .sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0))
        .slice(-MSG_CAP);

      const last = msgs[msgs.length - 1] || null;
      const mergedConv = {
        phone: canon,
        name: pickBestName(convs.map((c) => c.name)),
        lastText: last ? String(last.text || "") : pickBestName(convs.map((c) => c.lastText)) || "",
        lastTs: Math.max(0, ...convs.map((c) => Number(c.lastTs) || 0)),
        unread: convs.reduce((s, c) => s + (Number(c.unread) || 0), 0),
        lastInboundTs: Math.max(0, ...convs.map((c) => Number(c.lastInboundTs) || 0)),
        lastOutboundTs: Math.max(0, ...convs.map((c) => Number(c.lastOutboundTs) || 0)),
      };
      const referral = convs.map((c) => c.referral).find(Boolean);
      if (referral) mergedConv.referral = referral;

      const staleSources = sources.filter((s) => s !== canon);
      summary.details.push({
        target: canon,
        mergedFrom: sources,
        messages: msgs.length,
        name: mergedConv.name,
        removed: staleSources,
      });

      if (!apply) continue;

      // Write the consolidated conversation under the canonical key.
      await command(["SET", convKey(canon), JSON.stringify(mergedConv)]);
      await command(["DEL", msgsKey(canon)]);
      if (msgs.length) {
        await command(["RPUSH", msgsKey(canon), ...msgs.map((m) => JSON.stringify(m))]);
      }
      if (Object.keys(statusMerged).length) {
        const flat = [];
        for (const [k, v] of Object.entries(statusMerged)) flat.push(k, v);
        await command(["DEL", statusKey(canon)]);
        await command(["HSET", statusKey(canon), ...flat]);
      }
      if (Object.keys(errMerged).length) {
        const flat = [];
        for (const [k, v] of Object.entries(errMerged)) flat.push(k, typeof v === "string" ? v : JSON.stringify(v));
        await command(["DEL", errKey(canon)]);
        await command(["HSET", errKey(canon), ...flat]);
        await command(["EXPIRE", errKey(canon), String(ERR_TTL_S)]);
      }
      await command(["ZADD", INDEX_KEY, mergedConv.lastTs || Date.now(), canon]);

      // Remove the stale (non-canonical) duplicate keys.
      for (const src of staleSources) {
        await command(["DEL", convKey(src)]);
        await command(["DEL", msgsKey(src)]);
        await command(["DEL", statusKey(src)]);
        await command(["DEL", errKey(src)]);
        await command(["ZREM", INDEX_KEY, src]);
        summary.conversationsRemoved++;
      }
    }

    return summary;
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
}

// --- AUTH (protect the inbox: it reads customer PII + sends as the brand) -----

/**
 * True when the provided passcode matches INBOX_SECRET. Returns false when the
 * secret is unset — the inbox APIs must FAIL CLOSED (opposite of idempotency's
 * fail-open) because they expose private chats and can message customers.
 */
function authOk(provided) {
  const secret = String(process.env.INBOX_SECRET || "").trim();
  if (!secret) return false;
  return String(provided || "").trim() === secret;
}

/** True when a passcode is even configured (used to return a helpful 503). */
function authConfigured() {
  return !!String(process.env.INBOX_SECRET || "").trim();
}

/** Pull the passcode from a request: `x-inbox-key` header or `?key=`. */
function keyFromRequest(req) {
  try {
    const h = req.headers.get("x-inbox-key");
    if (h) return h;
    const url = new URL(req.url);
    return url.searchParams.get("key") || "";
  } catch {
    return "";
  }
}

/**
 * Phone reachability summary for the Call Queue — did our WhatsApp actually reach
 * this number, and has the customer ever replied? A number whose template sends
 * were DELIVERED/READ (or who has messaged us) is a live mobile that receives
 * messages — strong evidence a call will connect too. A number whose sends FAILED
 * (e.g. "not a WhatsApp user" / invalid) is a red flag worth verifying before you
 * waste a call. Best-effort; never throws. (This is a WhatsApp-reachability proxy,
 * not a live telecom/HLR check — true call-connectivity needs a paid lookup.)
 *
 * @returns {Promise<{hasInbound:boolean,hasOutbound:boolean,lastInboundTs:number,
 *   bestStatus:string,delivered:boolean,failed:boolean,lastError:object|null}>}
 */
async function getReachability(phone) {
  const empty = { hasInbound: false, hasOutbound: false, lastInboundTs: 0, bestStatus: "", delivered: false, failed: false, lastError: null };
  const p = normPhone(phone);
  if (!p || !isConfigured()) return empty;
  try {
    const [convRaw, stArr, erArr] = await Promise.all([
      command(["GET", convKey(p)]),
      command(["HGETALL", statusKey(p)]),
      command(["HGETALL", errKey(p)]),
    ]);
    const conv = safeParse(convRaw, null) || {};
    // HGETALL comes back as a flat [field, value, field, value, …] array.
    const statuses = [];
    for (let i = 1; i < (stArr?.length || 0); i += 2) statuses.push(String(stArr[i] || ""));
    const rank = { read: 4, delivered: 3, sent: 2, failed: 1 };
    let bestStatus = "";
    for (const s of statuses) if ((rank[s] || 0) > (rank[bestStatus] || 0)) bestStatus = s;
    // Latest recorded send error, if any.
    let lastError = null;
    if (erArr && erArr.length >= 2) {
      lastError = safeParse(erArr[erArr.length - 1], null);
    }
    return {
      hasInbound: Number(conv.lastInboundTs) > 0,
      hasOutbound: Number(conv.lastOutboundTs) > 0 || statuses.length > 0,
      lastInboundTs: Number(conv.lastInboundTs) || 0,
      bestStatus,
      delivered: bestStatus === "delivered" || bestStatus === "read",
      failed: !!lastError || bestStatus === "failed",
      lastError,
    };
  } catch {
    return empty;
  }
}

// --- "Change address" capture state -----------------------------------------
// When a customer taps the ✏️ Change address button on order_confirmation_v2 we
// ask them to type their corrected address and remember WHICH order we're
// waiting on, keyed by their phone. The very next text they send is folded into
// that order's address (see autoReply.js). Self-expiring so an abandoned flow
// never traps a thread. Fail-safe: any KV hiccup just behaves as "not waiting".
const AWAIT_ADDR_TTL_S = 24 * 60 * 60; // 24h to reply with the new address
function awaitAddrKey(phone) {
  return `${PREFIX}await_addr:${normPhone(phone)}`;
}
async function setAwaitingAddress(phone, orderId) {
  if (!isConfigured() || !orderId) return false;
  try {
    await command(["SET", awaitAddrKey(phone), String(orderId), "EX", String(AWAIT_ADDR_TTL_S)]);
    return true;
  } catch {
    return false;
  }
}
async function getAwaitingAddress(phone) {
  if (!isConfigured()) return "";
  try {
    return (await command(["GET", awaitAddrKey(phone)])) || "";
  } catch {
    return "";
  }
}
async function clearAwaitingAddress(phone) {
  if (!isConfigured()) return;
  try {
    await command(["DEL", awaitAddrKey(phone)]);
  } catch {
    /* best-effort */
  }
}

// --- "Cancel / keep" decision state -----------------------------------------
// The ❌ Cancel button is now two-step: a tap does NOT cancel the order — we ask
// the customer to confirm, and remember WHICH order we're waiting on, keyed by
// phone. Their next "CANCEL" text actually cancels it (and sends the firm
// cancellation message); a "CONFIRM" keeps it. The same state is used when we
// detect conflicting taps (Confirm & Cancel) and ask the customer to clarify.
// Self-expiring so an abandoned flow never traps a thread. Fail-safe: any KV
// hiccup just behaves as "not waiting".
const AWAIT_CHOICE_TTL_S = 24 * 60 * 60; // 24h to reply CANCEL / CONFIRM
function awaitChoiceKey(phone) {
  return `${PREFIX}await_choice:${normPhone(phone)}`;
}
async function setAwaitingChoice(phone, orderId) {
  if (!isConfigured() || !orderId) return false;
  try {
    await command(["SET", awaitChoiceKey(phone), String(orderId), "EX", String(AWAIT_CHOICE_TTL_S)]);
    return true;
  } catch {
    return false;
  }
}
async function getAwaitingChoice(phone) {
  if (!isConfigured()) return "";
  try {
    return (await command(["GET", awaitChoiceKey(phone)])) || "";
  } catch {
    return "";
  }
}
async function clearAwaitingChoice(phone) {
  if (!isConfigured()) return;
  try {
    await command(["DEL", awaitChoiceKey(phone)]);
  } catch {
    /* best-effort */
  }
}

// --- Last button tap (for conflict detection) -------------------------------
// Remembers the customer's most recent order-confirmation button tap (intent +
// when), so a quick opposite tap — ✅ Confirm then ❌ Cancel, or vice-versa,
// within a few minutes — is recognised as CONFLICTING and handled by asking the
// customer to clarify instead of blindly acting on the last tap. Short-lived.
const LAST_TAP_TTL_S = 20 * 60; // 20 min window
function lastTapKey(phone) {
  return `${PREFIX}last_tap:${normPhone(phone)}`;
}
async function setLastTap(phone, intent) {
  if (!isConfigured() || !intent) return false;
  try {
    const val = JSON.stringify({ intent, at: Date.now() });
    await command(["SET", lastTapKey(phone), val, "EX", String(LAST_TAP_TTL_S)]);
    return true;
  } catch {
    return false;
  }
}
async function getLastTap(phone) {
  if (!isConfigured()) return null;
  try {
    const raw = await command(["GET", lastTapKey(phone)]);
    if (!raw) return null;
    const o = JSON.parse(raw);
    return o && o.intent ? o : null;
  } catch {
    return null;
  }
}
async function clearLastTap(phone) {
  if (!isConfigured()) return;
  try {
    await command(["DEL", lastTapKey(phone)]);
  } catch {
    /* best-effort */
  }
}

// --- WhatsApp-native review capture draft ------------------------------------
// After we send a review request, we remember (keyed by phone) that we're
// expecting the customer's review reply, and ACCUMULATE the pieces they send
// across messages — a rating, a few words, and a photo may arrive separately.
// The blob is { orderId, rating, body, photoMediaId, startedAt }. Self-expiring
// so an abandoned reply never traps the thread into "review mode". Fail-safe:
// any KV hiccup behaves as "no draft" (the message then flows to the AI path).
const REVIEW_DRAFT_TTL_S = 7 * 24 * 60 * 60; // 7 days to reply with the review
function reviewDraftKey(phone) {
  return `${PREFIX}review_draft:${normPhone(phone)}`;
}
async function setReviewDraft(phone, draft) {
  if (!isConfigured() || !draft) return false;
  try {
    await command(["SET", reviewDraftKey(phone), JSON.stringify(draft), "EX", String(REVIEW_DRAFT_TTL_S)]);
    return true;
  } catch {
    return false;
  }
}
async function getReviewDraft(phone) {
  if (!isConfigured()) return null;
  try {
    const raw = await command(["GET", reviewDraftKey(phone)]);
    if (!raw) return null;
    return typeof raw === "object" ? raw : JSON.parse(raw);
  } catch {
    return null;
  }
}
async function clearReviewDraft(phone) {
  if (!isConfigured()) return;
  try {
    await command(["DEL", reviewDraftKey(phone)]);
  } catch {
    /* best-effort */
  }
}

export {
  isConfigured,
  ingestWebhook,
  recordOutbound,
  getConversations,
  getMessages,
  getReachability,
  setAwaitingAddress,
  getAwaitingAddress,
  clearAwaitingAddress,
  setAwaitingChoice,
  getAwaitingChoice,
  clearAwaitingChoice,
  setLastTap,
  getLastTap,
  clearLastTap,
  setReviewDraft,
  getReviewDraft,
  clearReviewDraft,
  markRead,
  deleteMessage,
  deleteConversation,
  mergeDuplicates,
  authOk,
  authConfigured,
  keyFromRequest,
  normPhone,
  withinWindow,
  WINDOW_MS,
};
