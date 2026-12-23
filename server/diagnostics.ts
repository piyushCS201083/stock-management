/**
 * Lightweight in-memory bandwidth & efficiency diagnostics tracker.
 * Never records credentials, passwords, serial number lists, or private record bodies.
 */

export interface RouteMetric {
  count: number;
  rawBytes: number;
  wireBytes: number;
  notModifiedCount: number;
}

export interface BandwidthDiagnosticsSnapshot {
  startedAt: string;
  uptimeSeconds: number;
  persistenceNote: string;
  http: {
    totalRequests: number;
    totalRawResponseBytes: number;
    totalWireResponseBytes: number;
    byteMeasurementMode: 'measured_uncompressed_and_compressed' | 'mixed_streaming';
    gzipResponses: number;
    notModified304Count: number;
    estimatedBytesSaved: number;
    savingsPercent: number;
    topRoutes: Array<{
      route: string;
      count: number;
      rawBytes: number;
      wireBytes: number;
      notModifiedCount: number;
    }>;
  };
  sync: {
    fullSyncRequests: number;
    incrementalDeltaRequests: number;
    incrementalNoChangeHits: number;
    sseActiveConnections: number;
    sseEventsBroadcast: number;
    cacheHits: number;
    cacheMisses: number;
    tombstonesTracked: number;
  };
  database: {
    totalQueries: number;
    incrementalQueries: number;
    cacheInvalidations: number;
  };
  external: {
    cloudinaryUploadCount: number;
    cloudinaryUploadAttempts: number;
    cloudinaryUploadRetries: number;
    cloudinaryUploadBytes: number;
    cloudinaryDownloadCount: number;
    cloudinaryDownloadBytes: number;
    cloudinaryAutoBackups: number;
    cloudinaryManualBackups: number;
    cloudinarySkippedRedundantBackups: number;
    geminiOcrRequests: number;
    geminiOcrRequestBytes: number;
    geminiOcrRetries: number;
    geminiOcrErrors: number;
    githubSyncCalls: number;
  };
}

let startedAt = new Date().toISOString();
let totalRequests = 0;
let totalRawResponseBytes = 0;
let totalWireResponseBytes = 0;
let gzipResponses = 0;
let notModified304Count = 0;
const routeMetrics = new Map<string, RouteMetric>();

let fullSyncRequests = 0;
let incrementalDeltaRequests = 0;
let incrementalNoChangeHits = 0;
let sseActiveConnections = 0;
let sseEventsBroadcast = 0;
let cacheHits = 0;
let cacheMisses = 0;
let tombstonesTracked = 0;

let totalQueries = 0;
let incrementalQueries = 0;
let cacheInvalidations = 0;

let cloudinaryUploadCount = 0;
let cloudinaryUploadAttempts = 0;
let cloudinaryUploadRetries = 0;
let cloudinaryUploadBytes = 0;
let cloudinaryDownloadCount = 0;
let cloudinaryDownloadBytes = 0;
let cloudinaryAutoBackups = 0;
let cloudinaryManualBackups = 0;
let cloudinarySkippedRedundantBackups = 0;

let geminiOcrRequests = 0;
let geminiOcrRequestBytes = 0;
let geminiOcrRetries = 0;
let geminiOcrErrors = 0;
let githubSyncCalls = 0;

const MAX_TRACKED_ROUTES = 80;

function normalizeRouteKey(rawPath: string): string {
  const pathOnly = rawPath.split('?')[0] || '/';
  // Collapse dynamic IDs/serials/dates to prevent unbounded map growth or exposing identifiers
  return pathOnly
    .replace(/\/api\/records\/[^/]+/, '/api/records/:date')
    .replace(/\/api\/serials\/(?!trace$|check-active$)[^/]+/, '/api/serials/:serialNo')
    .replace(/\/api\/charger-records\/[^/]+/, '/api/charger-records/:date')
    .replace(/\/api\/charger-serials\/[^/]+/, '/api/charger-serials/:serialNo')
    .replace(/\/api\/vehicle-records\/[^/]+/, '/api/vehicle-records/:date')
    .replace(/\/api\/vehicle-serials\/[^/]+/, '/api/vehicle-serials/:serialNo')
    .replace(/\/api\/(chassis|motor|controller)-records\/[^/]+/, '/api/$1-records/:date')
    .replace(/\/api\/(chassis|motor|controller)-serials\/[^/]+/, '/api/$1-serials/:serialNo')
    .replace(/\/api\/transfers\/[^/]+/, '/api/transfers/:id')
    .replace(/\/api\/admin\/transfers\/[^/]+/, '/api/admin/transfers/:id')
    .replace(/\/api\/admin\/branch-credentials\/[^/]+/, '/api/admin/branch-credentials/:loginId');
}

export function recordHttpResponse(params: {
  method: string;
  path: string;
  rawBytes: number;
  wireBytes: number;
  gzipped: boolean;
  statusCode: number;
}) {
  totalRequests += 1;
  const raw = Math.max(0, Math.floor(params.rawBytes || 0));
  const wire = Math.max(0, Math.floor(params.wireBytes || 0));
  totalRawResponseBytes += raw;
  totalWireResponseBytes += wire;
  if (params.gzipped) gzipResponses += 1;
  if (params.statusCode === 304) notModified304Count += 1;

  const key = `${params.method.toUpperCase()} ${normalizeRouteKey(params.path)}`;
  let entry = routeMetrics.get(key);
  if (!entry) {
    if (routeMetrics.size >= MAX_TRACKED_ROUTES) {
      return;
    }
    entry = { count: 0, rawBytes: 0, wireBytes: 0, notModifiedCount: 0 };
    routeMetrics.set(key, entry);
  }
  entry.count += 1;
  entry.rawBytes += raw;
  entry.wireBytes += wire;
  if (params.statusCode === 304) entry.notModifiedCount += 1;
}

