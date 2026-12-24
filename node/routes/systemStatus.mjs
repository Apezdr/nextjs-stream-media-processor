import express from 'express';
import si from 'systeminformation';
import { createCategoryLogger } from '../lib/logger.mjs';
import { createHash } from 'crypto';
import { scheduleJob } from 'node-schedule';
import { enqueueTask, TaskType, getTaskStatus } from '../lib/taskManager.mjs';
import { authenticateWebhookOrUser } from '../middleware/auth.mjs';
import { getNotificationManager } from '../integrations/index.mjs';
import { createSystemAlertPolicy } from '../lib/systemAlertPolicy.mjs';

const logger = createCategoryLogger('systemStatusRoutes');
const isDebugMode = process.env.DEBUG === 'TRUE';

// Initialize notification manager for multi-platform notifications
const notificationManager = getNotificationManager();

// Store previous disksIO measurements to calculate proper I/O rates
let lastDisksIOStats = null;
let lastDisksIOTime = 0;

// Cache system status results briefly to reduce load from multiple clients
// requesting status information simultaneously
const statusCache = {
  data: null,
  timestamp: 0,
  etag: '',
};

// Cache TTL in milliseconds (60 seconds for general requests)
const CACHE_TTL = 60 * 1000;

// How old a reading may be and still be the answer. Taking a new one runs
// several system commands and waits a second between two disk samples, which
// takes several seconds on a busy machine, and a client that gives up first
// reports this server as unreachable. So a request gets the last reading while
// a new one is taken. One older than this no longer says how the system is
// doing: the request waits for the new one.
const MAX_READING_AGE = 5 * 60 * 1000;

// The reading being taken now: { promise, startedAt }, or null
let readingInProgress = null;

// Channels whose failed delivery is tried again at the next check. A frontend
// isn't one: it polls /api/system-status, so it has the status anyway.
const RETRIED_CHANNEL_TYPES = new Set(['discord', 'discord_bot']);

/**
 * Initialize and configure system status routes. Call it once per process:
 * it also starts the scheduled status check, with its own incident and
 * notifications, so a second call sends every notification twice.
 * @returns {object} Configured Express router
 */
