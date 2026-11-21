import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const installationDir = fs.realpathSync(fileURLToPath(new URL('../../', import.meta.url)))
const installationId = createHash('sha256').update(installationDir).digest('hex').slice(0, 24)
const defaultFile = path.join(homedir(), `.chatai-mcp-oauth-${installationId}`, 'credentials.json')

/** Single-process store outside the plugin directory and its chat file tools. */
export class McpOAuthStore {
    constructor(file = defaultFile) {
        this.file = file
        this.dir = path.dirname(file)
    }

    checkOwnerAndMode(stat, mode) {
        if ((stat.mode & 0o777) !== mode || stat.uid !== process.getuid?.()) {
            throw new Error('Unsafe MCP OAuth storage permissions')
        }
    }

    ensurePrivateDirectory() {
        fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 })
        const stat = fs.lstatSync(this.dir)
        if (!stat.isDirectory()) throw new Error('Invalid MCP OAuth storage directory')
        this.checkOwnerAndMode(stat, 0o700)
        if (this.file === defaultFile) {
            const relative = path.relative(installationDir, fs.realpathSync(this.dir))
            if (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
                throw new Error('MCP OAuth storage must be outside the plugin directory')
            }
        }
    }

    read() {
        this.ensurePrivateDirectory()
        let fd
        try {
            fd = fs.openSync(this.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
        } catch (error) {
            if (error.code === 'ENOENT') return new Map()
            throw error
        }
        try {
            const stat = fs.fstatSync(fd)
            if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024) {
                throw new Error('Invalid MCP OAuth storage file')
            }
            this.checkOwnerAndMode(stat, 0o600)
            const document = JSON.parse(fs.readFileSync(fd, 'utf8'))
            if (document.version !== 1 || !Array.isArray(document.records)) {
                throw new Error('Invalid MCP OAuth storage format')
            }
            return new Map(document.records)
        } finally {
            fs.closeSync(fd)
        }
    }

    /** Atomically commits a synchronous mutation; a failed write leaves the old file intact. */
    mutate(update) {
        const records = this.read()
        const result = update(records)
        const temporaryFile = path.join(this.dir, `.credentials-${randomUUID()}.tmp`)
        const content = JSON.stringify({ version: 1, records: Array.from(records) })
        if (Buffer.byteLength(content, 'utf8') > 8 * 1024 * 1024)
            throw new Error('MCP OAuth storage size limit exceeded')
        const fd = fs.openSync(temporaryFile, 'wx', 0o600)
        try {
            try {
                fs.writeFileSync(fd, content)
                fs.fsyncSync(fd)
            } finally {
                fs.closeSync(fd)
            }
            fs.renameSync(temporaryFile, this.file)
        } finally {
            fs.rmSync(temporaryFile, { force: true })
        }
        return result
    }
}
