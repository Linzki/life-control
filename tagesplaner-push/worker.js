/*
  Tagesplaner: Push-Dienst für den kostenlosen Cloudflare-Workers-Plan.
  - Speichert das Push-Abo und den Tagesplan in Workers KV (Bindung heißt "KV").
  - Ein Cron-Trigger "* * * * *" ruft scheduled() jede Minute auf und schickt fällige Mitteilungen.
  - Verschlüsselung (RFC 8291, aes128gcm) und VAPID-Signatur (RFC 8292) nur mit WebCrypto, ohne Bibliotheken.
  - Zeitzone Europe/Rome: Der Cron läuft in UTC, die Uhrzeiten im Plan sind Ortszeit.
*/

var TZ_NAME = 'Europe/Rome';
var WINDOW_MIN = 3;          // Nachholfenster: so viele Minuten nach der Zeit wird noch gesendet
var enc = new TextEncoder();

/* ---------- kleine Helfer ---------- */
function b64uEnc(buf) {
  var b = new Uint8Array(buf), s = '';
  for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64uDec(str) {
  str = String(str).replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  var s = atob(str), b = new Uint8Array(s.length);
  for (var i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
  return b;
}
function concat() {
  var n = 0, i;
  for (i = 0; i < arguments.length; i++) n += arguments[i].length;
  var out = new Uint8Array(n), o = 0;
  for (i = 0; i < arguments.length; i++) { out.set(arguments[i], o); o += arguments[i].length; }
  return out;
}
var CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};
function json(obj, status) {
  return new Response(JSON.stringify(obj), { status: status || 200, headers: Object.assign({ 'Content-Type': 'application/json' }, CORS) });
}

/* ---------- Zeit in Europe/Rome (ohne Intl, damit es wenig CPU kostet) ---------- */
function lastSunday(year, month) { // month 0-11, Tag des letzten Sonntags
  var d = new Date(Date.UTC(year, month + 1, 0));
  return d.getUTCDate() - d.getUTCDay();
}
function romeNow(ms) {
  var d = new Date(ms), y = d.getUTCFullYear();
  var start = Date.UTC(y, 2, lastSunday(y, 2), 1);   // letzter Sonntag im März, 01:00 UTC
  var end = Date.UTC(y, 9, lastSunday(y, 9), 1);     // letzter Sonntag im Oktober, 01:00 UTC
  var off = (ms >= start && ms < end) ? 2 : 1;       // Sommerzeit UTC+2, sonst UTC+1
  var l = new Date(ms + off * 3600000);
  var p = function (n) { return (n < 10 ? '0' : '') + n; };
  return { date: l.getUTCFullYear() + '-' + p(l.getUTCMonth() + 1) + '-' + p(l.getUTCDate()), min: l.getUTCHours() * 60 + l.getUTCMinutes() };
}

/* ---------- Schlüssel (VAPID), werden beim ersten Aufruf im KV angelegt ---------- */
var keyCache = null;
async function getKeys(env) {
  if (keyCache) return keyCache;
  var stored = await env.KV.get('keys', 'json');
  if (!stored) {
    var kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    stored = {
      priv: await crypto.subtle.exportKey('jwk', kp.privateKey),
      pub: b64uEnc(await crypto.subtle.exportKey('raw', kp.publicKey))
    };
    await env.KV.put('keys', JSON.stringify(stored));
  }
  var key = await crypto.subtle.importKey('jwk', stored.priv, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  keyCache = { key: key, pub: stored.pub, jwt: {} };
  return keyCache;
}

/* ---------- VAPID-Kopf ---------- */
async function vapidHeader(keys, endpoint) {
  var aud = new URL(endpoint).origin, now = Math.floor(Date.now() / 1000);
  var c = keys.jwt[aud];
  if (!c || c.exp - now < 3600) {
    var exp = now + 12 * 3600;
    var head = b64uEnc(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
    var claims = b64uEnc(enc.encode(JSON.stringify({ aud: aud, exp: exp, sub: 'mailto:push@example.com' })));
    var sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.key, enc.encode(head + '.' + claims));
    c = keys.jwt[aud] = { exp: exp, token: head + '.' + claims + '.' + b64uEnc(sig) };
  }
  return 'vapid t=' + c.token + ', k=' + keys.pub;
}

/* ---------- Verschlüsselung der Nachricht (RFC 8291, aes128gcm) ---------- */
async function hkdf(salt, ikm, info, len) {
  var k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: salt, info: info }, k, len * 8));
}
async function encryptPayload(payload, uaPublicB64, authB64, test) {
  var uaPub = b64uDec(uaPublicB64), auth = b64uDec(authB64);
  var asPriv, asPubRaw;
  if (test) { asPriv = test.asPriv; asPubRaw = test.asPubRaw; }
  else {
    var kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    asPriv = kp.privateKey;
    asPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  }
  var uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  var secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, asPriv, 256));
  var keyInfo = concat(enc.encode('WebPush: info\0'), uaPub, asPubRaw);
  var ikm = await hkdf(auth, secret, keyInfo, 32);
  var salt = test ? test.salt : crypto.getRandomValues(new Uint8Array(16));
  var cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  var nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  var plain = concat(enc.encode(payload), new Uint8Array([2]));  // 0x02 = letzter Block
  var aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  var cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, plain));
  var rs = new Uint8Array([0, 0, 16, 0]);                          // Blockgröße 4096
  return concat(salt, rs, new Uint8Array([asPubRaw.length]), asPubRaw, cipher);
}

