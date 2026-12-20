/* eslint-disable */

const BUILD_VERSION = '7675ea01f8be'
const CACHE_NAME = 'chatai-assets-' + BUILD_VERSION
const BASE = '/chatai'
const PRECACHE = [
    "/chatai/_next/static/chunks/0238ec311a7a4ab9.js",
    "/chatai/_next/static/chunks/05104da43d37c60d.js",
    "/chatai/_next/static/chunks/0876b1b925f443c0.js",
    "/chatai/_next/static/chunks/0c5ed3ae3e630310.js",
    "/chatai/_next/static/chunks/1503555e6312795e.js",
    "/chatai/_next/static/chunks/18566bcca350d795.css",
    "/chatai/_next/static/chunks/1ecc3aa3a335dc27.js",
    "/chatai/_next/static/chunks/1fe823da12f16ddf.js",
    "/chatai/_next/static/chunks/209569f6bf013b20.js",
    "/chatai/_next/static/chunks/26acae8e10f34665.js",
    "/chatai/_next/static/chunks/2859f476bcae8cb4.js",
    "/chatai/_next/static/chunks/29a81f05d43ab53e.js",
    "/chatai/_next/static/chunks/2b6b223f9940314b.js",
    "/chatai/_next/static/chunks/36bf899908015437.js",
    "/chatai/_next/static/chunks/375c3f5960b0800b.js",
    "/chatai/_next/static/chunks/3f1a724c60cc37d9.js",
    "/chatai/_next/static/chunks/3fb9b23d47cecde2.js",
    "/chatai/_next/static/chunks/40508046d7a7d887.js",
    "/chatai/_next/static/chunks/47a5084af869604d.js",
    "/chatai/_next/static/chunks/4a421552e1261bda.js",
    "/chatai/_next/static/chunks/4c6b1b19569ca167.js",
    "/chatai/_next/static/chunks/4e58fb5da9067b6e.js",
    "/chatai/_next/static/chunks/56399bc5a1bc13b5.js",
    "/chatai/_next/static/chunks/58c1b8bdcc922c14.js",
    "/chatai/_next/static/chunks/5c081c43953ca7dd.js",
    "/chatai/_next/static/chunks/5efef97f1a3a1c58.js",
    "/chatai/_next/static/chunks/605da9851fa1ac74.js",
    "/chatai/_next/static/chunks/63b77121fd018343.js",
    "/chatai/_next/static/chunks/6b719ec952498a1a.js",
    "/chatai/_next/static/chunks/6d37e7d0fb78daf5.js",
    "/chatai/_next/static/chunks/6d7fc8be57303293.js",
    "/chatai/_next/static/chunks/6eb13248133d59b4.js",
    "/chatai/_next/static/chunks/71debc1442905810.js",
    "/chatai/_next/static/chunks/721016fce31718f8.js",
    "/chatai/_next/static/chunks/7351f459dcc3b3a6.js",
    "/chatai/_next/static/chunks/75a6104febcd5278.js",
    "/chatai/_next/static/chunks/77f8a53be06682d3.js",
    "/chatai/_next/static/chunks/7c580161e64a7ba7.js",
    "/chatai/_next/static/chunks/7ebe7d3766ea4e63.js",
    "/chatai/_next/static/chunks/8fc1bb4ca179bba9.js",
    "/chatai/_next/static/chunks/901183dbbeeb86f5.js",
    "/chatai/_next/static/chunks/920ddcad96e11999.css",
    "/chatai/_next/static/chunks/951a96a5431e8ace.js",
    "/chatai/_next/static/chunks/99161e81a6854d16.js",
    "/chatai/_next/static/chunks/9a5faa63b18e575f.js",
    "/chatai/_next/static/chunks/9b2c5451f0b67975.js",
    "/chatai/_next/static/chunks/9c2a2895a061ed7a.js",
    "/chatai/_next/static/chunks/9f46749ac97b863a.js",
    "/chatai/_next/static/chunks/a014039fc012727e.js",
    "/chatai/_next/static/chunks/a4098470ae62ccb6.js",
    "/chatai/_next/static/chunks/a432f868fb8949d2.js",
    "/chatai/_next/static/chunks/a6dad97d9634a72d.js",
    "/chatai/_next/static/chunks/a6dad97d9634a72d.js.map",
    "/chatai/_next/static/chunks/ad79c163e35a263c.js",
    "/chatai/_next/static/chunks/ad842653b1d6b823.js",
    "/chatai/_next/static/chunks/b8dfcd11956082d4.js",
    "/chatai/_next/static/chunks/ba701b2342096880.js",
    "/chatai/_next/static/chunks/c0abee5f32d0dc6d.js",
    "/chatai/_next/static/chunks/c476a887dc6cc71d.js",
    "/chatai/_next/static/chunks/c48806d25d476be6.js",
    "/chatai/_next/static/chunks/c69153d623256798.js",
    "/chatai/_next/static/chunks/c74d7a913b438f92.js",
    "/chatai/_next/static/chunks/cb29c8a25b480c12.js",
    "/chatai/_next/static/chunks/cf51e82b1748cd5c.js",
    "/chatai/_next/static/chunks/d780a31358f066f8.js",
    "/chatai/_next/static/chunks/de1eea393eab9727.js",
    "/chatai/_next/static/chunks/e178bfc08bfe3589.js",
    "/chatai/_next/static/chunks/e22f627f748fbac3.js",
    "/chatai/_next/static/chunks/e961fa5b1c59d1ea.js",
    "/chatai/_next/static/chunks/ec4e47ac8cf1d01b.js",
    "/chatai/_next/static/chunks/ecb23a2172ce720a.js",
    "/chatai/_next/static/chunks/f1936ae38ee2ac3a.js",
    "/chatai/_next/static/chunks/f79f7ae0c32f025b.js",
    "/chatai/_next/static/chunks/f998501b0cc15cd8.js",
    "/chatai/_next/static/chunks/fb544d23c21b94ed.js",
    "/chatai/_next/static/chunks/ff1a16fafef87110.js",
    "/chatai/_next/static/chunks/turbopack-43060e6369c3a368.js",
    "/chatai/_next/static/media/favicon.0b3bf435.ico",
    "/chatai/_next/static/mwF5BGCVWLE6LcHc53c03/_buildManifest.js",
    "/chatai/_next/static/mwF5BGCVWLE6LcHc53c03/_clientMiddlewareManifest.json",
    "/chatai/_next/static/mwF5BGCVWLE6LcHc53c03/_ssgManifest.js",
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
