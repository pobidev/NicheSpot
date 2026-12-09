import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import * as api from '../api';
import { parseHistoryFiles, filterParsedTracks } from '../utils/historyParsers';
import {
  IconArrowLeft,
  IconRefresh,
  IconSpinner,
  IconUpload,
  IconCopy,
  IconCheck,
  IconRadio,
  IconSpotify,
  IconYouTubeMusic,
  IconAppleMusic,
} from '../components/Icons';

const PLATFORMS = [
  {
    id: 'spotify',
    name: 'Spotify',
    subtitle: 'Archivo JSON',
    Icon: IconSpotify,
    badgeClass: 'bg-emerald-500/15 text-emerald-500 border-emerald-500/25',
  },
  {
    id: 'ytmusic',
    name: 'YouTube Music',
    subtitle: 'Takeout JSON',
    Icon: IconYouTubeMusic,
    badgeClass: 'bg-red-500/15 text-red-500 border-red-500/25',
  },
  {
    id: 'apple',
    name: 'Apple Music',
    subtitle: 'Archivo CSV',
    Icon: IconAppleMusic,
    badgeClass: 'bg-pink-500/15 text-pink-500 border-pink-500/25',
  },
  {
    id: 'lastfm',
    name: 'Last.fm',
    subtitle: 'Usuario directo',
    Icon: IconRadio,
    badgeClass: 'bg-rose-500/15 text-rose-500 border-rose-500/25',
  },
];

const FILE_GUIDES = {
  spotify: {
    accept: '.json,.csv',
    multiple: true,
    steps: [
      'Entra en spotify.com/account/privacy y pide tu "Historial de reproducción ampliado" (o "Datos de cuenta").',
      'Descarga y descomprime el ZIP que llega por correo.',
      'Selecciona aquí uno o varios archivos Streaming_History_Audio_*.json.',
    ],
  },
  ytmusic: {
    accept: '.json',
    multiple: true,
    steps: [
      'Abre takeout.google.com y marca solo "YouTube y YouTube Music".',
      'En "Todos los datos" deja solo "Historial" y cambia el formato a JSON.',
      'Descomprime el archivo y sube watch-history.json.',
    ],
  },
  apple: {
    accept: '.csv',
    multiple: true,
    steps: [
      'Entra en privacy.apple.com y solicita "Información de Servicios Multimedia de Apple".',
      'Descomprime el paquete y sube Apple Music Play Activity.csv.',
    ],
  },
};

