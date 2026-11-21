/**
 * @fileoverview 日志服务模块
 * @module services/stats/LogService
 * @description 提供统一的日志记录服务，支持多种日志类型和文件轮转
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
    isManagedLogFile,
    normalizeLogType,
    projectLogEntry,
    projectLogError,
    describeLogValue
} from './LogMetadata.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

/**
 * @class LogService
 * @classdesc 日志服务类 - 统一管理插件日志的记录、存储和清理
 * @description
 * @example
 * // 记录错误日志
 * logService.error('请求失败', new Error('Network error'), { userId: '123' })
 *
 * // 记录API错误
 * logService.apiError('openai', 'gpt-4o', error, requestInfo)
 *
 * // 记录工具调用
 * logService.toolCall('get_weather', { city: '北京' }, result, { duration: 100 })
 */
export class LogService {
    constructor({ logDir = path.join(__dirname, '../../../logs') } = {}) {
        this.logDir = logDir
        this.maxLogFiles = 30 // 最多保留30天的日志
        this.maxFileSize = 10 * 1024 * 1024 // 单个文件最大10MB
        this.maxTotalSize = 300 * 1024 * 1024 // 总量超限时回收最旧受管文件
        this.retentionCheckInterval = 60 * 60 * 1000
        this.retentionTimer = null
        this.directoryIdentity = null
        this.rotationSequence = 0
        this.initialized = false
        this.buffer = new Map()
        this.bufferFlushInterval = 5000 // 5秒刷新一次
        this.bufferMaxSize = 50 // 每种类型最多缓存50条
        this.flushTimer = null
    }

    /**
     * 初始化日志目录
     */
    init() {
        if (this.initialized) return
        try {
            fs.mkdirSync(this.logDir, { recursive: true, mode: 0o700 })
            const stats = fs.lstatSync(this.logDir)
            if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error('Unsafe log directory')
            const fd = fs.openSync(
                this.logDir,
                fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW
            )
            try {
                const opened = fs.fstatSync(fd)
                if (opened.dev !== stats.dev || opened.ino !== stats.ino) throw new Error('Unsafe log directory')
                fs.fchmodSync(fd, 0o700)
                this.directoryIdentity = { dev: opened.dev, ino: opened.ino }
            } finally {
                fs.closeSync(fd)
            }
            this.initialized = true
            this.cleanOldLogs()
            // 启动缓冲区定时刷新
            this.startFlushTimer()
            this.retentionTimer = setInterval(() => this.cleanOldLogs(), this.retentionCheckInterval)
            this.retentionTimer.unref?.()
        } catch (err) {
            this.initialized = false
            console.error('[LogService] 初始化日志目录失败:', projectLogError(err))
        }
    }

    /**
     * 文件操作前拒绝被替换的日志目录。
     */
    checkLogDirectory() {
        const stats = fs.lstatSync(this.logDir)
        if (
            !stats.isDirectory() ||
            stats.isSymbolicLink() ||
            !this.directoryIdentity ||
            stats.dev !== this.directoryIdentity.dev ||
            stats.ino !== this.directoryIdentity.ino
        ) {
            throw new Error('Unsafe log directory')
        }
    }

    /**
     * 仅打开权限受限的普通文件，拒绝符号链接、硬链接及特殊文件。
     * @param {string} filePath
     * @param {number} flags
     * @returns {number}
     */
    openLogFile(filePath, flags = fs.constants.O_RDONLY) {
        this.checkLogDirectory()
        const previous = fs.lstatSync(filePath, { throwIfNoEntry: false })
        if (previous && (!previous.isFile() || previous.isSymbolicLink() || previous.nlink !== 1)) {
            throw new Error('Unsafe log file')
        }
        const fd = fs.openSync(filePath, flags | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600)
        try {
            this.checkLogDirectory()
            const stats = fs.fstatSync(fd)
            if (
                !stats.isFile() ||
                stats.nlink !== 1 ||
                (previous && (stats.dev !== previous.dev || stats.ino !== previous.ino))
            ) {
                throw new Error('Unsafe log file')
            }
            fs.fchmodSync(fd, 0o600)
            return fd
        } catch (error) {
            fs.closeSync(fd)
            throw error
        }
    }

    /**
     * 仅列举受管普通文件，不跟随链接或操作未知文件。
     * @returns {Array}
     */
    managedFiles() {
        this.checkLogDirectory()
        const files = []
        for (const name of fs.readdirSync(this.logDir)) {
            if (!isManagedLogFile(name)) continue
            const filePath = path.join(this.logDir, name)
            try {
                const fd = this.openLogFile(filePath)
                try {
                    files.push({ name, filePath, stats: fs.fstatSync(fd) })
                } finally {
                    fs.closeSync(fd)
                }
            } catch {
                // 已替换、链接或不可访问的文件不纳入受管集合。
            }
        }
        return files
    }

