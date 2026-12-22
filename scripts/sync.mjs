// Hourly sync: pulls GibShip orders + Meta ad spend, encrypts with APP_PASSWORD,
// and writes site/data.enc.json. Runs inside GitHub Actions (secrets never leave GitHub).
//
// Env (GitHub secrets / variables):
//   APP_PASSWORD     required  password that unlocks the app
//   GIBSHIP_API_KEY  optional  gsk_live_... key with "orders:read"
//   META_TOKEN       optional  Meta token with ads_read
//   META_ACCOUNTS    optional  comma list of ad account ids (act_123,456); default = all accounts the token sees
//   META_API_VERSION optional  default v26.0
//   SINCE            optional  first day to load, default 2026-10-01
import { webcrypto as crypto } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';

const env = process.env;
const SINCE = env.SINCE || '2026-10-01';
const TODAY = new Date().toISOString().slice(0, 10);
const errors = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function getJSON(url, headers = {}, tries = 4) {
  for (let i = 0; i < tries; i++) {
    if (/graph\.facebook\.com/.test(url)) await sleep(300 + Math.random() * 400); // pace Meta calls, never burst
    const r = await fetch(url, { headers });
    if (r.status === 429 || r.status >= 500) {
      const wait = Number(r.headers.get('retry-after')) || 5 * (i + 1);
      await sleep(wait * 1000);
      continue;
    }
    const text = await r.text();
    let body;
    try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 200) }; }
    if (!r.ok) {
      const msg = (body && (body.error?.message || body.error || body.message)) || r.statusText;
      const e = body && body.error && typeof body.error === 'object' ? body.error : null;
      const extra = e ? ` [code ${e.code}${e.error_subcode ? '/' + e.error_subcode : ''} ${e.type || ''}]` : '';
      const usage = r.headers.get('x-app-usage') || r.headers.get('x-business-use-case-usage') || r.headers.get('x-ad-account-usage');
      if (e) console.log('META_ERR', JSON.stringify({ code: e.code, sub: e.error_subcode, type: e.type, usage: usage && usage.slice(0, 200) }));
      throw new Error(`HTTP ${r.status}: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}${extra}`.slice(0, 340));
    }
    return body;
  }
  throw new Error('Too many retries');
}

// ---------- GibShip ----------
const CITY_KEYS = /^(city|ville|locality|localite|zone|region|wilaya|town)$/i;
function slimOrder(o) {
  const out = {
    id: o.id, ref: o.ref, ext: o.externalId, status: o.status, tenant: o.tenant,
    price: o.price, deliveryPrice: o.deliveryPrice,
    lines: (o.lines || []).map(l => ({ sku: String(l.sku ?? ''), qty: l.quantity, price: l.price })),
    createdAt: o.createdAt, acceptedAt: o.acceptedAt, deliveredAt: o.deliveredAt,
    returnedAt: o.returnedAt, updatedAt: o.updatedAt,
  };
  if (!out.lines.length && o.sku) out.lines = [{ sku: String(o.sku), qty: 1, price: o.price }];
  for (const [k, v] of Object.entries(o)) {
    if (CITY_KEYS.test(k) && v) out.city = typeof v === 'object' ? (v.name || v.nom || '') : String(v);
  }
  return out;
}

async function gibshipOrders() {
  if (!env.GIBSHIP_API_KEY) { errors.push('GibShip: no API key set yet'); return []; }
  const headers = { Authorization: `Bearer ${env.GIBSHIP_API_KEY}` };
  const base = 'https://api-int.gibship.com/api/v1/orders';
  const all = new Map();
  let cursor = null, pages = 0;
  do {
    const q = new URLSearchParams({ updatedSince: `${SINCE}T00:00:00Z`, limit: '500' });
    if (cursor) q.set('cursor', cursor);
    const body = await getJSON(`${base}?${q}`, headers);
    for (const o of body.orders || []) all.set(o.id, slimOrder(o));
    cursor = body.nextCursor;
    pages++;
    if (pages > 200) break;
    if (cursor) await sleep(1100); // stay under 60 req/min
  } while (cursor);
  return [...all.values()];
}