export function setupSystemStatusRoutes() {
  const router = express.Router();

// Longer TTL for polling clients - they should respect this and avoid frequent requests
const CLIENT_CACHE_TTL = 120; // 2 minutes

// Feature flags for which resources to monitor (default all to true)
const MONITOR_CPU = (process.env.SYSTEM_STATUS_MONITOR_CPU || 'TRUE').toUpperCase() !== 'FALSE';
const MONITOR_MEMORY = (process.env.SYSTEM_STATUS_MONITOR_MEMORY || 'TRUE').toUpperCase() !== 'FALSE';
const MONITOR_DISK = (process.env.SYSTEM_STATUS_MONITOR_DISK || 'TRUE').toUpperCase() !== 'FALSE';

// Custom thresholds from environment variables (fall back to defaults if not specified)
const THRESHOLDS = {
  elevated: {
    cpu: parseInt(process.env.SYSTEM_STATUS_CPU_ELEVATED, 10) || 70,
    memory: parseInt(process.env.SYSTEM_STATUS_MEMORY_ELEVATED, 10) || 70,
    disk: parseInt(process.env.SYSTEM_STATUS_DISK_ELEVATED, 10) || 80
  },
  heavy: {
    cpu: parseInt(process.env.SYSTEM_STATUS_CPU_HEAVY, 10) || 85,
    memory: parseInt(process.env.SYSTEM_STATUS_MEMORY_HEAVY, 10) || 80,
    disk: parseInt(process.env.SYSTEM_STATUS_DISK_HEAVY, 10) || 90
  },
  critical: {
    cpu: parseInt(process.env.SYSTEM_STATUS_CPU_CRITICAL, 10) || 95,
    memory: parseInt(process.env.SYSTEM_STATUS_MEMORY_CRITICAL, 10) || 90,
    disk: parseInt(process.env.SYSTEM_STATUS_DISK_CRITICAL, 10) || 95
  }
};

// Drives with more free space than this (GB) are healthy regardless of fill %.
// Default 500 GB suits large media servers; lower for smaller setups.
const MIN_FREE_DRIVE_GB = parseInt(process.env.SYSTEM_STATUS_MIN_FREE_DISK_GB, 10) || 500;

// Filesystem types that are Docker/OS infrastructure, not real storage
const EXCLUDE_FS_TYPES = new Set(
  (process.env.SYSTEM_STATUS_DISK_EXCLUDE_TYPES ||
    'overlay,squashfs,tmpfs,devtmpfs,devfs,proc,sysfs,cgroup,cgroup2,nsfs,aufs')
    .split(',').map(t => t.trim())
);

// Docker bind-mounts individual config files from the host — same underlying
// device as the overlay root but appear as separate ext4 entries in df output
const CONTAINER_CONFIG_MOUNTS = new Set(['/etc/hostname', '/etc/hosts', '/etc/resolv.conf']);

/**
 * Returns only real storage drives, excluding Docker/OS virtual filesystems
 * and deduplicating storage pools mounted at multiple paths (e.g. mergerfs).
 */
function getRelevantDrives(fsSize) {
  const seen = new Set();
  return fsSize.filter(drive => {
    if (EXCLUDE_FS_TYPES.has(drive.type)) return false;
    if (CONTAINER_CONFIG_MOUNTS.has(drive.mount)) return false;
    if (!drive.size || drive.size === 0) return false;
    if (seen.has(drive.fs)) return false; // deduplicate same pool at multiple mounts
    seen.add(drive.fs);
    return true;
  });
}

if (isDebugMode) {
  logger.debug(`System status monitoring: CPU=${MONITOR_CPU}, Memory=${MONITOR_MEMORY}, Disk=${MONITOR_DISK}`);
  logger.debug(`System status thresholds: ${JSON.stringify(THRESHOLDS)}`);
  logger.debug(`Minimum free drive space: ${MIN_FREE_DRIVE_GB} GB`);
}

// Track active system incidents
let currentIncident = null;

// Decides which status checks are worth a notification
const alertPolicy = createSystemAlertPolicy();
let sendingNotification = false;

/**
 * Updates incident tracking based on current system status
 * @param {Object} systemStatus The current system status object
 */
function updateIncidentStatus(systemStatus) {
  const now = new Date();
  
  // If we have a heavy or critical status, create or update incident
  if (systemStatus.status === 'heavy' || systemStatus.status === 'critical') {
    if (!currentIncident || currentIncident.status === 'resolved') {
      // Create new incident (a resolved one stays as it ended)
      currentIncident = {
        id: `incident-${Date.now()}`,
        startTime: now.toISOString(),
        status: systemStatus.status,
        latestUpdate: now.toISOString(),
        message: systemStatus.message,
        updates: [{
          time: now.toISOString(),
          status: systemStatus.status,
          message: systemStatus.message
        }]
      };
      logger.info(`New system incident created: ${currentIncident.id} - ${systemStatus.status}`);
    } else {
      // Update existing incident
      currentIncident.status = systemStatus.status;
      currentIncident.latestUpdate = now.toISOString();
      
      // Add new update to the array, limiting the size to prevent memory issues
      currentIncident.updates.push({
        time: now.toISOString(),
        status: systemStatus.status,
        message: systemStatus.message
      });
      
      // Keep only the most recent 20 updates to prevent memory bloat
      // We keep the first (original) update and the most recent ones
      const MAX_UPDATES = 20;
      if (currentIncident.updates.length > MAX_UPDATES) {
        const firstUpdate = currentIncident.updates[0]; // Keep the original incident start
        const recentUpdates = currentIncident.updates.slice(-1 * (MAX_UPDATES - 1)); // Keep recent updates
        currentIncident.updates = [firstUpdate, ...recentUpdates];
        
        if (isDebugMode) {
          logger.debug(`Trimmed incident updates array to ${currentIncident.updates.length} entries to prevent memory bloat`);
        }
      }
      
      logger.info(`Incident ${currentIncident.id} updated to ${systemStatus.status}`);
    }
  } 
  // If status returns to normal, resolve the incident if one exists
  else if (systemStatus.status === 'normal' && currentIncident && currentIncident.status !== 'resolved') {
    currentIncident.status = 'resolved';
    currentIncident.resolvedTime = now.toISOString();
    
    // Add the resolution update
    currentIncident.updates.push({
      time: now.toISOString(),
      status: 'resolved',
      message: 'System has returned to normal operation.'
    });
    
    // Check if we need to trim the updates array here too
    const MAX_UPDATES = 20;
    if (currentIncident.updates.length > MAX_UPDATES) {
      const firstUpdate = currentIncident.updates[0]; // Keep the original incident start
      const resolutionUpdate = currentIncident.updates[currentIncident.updates.length - 1]; // Keep the resolution
      const middleUpdates = currentIncident.updates.slice(-1 * (MAX_UPDATES - 2), -1); // Keep some recent pre-resolution updates
      currentIncident.updates = [firstUpdate, ...middleUpdates, resolutionUpdate];
      
      if (isDebugMode) {
        logger.debug(`Trimmed incident updates array to ${currentIncident.updates.length} entries on resolution`);
      }
    }
    
    logger.info(`Incident ${currentIncident.id} resolved`);
    
    // Keep the resolved incident visible for a period, then clear it
    const resolvedIncident = currentIncident;
    setTimeout(() => {
      // A new incident may have taken its place
      if (currentIncident !== resolvedIncident) return;
      currentIncident = null;
      logger.debug('Cleared resolved incident from memory');
    }, 30 * 60 * 1000).unref(); // 30 minutes
  }
}

/**
 * Check if the system is under heavy load and provide metrics
 * @route GET /api/system-status
 * @security Webhook OR Admin
 */
router.get('/system-status', authenticateWebhookOrUser, async (req, res) => {
  try {

    const age = Date.now() - statusCache.timestamp;
    if (statusCache.data && age < MAX_READING_AGE) {
      // Due for a new one: take it for the next request, don't make this one wait
      if (age >= CACHE_TTL) {
        refreshSystemStatus().catch(error => {
          logger.error(`Error refreshing system status: ${error.message}`);
        });
      }

      if (req.headers['if-none-match'] === statusCache.etag) {
        return res.status(304).end();
      }

      res.set('ETag', statusCache.etag);
      res.set('Cache-Control', 'public, max-age=15'); // 15 seconds
      
      // Add incident information if there is an active incident
      const responseWithIncident = {
        ...statusCache.data,
        incident: currentIncident
      };
      
      return res.json(responseWithIncident);
    }

    // No reading yet, or one too old to pass on: wait for a new one
    await refreshSystemStatus();
    
    // Retrieve the freshly updated cache
    const responseWithIncident = {
      ...statusCache.data,
      incident: currentIncident
    };
    
    // Set more aggressive cache headers to reduce load
    res.set('ETag', statusCache.etag);
    res.set('Cache-Control', `public, max-age=${CLIENT_CACHE_TTL}`); // 2 minutes client-side cache
    res.set('Expires', new Date(Date.now() + CLIENT_CACHE_TTL * 1000).toUTCString());
    
    // Include rate limit advice in headers
    res.set('X-RateLimit-Limit', '30'); // 30 requests per 10 minutes
    res.set('X-RateLimit-Remaining', '29'); // Just an example value
    res.set('X-RateLimit-Reset', Math.floor((Date.now() + 600000) / 1000)); // 10 minutes from now
    
    res.json(responseWithIncident);
  } catch (error) {
    logger.error(`Error retrieving system status: ${error.message}`);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * Notify the configured platforms (frontends, Discord) when this status check
 * calls for it: see lib/systemAlertPolicy.mjs.
 * @param {Array<object>} causes What is constrained, and how badly
 * @param {object} systemStatus Complete status information
 */
async function notifyIfNeeded(causes, systemStatus) {
  const announcement = alertPolicy.observe({
    causes,
    status: systemStatus.status,
    message: systemStatus.message,
    now: Date.now()
  });
  // One delivery at a time: a request can refresh the status while the
  // scheduled check is still sending. What is left goes out at the next check.
  if (!announcement || sendingNotification) return;

  sendingNotification = true;
  try {
    const results = await notificationManager.sendNotifications(
      announcement.status,
      announcement.message,
      systemStatus,
      currentIncident,
      process.env.FILE_SERVER_NODE_URL || 'unknown',
      announcement.channels
    );
    const undelivered = results.failedChannels.filter(channel => RETRIED_CHANNEL_TYPES.has(channel.type));
    alertPolicy.settle(announcement, undelivered);
    logger.info(
      `Notifications sent (${announcement.kind}): ${results.sent} successful, ${results.failed} failed` +
      (undelivered.length > 0 ? `, ${undelivered.length} to retry` : '')
    );
  } finally {
    sendingNotification = false;
  }
}

/**
 * Gets disk I/O metrics with correct rate calculations
 * @returns {Promise<object>} Disk I/O statistics with proper rate calculations
 */
async function getDiskIOMetrics() {
  if (isDebugMode) {
    logger.debug("Getting disk I/O metrics with forced double measurement");
  }
  
  // Always take a first measurement and then a second one after a delay
  // This is required because the library calculates rates between two calls
  
  // First measurement
  await si.disksIO();
  
  // Delay to allow for rate calculations (1 second)
  await new Promise(resolve => setTimeout(resolve, 1000));
  
  // Second measurement (this one will have rates)
  const stats = await si.disksIO();
  
  if (isDebugMode) {
    logger.debug(`Disk I/O stats: read_sec=${stats.rIO_sec || 0}, write_sec=${stats.wIO_sec || 0}`);
  }
  
  // If stats are still null/undefined, return default values
  if (!stats || typeof stats.rIO_sec === 'undefined') {
    return {
      rIO_sec: 0,
      wIO_sec: 0,
      tIO_sec: 0,
      rWaitPercent: 0,
      wWaitPercent: 0,
      tWaitPercent: 0
    };
  }
  
  return stats;
}

/**
 * Format bytes to a human-readable string
 * @param {number} bytes - Number of bytes
 * @returns {string} Formatted string with units
 */
function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  
  return parseFloat((bytes / Math.pow(1024, i)).toFixed(2)) + ' ' + sizes[i];
}

/**
 * Take a new reading, or join the one being taken. Used by both the API
 * endpoint and the scheduled background job. A reading that has not come back
 * within CACHE_TTL is not joined: a stuck command would hold up every later one.
 * @returns {Promise<object>} The complete system status object
 */
function refreshSystemStatus() {
  if (readingInProgress && Date.now() - readingInProgress.startedAt < CACHE_TTL) {
    return readingInProgress.promise;
  }
  const reading = { startedAt: Date.now(), promise: null };
  reading.promise = takeReading().finally(() => {
    if (readingInProgress === reading) readingInProgress = null;
  });
  readingInProgress = reading;
  return reading.promise;
}

/**
 * Measure the system, update the cache and the incident, and notify if needed
 * @returns {Promise<object>} The complete system status object
 */
async function takeReading() {
  // Collect system metrics in parallel for efficiency
  const [cpu, mem, currentLoad, fsSize, disksIO, processes] = await Promise.all([
    si.cpu(),
    si.mem(),
    si.currentLoad(),
    si.fsSize(),
    getDiskIOMetrics(),
    si.processes()
  ]);

  // Get Linux-specific load averages if available
  const loadAverage = process.platform === 'linux' ?
    (await si.currentLoad()).avgLoad :
    [0, 0, 0];

  // Calculate memory usage percentage using MemAvailable equivalent.
  // si.mem().used is `total - free` (includes reclaimable page cache),
  // which on a Linux file server with a warm disk cache routinely reports
  // 90%+ "used" while plenty of memory is actually available for processes.
  // (mem.total - mem.available) matches kernel MemAvailable, the number
  // `free -h` shows under the "available" column.
  const memActuallyUsed = mem.total - (mem.available ?? mem.free);
  const memUsagePercent = (memActuallyUsed / mem.total) * 100;

  // Filter to real storage drives only (excludes overlay, Docker bind-mounts, deduplicates mergerfs pools)
  const relevantDrives = getRelevantDrives(fsSize);

  // Average % across real drives — informational only, not used for threshold checks
  const diskUsagePercent = relevantDrives.length > 0
    ? relevantDrives.reduce((sum, d) => sum + (d.used / d.size) * 100, 0) / relevantDrives.length
    : 0;

  // Calculate CPU utilization (average across all cores)
  const cpuUsagePercent = currentLoad.currentLoad;

  // A drive is only "concerning" when BOTH its fill % is high AND it has little free space.
  // This prevents large media volumes (e.g. 87% full, 5 TB free) from falsely alerting.
  const levelOrder = { normal: 0, elevated: 1, heavy: 2, critical: 3 };
  const getDriveLevel = (drive) => {
    if (!MONITOR_DISK) return 'normal';
    const freeGB = drive.available / (1024 * 1024 * 1024);
    if (freeGB >= MIN_FREE_DRIVE_GB) return 'normal';
    if (drive.use >= THRESHOLDS.critical.disk) return 'critical';
    if (drive.use >= THRESHOLDS.heavy.disk) return 'heavy';
    if (drive.use >= THRESHOLDS.elevated.disk) return 'elevated';
    return 'normal';
  };

  const worstDrive = relevantDrives.length > 0
    ? relevantDrives.reduce((w, d) =>
        levelOrder[getDriveLevel(d)] > levelOrder[getDriveLevel(w)] ? d : w,
        relevantDrives[0])
    : null;
  const worstDriveLevel = worstDrive ? getDriveLevel(worstDrive) : 'normal';

  // Everything that is monitored, each with its own level
  const getUsageLevel = (value, resource) =>
    ['critical', 'heavy', 'elevated'].find(level => value >= THRESHOLDS[level][resource]) ?? 'normal';
  const causes = [
    ...(MONITOR_CPU ? [{ key: 'cpu', label: 'CPU', level: getUsageLevel(cpuUsagePercent, 'cpu') }] : []),
    ...(MONITOR_MEMORY ? [{ key: 'memory', label: 'Memory', level: getUsageLevel(memUsagePercent, 'memory') }] : []),
    ...relevantDrives.map(drive => ({
      key: `drive:${drive.mount}`,
      label: `Drive ${drive.mount}`,
      level: getDriveLevel(drive)
    }))
  ];

  // The overall status is the worst of them
  const status = causes.reduce(
    (worst, cause) => (levelOrder[cause.level] > levelOrder[worst] ? cause.level : worst),
    'normal'
  );
  const message = {
    normal: 'System is operating normally.',
    elevated: 'System is under moderate load but operating normally.',
    heavy: 'System is under heavy load. User experience may be affected.',
    critical: 'System resources are critically constrained. User experience will be degraded.'
  }[status];

  // Build detailed message
  let detailedMessage = message;
  if (status !== 'normal') {
    const highestUtilization = [
      { name: 'CPU', value: cpuUsagePercent },
      { name: 'Memory', value: memUsagePercent },
      { name: 'Disk', value: diskUsagePercent }
    ].sort((a, b) => b.value - a.value)[0];
    detailedMessage += ` The ${highestUtilization.name} utilization is at ${highestUtilization.value.toFixed(1)}%.`;
  }

  // Add drive details only when a drive is actually concerning (low free space + high %)
  if (worstDrive && worstDriveLevel !== 'normal') {
    const freeGB = (worstDrive.available / (1024 * 1024 * 1024)).toFixed(1);
    detailedMessage += ` Drive ${worstDrive.mount} is at ${worstDrive.use.toFixed(1)}% capacity with ${freeGB} GB free.`;
  }

  // Aggregate totals from relevant drives (for informational display)
  const totalDiskSpace = relevantDrives.reduce((sum, d) => sum + d.size, 0);
  const freeDiskSpace = relevantDrives.reduce((sum, d) => sum + d.available, 0);
  
  // Prepare system status object
  const systemStatus = {
    status,
    message: detailedMessage,
    metrics: {
      cpu: {
        usage: cpuUsagePercent.toFixed(1),
        cores: cpu.cores,
        model: cpu.manufacturer + ' ' + cpu.brand
      },
      memory: {
        usage: memUsagePercent.toFixed(1),
        total: formatBytes(mem.total),
        // free now reports MemAvailable (memory usable without swapping),
        // matching the corrected `usage` percentage. Old behavior reported
        // MemFree which excluded reclaimable cache.
        free: formatBytes(mem.available ?? mem.free),
        used: formatBytes(memActuallyUsed)
      },
      disk: {
        usage: diskUsagePercent.toFixed(1),
        total: formatBytes(totalDiskSpace),
        free: formatBytes(freeDiskSpace),
        io: disksIO ? {
          read_sec: formatBytes(disksIO.rIO_sec || 0),
          write_sec: formatBytes(disksIO.wIO_sec || 0),
          total_sec: formatBytes(disksIO.tIO_sec || 0),
          read_wait_percent: disksIO.rWaitPercent ? disksIO.rWaitPercent.toFixed(1) : '0.0',
          write_wait_percent: disksIO.wWaitPercent ? disksIO.wWaitPercent.toFixed(1) : '0.0',
          total_wait_percent: disksIO.tWaitPercent ? disksIO.tWaitPercent.toFixed(1) : '0.0'
        } : null,
        drives: relevantDrives.map(drive => ({
          fs: drive.fs,
          type: drive.type,
          mount: drive.mount,
          size: formatBytes(drive.size),
          used: formatBytes(drive.used),
          available: formatBytes(drive.available),
          use: drive.use.toFixed(1) + '%'
        }))
      },
      processes: {
        total: processes.all,
        running: processes.running
      },
      loadAverage
    },
    timestamp: new Date().toISOString()
  };
  
  // Update incident tracking
  updateIncidentStatus(systemStatus);
  
  // Calculate ETag for the response
  const responseWithIncident = {
    ...systemStatus,
    incident: currentIncident
  };
  
  const etag = createHash('md5')
    .update(JSON.stringify(responseWithIncident))
    .digest('hex');
  
  // Update the cache
  statusCache.data = systemStatus;
  statusCache.timestamp = Date.now();
  statusCache.etag = etag;
  
  // Log system status for monitoring
  if (status !== 'normal') {
    logger.info(`System status: ${status} - ${detailedMessage}`);
  } else if (isDebugMode) {
    logger.debug(`System status: ${status}`);
  }

  // Don't await to prevent blocking
  notifyIfNeeded(causes, systemStatus).catch(error => {
    logger.error(`Error sending notification: ${error.message}`);
  });
  
  return systemStatus;
}

// Schedule periodic system status checks - runs every 60 seconds (CACHE_TTL)
// This ensures the cache is always fresh and we detect system issues proactively
scheduleJob(`*/${CACHE_TTL / 1000} * * * * *`, () => {
  enqueueTask(TaskType.SYSTEM_MONITORING, 'Scheduled System Health Check', async () => {
    try {
      if (isDebugMode) {
        logger.debug('Running scheduled system health check (refreshing cache)...');
      }
      
      // Use the shared refresh function to update cache and handle all logic
      const systemStatus = await refreshSystemStatus();
      
      return `Scheduled system health check completed: ${systemStatus.status}`;
    } catch (error) {
      logger.error(`Error in scheduled system health check: ${error.message}`);
      return `Error in scheduled system health check: ${error.message}`;
    }
  }).catch(error => {
    logger.error(`Failed to enqueue system health check task: ${error.message}`);
  });
});

/**
 * Get current task manager status
 * @route GET /api/tasks
 * @security Webhook OR Admin
 */
router.get('/tasks', authenticateWebhookOrUser, async (req, res) => {
  try {

    // Get task status from task manager
    const taskStatus = getTaskStatus();
    
    // Convert task type numbers to readable names
    const taskTypeNames = {
      [TaskType.API_REQUEST]: 'API Request',
      [TaskType.SYSTEM_MONITORING]: 'System Monitoring',
      [TaskType.MEDIA_SCAN]: 'Media Scan',
      [TaskType.MOVIE_SCAN]: 'Movie Scan',
      [TaskType.TV_SCAN]: 'TV Show Scan',
      [TaskType.METADATA_HASH]: 'Metadata Hash',
      [TaskType.BLURHASH]: 'Blurhash',
      [TaskType.DOWNLOAD]: 'TMDB Download',
      [TaskType.CAPTION_GENERATE]: 'Caption Generation',
      [TaskType.CACHE_CLEANUP]: 'Cache Cleanup'
    };
    
    // Format active tasks with readable type names
    const formattedActiveTasks = taskStatus.activeTasks.map(task => ({
      id: task.id,
      type: taskTypeNames[task.type] || `Unknown (${task.type})`,
      typeValue: task.type,
      name: task.name,
      runningForMs: task.runningForMs,
      runningForSeconds: Math.floor(task.runningForMs / 1000)
    }));
    
    // Format queue sizes with readable type names
    const formattedQueues = {};
    Object.entries(taskStatus.queueSizes).forEach(([type, size]) => {
      const typeName = taskTypeNames[type] || `Unknown (${type})`;
      formattedQueues[typeName] = {
        size,
        type: parseFloat(type)
      };
    });
    
    // Format completion history with readable type names
    const formattedHistory = {};
    Object.entries(taskStatus.completionHistory || {}).forEach(([type, history]) => {
      const typeName = taskTypeNames[type] || `Unknown (${type})`;
      formattedHistory[typeName] = history.map(completion => ({
        name: completion.name,
        durationMs: completion.durationMs,
        durationSeconds: Math.floor(completion.durationMs / 1000),
        completedAt: completion.completedAt,
        completedAgo: completion.completedAgo
      }));
    });
    
    res.json({
      success: true,
      activeTasks: formattedActiveTasks,
      queueSizes: formattedQueues,
      completionHistory: formattedHistory,
      summary: {
        totalActiveTasks: formattedActiveTasks.length,
        totalQueued: Object.values(taskStatus.queueSizes).reduce((sum, count) => sum + count, 0)
      },
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    logger.error(`Error retrieving task status: ${error.message}`);
    res.status(500).json({ error: 'Internal server error' });
  }
});

  return router;
}