    /**
     * 按统一轮转及总量限制写入一条已投影的有界日志。
     * @param {Object} entry
     */
    appendEntry(entry) {
        const line = JSON.stringify(entry) + '\n'
        const bytes = Buffer.byteLength(line)
        if (bytes > this.maxFileSize || bytes > this.maxTotalSize) return
        const filePath = this.getLogFilePath(entry.type)
        const existing = fs.lstatSync(filePath, { throwIfNoEntry: false })
        if (existing) {
            const fd = this.openLogFile(filePath)
            let size
            try {
                size = fs.fstatSync(fd).size
            } finally {
                fs.closeSync(fd)
            }
            if (size + bytes > this.maxFileSize) {
                let rotatedPath
                do {
                    rotatedPath = filePath.slice(0, -4) + '-' + Date.now() + '-' + this.rotationSequence++ + '.log'
                } while (fs.lstatSync(rotatedPath, { throwIfNoEntry: false }))
                fs.renameSync(filePath, rotatedPath)
            }
        }
        this.cleanOldLogs(bytes)
        const total = this.managedFiles().reduce((sum, file) => sum + file.stats.size, 0)
        if (total + bytes > this.maxTotalSize) return
        const fd = this.openLogFile(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND)
        try {
            fs.writeFileSync(fd, line, 'utf8')
        } finally {
            fs.closeSync(fd)
        }
    }

    /**
     * 启动缓冲区刷新定时器
     */
    startFlushTimer() {
        if (this.flushTimer) return
        this.flushTimer = setInterval(() => {
            this.flushBuffer()
        }, this.bufferFlushInterval)
        // 允许进程正常退出
        if (this.flushTimer.unref) {
            this.flushTimer.unref()
        }
    }

    /**
     * 刷新缓冲区到文件
     */
    flushBuffer() {
        const pending = [...this.buffer]
        this.buffer.clear()
        for (const [type, entries] of pending) {
            for (const entry of entries) this.write(type, entry?.message, entry?.data)
        }
    }

    /**
     * 获取当前日期的日志文件路径
     * @param {string} type - 日志类型 (error, api, debug)
     * @returns {string}
     */
    getLogFilePath(type = 'error') {
        type = normalizeLogType(type)
        const date = new Date().toISOString().split('T')[0]
        return path.join(this.logDir, `${type}-${date}.log`)
    }

    /**
     * 写入日志
     * @param {string} type - 日志类型
     * @param {string} message - 日志消息
     * @param {Object} data - 附加数据
     */
    write(type, message, data = null) {
        this.init()
        const logEntry = projectLogEntry(type, message, data)
        if (!this.initialized) return logEntry
        try {
            this.appendEntry(logEntry)
        } catch (err) {
            console.error('[LogService] 写入日志失败:', projectLogError(err))
        }
        return logEntry
    }

    /**
     * 记录错误日志
     * @param {string} message - 错误消息
     * @param {Error|Object} error - 错误对象
     * @param {Object} context - 上下文信息
     */
    error(message, error = null, context = null) {
        const entry = this.write('error', message, { error, context })
        if (typeof logger !== 'undefined') {
            logger.error('[LogService]', entry)
        }
    }

    /**
     * 记录信息日志
     * @param {string} message - 信息消息
     * @param {Object} data - 附加数据
     */
    info(message, _data = null) {
        const entry = projectLogEntry('info', message, _data)
        if (typeof logger !== 'undefined') {
            logger.info('[ChatAI]', entry)
        } else {
            console.log('[ChatAI]', entry)
        }
    }

    /**
     * 记录调试日志
     * @param {string} message - 调试消息
     * @param {Object} data - 附加数据
     */
    debug(message, _data = null) {
        const entry = projectLogEntry('debug', message, _data)
        if (typeof logger !== 'undefined') {
            if (logger.debug) logger.debug('[ChatAI]', entry)
            else logger.info?.('[ChatAI]', entry)
        }
    }

    /**
     * 记录警告日志
     * @param {string} message - 警告消息
     * @param {Error|Object} error - 错误对象
     * @param {Object} context - 上下文信息
     */
    warn(message, error = null, context = null) {
        const entry = this.write('warn', message, { error, context })
        if (typeof logger !== 'undefined') {
            logger.warn('[LogService]', entry)
        }
    }

