/* Service worker do TR-069 Lab: so guarda a "casca" do app (HTML/JS/CSS/icones) para abrir rapido e
   mostrar a tela mesmo sem rede. Dados (/api/*) NUNCA sao guardados: sempre vem do servidor. */
const CACHE = 'tr069-lab-shell-v1';
const SHELL = ['/', '/app.js', '/app.css', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL).catch(() => {})).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request; const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (/^\/(api|report|speedtest)\//.test(url.pathname)) return;      // dados e relatorios: direto na rede
  // rede primeiro (o app muda com frequencia); sem rede, usa a copia guardada
  e.respondWith(fetch(req).then((res) => {
    if (res.ok && res.type === 'basic') { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
    return res;
  }).catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || (req.mode === 'navigate' ? caches.match('/') : Response.error()))));
});
