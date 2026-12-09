const API_BASE = '';
const FRESH_MS = 1500;

const responseCache = new Map();
const inflightRequests = new Map();
let cacheVersion = 0;

function invalidatePrefixes(prefixes) {
  cacheVersion += 1;
  for (const key of Array.from(responseCache.keys())) {
    if (prefixes.some((p) => key.startsWith(p))) responseCache.delete(key);
  }
  for (const key of Array.from(inflightRequests.keys())) {
    if (prefixes.some((p) => key.startsWith(p))) inflightRequests.delete(key);
  }
}

function invalidateForMutation(path) {
  if (path.startsWith('/api/albums')) {
    invalidatePrefixes([
      '/api/albums/user-albums',
      '/api/albums/feed',
      '/api/albums/discover',
      '/api/profile',
      '/api/friends/recommendations',
      '/api/friends/recommendation-notifications',
    ]);
  } else if (path.startsWith('/api/friends')) {
    invalidatePrefixes(['/api/friends', '/api/albums/feed', '/api/profile']);
  } else if (path.startsWith('/api/profile')) {
    invalidatePrefixes(['/api/profile', '/api/albums/user-albums', '/api/albums/feed']);
  }
}

export function peekCache(path) {
  return responseCache.get(path)?.data;
}

export function clearCache() {
  cacheVersion += 1;
  responseCache.clear();
  inflightRequests.clear();
}

async function api(path, options = {}) {
  const token = localStorage.getItem('token');
  const headers = { 'Content-Type': 'application/json', ...options.headers };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const res = await fetch(`${API_BASE}${path}`, { ...options, headers });

  if (res.status === 401) {
    clearCache();
    localStorage.removeItem('token');
    localStorage.removeItem('user');
    window.location.reload();
    throw new Error('Unauthorized');
  }

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }

  const data = await res.json();
  const method = (options.method || 'GET').toUpperCase();
  if (method !== 'GET') {
    invalidateForMutation(path);
  }
  return data;
}

function cachedGet(path, { force = false } = {}) {
  if (!force) {
    const entry = responseCache.get(path);
    if (entry && Date.now() - entry.ts < FRESH_MS) {
      return Promise.resolve(entry.data);
    }
    if (inflightRequests.has(path)) {
      return inflightRequests.get(path);
    }
  }

  const versionAtStart = cacheVersion;
  const req = api(path)
    .then((data) => {
      if (versionAtStart === cacheVersion) {
        responseCache.set(path, { data, ts: Date.now() });
      }
      return data;
    })
    .finally(() => {
      if (inflightRequests.get(path) === req) {
        inflightRequests.delete(path);
      }
    });

  inflightRequests.set(path, req);
  return req;
}

export const login = (data) => api('/api/auth/login', { method: 'POST', body: JSON.stringify(data) });
export const register = (data) => api('/api/auth/register', { method: 'POST', body: JSON.stringify(data) });
export const getMe = () => api('/api/auth/me');

export const searchAlbums = (q, { type = 'artist', page = 1, limit = 18 } = {}) => {
  const params = new URLSearchParams({
    q,
    type,
    page: String(page),
    limit: String(limit),
  });
  return api(`/api/albums/search?${params.toString()}`);
};

export const getAlbumTracklist = ({ artist, title, external_id, source, sync_lastfm = true }) => {
  const params = new URLSearchParams({
    artist: artist || '',
    title: title || '',
    ...(external_id ? { external_id } : {}),
    ...(source ? { source } : {}),
    sync_lastfm: sync_lastfm ? '1' : '0',
  });
  return api(`/api/albums/tracklist?${params.toString()}`);
};
export const getFeed = (opts) => cachedGet('/api/albums/feed', opts);
export const getDiscoverAlbums = ({ refresh = false, ...opts } = {}) =>
  refresh ? api('/api/albums/discover?refresh=1') : cachedGet('/api/albums/discover', opts);
export const addAlbum = (data) => api('/api/albums', { method: 'POST', body: JSON.stringify(data) });

