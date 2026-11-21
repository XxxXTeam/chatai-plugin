import { lookup } from 'node:dns'
import { Agent } from 'node:https'
import ipaddr from 'ipaddr.js'
import fetch from 'node-fetch'

const globalIpv6 = ipaddr.parse('2000::')

export function isPublicOAuthAddress(address) {
    if (!ipaddr.isValid(address)) return false
    const ip = ipaddr.parse(address)
    if (ip.kind() === 'ipv4') return ip.range() === 'unicast'
    return ip.range() === 'unicast' && ip.match(globalIpv6, 3)
}

/** Accepts explicitly configured HTTPS endpoints without embedded credentials or query parameters. */
export function parseOAuthUrl(value, { allowQuery = false } = {}) {
    if (
        typeof value !== 'string' ||
        !value.startsWith('https://') ||
        value.length > 2048 ||
        /[\s\\#]/.test(value) ||
        (!allowQuery && value.includes('?'))
    ) {
        throw new Error('Invalid OAuth URL')
    }
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid OAuth URL')
    const hostname = url.hostname.replace(/^\[|\]$|\.$/g, '')
    if (ipaddr.isValid(hostname)) {
        if (!isPublicOAuthAddress(hostname)) throw new Error('Invalid OAuth URL')
    } else if (!hostname.includes('.') || /(?:^|\.)(?:localhost|local|internal|onion)$/i.test(hostname)) {
        throw new Error('Invalid OAuth URL')
    }
    return url
}

/** Resolve inside the TCP connection, so validation cannot race the DNS used by the actual request. */
export function createPublicOAuthLookup(resolve = lookup) {
    return (hostname, options, callback) => {
        resolve(hostname, { all: true, family: options.family || 0, hints: options.hints || 0 }, (error, addresses) => {
            if (error || !addresses?.length || addresses.some(({ address }) => !isPublicOAuthAddress(address))) {
                return callback(new Error('OAuth endpoint DNS rejected'))
            }
            if (options.all) return callback(null, addresses)
            return callback(null, addresses[0].address, addresses[0].family)
        })
    }
}

const directAgent = new Agent({ keepAlive: false, rejectUnauthorized: true, lookup: createPublicOAuthLookup() })

/** Pin a single destination, bypass the general MCP proxy and reject all HTTP redirects. */
export function createOAuthEndpointFetch(
    endpoint,
    { maxBytes = 2 * 1024 * 1024, request = fetch, allowQuery = false } = {}
) {
    const target = parseOAuthUrl(endpoint, { allowQuery }).href
    return async (url, init = {}) => {
        if (parseOAuthUrl(String(url), { allowQuery }).href !== target) throw new Error('OAuth endpoint mismatch')
        return await request(target, {
            method: init.method,
            headers: init.headers,
            body: init.body,
            signal: init.signal,
            redirect: 'error',
            agent: directAgent,
            size: maxBytes
        })
    }
}
