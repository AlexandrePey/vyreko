/* VYREKO : mise à jour automatique.
   Pages, styles et scripts : le réseau d'abord (la dernière version à chaque ouverture), la copie locale si hors connexion.
   Images et polices : la copie locale d'abord, rafraîchie en arrière-plan.
   Module de lecture des photos (lib/ocr) : téléchargé à la première utilisation, puis gardé. */
const CACHE = "vyreko-v24";
const CORE = ["./", "./index.html", "./ds.css", "./manifest.webmanifest", "./lib/supabase.js", "./fonts/inter.woff2", "./fonts/space-grotesk.woff2",
  "./brand/vyreko-horizontal-fond-sombre.png", "./brand/vyreko-monogramme.png", "./brand/intro-nom.png", "./brand/intro-slogan.png", "./brand/vyreko-icone-192.png"];
self.addEventListener("install", e => { self.skipWaiting(); e.waitUntil(caches.open(CACHE).then(c => c.addAll(CORE)).catch(() => {})); });
self.addEventListener("activate", e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener("fetch", e => {
  const r = e.request; if (r.method !== "GET" || new URL(r.url).origin !== location.origin) return;
  const path = new URL(r.url).pathname, asset = /\.(png|jpe?g|webp|woff2?)$/i.test(path);
  if (path.includes("/lib/ocr/")) {
    // Module de lecture des photos : lourd et figé, téléchargé une fois puis gardé.
    e.respondWith(caches.open(CACHE).then(c => c.match(r).then(hit => hit || fetch(r).then(res => { if (res.ok) c.put(r, res.clone()); return res; }))));
  } else if (asset) {
    e.respondWith(caches.open(CACHE).then(c => c.match(r).then(hit => {
      const net = fetch(r).then(res => { if (res.ok) c.put(r, res.clone()); return res; }).catch(() => hit);
      return hit || net;
    })));
  } else {
    e.respondWith(fetch(r, { cache: "no-cache" }).then(res => { if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(r, copy)); } return res; })
      .catch(() => caches.match(r).then(hit => hit || caches.match("./index.html"))));
  }
});

/* Rappels de séance : affiche la notification envoyée par le serveur, puis ouvre l'appli au bon écran */
self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { d = { body: e.data ? e.data.text() : "" }; }
  e.waitUntil(self.registration.showNotification(d.title || "VYREKO", {
    body: d.body || "",
    icon: "brand/vyreko-icone-192.png",
    badge: "brand/vyreko-badge-96.png",
    tag: /^Repos/.test(d.title || "") ? "vyreko-repos" : "vyreko-rappel",
    renotify: true,
    data: { url: d.url || "#aujourdhui" }
  }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const hash = (e.notification.data && e.notification.data.url) || "#aujourdhui";
  const target = new URL("index.html" + hash, self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
    for (const c of list) {
      if (c.url.startsWith(self.registration.scope)) {
        return c.focus().then((w) => (w && "navigate" in w ? w.navigate(target) : w)).catch(() => c);
      }
    }
    return self.clients.openWindow(target);
  }));
});