function formatDurationShort(totalSeconds) {
  const sec = Math.max(0, Math.round(Number(totalSeconds) || 0));
  if (sec < 60) return `${Math.max(5, sec)}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  if (mins < 60) {
    return rem >= 15 ? `${mins} min ${rem}s` : `${mins} min`;
  }
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

function estimateImportSeconds(stats, hasListenbrainzTurbo) {
  if (!stats) return 0;
  const missing = Number(stats.tracksMissingAlbum || 0);
  const albums = Number(stats.uniqueAlbums || 0);
  // Realistic cold-cache throughput:
  // - ListenBrainz batch (75/req) + Deezer fallback: ~22 tracks/s
  // - Deezer + artist discography prefetch: ~7.5 tracks/s
  // - Known albums tracklist verification: ~12 albums/s
  const resolveRate = hasListenbrainzTurbo ? 22 : 7.5;
  const resolveSec = missing / resolveRate;
  const verifySec = (albums + Math.round(missing * 0.25)) / 12;
  return Math.max(5, Math.round(resolveSec + verifySec));
}

function getJobPercent(job) {
  if (!job) return 0;
  if (job.status === 'completed') return 100;
  if (job.phase === 'resolving' && job.resolved_total > 0) {
    return Math.min(95, Math.round((job.resolved_checked / job.resolved_total) * 100));
  }
  if (job.phase === 'analyzing' && job.tracklists_total > 0) {
    return Math.min(98, Math.round((job.tracklists_checked / job.tracklists_total) * 100));
  }
  if (job.phase === 'saving') return 99;
  return 0;
}

export default function Sync() {
  const navigate = useNavigate();
  const { user, updateUser } = useAuth();
  const fileInputRef = useRef(null);

  const [section, setSection] = useState('history'); // 'history' | 'live'
  const [platform, setPlatform] = useState(null); // null | 'spotify' | 'ytmusic' | 'apple' | 'lastfm'

  // File import state
  const [parsing, setParsing] = useState(false);
  const [parsedData, setParsedData] = useState(null);
  const [parseError, setParseError] = useState('');
  const [selectedNames, setSelectedNames] = useState([]);
  const [minPlays, setMinPlays] = useState(1);
  const [period, setPeriod] = useState('all'); // 'all' | '1y' | '6m'

  // Last.fm state
  const [lastfmInput, setLastfmInput] = useState(() => user?.lastfm_username || '');
  const [savedLastfm, setSavedLastfm] = useState(() => user?.lastfm_username || '');
  const [savingLastfm, setSavingLastfm] = useState(false);

  // Scrobbler (Pano / Web Scrobbler) state
  const [scrobbleInfo, setScrobbleInfo] = useState(null);
  const [loadingToken, setLoadingToken] = useState(false);
  const [copiedField, setCopiedField] = useState('');

  // Shared background sync job state
  const [syncJob, setSyncJob] = useState(null);
  const [hasListenbrainzTurbo, setHasListenbrainzTurbo] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [cleaningSingles, setCleaningSingles] = useState(false);
  const [feedback, setFeedback] = useState(null);

  const scrobbleBaseUrl =
    typeof window !== 'undefined' ? `${window.location.origin}/api/scrobble` : '/api/scrobble';

  const isRunning = syncJob?.status === 'running';

  const pollStatus = useCallback(async () => {
    try {
      const job = await api.getSyncStatus();
      if (job?.has_listenbrainz_turbo !== undefined) {
        setHasListenbrainzTurbo(Boolean(job.has_listenbrainz_turbo));
      }
      if (!job || job.status === 'idle') return null;
      setSyncJob(job);
      return job;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    let active = true;
    let timer = null;

    api
      .getProfile()
      .then((p) => {
        if (!active || !p) return;
        setLastfmInput(p.lastfm_username || '');
        setSavedLastfm(p.lastfm_username || '');
      })
      .catch(() => {});

    const tick = async () => {
      const job = await pollStatus();
      if (!active) return;
      if (job?.status === 'running') {
        timer = setTimeout(tick, 1800);
      }
    };
    tick();

    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [pollStatus]);

  useEffect(() => {
    if (!isRunning) return;
    const timer = setInterval(async () => {
      const job = await pollStatus();
      if (job && job.status !== 'running') {
        clearInterval(timer);
        if (job.status === 'completed') {
          api.getUserAlbums(undefined, { force: true }).catch(() => {});
          api.getProfile({ force: true }).catch(() => {});
        }
      }
    }, 1800);
    return () => clearInterval(timer);
  }, [isRunning, pollStatus]);

  const loadScrobbleToken = useCallback(async () => {
    setLoadingToken(true);
    try {
      const data = await api.getScrobbleToken();
      setScrobbleInfo(data);
    } catch (err) {
      setFeedback({ type: 'error', text: err.message || 'No se pudo obtener el código.' });
    } finally {
      setLoadingToken(false);
    }
  }, []);

  useEffect(() => {
    if (section === 'live' && !scrobbleInfo) {
      loadScrobbleToken();
    }
  }, [section, scrobbleInfo, loadScrobbleToken]);

  const resetFileSelection = () => {
    setParsedData(null);
    setParseError('');
    setSelectedNames([]);
    setMinPlays(1);
    setPeriod('all');
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const selectPlatform = (id) => {
    setPlatform(id);
    resetFileSelection();
    setFeedback(null);
  };

  const switchSection = (next) => {
    setSection(next);
    setPlatform(null);
    resetFileSelection();
    setFeedback(null);
  };

  const handleFilesSelected = async (e) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;

    setParsing(true);
    setParseError('');
    setParsedData(null);
    setFeedback(null);
    setSelectedNames(files.map((f) => f.name));

    try {
      const entries = await Promise.all(
        files.map(async (f) => ({ name: f.name, text: await f.text() }))
      );
      const parsed = parseHistoryFiles(entries);
      setParsedData(parsed);
    } catch (err) {
      setParseError(err.message || 'No se pudo leer el archivo.');
    } finally {
      setParsing(false);
    }
  };

  const hasTimestamps = useMemo(
    () => Boolean(parsedData?.tracks?.some((t) => Number(t.last_played_uts || 0) > 0)),
    [parsedData]
  );

  const filteredPreview = useMemo(() => {
    if (!parsedData?.tracks?.length) return null;
    const nowUts = Math.floor(Date.now() / 1000);
    const sinceUts =
      period === '6m'
        ? nowUts - 180 * 24 * 60 * 60
        : period === '1y'
          ? nowUts - 365 * 24 * 60 * 60
          : 0;
    return filterParsedTracks(parsedData.tracks, { minPlays, sinceUts });
  }, [parsedData, minPlays, period]);

  const handleStartImport = async () => {
    const tracksToImport = filteredPreview?.tracks || [];
    if (tracksToImport.length === 0 || isRunning) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await api.importHistory({
        source: parsedData.source,
        tracks: tracksToImport,
      });
      if (res?.job) {
        setSyncJob(res.job);
      }
      resetFileSelection();
    } catch (err) {
      setFeedback({ type: 'error', text: err.message || 'No se pudo iniciar la importación.' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveLastfm = async () => {
    const clean = lastfmInput.trim();
    setSavingLastfm(true);
    setFeedback(null);
    try {
      const updated = await api.updateProfile({ lastfm_username: clean });
      setSavedLastfm(updated?.lastfm_username || clean);
      updateUser({ ...user, lastfm_username: updated?.lastfm_username || clean });
      setFeedback({ type: 'success', text: clean ? 'Usuario guardado.' : 'Usuario desvinculado.' });
    } catch (err) {
      setFeedback({ type: 'error', text: err.message || 'Error al guardar.' });
    } finally {
      setSavingLastfm(false);
    }
  };

  const handleSyncLastfm = async () => {
    const clean = lastfmInput.trim();
    if (!clean || isRunning) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      if (clean !== savedLastfm.trim()) {
        const updated = await api.updateProfile({ lastfm_username: clean });
        setSavedLastfm(updated?.lastfm_username || clean);
        updateUser({ ...user, lastfm_username: updated?.lastfm_username || clean });
      }
      const res = await api.syncLastfm();
      if (res?.job) setSyncJob(res.job);
    } catch (err) {
      setFeedback({ type: 'error', text: err.message || 'Error al sincronizar Last.fm.' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopy = async (field, value) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      setTimeout(() => setCopiedField(''), 1800);
    } catch {
      // Fallback sin romper UI
    }
  };

  const handleRegenerateToken = async () => {
    setLoadingToken(true);
    try {
      const data = await api.regenerateScrobbleToken();
      setScrobbleInfo((prev) => ({ ...prev, token: data.token }));
    } catch (err) {
      setFeedback({ type: 'error', text: err.message || 'No se pudo regenerar el código.' });
    } finally {
      setLoadingToken(false);
    }
  };

  const activePlatformObj = PLATFORMS.find((p) => p.id === platform);
  const fileGuide = FILE_GUIDES[platform] || null;
  const percent = getJobPercent(syncJob);

  return (
    <div className="p-4 space-y-4">
      {/* Cabecera */}
      <div className="flex items-center gap-2.5">
        <button
          type="button"
          onClick={() => (platform ? selectPlatform(null) : navigate('/profile'))}
          className="p-2 rounded-xl bg-card hover:bg-cardhover border border-borderc text-main transition-colors active:scale-95"
          aria-label="Volver"
        >
          <IconArrowLeft className="w-4 h-4" />
        </button>
        <div className="min-w-0">
          <h1 className="text-base font-bold text-main truncate">
            {activePlatformObj ? activePlatformObj.name : 'Sincronizar historial'}
          </h1>
          <p className="text-xs text-muted">
            {section === 'live'
              ? 'Escuchas nuevas en Android / PC'
              : activePlatformObj
                ? 'Paso 2 de 2'
                : 'Paso 1 de 2 · Elige plataforma'}
          </p>
        </div>
      </div>

      {/* Pestañas principales: Importar historial vs En vivo (Pano) */}
      <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-inputbg border border-borderc">
        <button
          type="button"
          onClick={() => switchSection('history')}
          className={`py-2 rounded-lg text-xs font-semibold transition-colors ${
            section === 'history' ? 'bg-primary text-onprimary' : 'text-muted hover:text-main'
          }`}
        >
          Importar historial
        </button>
        <button
          type="button"
          onClick={() => switchSection('live')}
          className={`py-2 rounded-lg text-xs font-semibold transition-colors ${
            section === 'live' ? 'bg-primary text-onprimary' : 'text-muted hover:text-main'
          }`}
        >
          En vivo (Pano)
        </button>
      </div>

      {/* Estado de sincronización / importación en curso o terminada */}
      {syncJob && syncJob.status !== 'idle' && (
        <div className="bg-card border border-borderc rounded-2xl p-3.5 space-y-2 shadow-xs">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              {syncJob.status === 'running' ? (
                <IconSpinner className="w-4 h-4 text-primary flex-shrink-0" />
              ) : syncJob.status === 'completed' ? (
                <IconCheck className="w-4 h-4 text-primarytext flex-shrink-0" />
              ) : null}
              <p
                className={`text-xs font-medium truncate ${
                  syncJob.status === 'error' ? 'text-statuserror' : 'text-main'
                }`}
              >
                {syncJob.message || syncJob.error}
              </p>
            </div>
            {syncJob.status === 'completed' && (
              <button
                type="button"
                onClick={() => navigate('/profile')}
                className="px-2.5 py-1 rounded-lg bg-primarysubtle text-primarytext text-[11px] font-semibold flex-shrink-0"
              >
                Ver perfil
              </button>
            )}
          </div>

          {syncJob.status === 'running' && (
            <div className="space-y-1.5">
              <div className="h-1.5 w-full rounded-full bg-inputbg overflow-hidden">
                {percent > 0 ? (
                  <div
                    className="h-full rounded-full bg-primary transition-all duration-300"
                    style={{ width: `${percent}%` }}
                  />
                ) : (
                  <div className="h-full w-1/3 rounded-full bg-primary/70 animate-pulse" />
                )}
              </div>
              <div className="flex items-center justify-between gap-2 text-[11px] text-muted">
                <span>Se ejecuta en segundo plano: puedes navegar por la app.</span>
                {syncJob.eta_seconds > 0 && (
                  <span className="font-medium text-main flex-shrink-0">
                    ~{formatDurationShort(syncJob.eta_seconds)} restantes
                  </span>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* PESTAÑA 1: IMPORTAR HISTORIAL */}
      {section === 'history' && !platform && (
        <div className="grid grid-cols-2 gap-2.5">
          {PLATFORMS.map((item) => {
            const Icon = item.Icon;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => selectPlatform(item.id)}
                className="text-left bg-card hover:bg-cardhover border border-borderc rounded-2xl p-4 space-y-2.5 transition-colors active:scale-[0.98] shadow-xs"
              >
                <div
                  className={`w-10 h-10 rounded-xl border flex items-center justify-center ${item.badgeClass}`}
                >
                  <Icon className="w-5 h-5" />
                </div>
                <div>
                  <p className="text-sm font-bold text-main">{item.name}</p>
                  <p className="text-[11px] text-muted mt-0.5">{item.subtitle}</p>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {/* Importación por archivo (Spotify / YT Music / Apple Music) */}
      {section === 'history' && platform && platform !== 'lastfm' && fileGuide && (
        <div className="bg-card border border-borderc rounded-2xl p-4 space-y-4 shadow-xs">
          <ol className="space-y-2">
            {fileGuide.steps.map((step, i) => (
              <li key={i} className="flex items-start gap-2.5 text-xs text-main">
                <span className="w-5 h-5 rounded-full bg-primarysubtle text-primarytext text-[11px] font-bold flex items-center justify-center flex-shrink-0 mt-0.5">
                  {i + 1}
                </span>
                <span className="leading-relaxed">{step}</span>
              </li>
            ))}
          </ol>

          <input
            ref={fileInputRef}
            type="file"
            accept={fileGuide.accept}
            multiple={fileGuide.multiple}
            onChange={handleFilesSelected}
            className="hidden"
          />

          <button
            type="button"
            disabled={parsing || isRunning}
            onClick={() => fileInputRef.current?.click()}
            className="w-full py-3 px-4 rounded-xl bg-inputbg hover:bg-cardhover border border-dashed border-borderc text-xs font-semibold text-main flex items-center justify-center gap-2 transition-colors disabled:opacity-50"
          >
            {parsing ? (
              <IconSpinner className="w-4 h-4 text-primary" />
            ) : (
              <IconUpload className="w-4 h-4 text-primarytext" />
            )}
            <span>
              {parsing
                ? 'Leyendo archivo...'
                : selectedNames.length > 0
                  ? `${selectedNames.length} ${selectedNames.length === 1 ? 'archivo seleccionado' : 'archivos seleccionados'}`
                  : 'Seleccionar archivo'}
            </span>
          </button>

          {parseError && <p className="text-xs text-statuserror">{parseError}</p>}

          {parsedData && filteredPreview && (
            <div className="p-3 rounded-xl bg-inputbg/70 border border-borderc space-y-3">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-main">{parsedData.formatLabel}</span>
                <span className="text-muted">
                  {filteredPreview.stats.uniqueTracks} canciones
                  {filteredPreview.stats.uniqueAlbums > 0
                    ? ` · ${filteredPreview.stats.uniqueAlbums} álbumes`
                    : ''}
                </span>
              </div>

              <div className="space-y-2 pt-1 border-t border-borderc/60">
                {hasTimestamps && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] text-muted">Período</span>
                    <div className="flex gap-1">
                      {[
                        { id: 'all', label: 'Todo' },
                        { id: '1y', label: '1 año' },
                        { id: '6m', label: '6 meses' },
                      ].map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setPeriod(opt.id)}
                          className={`px-2 py-0.5 rounded-md text-[11px] font-medium border transition-colors ${
                            period === opt.id
                              ? 'bg-primary text-onprimary border-primary'
                              : 'bg-card text-muted border-borderc hover:text-main'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-muted">Mín. escuchas</span>
                  <div className="flex gap-1">
                    {[
                      { value: 1, label: '≥1' },
                      { value: 2, label: '≥2' },
                      { value: 3, label: '≥3' },
                    ].map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setMinPlays(opt.value)}
                        className={`px-2 py-0.5 rounded-md text-[11px] font-medium border transition-colors ${
                          minPlays === opt.value
                            ? 'bg-primary text-onprimary border-primary'
                            : 'bg-card text-muted border-borderc hover:text-main'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {filteredPreview.tracks.length > 0 && (
                <div className="flex items-center justify-between gap-2 text-[11px] text-muted">
                  <span>
                    Tiempo estimado:{' '}
                    <span className="font-medium text-main">
                      ~{formatDurationShort(estimateImportSeconds(filteredPreview.stats, hasListenbrainzTurbo))}
                    </span>
                  </span>
                  <span>En segundo plano</span>
                </div>
              )}

              {parsedData.stats.skippedShortPlays > 0 && (
                <p className="text-[11px] text-muted">
                  {parsedData.stats.skippedShortPlays} escuchas menores de 30s omitidas.
                </p>
              )}

              <button
                type="button"
                disabled={submitting || isRunning || filteredPreview.tracks.length === 0}
                onClick={handleStartImport}
                className="w-full py-2.5 rounded-xl bg-primary hover:bg-primaryhover disabled:opacity-50 text-onprimary text-xs font-bold flex items-center justify-center gap-2 transition-colors active:scale-[0.98]"
              >
                {submitting ? (
                  <IconSpinner className="w-3.5 h-3.5 text-onprimary" />
                ) : (
                  <IconRefresh className="w-3.5 h-3.5" />
                )}
                <span>
                  {filteredPreview.tracks.length === 0
                    ? 'Ninguna canción coincide con el filtro'
                    : 'Importar historial'}
                </span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* Last.fm */}
      {section === 'history' && platform === 'lastfm' && (
        <div className="bg-card border border-borderc rounded-2xl p-4 space-y-3 shadow-xs">
          <div className="flex gap-2">
            <input
              type="text"
              value={lastfmInput}
              onChange={(e) => setLastfmInput(e.target.value)}
              placeholder="Usuario de Last.fm"
              className="flex-1 bg-inputbg border border-borderc rounded-xl px-3 py-2 text-xs text-main placeholder-muted focus:outline-none focus:border-primary"
            />
            {lastfmInput.trim() !== savedLastfm.trim() && (
              <button
                type="button"
                disabled={savingLastfm}
                onClick={handleSaveLastfm}
                className="px-3 py-2 rounded-xl bg-inputbg hover:bg-cardhover border border-borderc text-xs font-semibold text-main"
              >
                {savingLastfm ? '...' : 'Guardar'}
              </button>
            )}
          </div>

          <button
            type="button"
            disabled={submitting || isRunning || !lastfmInput.trim()}
            onClick={handleSyncLastfm}
            className="w-full py-2.5 rounded-xl bg-primary hover:bg-primaryhover disabled:opacity-50 text-onprimary text-xs font-bold flex items-center justify-center gap-2 transition-colors active:scale-[0.98]"
          >
            {submitting || isRunning ? (
              <IconSpinner className="w-3.5 h-3.5 text-onprimary" />
            ) : (
              <IconRefresh className="w-3.5 h-3.5" />
            )}
            <span>{isRunning ? 'Sincronizando...' : 'Sincronizar ahora'}</span>
          </button>
        </div>
      )}

      {/* PESTAÑA 2: EN VIVO (PANO / WEB SCROBBLER) */}
      {section === 'live' && (
        <div className="bg-card border border-borderc rounded-2xl p-4 space-y-4 shadow-xs">
          <div className="p-3 rounded-xl bg-statuspartial/10 border border-statuspartial/30 text-xs text-main leading-relaxed">
            <span className="font-semibold text-statuspartial">Solo escuchas nuevas:</span> no importa tu historial anterior. Para traer historial pasado usa la pestaña{' '}
            <button
              type="button"
              onClick={() => switchSection('history')}
              className="underline font-semibold text-primarytext"
            >
              Importar historial
            </button>
            .
          </div>

          <ol className="space-y-2">
            <li className="flex items-start gap-2.5 text-xs text-main">
              <span className="w-5 h-5 rounded-full bg-primarysubtle text-primarytext text-[11px] font-bold flex items-center justify-center flex-shrink-0 mt-0.5">
                1
              </span>
              <span>Instala Pano Scrobbler (Android) o Web Scrobbler (PC).</span>
            </li>
            <li className="flex items-start gap-2.5 text-xs text-main">
              <span className="w-5 h-5 rounded-full bg-primarysubtle text-primarytext text-[11px] font-bold flex items-center justify-center flex-shrink-0 mt-0.5">
                2
              </span>
              <span>En cuentas, elige "ListenBrainz personalizado".</span>
            </li>
            <li className="flex items-start gap-2.5 text-xs text-main">
              <span className="w-5 h-5 rounded-full bg-primarysubtle text-primarytext text-[11px] font-bold flex items-center justify-center flex-shrink-0 mt-0.5">
                3
              </span>
              <span>Pega este enlace y tu código personal.</span>
            </li>
          </ol>

          <div className="space-y-2.5">
            <div className="space-y-1">
              <label className="text-[11px] font-semibold text-muted block">Enlace del servidor</label>
              <div className="flex gap-2">
                <input
                  type="text"
                  readOnly
                  value={scrobbleBaseUrl}
                  className="flex-1 min-w-0 bg-inputbg border border-borderc rounded-xl px-3 py-2 text-xs text-main select-all focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => handleCopy('url', scrobbleBaseUrl)}
                  className="px-3 py-2 rounded-xl bg-primarysubtle text-primarytext text-xs font-semibold flex items-center gap-1.5 flex-shrink-0"
                >
                  {copiedField === 'url' ? <IconCheck className="w-3.5 h-3.5" /> : <IconCopy className="w-3.5 h-3.5" />}
                  <span>{copiedField === 'url' ? 'Copiado' : 'Copiar'}</span>
                </button>
              </div>
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <label className="text-[11px] font-semibold text-muted">Tu código</label>
                <button
                  type="button"
                  disabled={loadingToken}
                  onClick={handleRegenerateToken}
                  className="text-[11px] text-muted hover:text-main underline disabled:opacity-50"
                >
                  Regenerar
                </button>
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  readOnly
                  value={loadingToken ? 'Cargando...' : scrobbleInfo?.token || ''}
                  className="flex-1 min-w-0 bg-inputbg border border-borderc rounded-xl px-3 py-2 text-xs font-mono text-main select-all focus:outline-none"
                />
                <button
                  type="button"
                  disabled={!scrobbleInfo?.token}
                  onClick={() => handleCopy('token', scrobbleInfo?.token)}
                  className="px-3 py-2 rounded-xl bg-primarysubtle text-primarytext text-xs font-semibold flex items-center gap-1.5 flex-shrink-0 disabled:opacity-50"
                >
                  {copiedField === 'token' ? <IconCheck className="w-3.5 h-3.5" /> : <IconCopy className="w-3.5 h-3.5" />}
                  <span>{copiedField === 'token' ? 'Copiado' : 'Copiar'}</span>
                </button>
              </div>
            </div>
          </div>

          {scrobbleInfo?.last_scrobble_track && (
            <p className="text-[11px] text-muted pt-1 border-t border-borderc truncate">
              Última escucha: <span className="text-main font-medium">{scrobbleInfo.last_scrobble_track}</span>
            </p>
          )}
        </div>
      )}

      {/* Mantenimiento: Limpiar singles y canciones sueltas */}
      <div className="bg-card border border-borderc rounded-2xl p-4 flex items-center justify-between gap-3 shadow-xs">
        <div className="min-w-0">
          <h3 className="text-xs font-bold text-main">Limpiar singles sueltos</h3>
          <p className="text-[11px] text-muted leading-snug mt-0.5">
            Elimina singles sin nota ni comentario importados de historial o canciones que ya pertenecen a un álbum.
          </p>
        </div>
        <button
          type="button"
          disabled={cleaningSingles || isRunning}
          onClick={async () => {
            setCleaningSingles(true);
            setFeedback(null);
            try {
              const res = await api.cleanupSingles();
              const n = Number(res?.removed || 0);
              setFeedback({
                type: 'success',
                text:
                  n > 0
                    ? `Limpieza completada: ${n} ${n === 1 ? 'single eliminado' : 'singles eliminados'}.`
                    : 'Tu biblioteca ya está limpia: no se encontraron singles sueltos.',
              });
            } catch (err) {
              setFeedback({ type: 'error', text: err.message || 'Error al limpiar singles' });
            } finally {
              setCleaningSingles(false);
            }
          }}
          className="px-3 py-2 rounded-xl bg-inputbg hover:bg-cardhover border border-borderc text-xs font-semibold text-main flex items-center gap-1.5 flex-shrink-0 disabled:opacity-50 active:scale-95 transition-all"
        >
          {cleaningSingles ? <IconSpinner className="w-3.5 h-3.5 text-primary" /> : null}
          <span>Limpiar</span>
        </button>
      </div>

      {feedback && (
        <p className={`text-xs ${feedback.type === 'error' ? 'text-statuserror' : 'text-primarytext font-medium'}`}>
          {feedback.text}
        </p>
      )}
    </div>
  );
}
