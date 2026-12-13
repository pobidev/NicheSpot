const activeSyncJobs = new Map();

export function updateJobEta(job, done, total) {
  if (!job) return;
  if (!total || total <= 0) {
    job.eta_seconds = null;
    return;
  }
  if (done >= total) {
    job.eta_seconds = 0;
    return;
  }
  const elapsedSec = (Date.now() - (job.phase_started_at || job.started_at || Date.now())) / 1000;
  if (done >= 5 && elapsedSec >= 1) {
    const rate = done / elapsedSec;
    if (rate > 0) {
      job.eta_seconds = Math.max(1, Math.round((total - done) / rate));
    }
  }
}

export function getSyncJob(userId) {
  return activeSyncJobs.get(userId) || null;
}

export function startSyncJob(userId, source, message) {
  const existing = activeSyncJobs.get(userId);
  if (existing && existing.status === 'running') {
    return { alreadyRunning: true, job: existing };
  }

  const job = {
    status: 'running',
    source,
    phase: 'preparing',
    message: message || 'Iniciando sincronización...',
    albums_page: 0,
    albums_total_pages: 0,
    tracks_page: 0,
    tracks_total_pages: 0,
    tracks_fetched: 0,
    resolved_checked: 0,
    resolved_total: 0,
    tracklists_checked: 0,
    tracklists_total: 0,
    imported: 0,
    updated: 0,
    skipped_incomplete: 0,
    total_found: 0,
    started_at: Date.now(),
    phase_started_at: Date.now(),
    eta_seconds: null,
    has_listenbrainz_turbo: Boolean(process.env.LISTENBRAINZ_TOKEN),
    finished_at: null,
    error: null,
  };

  activeSyncJobs.set(userId, job);
  return { alreadyRunning: false, job };
}
