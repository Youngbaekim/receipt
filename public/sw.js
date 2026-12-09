// YB-Receipt 서비스 워커 — 인터넷이 없어도 앱 화면이 열리도록 파일을 기기에 보관
// 영수증 데이터는 Firestore가 따로 기기에 보관하므로 여기서는 다루지 않음
const VERSION = 'v0.8.0';
const SHELL = `ybr-shell-${VERSION}`;
const EXT = 'ybr-ext-v1'; // 글꼴(외부 파일)
const SCOPE = self.registration.scope; // https://…/yb-receipt/

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(SHELL).then((c) =>
      c.addAll([SCOPE, `${SCOPE}manifest.webmanifest`, `${SCOPE}icons/icon.svg`, `${SCOPE}icons/icon-192.png`])
    )
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k.startsWith('ybr-shell-') && k !== SHELL).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('message', (e) => {
  if (e.data === 'skipWaiting') self.skipWaiting();
});

const isExt = (url) =>
  url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com' ||
  (url.hostname === 'cdn.jsdelivr.net' && url.pathname.includes('pretendard'));

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);

  // 휴대폰 음성 녹음 앱에서 '공유 → YB영수증' — 파일을 잠시 보관하고 앱을 ?share=audio 로 엶
  if (req.method === 'POST' && url.href === `${SCOPE}share-audio`) {
    e.respondWith((async () => {
      try {
        const fd = await req.formData();
        const f = fd.getAll('audio').find((x) => x && typeof x === 'object' && x.size);
        if (f) {
          const c = await caches.open('ybr-share');
          await c.put(`${SCOPE}__shared-audio`, new Response(f, { headers: {
            'content-type': f.type || 'audio/mp4', 'x-name': encodeURIComponent(f.name || '녹음.m4a'), 'x-mtime': String(f.lastModified || Date.now()),
          } }));
        }
      } catch (err) { /* 앱에서 '찾지 못함'으로 안내 */ }
      return Response.redirect(`${SCOPE}?share=audio`, 303);
    })());
    return;
  }
  if (req.method !== 'GET') return;

  if (isExt(url)) {
    e.respondWith(
      caches.open(EXT).then(async (c) => {
        const hit = await c.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok || res.type === 'opaque') c.put(req, res.clone()).catch(() => {});
        return res;
      })
    );
    return;
  }

  if (url.origin !== self.location.origin || !req.url.startsWith(SCOPE)) return;

  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          if (res.ok) caches.open(SHELL).then((c) => c.put(SCOPE, copy));
          return res;
        })
        .catch(() => caches.match(SCOPE))
    );
    return;
  }

  e.respondWith(
    caches.match(req).then(
      (hit) =>
        hit ||
        fetch(req).then((res) => {
          const copy = res.clone();
          if (res.ok) caches.open(SHELL).then((c) => c.put(req, copy));
          return res;
        })
    )
  );
});