/* ---------- Eine Push-Nachricht senden ---------- */
async function sendPush(env, sub, msg) {
  var keys = await getKeys(env);
  var body = await encryptPayload(JSON.stringify(msg), sub.keys.p256dh, sub.keys.auth);
  var res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      'Authorization': await vapidHeader(keys, sub.endpoint),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      'TTL': '120',
      'Urgency': 'high'
    },
    body: body
  });
  return res.status;
}

/* ---------- Zustand im KV: { sub, items, sent } ---------- */
async function getState(env) { return (await env.KV.get('state', 'json')) || { sub: null, items: [], sent: [] }; }
function putState(env, st) { return env.KV.put('state', JSON.stringify(st)); }

/* ---------- HTTP-Schnittstelle für die App ---------- */
export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    var url = new URL(request.url), path = url.pathname;
    try {
      if (request.method === 'GET' && path === '/vapid') return json({ pub: (await getKeys(env)).pub });
      if (request.method === 'GET') return json({ ok: true, dienst: 'Tagesplaner Push' });
      if (request.method !== 'POST') return json({ error: 'Methode nicht erlaubt' }, 405);
      var data = await request.json();
      var st = await getState(env);

      if (path === '/subscribe') {
        if (!data.sub || !data.sub.endpoint || !data.sub.keys) return json({ error: 'Abo fehlt' }, 400);
        st.sub = { endpoint: data.sub.endpoint, keys: { p256dh: data.sub.keys.p256dh, auth: data.sub.keys.auth } };
        await putState(env, st);
        return json({ ok: true });
      }
      // Alles Weitere braucht die Adresse des Abos als "Passwort" (sie ist lang und geheim).
      if (!st.sub || data.endpoint !== st.sub.endpoint) return json({ error: 'Nicht angemeldet' }, 401);

      if (path === '/plan') {
        var items = (data.items || []).slice(0, 400).map(function (i) {
          return { d: String(i.date), a: i.at | 0, k: String(i.k || 'b'), t: String(i.title || '').slice(0, 120), b: String(i.body || '').slice(0, 160) };
        });
        st.items = items;
        await putState(env, st);
        return json({ ok: true, anzahl: items.length });
      }
      if (path === '/test') {
        var code = await sendPush(env, st.sub, { title: 'Test-Mitteilung', body: 'So melden sich deine Zeitblöcke.', tag: 'test' });
        return json({ ok: code >= 200 && code < 300, status: code });
      }
      if (path === '/unsubscribe') {
        st = { sub: null, items: [], sent: [] };
        await putState(env, st);
        return json({ ok: true });
      }
      return json({ error: 'Unbekannt' }, 404);
    } catch (e) {
      return json({ error: String(e && e.message || e) }, 500);
    }
  },

  /* ---------- Jede Minute: Fälliges senden ---------- */
  async scheduled(event, env) {
    var st = await getState(env);
    if (!st.sub || !st.items.length) return;
    var now = romeNow(event.scheduledTime || Date.now());
    var due = st.items.filter(function (i) {
      return i.d === now.date && i.a <= now.min && i.a > now.min - WINDOW_MIN && st.sent.indexOf(i.d + '|' + i.a + '|' + i.k + '|' + i.t) < 0;
    });
    if (!due.length) return;
    due.sort(function (x, y) { return x.k === y.k ? x.a - y.a : (x.k === 'b' ? -1 : 1); });   // Zeitblock vor Trinken
    var first = due[0], rest = due.slice(1);
    var msg = {
      title: first.t,
      body: rest.length ? rest.map(function (i) { return i.t; }).join(' · ') : first.b,
      tag: first.k === 'd' && !rest.length ? 'drink' : 'block'
    };
    var code = await sendPush(env, st.sub, msg);
    if (code === 404 || code === 410) { st.sub = null; st.items = []; }   // Abo ist abgelaufen
    st.sent = st.sent.filter(function (k) { return k.indexOf(now.date) === 0; })
      .concat(due.map(function (i) { return i.d + '|' + i.a + '|' + i.k + '|' + i.t; }));
    await putState(env, st);
  }
};
