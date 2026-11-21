import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { databaseService } from '../services/storage/DatabaseService.js'

const TABLE = 'mcp_oauth_credentials'

/** 旧版本把凭据写在主目录；仅用于一次性迁移，不再创建新目录。 */
const LEGACY_FILE = (() => {
    try {
        const installationDir = fs.realpathSync(fileURLToPath(new URL('../../', import.meta.url)))
        const installationId = createHash('sha256').update(installationDir).digest('hex').slice(0, 24)
        return path.join(homedir(), `.chatai-mcp-oauth-${installationId}`, 'credentials.json')
    } catch {
        return null
    }
})()

/** MCP OAuth 客户端凭据存储：落在项目 SQLite，随插件数据一起备份。 */
export class McpOAuthDbStore {
    /**
     * @param {Object} [options] - 测试或迁移注入
     * @param {{db: Object, ensureInit?: Function}} [options.database] - SQLite 访问器
     * @param {string|null} [options.legacyFile] - 旧主目录文件；不存在时跳过
     */
    constructor({ database = databaseService, legacyFile = LEGACY_FILE } = {}) {
        this.database = database
        this.legacyFile = legacyFile
        this.legacyChecked = false
    }

    db() {
        this.database.ensureInit?.()
        if (!this.database.db) throw new Error('MCP OAuth 凭据数据库不可用')
        return this.database.db
    }

    readRows(db) {
        return new Map(
            db
                .prepare(`SELECT name, payload FROM ${TABLE}`)
                .all()
                .map(row => [row.name, JSON.parse(row.payload)])
        )
    }

    /** 首次读取空库时迁移旧凭据，失败不影响新安装。 */
    importLegacy(db) {
        if (this.legacyChecked || !this.legacyFile) return
        this.legacyChecked = true
        try {
            if (!fs.existsSync(this.legacyFile)) return
            const document = JSON.parse(fs.readFileSync(this.legacyFile, 'utf8'))
            if (document?.version !== 1 || !Array.isArray(document.records)) return
            const insert = db.prepare(`INSERT OR IGNORE INTO ${TABLE} (name, payload, updated_at) VALUES (?, ?, ?)`)
            db.transaction(() => {
                for (const [name, record] of document.records) insert.run(name, JSON.stringify(record), Date.now())
            })()
        } catch {}
    }

    read() {
        const db = this.db()
        let records = this.readRows(db)
        if (records.size === 0) {
            this.importLegacy(db)
            records = this.readRows(db)
        }
        return records
    }

    /** 同步事务内整体替换；失败时保留旧记录。 */
    mutate(update) {
        const db = this.db()
        return db
            .transaction(() => {
                const records = this.readRows(db)
                const result = update(records)
                db.prepare(`DELETE FROM ${TABLE}`).run()
                const insert = db.prepare(`INSERT INTO ${TABLE} (name, payload, updated_at) VALUES (?, ?, ?)`)
                for (const [name, record] of records) insert.run(name, JSON.stringify(record), Date.now())
                return result
            })
            .immediate()
    }
}