    /**
     * 记录 API 错误日志
     * @param {string} adapter - 适配器名称
     * @param {string} model - 模型名称
     * @param {Error} error - 错误对象
     * @param {Object} request - 请求信息
     */
    apiError(adapter, model, error, request = null) {
        const context = {
            adapter,
            model,
            ...(request && {
                request: {
                    messagesCount: request.messages?.length,
                    toolsCount: request.tools?.length,
                    stream: request.stream,
                    temperature: request.temperature,
                    maxTokens: request.maxTokens || request.max_tokens
                }
            })
        }

        this.error('API_REQUEST_FAILED', error, context)
    }

    /**
     * 记录媒体处理错误
     * @param {string} type - 媒体类型 (image, video, audio)
     * @param {string} _url - 媒体URL（不保留）
     * @param {Error} error - 错误对象
     */
    mediaError(type, _url, error) {
        // 4xx 客户端错误（URL过期等）静默处理，只记录 debug
        const is4xxError = error?.status >= 400 && error?.status < 500
        if (is4xxError) {
            // 静默处理，避免刷屏
            return
        }

        const context = {
            mediaType: type
        }

        this.warn('MEDIA_PROCESSING_FAILED', error, context)
    }

    /**
     * 按现有天数语义清理过期日志，总量超限时回收最旧受管文件。
     * @param {number} reserveBytes - 为即将写入的日志预留字节数
     */
    cleanOldLogs(reserveBytes = 0) {
        try {
            if (!this.initialized) return
            const files = this.managedFiles().sort(
                (a, b) => a.stats.mtimeMs - b.stats.mtimeMs || a.name.localeCompare(b.name)
            )
            const now = Date.now()
            const maxAge = this.maxLogFiles * 24 * 60 * 60 * 1000
            let totalSize = files.reduce((sum, file) => sum + file.stats.size, 0)
            for (const { filePath, stats } of files) {
                if (now - stats.mtimeMs <= maxAge && totalSize + reserveBytes <= this.maxTotalSize) continue
                try {
                    this.checkLogDirectory()
                    const current = fs.lstatSync(filePath)
                    if (
                        !current.isFile() ||
                        current.isSymbolicLink() ||
                        current.nlink !== 1 ||
                        current.dev !== stats.dev ||
                        current.ino !== stats.ino ||
                        current.mtimeMs !== stats.mtimeMs ||
                        current.size !== stats.size
                    )
                        continue
                    fs.unlinkSync(filePath)
                    totalSize -= stats.size
                } catch (err) {
                    console.error('[LogService] 清理日志文件失败:', projectLogError(err))
                }
            }
        } catch (err) {
            console.error('[LogService] 清理日志失败:', projectLogError(err))
        }
    }

    /**
     * 获取最近的错误日志
     * @param {number} lines - 行数
     * @returns {Array}
     */
    getRecentErrors(lines = 100) {
        this.init()
        if (!this.initialized) return []
        lines = Number.isSafeInteger(lines) && lines > 0 ? Math.min(lines, 1000) : 100
        const filePath = this.getLogFilePath('error')
        try {
            const fd = this.openLogFile(filePath)
            let content
            try {
                content = fs.readFileSync(fd, 'utf8')
            } finally {
                fs.closeSync(fd)
            }
            const logLines = content.trim().split('\n').filter(Boolean)
            const recentLines = logLines.slice(-lines)

            return recentLines.map(line => {
                try {
                    const entry = JSON.parse(line)
                    const timestamp =
                        typeof entry?.timestamp === 'string' &&
                        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(entry.timestamp) &&
                        Number.isFinite(Date.parse(entry.timestamp))
                            ? entry.timestamp
                            : undefined
                    return projectLogEntry('error', entry?.message, entry?.data, timestamp)
                } catch {
                    return projectLogEntry('error', 'LOG_ERROR', null)
                }
            })
        } catch (err) {
            if (err.code !== 'ENOENT') console.error('[LogService] 读取日志失败:', projectLogError(err))
            return []
        }
    }

    /**
     * 获取日志文件列表
     * @returns {Array}
     */
    getLogFiles() {
        this.init()
        if (!this.initialized) return []
        try {
            return this.managedFiles()
                .map(({ name, stats }) => ({ name, size: stats.size, modified: stats.mtime.toISOString() }))
                .sort((a, b) => new Date(b.modified) - new Date(a.modified))
        } catch (err) {
            return []
        }
    }

    /**
     * 不保留 URL 的路径、凭据或查询参数。
     * @param {string} _url
     * @returns {string}
     */
    truncateUrl(_url) {
        return '[REDACTED]'
    }

