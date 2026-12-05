/* eslint-disable */

const BUILD_VERSION = '9fdc4078eb88'
const CACHE_NAME = 'chatai-assets-' + BUILD_VERSION
const BASE = '/chatai'
const PRECACHE = [
    "/chatai/_next/static/GwN1241GgFUf0MLIwvDOs/_buildManifest.js",
    "/chatai/_next/static/GwN1241GgFUf0MLIwvDOs/_clientMiddlewareManifest.json",
    "/chatai/_next/static/GwN1241GgFUf0MLIwvDOs/_ssgManifest.js",
    "/chatai/_next/static/chunks/0230fd435af29d7b.js",
    "/chatai/_next/static/chunks/076e5e94e8f34414.js",
    "/chatai/_next/static/chunks/0a92ffdb8eed566e.js",
    "/chatai/_next/static/chunks/0c5ed3ae3e630310.js",
    "/chatai/_next/static/chunks/112504e57d154396.js",
    "/chatai/_next/static/chunks/14699b210a416501.js",
    "/chatai/_next/static/chunks/1503555e6312795e.js",
    "/chatai/_next/static/chunks/1cbccc39b319e66a.js",
    "/chatai/_next/static/chunks/1ecc3aa3a335dc27.js",
    "/chatai/_next/static/chunks/1fe823da12f16ddf.js",
    "/chatai/_next/static/chunks/209569f6bf013b20.js",
    "/chatai/_next/static/chunks/21ca2f38f43f2ac4.js",
    "/chatai/_next/static/chunks/279a6bb438291ce1.js",
    "/chatai/_next/static/chunks/2859f476bcae8cb4.js",
    "/chatai/_next/static/chunks/29a81f05d43ab53e.js",
    "/chatai/_next/static/chunks/35f2c114b1e4882f.js",
    "/chatai/_next/static/chunks/36bf899908015437.js",
    "/chatai/_next/static/chunks/375c3f5960b0800b.js",
    "/chatai/_next/static/chunks/3f1a724c60cc37d9.js",
    "/chatai/_next/static/chunks/3fb9b23d47cecde2.js",
    "/chatai/_next/static/chunks/40508046d7a7d887.js",
    "/chatai/_next/static/chunks/47a5084af869604d.js",
    "/chatai/_next/static/chunks/4a421552e1261bda.js",
    "/chatai/_next/static/chunks/4db7d612bf3897a3.css",
    "/chatai/_next/static/chunks/54b05dc783edec52.js",
    "/chatai/_next/static/chunks/557b01c5cbf4abd8.js",
    "/chatai/_next/static/chunks/56399bc5a1bc13b5.js",
    "/chatai/_next/static/chunks/56bcb5ba950d90d8.js",
    "/chatai/_next/static/chunks/58b948bd95608675.js",
    "/chatai/_next/static/chunks/58e932b45f630de2.js",
    "/chatai/_next/static/chunks/59c4b45d3dac76de.js",
    "/chatai/_next/static/chunks/61c724224b5269fe.js",
    "/chatai/_next/static/chunks/61cea0e84817836a.js",
    "/chatai/_next/static/chunks/63b77121fd018343.js",
    "/chatai/_next/static/chunks/647ad35edf429aa2.js",
    "/chatai/_next/static/chunks/6c9f92cb3186ba77.js",
    "/chatai/_next/static/chunks/6d7fc8be57303293.js",
    "/chatai/_next/static/chunks/6eb13248133d59b4.js",
    "/chatai/_next/static/chunks/7351f459dcc3b3a6.js",
    "/chatai/_next/static/chunks/7c580161e64a7ba7.js",
    "/chatai/_next/static/chunks/7f451ff473fd9d73.js",
    "/chatai/_next/static/chunks/8779b62435abc032.js",
    "/chatai/_next/static/chunks/884d8f7d950e77aa.js",
    "/chatai/_next/static/chunks/8fc1bb4ca179bba9.js",
    "/chatai/_next/static/chunks/920ddcad96e11999.css",
    "/chatai/_next/static/chunks/96d2c3fb175f3b87.js",
    "/chatai/_next/static/chunks/9a5faa63b18e575f.js",
    "/chatai/_next/static/chunks/9b2c5451f0b67975.js",
    "/chatai/_next/static/chunks/9f46749ac97b863a.js",
    "/chatai/_next/static/chunks/9fff598023e829b6.js",
    "/chatai/_next/static/chunks/a6dad97d9634a72d.js",
    "/chatai/_next/static/chunks/a6dad97d9634a72d.js.map",
    "/chatai/_next/static/chunks/abe4f1a18980ff7d.js",
    "/chatai/_next/static/chunks/ad79c163e35a263c.js",
    "/chatai/_next/static/chunks/af4b6c2985af6037.js",
    "/chatai/_next/static/chunks/bf728d22cf07951e.js",
    "/chatai/_next/static/chunks/c0a3045fcacf53e6.js",
    "/chatai/_next/static/chunks/c0abee5f32d0dc6d.js",
    "/chatai/_next/static/chunks/c37377ce197afcd2.js",
    "/chatai/_next/static/chunks/c476a887dc6cc71d.js",
    "/chatai/_next/static/chunks/cb29c8a25b480c12.js",
    "/chatai/_next/static/chunks/d75a27f7363a0195.js",
    "/chatai/_next/static/chunks/d780a31358f066f8.js",
    "/chatai/_next/static/chunks/dbb6e8ef262c0dc2.js",
    "/chatai/_next/static/chunks/df4544722e95f73a.js",
    "/chatai/_next/static/chunks/e22f627f748fbac3.js",
    "/chatai/_next/static/chunks/e48a3c9220773727.js",
    "/chatai/_next/static/chunks/e5099139b499f111.js",
    "/chatai/_next/static/chunks/f1936ae38ee2ac3a.js",
    "/chatai/_next/static/chunks/f79f7ae0c32f025b.js",
    "/chatai/_next/static/chunks/f915ddb244ad2c4e.js",
    "/chatai/_next/static/chunks/f998501b0cc15cd8.js",
    "/chatai/_next/static/chunks/fb544d23c21b94ed.js",
    "/chatai/_next/static/chunks/ff1a16fafef87110.js",
    "/chatai/_next/static/chunks/ffc6f60fe91ac0a9.js",
    "/chatai/_next/static/chunks/turbopack-6f7fb830c500f7c9.js",
    "/chatai/_next/static/media/favicon.0b3bf435.ico",
    "/chatai/favicon.ico",
    "/chatai/file.svg",
    "/chatai/globe.svg",
    "/chatai/next.svg",
    "/chatai/vercel.svg",
    "/chatai/window.svg"
]
self.addEventListener('install', event => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then(cache => cache.addAll(PRECACHE))
            .then(() => self.skipWaiting())
    )
})

