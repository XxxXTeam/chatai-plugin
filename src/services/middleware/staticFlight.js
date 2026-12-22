import express from 'express'
import path from 'node:path'
import fs from 'node:fs'

const isInside = (root, target) => {
    const relative = path.relative(root, target)
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

// Decode once, rejecting separators before decoding and traversal before resolution.
function safePath(url) {
    const raw = url.split('?')[0]
    if (/%(?:2f|5c)/i.test(raw)) return null
    try {
        const decoded = decodeURIComponent(raw)
        if (!decoded.startsWith('/') || /[\\\\\u0000-\u001f\u007f]/.test(decoded)) return null
        if (decoded.split('/').some(segment => segment === '.' || segment === '..')) return null
        return decoded
    } catch {
        return null
    }
}

// Keep the static mount shared by the server and HTTP regression tests.
export function createStaticWebMiddleware(webDir) {
    const root = fs.realpathSync(webDir)
    const safeStat = async file => {
        try {
            const real = await fs.promises.realpath(file)
            if (!isInside(root, real)) return null
            return await fs.promises.stat(real)
        } catch (error) {
            if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return null
            throw error
        }
    }
    const staticFiles = express.static(webDir, {
        setHeaders: (res, filePath) => {
            const extension = path.extname(filePath).toLowerCase()
            const relativePath = path.relative(webDir, filePath).split(path.sep).join('/')
            if (extension === '.html' || extension === '.txt') {
                res.setHeader('Cache-Control', 'no-cache')
            } else if (relativePath === 'sw.js') {
                res.setHeader('Cache-Control', 'no-cache')
            } else if (relativePath.startsWith('_next/static/')) {
                res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
            } else if (extension === '.ico' || extension === '.png' || extension === '.svg') {
                res.setHeader('Cache-Control', 'public, max-age=86400')
            }
        }
    })
    return async (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next()
        const pathname = safePath(req.url)
        if (pathname === null) return res.sendStatus(400)
        // /mcp is also a panel page; only its descendants belong to the protocol router.
        const mcpRootTransport =
            /^\/mcp\/?$/i.test(pathname) &&
            (req.get('Mcp-Session-Id') ||
                req.get('MCP-Protocol-Version') ||
                /(?:^|,)\s*text\/event-stream\b/i.test(req.get('Accept') || ''))
        if (
            mcpRootTransport ||
            /^\/api(?:\/|$)/i.test(pathname) ||
            /^\/login\/token(?:\/|$)/i.test(pathname) ||
            /^\/mcp\/(?:server|sse|messages?|status)(?:\/|$)/i.test(pathname)
        ) {
            return next()
        }
        try {
            const target = path.resolve(root, `.${pathname}`)
            if (!isInside(root, target)) return res.sendStatus(403)
            const stat = await safeStat(target)
            if (!stat) return next()
            if (stat.isDirectory()) {
                const page = path.join(target, 'index.html')
                if (!(await safeStat(page))?.isFile()) return next()
                res.vary('RSC')
                res.vary('Next-Router-Segment-Prefetch')
                const flightFile = path.join(target, 'index.txt')
                const flightStat = req.get('RSC') === '1' ? await safeStat(flightFile) : null
                if (flightStat?.isFile()) {
                    res.type('text/x-component')
                    res.setHeader('Cache-Control', 'no-cache')
                    // Namespace the weak stat validator so HTML cannot validate Flight.
                    res.setHeader('ETag', `W/"flight-${flightStat.size.toString(16)}-${flightStat.mtime.getTime().toString(16)}"`)
                    return res.sendFile(path.relative(root, flightFile), { root }, error => {
                        if (error) next(error)
                    })
                }
            } else if (path.extname(target).toLowerCase() === '.html') {
                res.vary('RSC')
                res.vary('Next-Router-Segment-Prefetch')
            }
            return staticFiles(req, res, next)
        } catch (error) {
            return next(error)
        }
    }
}
