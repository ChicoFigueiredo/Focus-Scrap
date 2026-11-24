/*
 * Service worker do painel. Só cuida da "casca": a página e os ícones.
 *
 * - "/"            → rede primeiro; sem rede, a última versão guardada. A fila
 *                    de sincronização da página (localStorage) segura o que for
 *                    marcado offline e manda quando a rede voltar.
 * - /pwa/*         → cache primeiro (mudam só com nova versão deste arquivo).
 * - todo o resto   → não passa por aqui: /api, /media (vídeo com Range),
 *                    legendas e transcrições vão direto para a rede. Guardar
 *                    vídeo de gigabytes no cache do navegador não é o papel disto.
 *
 * Trocar VERSAO descarta o cache antigo na ativação.
 */
const VERSAO = 'focus-v1';
const CASCA = ['/', '/pwa/manifest.webmanifest', '/pwa/icone-192.png', '/pwa/icone-512.png', '/pwa/icone.svg'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSAO).then((c) => c.addAll(CASCA)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((ks) => Promise.all(ks.filter((k) => k !== VERSAO).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;

  if (url.pathname === '/') {
    e.respondWith(
      fetch(e.request)
        .then((r) => { if (r.ok) caches.open(VERSAO).then((c) => c.put('/', r.clone())); return r; })
        .catch(() => caches.match('/')),
    );
    return;
  }
  if (url.pathname.startsWith('/pwa/')) {
    e.respondWith(caches.match(e.request).then((r) => r || fetch(e.request)));
  }
});
