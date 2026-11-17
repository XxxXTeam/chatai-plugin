// Read-only runner guard for legacy tests that import default services.
// Use: node --import ./test/support/bymOfflinePreload.mjs --test ...
import fs from 'node:fs'
import net from 'node:net'
import dgram from 'node:dgram'
import { syncBuiltinESMExports, registerHooks } from 'node:module'

const root = new URL('../../', import.meta.url).href
registerHooks({
    load(url, context, nextLoad) {
        const loaded = nextLoad(url, context)
        if (url === root + 'src/core/utils/history.js') {
            // Only suppress the import-time side effect, not any tested history-selection behavior.
            const source = String(loaded.source)
            if (source.split('        databaseService.init()').length !== 2)
                throw new Error('History init guard anchor changed')
            return {
                ...loaded,
                source: source.replace(
                    '        databaseService.init()',
                    '        // Offline: default database initialization forbidden'
                )
            }
        }
        if (url === root + 'src/mcp/tools/file.js') {
            const source = String(loaded.source)
            if (source.split('\nstartManagedDownloadCleanup()\n').length !== 2)
                throw new Error('Download cleanup guard anchor changed')
            return {
                ...loaded,
                source: source.replace(
                    '\nstartManagedDownloadCleanup()\n',
                    '\n// Offline: import-time download directory/cleanup forbidden\n'
                )
            }
        }
        if (url === root + 'src/services/storage/DatabaseService.js') {
            return {
                ...loaded,
                source: String(loaded.source).replace(
                    '    init(dataDir = null) {',
                    "    init(dataDir = null) { throw new Error('Offline: database initialization forbidden');"
                )
            }
        }
        return loaded
    }
})
const forbidden = () => {
    throw new Error('Offline regression forbids filesystem writes or network')
}
for (const name of [
    'writeFileSync',
    'appendFileSync',
    'mkdirSync',
    'renameSync',
    'unlinkSync',
    'chmodSync',
    'writeFile',
    'appendFile',
    'mkdir',
    'rename',
    'unlink',
    'chmod',
    'createWriteStream'
])
    fs[name] = forbidden
for (const name of ['writeFile', 'appendFile', 'mkdir', 'rename', 'unlink', 'chmod']) fs.promises[name] = forbidden
net.Socket.prototype.connect = forbidden
dgram.Socket.prototype.send = forbidden
syncBuiltinESMExports()
globalThis.fetch = forbidden