// ---------- Meta ----------
async function metaSpend(deep = true) {
  if (!env.META_TOKEN) { errors.push('Meta: no token set yet'); return { accounts: [], rows: [] }; }
  const v = env.META_API_VERSION || 'v26.0';
  const G = `https://graph.facebook.com/${v}`;
  const tok = `access_token=${encodeURIComponent(env.META_TOKEN)}`;
  let accounts = [];
  if (env.META_ACCOUNTS) {
    for (const raw of env.META_ACCOUNTS.split(',').map(s => s.trim()).filter(Boolean)) {
      const id = raw.startsWith('act_') ? raw : `act_${raw}`;
      try {
        const a = await getJSON(`${G}/${id}?fields=name,currency,timezone_name&${tok}`);
        accounts.push({ id, name: a.name, currency: a.currency, tz: a.timezone_name });
      } catch (e) { errors.push(`Meta account ${id}: ${e.message}`); }
    }
  } else {
    let url = `${G}/me/adaccounts?fields=name,currency,timezone_name,amount_spent&limit=100&${tok}`;
    while (url) {
      const b = await getJSON(url);
      for (const a of b.data || []) {
        if (Number(a.amount_spent) > 0) accounts.push({ id: a.id, name: a.name, currency: a.currency, tz: a.timezone_name });
      }
      url = b.paging?.next || null;
    }
  }
  const rows = [];
  for (const acc of accounts) {
    try {
      const range = encodeURIComponent(JSON.stringify({ since: SINCE, until: TODAY }));
      let url = `${G}/${acc.id}/insights?level=campaign&time_increment=1&time_range=${range}` +
        `&fields=campaign_id,campaign_name,spend,impressions,reach,inline_link_clicks,actions,video_thruplay_watched_actions&limit=500&${tok}`;
      while (url) {
        const b = await getJSON(url);
        for (const r of b.data || []) {
          const purch = (r.actions || []).find(a => a.action_type === 'offsite_conversion.fb_pixel_purchase' || a.action_type === 'purchase');
          const act = t => { const a = (r.actions || []).find(x => x.action_type === t); return a ? Number(a.value) : 0; };
          rows.push({
            d: r.date_start, acc: acc.id, cid: r.campaign_id, c: r.campaign_name,
            spend: Number(r.spend || 0), imp: Number(r.impressions || 0), reach: Number(r.reach || 0),
            clicks: Number(r.inline_link_clicks || 0), purch: purch ? Number(purch.value) : 0,
            lpv: act('landing_page_view'), v3: act('video_view'), tp: Number(((r.video_thruplay_watched_actions || [])[0] || {}).value || 0), ic: act('offsite_conversion.fb_pixel_initiate_checkout') || act('initiate_checkout'),
          });
        }
        url = b.paging?.next || null;
      }
    } catch (e) { errors.push(`Meta insights ${acc.name || acc.id}: ${e.message}`); }
  }
  const camps = [];
  for (const acc of accounts) {
    try {
      let url = `${G}/${acc.id}/campaigns?fields=id,name,effective_status,daily_budget&limit=200&${tok}`;
      while (url) {
        const b = await getJSON(url);
        for (const c of b.data || []) camps.push({ id: c.id, acc: acc.id, name: c.name, st: c.effective_status, bud: c.daily_budget ? Number(c.daily_budget) / 100 : null, cbo: !!c.daily_budget });
        url = b.paging?.next || null;
      }
    } catch (e) { errors.push(`Meta campaigns ${acc.name || acc.id}: ${e.message}`); }
    try { // ad-set budgets (campaigns with ad-set level budget have none on the campaign)
      let url = `${G}/${acc.id}/adsets?fields=campaign_id,daily_budget,effective_status&limit=200&${tok}`;
      while (url) {
        const b = await getJSON(url);
        for (const a of b.data || []) { if (a.effective_status !== 'ACTIVE' || !a.daily_budget) continue; const c = camps.find(x => x.id === a.campaign_id); if (c && !c.cbo) c.abud = (c.abud || 0) + Number(a.daily_budget) / 100; }
        url = b.paging?.next || null;
      }
    } catch (e) { errors.push(`Meta adsets ${acc.name || acc.id}: ${e.message}`); }
  }
  for (const c of camps) { if (c.bud == null && c.abud) c.bud = c.abud; delete c.abud; }
  if (!deep) return { accounts, rows, camps };
  // ad set + ad level (last 45 days only, to keep the data small)
  const since2 = (() => { const d = new Date(TODAY + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - 45); const x = d.toISOString().slice(0, 10); return x > SINCE ? x : SINCE; })();
  const sets = [], ads = [], srows = [], arows = [];
  const mk = (r, extra) => {
    const act = t => { const a = (r.actions || []).find(x => x.action_type === t); return a ? Number(a.value) : 0; };
    const purch = (r.actions || []).find(a => a.action_type === 'offsite_conversion.fb_pixel_purchase' || a.action_type === 'purchase');
    return { d: r.date_start, ...extra, spend: Number(r.spend || 0), imp: Number(r.impressions || 0), reach: Number(r.reach || 0), clicks: Number(r.inline_link_clicks || 0), purch: purch ? Number(purch.value) : 0, lpv: act('landing_page_view'), v3: act('video_view'), tp: Number(((r.video_thruplay_watched_actions || [])[0] || {}).value || 0) };
  };
  for (const acc of accounts) {
    const range = encodeURIComponent(JSON.stringify({ since: since2, until: TODAY }));
    const f = 'spend,impressions,reach,inline_link_clicks,actions,video_thruplay_watched_actions';
    const pull = async (path, fn, label) => { try { let url = path; while (url) { const b = await getJSON(url); for (const r of b.data || []) fn(r); url = b.paging?.next || null; } } catch (e) { errors.push(`Meta ${label} ${acc.name || acc.id}: ${e.message}`); } };
    await pull(`${G}/${acc.id}/adsets?fields=id,name,campaign_id,effective_status,daily_budget&limit=200&${tok}`, r => sets.push({ id: r.id, cid: r.campaign_id, name: r.name, st: r.effective_status, bud: r.daily_budget ? Number(r.daily_budget) / 100 : null }), 'adset list');
    await pull(`${G}/${acc.id}/ads?fields=id,name,adset_id,campaign_id,effective_status&limit=200&${tok}`, r => ads.push({ id: r.id, sid: r.adset_id, cid: r.campaign_id, name: r.name, st: r.effective_status }), 'ad list');
    await pull(`${G}/${acc.id}/insights?level=adset&time_increment=1&time_range=${range}&fields=adset_id,campaign_id,${f}&limit=500&${tok}`, r => srows.push(mk(r, { sid: r.adset_id, cid: r.campaign_id })), 'adset insights');
    await pull(`${G}/${acc.id}/insights?level=ad&time_increment=1&time_range=${range}&fields=ad_id,adset_id,campaign_id,${f}&limit=500&${tok}`, r => arows.push(mk(r, { aid: r.ad_id, sid: r.adset_id, cid: r.campaign_id })), 'ad insights');
  }
  return { accounts, rows, camps, sets, ads, srows, arows };
}