    /**
     * 清理敏感头信息
     * @param {Object} _headers
     * @returns {Object}
     */
    sanitizeHeaders(_headers) {
        return {}
    }

    /**
     * 记录工具调用日志
     * @param {string} toolName - 工具名称
     * @param {Object} args - 调用参数
     * @param {Object} result - 执行结果
     * @param {Object} context - 上下文信息
     */
    toolCall(toolName, args, result, context = {}) {
        const data = {
            tool: toolName,
            args,
            result,
            duration: context.duration || 0,
            success: context.success !== false,
            userId: context.userId,
            groupId: context.groupId
        }

        this.write('tool', 'TOOL_CALL', data)
    }

    /**
     * 记录渠道操作日志
     * @param {string} action - 操作类型 (select, switch, error, success)
     * @param {Object} details - 详情
     */
    channel(action, details = {}) {
        const data = {
            action,
            channelId: details.channelId,
            channelName: details.channelName,
            model: details.model,
            keyIndex: details.keyIndex,
            duration: details.duration,
            success: details.success,
            error: details.error,
            previousChannel: details.previousChannel
        }

        this.write('channel', 'CHANNEL_EVENT', data)
    }

    /**
     * 记录调度日志
     * @param {string} phase - 阶段 (dispatch, parse, execute)
     * @param {Object} details - 详情
     */
    dispatch(phase, details = {}) {
        const data = {
            phase,
            model: details.model,
            tasks: details.tasks,
            toolGroups: details.toolGroups,
            analysis: details.analysis,
            executionMode: details.executionMode,
            duration: details.duration,
            error: details.error
        }

        this.write('dispatch', 'DISPATCH_EVENT', data)
    }

    /**
     * 记录对话日志
     * @param {string} conversationId - 对话ID
     * @param {Object} details - 详情
     */
    conversation(conversationId, details = {}) {
        const data = {
            conversationId,
            userId: details.userId,
            groupId: details.groupId,
            model: details.model,
            inputTokens: details.inputTokens,
            outputTokens: details.outputTokens,
            duration: details.duration,
            toolCalls: details.toolCalls,
            success: details.success !== false
        }

        this.write('conversation', 'CONVERSATION_EVENT', data)
    }

    /**
     * 清理参数中的敏感信息
     * @param {Object} args
     * @returns {Object}
     */
    sanitizeArgs(args) {
        return describeLogValue(args)
    }

    /**
     * 获取日志统计摘要
     * @returns {Object}
     */
    getLogSummary() {
        this.init()

        const summary = {
            totalFiles: 0,
            totalSize: 0,
            recentErrors: 0,
            byType: {}
        }

        try {
            if (!this.initialized) return summary
            const files = this.managedFiles()
            const today = new Date().toISOString().split('T')[0]

            for (const { name, filePath, stats } of files) {
                summary.totalFiles++
                summary.totalSize += stats.size

                // 提取日志类型
                const typeMatch = name.match(/^(bym-cache|[^-]+)-/)
                if (typeMatch) {
                    const type = typeMatch[1]
                    if (!summary.byType[type]) {
                        summary.byType[type] = { files: 0, size: 0 }
                    }
                    summary.byType[type].files++
                    summary.byType[type].size += stats.size
                }

                // 统计今日错误
                if (name.startsWith('error-' + today)) {
                    const fd = this.openLogFile(filePath)
                    try {
                        const content = fs.readFileSync(fd, 'utf8')
                        summary.recentErrors += content.split('\n').filter(Boolean).length
                    } finally {
                        fs.closeSync(fd)
                    }
                }
            }

            // 格式化大小
            summary.totalSizeFormatted = this.formatSize(summary.totalSize)
            for (const type of Object.keys(summary.byType)) {
                summary.byType[type].sizeFormatted = this.formatSize(summary.byType[type].size)
            }
        } catch (err) {
            console.error('[LogService] 获取日志摘要失败:', projectLogError(err))
        }

        return summary
    }

    /**
     * 格式化文件大小
     * @param {number} bytes
     * @returns {string}
     */
    formatSize(bytes) {
        if (bytes < 1024) return `${bytes}B`
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`
        return `${(bytes / 1024 / 1024).toFixed(1)}MB`
    }

    /**
     * 关闭日志服务（刷新缓冲区）
     */
    close() {
        this.flushBuffer()
        if (this.retentionTimer) {
            clearInterval(this.retentionTimer)
            this.retentionTimer = null
        }
        if (this.flushTimer) {
            clearInterval(this.flushTimer)
            this.flushTimer = null
        }
    }
}

export const logService = new LogService()