export const addUserAlbum = (data) => api('/api/albums/user-albums', { method: 'POST', body: JSON.stringify(data) });
export const updateUserAlbum = (id, data) => api(`/api/albums/user-albums/${id}`, { method: 'PUT', body: JSON.stringify(data) });
export const deleteUserAlbum = (id) => api(`/api/albums/user-albums/${id}`, { method: 'DELETE' });
export const getUserAlbums = (status, opts) => cachedGet(`/api/albums/user-albums${status ? `?status=${status}` : ''}`, opts);
export const getFriendAlbums = (userId, opts) => cachedGet(`/api/albums/user-albums/user/${userId}`, opts);
export const recommendAlbum = (data) => api('/api/albums/recommend', { method: 'POST', body: JSON.stringify(data) });

export const getFriends = (opts) => cachedGet('/api/friends', opts);
export const getPending = (opts) => cachedGet('/api/friends/pending', opts);
export const getRecommendations = (opts) => cachedGet('/api/friends/recommendations', opts);
export const dismissRecommendation = (albumId) =>
  api(`/api/friends/recommendations/${albumId}`, { method: 'DELETE' });
export const getRecommendationNotifications = (opts) => cachedGet('/api/friends/recommendation-notifications', opts);
export const dismissRecommendationNotification = (id) =>
  api(`/api/friends/recommendation-notifications/${id}`, { method: 'DELETE' });
export const sendFriendRequest = (data) => api('/api/friends/request', { method: 'POST', body: JSON.stringify(data) });
export const acceptFriend = (id) => api(`/api/friends/${id}/accept`, { method: 'PUT' });
export const removeFriend = (id) => api(`/api/friends/${id}`, { method: 'DELETE' });
export const searchUsers = (q = '', opts) => cachedGet('/api/friends/search' + (q ? `?q=${encodeURIComponent(q)}` : ''), opts);
export const getFriendFavorites = (userId, opts) => cachedGet(`/api/friends/${userId}/favorites`, opts);
export const getFriendFavoriteTracks = (userId, opts) => cachedGet(`/api/friends/${userId}/favorite-tracks`, opts);

export const getProfile = (opts) => cachedGet('/api/profile', opts);
export const updateProfile = (data) => api('/api/profile', { method: 'PUT', body: JSON.stringify(data) });
export const updateFavorites = (albumIds) =>
  api('/api/profile/favorites', { method: 'PUT', body: JSON.stringify({ album_ids: albumIds }) });
export const getFavoriteTracks = (opts) => cachedGet('/api/profile/favorite-tracks', opts);
export const updateFavoriteTracks = (tracks) =>
  api('/api/profile/favorite-tracks', { method: 'PUT', body: JSON.stringify({ tracks }) });
export const syncLastfm = () => api('/api/profile/sync-lastfm', { method: 'POST' });
export const cleanupSingles = () => api('/api/profile/cleanup-singles', { method: 'POST' });
export const getLastfmSyncStatus = () => api('/api/profile/sync-status');
export const getSyncStatus = () => api('/api/profile/sync-status');
export const importHistory = (data) =>
  api('/api/profile/import-history', { method: 'POST', body: JSON.stringify(data) });
export const getScrobbleToken = () => api('/api/profile/scrobble-token');
export const regenerateScrobbleToken = () =>
  api('/api/profile/scrobble-token/regenerate', { method: 'POST' });

export const getVapidPublicKey = () => api('/api/push/vapid-public-key');
export const subscribePush = (subscription) =>
  api('/api/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription }) });
export const unsubscribePush = (endpoint, tokenOverride) =>
  api('/api/push/unsubscribe', {
    method: 'POST',
    body: JSON.stringify({ endpoint }),
    ...(tokenOverride ? { headers: { Authorization: `Bearer ${tokenOverride}` } } : {}),
  });
export const sendTestPush = () => api('/api/push/test', { method: 'POST' });

export function prefetchTabData() {
  if (!localStorage.getItem('token')) return;
  const run = () => {
    Promise.all([
      getProfile().catch(() => {}),
      getUserAlbums().catch(() => {}),
      getFeed().catch(() => {}),
      getFriends().catch(() => {}),
      getPending().catch(() => {}),
      getRecommendations().catch(() => {}),
      getRecommendationNotifications().catch(() => {}),
      searchUsers('').catch(() => {}),
    ]);
  };
  if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
    window.requestIdleCallback(run, { timeout: 600 });
  } else {
    setTimeout(run, 120);
  }
}