// ---------- encryption ----------
export async function decrypt(o, password) {
  const dec = new TextDecoder(), buf = s => Buffer.from(s, 'base64');
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: buf(o.salt), iterations: o.iter, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const pt = Buffer.from(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: buf(o.iv) }, key, buf(o.ct)));
  return JSON.parse(dec.decode(o.gz ? gunzipSync(pt) : pt));
}
async function loadPrevious() {
  try {
    const repo = env.GITHUB_REPOSITORY || 'BahaKhmeissi/mr-profit', [o, r] = repo.split('/');
    const res = await fetch(`https://${o.toLowerCase()}.github.io/${r}/data.enc.json?t=${Date.now()}`);
    if (!res.ok) return null;
    return await decrypt(await res.json(), env.APP_PASSWORD);
  } catch { return null; }
}

export async function encrypt(obj, password, iter = 200000) {
  const enc = new TextEncoder();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const plain = gzipSync(Buffer.from(JSON.stringify(obj)));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
  const b64 = u => Buffer.from(u).toString('base64');
  return { v: 1, kdf: 'PBKDF2-SHA256', iter, salt: b64(salt), iv: b64(iv), gz: true, ct: b64(ct) };
}

async function main() {
  if (!env.APP_PASSWORD || env.APP_PASSWORD.length < 8) {
    throw new Error('APP_PASSWORD secret is missing or shorter than 8 characters');
  }
  let orders = [], meta = { accounts: [], rows: [] };
  try { orders = await gibshipOrders(); } catch (e) { errors.push(`GibShip: ${e.message}`); }
  const prev = await loadPrevious();
  const pm = prev && prev.meta, now = Date.now(), MIN = 60000;
  const blocked = pm && pm.blockedAt && now - pm.blockedAt < 180 * MIN && !env.FORCE_META;
  // Meta: campaign-level spend only (light). Automatic runs refresh it at most every 30 min; a manual run always does.
  const metaDue = env.META_MANUAL || env.FORCE_META || !pm || !pm.pulledAt || now - pm.pulledAt > 30 * MIN;
  if (!metaDue) {
    // not due yet: keep the last Meta data
    meta = pm ? { ...pm } : { accounts: [], rows: [] };
    delete meta.stale;
  } else if (blocked) {
    meta = { ...pm, stale: true };
    errors.push(`Meta paused: access was blocked, next try ${new Date(pm.blockedAt + 180 * MIN).toISOString().slice(11, 16)} UTC (spend shown is from the last good sync)`);
  } else {
    const n0 = errors.length;
    try { meta = await metaSpend(false); } catch (e) { errors.push(`Meta: ${e.message}`); }
    const failed = !meta.accounts.length && errors.length > n0;
    if (failed) {
      const hardBlock = errors.some(e => /code 200|code 190|code 4\b|code 17\b|code 32\b|code 613/.test(e) || /blocked/i.test(e));
      if (pm) meta = { ...pm, stale: true, blockedAt: hardBlock ? now : pm.blockedAt };
      else if (hardBlock) meta = { accounts: [], rows: [], blockedAt: now };
    } else if (meta.accounts.length) {
      meta.pulledAt = now;
    }
  }
  let config = null;
  try { if (existsSync('config/products.json')) config = JSON.parse(readFileSync('config/products.json', 'utf8')); }
  catch (e) { errors.push('config/products.json is not valid JSON: ' + e.message); }
  // AdScout page: decrypted with the ADS_PASSCODE secret, then published inside this payload
  // (so it opens with the app password). Without the secret, keep what the last sync had.
  let adscout = prev && prev.adscout || null;
  try {
    if (env.ADS_PASSCODE && existsSync('site/adscout.enc.json')) {
      const o = JSON.parse(readFileSync('site/adscout.enc.json', 'utf8')), buf = s => Buffer.from(s, 'base64');
      const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.ADS_PASSCODE), 'PBKDF2', false, ['deriveKey']);
      const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: buf(o.salt), iterations: o.iter, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
      adscout = new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: buf(o.iv) }, key, buf(o.ct)));
    }
  } catch (e) { errors.push('AdScout: ' + e.message); }
  const payload = { syncedAt: new Date().toISOString(), since: SINCE, orders, meta, errors, config, adscout };
  const out = await encrypt(payload, env.APP_PASSWORD);
  mkdirSync('site', { recursive: true });
  writeFileSync('site/data.enc.json', JSON.stringify(out));
  console.log(`orders=${orders.length} metaRows=${meta.rows.length} accounts=${meta.accounts.length} errors=${errors.length}`);
  for (const e of errors) console.log('WARN', e.replace(/access_token=[^&\s]+/g, 'access_token=***'));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(e => { console.error(e.message); process.exit(1); });
}