self.addEventListener('activate', event => {
    event.waitUntil(
        caches.keys().then(keys =>
            Promise.all(
                keys
                    .filter(key => key.startsWith('chatai-assets-') && key !== CACHE_NAME)
                    .map(key => caches.delete(key))
            )
        ).then(() => self.clients.claim())
    )
})

function isAppRequest(request) {
    const url = new URL(request.url)
    if (url.origin !== self.location.origin) return false
    return url.pathname === BASE || url.pathname.startsWith(BASE + '/')
}

function isHtmlRequest(request) {
    const url = new URL(request.url)
    return (
        request.mode === 'navigate' ||
        url.pathname.endsWith('.html') ||
        (request.headers.get('accept') || '').includes('text/html')
    )
}

function isApiRequest(request) {
    const url = new URL(request.url)
    if (!url.pathname.startsWith(BASE + '/')) return false
    return url.pathname.startsWith(BASE + '/api/') || request.headers.get('x-requested-with') === 'XMLHttpRequest'
}

/**
 * 判断请求路径是否为可预缓存的静态资源。可预缓存资源 cache-first,命中即离线可读。
 * @param {string} urlPathname - 请求路径
 * @returns {boolean} 是否为可预缓存的静态资源
 */
function isCacheableAsset(urlPathname) {
    return urlPathname.startsWith(BASE + '/_next/') || urlPathname.endsWith('.ico') ||
        urlPathname.endsWith('.png') || urlPathname.endsWith('.svg')
}

self.addEventListener('fetch', event => {
    const { request } = event
    const url = new URL(request.url)
    if (url.pathname === BASE + '/' + 'sw.js') return
    if (request.method !== 'GET' || !isAppRequest(request)) return
    if (isApiRequest(request)) return
    if (isCacheableAsset(url.pathname)) {
        event.respondWith(
            caches.match(request).then(cached => {
                if (cached) return cached
                return fetch(request).then(response => {
                    if (response && response.ok) {
                        const copy = response.clone()
                        void caches.open(CACHE_NAME).then(cache => cache.put(request, copy))
                    }
                    return response
                })
            })
        )
        return
    }
    const cacheUpdate = response => {
        if (response && response.ok) {
            const copy = response.clone()
            void caches.open(CACHE_NAME).then(cache => cache.put(request, copy))
        }
    }

    if (isHtmlRequest(request)) {
        event.respondWith(
            fetch(request)
                .then(response => {
                    cacheUpdate(response)
                    return response
                })
                .catch(() =>
                    caches
                        .match(request)
                        .then(cached => cached || caches.match(BASE + '/'))
                        .then(cached => cached || Response.error())
                )
        )
        return
    }
    event.respondWith(
        fetch(request)
            .then(response => {
                cacheUpdate(response)
                return response
            })
            .catch(() =>
                caches.match(BASE + '/').then(fallback => fallback || Response.error())
            )
    )
})
