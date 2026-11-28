/* eslint-disable */

const BUILD_VERSION = '0fee6cc14a5d'
const CACHE_NAME = 'chatai-assets-' + BUILD_VERSION
const BASE = '/chatai'
const PRECACHE = [
    "/chatai/_next/static/XHhi_iD6GVhHQqkMqjEBX/_buildManifest.js",
    "/chatai/_next/static/XHhi_iD6GVhHQqkMqjEBX/_clientMiddlewareManifest.json",
    "/chatai/_next/static/XHhi_iD6GVhHQqkMqjEBX/_ssgManifest.js",
    "/chatai/_next/static/chunks/00bb0180e7732ed2.js",
    "/chatai/_next/static/chunks/07c9d5dadb90f271.js",
    "/chatai/_next/static/chunks/08c50fa76aa9b4fb.js",
    "/chatai/_next/static/chunks/0ab5b44c8a3c7f6d.js",
    "/chatai/_next/static/chunks/0c5ed3ae3e630310.js",
    "/chatai/_next/static/chunks/0e9552a4f5da982b.js",
    "/chatai/_next/static/chunks/0f3b0a07ba6d9573.js",
    "/chatai/_next/static/chunks/1503555e6312795e.js",
    "/chatai/_next/static/chunks/151c3947c823bddb.js",
    "/chatai/_next/static/chunks/18f67ae079fad45f.js",
    "/chatai/_next/static/chunks/1cbccc39b319e66a.js",
    "/chatai/_next/static/chunks/1ecc3aa3a335dc27.js",
    "/chatai/_next/static/chunks/209569f6bf013b20.js",
    "/chatai/_next/static/chunks/211a057a9f44822d.js",
    "/chatai/_next/static/chunks/250271728d2d959a.js",
    "/chatai/_next/static/chunks/2859f476bcae8cb4.js",
    "/chatai/_next/static/chunks/34d1219374870213.js",
    "/chatai/_next/static/chunks/355bb872143ef3d1.js",
    "/chatai/_next/static/chunks/36bf899908015437.js",
    "/chatai/_next/static/chunks/375bbc7bec34379e.js",
    "/chatai/_next/static/chunks/375c3f5960b0800b.js",
    "/chatai/_next/static/chunks/383536ed2bc1343a.js",
    "/chatai/_next/static/chunks/3ee97f41e0627a77.js",
    "/chatai/_next/static/chunks/3f1a724c60cc37d9.js",
    "/chatai/_next/static/chunks/3fb9b23d47cecde2.js",
    "/chatai/_next/static/chunks/47a5084af869604d.js",
    "/chatai/_next/static/chunks/4f2b34455d31b8a1.js",
    "/chatai/_next/static/chunks/4fe4983ccf8cf3fd.js",
    "/chatai/_next/static/chunks/5f05aac0e718da06.js",
    "/chatai/_next/static/chunks/6040aab90291c0dd.js",
    "/chatai/_next/static/chunks/61cea0e84817836a.js",
    "/chatai/_next/static/chunks/63b77121fd018343.js",
    "/chatai/_next/static/chunks/647ad35edf429aa2.js",
    "/chatai/_next/static/chunks/6c9f92cb3186ba77.js",
    "/chatai/_next/static/chunks/6d7fc8be57303293.js",
    "/chatai/_next/static/chunks/6eb13248133d59b4.js",
    "/chatai/_next/static/chunks/721100d153cf00b7.js",
    "/chatai/_next/static/chunks/7ec5a62611f0e431.js",
    "/chatai/_next/static/chunks/81d8a48ff735f6a4.js",
    "/chatai/_next/static/chunks/83d67768725e977f.js",
    "/chatai/_next/static/chunks/8fc1bb4ca179bba9.js",
    "/chatai/_next/static/chunks/90cb6a09b09abc64.js",
    "/chatai/_next/static/chunks/920ddcad96e11999.css",
    "/chatai/_next/static/chunks/93b73d7903946b80.js",
    "/chatai/_next/static/chunks/9b2c5451f0b67975.js",
    "/chatai/_next/static/chunks/9c7ac2066314e4b4.js",
    "/chatai/_next/static/chunks/9f46749ac97b863a.js",
    "/chatai/_next/static/chunks/a6dad97d9634a72d.js",
    "/chatai/_next/static/chunks/a6dad97d9634a72d.js.map",
    "/chatai/_next/static/chunks/aa5237083c508fce.js",
    "/chatai/_next/static/chunks/afe358a17126272b.js",
    "/chatai/_next/static/chunks/b41ffaaa536fabfb.js",
    "/chatai/_next/static/chunks/b50d6e8899aa7684.js",
    "/chatai/_next/static/chunks/b554ca9bb56aab97.js",
    "/chatai/_next/static/chunks/bc47e5b5617f8433.js",
    "/chatai/_next/static/chunks/bf728d22cf07951e.js",
    "/chatai/_next/static/chunks/c058d8a3eabc7149.js",
    "/chatai/_next/static/chunks/c0abee5f32d0dc6d.js",
    "/chatai/_next/static/chunks/c1e438586faeb2d9.js",
    "/chatai/_next/static/chunks/c37377ce197afcd2.js",
    "/chatai/_next/static/chunks/c476a887dc6cc71d.js",
    "/chatai/_next/static/chunks/c80f5a16fd56b6cf.js",
    "/chatai/_next/static/chunks/d742f3e813296f40.js",
    "/chatai/_next/static/chunks/d8631884e1cdeac7.js",
    "/chatai/_next/static/chunks/e22f627f748fbac3.js",
    "/chatai/_next/static/chunks/e40bb37b0dd7bb55.js",
    "/chatai/_next/static/chunks/ec3d1308a2b1fbd7.js",
    "/chatai/_next/static/chunks/ef9362b4eb40c981.js",
    "/chatai/_next/static/chunks/f0f71fbf15d029b5.js",
    "/chatai/_next/static/chunks/f17376d0347c47a4.js",
    "/chatai/_next/static/chunks/fdf5f6adfdac0905.css",
    "/chatai/_next/static/chunks/ff1a16fafef87110.js",
    "/chatai/_next/static/chunks/ffbf1fe8a8925fc1.js",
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
