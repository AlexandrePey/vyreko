// VYREKO : envoi des rappels de séance (Web Push, chiffrement aes128gcm, RFC 8291 + VAPID RFC 8292).
// Appelée toutes les 5 minutes par la base (pg_cron), avec la liste des rappels à envoyer.
// Aucune dépendance : uniquement Web Crypto et fetch.
//
// Secrets à créer dans Supabase (Edge Functions > Secrets) :
//   VAPID_PRIVATE_KEY : la clé privée au format JWK (texte JSON)
//   CRON_TOKEN        : le jeton partagé avec la base

type Msg = { endpoint: string; p256dh: string; auth: string; title: string; body: string; url?: string };

const enc = new TextEncoder();
const b64u = (b: ArrayBuffer | Uint8Array) => {
  const u = b instanceof Uint8Array ? b : new Uint8Array(b);
  let s = "";
  for (const x of u) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const unb64u = (s: string) => {
  const t = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(t + "===".slice((t.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
const cat = (...a: Uint8Array[]) => {
  const out = new Uint8Array(a.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of a) { out.set(x, o); o += x.length; }
  return out;
};
async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
}

// Chiffre le message pour un abonnement (Content-Encoding: aes128gcm)
export async function encrypt(payload: string, p256dh: string, auth: string) {
  const ua = unb64u(p256dh), secret = unb64u(auth);
  const uaKey = await crypto.subtle.importKey("raw", ua, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const as = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair;
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", as.publicKey));
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(secret, shared, cat(enc.encode("WebPush: info\0"), ua, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, cat(enc.encode(payload), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]); // taille d'enregistrement : 4096
  return cat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}

// En-tête d'autorisation VAPID (jeton ES256 signé avec la clé privée)
const jwtCache = new Map<string, { h: string; exp: number }>();
export async function vapid(endpoint: string, jwkText: string, contact: string) {
  const aud = new URL(endpoint).origin, now = Math.floor(Date.now() / 1000);
  const hit = jwtCache.get(aud);
  if (hit && hit.exp - now > 3600) return hit.h;
  const jwk = JSON.parse(jwkText);
  const key = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, d: jwk.d, ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const exp = now + 12 * 3600;
  const unsigned = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" }))) + "." + b64u(enc.encode(JSON.stringify({ aud, exp, sub: contact })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(unsigned));
  const pub = b64u(cat(new Uint8Array([4]), unb64u(jwk.x), unb64u(jwk.y)));
  const h = `vapid t=${unsigned}.${b64u(sig)}, k=${pub}`;
  jwtCache.set(aud, { h, exp });
  return h;
}

export async function buildRequest(m: Msg, jwkText: string, contact: string) {
  const body = await encrypt(JSON.stringify({ title: m.title, body: m.body, url: m.url || "#aujourdhui" }), m.p256dh, m.auth);
  return {
    url: m.endpoint,
    init: {
      method: "POST",
      headers: {
        "Authorization": await vapid(m.endpoint, jwkText, contact),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        "TTL": "10800",
        "Urgency": "normal",
      },
      body,
    },
  };
}

export async function sendAll(messages: Msg[], env: { jwk: string; contact: string }, doFetch = fetch) {
  const res = await Promise.allSettled(messages.slice(0, 500).map(async (m) => {
    const r = await buildRequest(m, env.jwk, env.contact);
    const out = await doFetch(r.url, r.init);
    let raison = "";
    if (out.status >= 300 && typeof out.text === "function") raison = (await out.text().catch(() => "")).slice(0, 200);
    return { status: out.status, endpoint: m.endpoint, raison };
  }));
  const ok = res.filter((r) => r.status === "fulfilled" && r.value.status < 300).length;
  const expires = res.flatMap((r) => r.status === "fulfilled" && (r.value.status === 404 || r.value.status === 410) ? [r.value.endpoint] : []);
  const erreurs = res.flatMap((r) => r.status === "rejected" ? [String(r.reason)] : r.value.status >= 300 && r.value.status !== 404 && r.value.status !== 410 ? [`${r.value.status} ${r.value.raison}`.trim()] : []);
  return { total: messages.length, envoyes: ok, expires, erreurs };
}

// @ts-ignore : Deno n'existe que sur Supabase
if (typeof Deno !== "undefined") {
  // @ts-ignore
  Deno.serve(async (req: Request) => {
    // @ts-ignore
    const token = Deno.env.get("CRON_TOKEN") || "", jwk = Deno.env.get("VAPID_PRIVATE_KEY") || "", contact = Deno.env.get("VAPID_CONTACT") || "https://alexandrepey.github.io/vyreko/";
    if (!token || req.headers.get("x-vyreko-token") !== token) return new Response("Accès refusé", { status: 401 });
    if (!jwk) return new Response("Secret VAPID_PRIVATE_KEY manquant", { status: 500 });
    const data = await req.json().catch(() => ({}));
    const r = await sendAll(Array.isArray(data.messages) ? data.messages : [], { jwk, contact });
    console.log(JSON.stringify(r));
    return Response.json(r);
  });
}
