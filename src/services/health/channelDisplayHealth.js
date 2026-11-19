import path from 'node:path'
import config from '../../../config/config.js'
import { ChannelDisplayHealthStore } from './ChannelDisplayHealthStore.js'

export const channelDisplayHealthStore = new ChannelDisplayHealthStore({
    getFilePath: () => {
        if (typeof config.dataDir !== 'string' || !path.isAbsolute(config.dataDir)) {
            throw new Error('Channel display health data directory is not initialized or absolute')
        }
        return path.join(config.dataDir, 'channel-display-health.json')
    }
})