export function recordDbQuery(isIncremental = false) {
  totalQueries += 1;
  if (isIncremental) incrementalQueries += 1;
}

export function recordFullSyncRequest() {
  fullSyncRequests += 1;
}

export function recordIncrementalDeltaRequest(hasChanges: boolean) {
  incrementalDeltaRequests += 1;
  if (!hasChanges) incrementalNoChangeHits += 1;
}

export function setSseActiveConnections(count: number) {
  sseActiveConnections = Math.max(0, count);
}

export function recordSseBroadcast() {
  sseEventsBroadcast += 1;
}

export function recordCacheHit() {
  cacheHits += 1;
}

export function recordCacheMiss() {
  cacheMisses += 1;
}

export function recordCacheInvalidation() {
  cacheInvalidations += 1;
}

export function setTombstonesTracked(count: number) {
  tombstonesTracked = Math.max(0, count);
}

export function recordCloudinaryUpload(bytes: number) {
  cloudinaryUploadCount += 1;
  cloudinaryUploadBytes += Math.max(0, Math.floor(bytes || 0));
}

export function recordCloudinaryUploadAttempt(isRetry = false) {
  cloudinaryUploadAttempts += 1;
  if (isRetry) cloudinaryUploadRetries += 1;
}

export function recordCloudinaryDownload(bytes: number) {
  cloudinaryDownloadCount += 1;
  cloudinaryDownloadBytes += Math.max(0, Math.floor(bytes || 0));
}

export function recordCloudinaryBackupKind(kind: 'auto' | 'manual' | 'skipped') {
  if (kind === 'auto') cloudinaryAutoBackups += 1;
  else if (kind === 'manual') cloudinaryManualBackups += 1;
  else cloudinarySkippedRedundantBackups += 1;
}

export function recordGeminiOcrRequest(base64Bytes: number) {
  geminiOcrRequests += 1;
  geminiOcrRequestBytes += Math.max(0, Math.floor(base64Bytes || 0));
}

export function recordGeminiOcrRetry() {
  geminiOcrRetries += 1;
}

export function recordGeminiOcrError() {
  geminiOcrErrors += 1;
}

export function recordGithubSyncCall() {
  githubSyncCalls += 1;
}

export function getBandwidthDiagnostics(): BandwidthDiagnosticsSnapshot {
  const saved = Math.max(0, totalRawResponseBytes - totalWireResponseBytes);
  const savingsPercent =
    totalRawResponseBytes > 0 ? Math.round((saved / totalRawResponseBytes) * 1000) / 10 : 0;

  const topRoutes = Array.from(routeMetrics.entries())
    .map(([route, m]) => ({
      route,
      count: m.count,
      rawBytes: m.rawBytes,
      wireBytes: m.wireBytes,
      notModifiedCount: m.notModifiedCount,
    }))
    .sort((a, b) => b.wireBytes - a.wireBytes)
    .slice(0, 15);

  return {
    startedAt,
    uptimeSeconds: Math.round(process.uptime()),
    persistenceNote:
      'In-memory diagnostics counters reset automatically when the Render service restarts or redeploys. Persistent backup schedule timestamps are stored in Supabase.',
    http: {
      totalRequests,
      totalRawResponseBytes,
      totalWireResponseBytes,
      byteMeasurementMode: 'mixed_streaming',
      gzipResponses,
      notModified304Count,
      estimatedBytesSaved: saved,
      savingsPercent,
      topRoutes,
    },
    sync: {
      fullSyncRequests,
      incrementalDeltaRequests,
      incrementalNoChangeHits,
      sseActiveConnections,
      sseEventsBroadcast,
      cacheHits,
      cacheMisses,
      tombstonesTracked,
    },
    database: {
      totalQueries,
      incrementalQueries,
      cacheInvalidations,
    },
    external: {
      cloudinaryUploadCount,
      cloudinaryUploadAttempts,
      cloudinaryUploadRetries,
      cloudinaryUploadBytes,
      cloudinaryDownloadCount,
      cloudinaryDownloadBytes,
      cloudinaryAutoBackups,
      cloudinaryManualBackups,
      cloudinarySkippedRedundantBackups,
      geminiOcrRequests,
      geminiOcrRequestBytes,
      geminiOcrRetries,
      geminiOcrErrors,
      githubSyncCalls,
    },
  };
}

export function resetBandwidthDiagnostics() {
  startedAt = new Date().toISOString();
  totalRequests = 0;
  totalRawResponseBytes = 0;
  totalWireResponseBytes = 0;
  gzipResponses = 0;
  notModified304Count = 0;
  routeMetrics.clear();

  fullSyncRequests = 0;
  incrementalDeltaRequests = 0;
  incrementalNoChangeHits = 0;
  sseEventsBroadcast = 0;
  cacheHits = 0;
  cacheMisses = 0;

  totalQueries = 0;
  incrementalQueries = 0;
  cacheInvalidations = 0;

  cloudinaryUploadCount = 0;
  cloudinaryUploadAttempts = 0;
  cloudinaryUploadRetries = 0;
  cloudinaryUploadBytes = 0;
  cloudinaryDownloadCount = 0;
  cloudinaryDownloadBytes = 0;
  cloudinaryAutoBackups = 0;
  cloudinaryManualBackups = 0;
  cloudinarySkippedRedundantBackups = 0;

  geminiOcrRequests = 0;
  geminiOcrRequestBytes = 0;
  geminiOcrRetries = 0;
  geminiOcrErrors = 0;
  githubSyncCalls = 0;
}
