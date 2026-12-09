import { getVapidPublicKey, subscribePush, unsubscribePush } from './api';

export function isPushSupported() {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = window.atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    out[i] = raw.charCodeAt(i);
  }
  return out;
}

function uint8ArraysEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

async function getReadyRegistration() {
  if (!('serviceWorker' in navigator)) return null;
  let reg = await navigator.serviceWorker.getRegistration();
  if (!reg) {
    reg = await navigator.serviceWorker.register('/sw.js');
  } else {
    reg.update().catch(() => {});
  }
  return navigator.serviceWorker.ready;
}

export async function getPushState() {
  if (!isPushSupported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  try {
    const reg = await getReadyRegistration();
    const sub = await reg?.pushManager.getSubscription();
    return sub ? 'subscribed' : 'unsubscribed';
  } catch {
    return 'unsubscribed';
  }
}

export async function subscribeToPush() {
  if (!isPushSupported()) {
    throw new Error('Tu navegador no soporta notificaciones push.');
  }
  if (!window.isSecureContext) {
    throw new Error('Las notificaciones push requieren HTTPS.');
  }

  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    throw new Error(
      permission === 'denied'
        ? 'Permiso bloqueado. Actívalo en los ajustes del navegador o de la app.'
        : 'Permiso de notificaciones no concedido.'
    );
  }

  const reg = await getReadyRegistration();
  if (!reg) throw new Error('Service Worker no disponible.');

  const { publicKey } = await getVapidPublicKey();
  const expectedKey = urlBase64ToUint8Array(publicKey);

  let subscription = await reg.pushManager.getSubscription();
  if (subscription?.options?.applicationServerKey) {
    const currentKey = new Uint8Array(subscription.options.applicationServerKey);
    if (!uint8ArraysEqual(currentKey, expectedKey)) {
      await subscription.unsubscribe().catch(() => {});
      subscription = null;
    }
  }

  if (!subscription) {
    subscription = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: expectedKey,
    });
  }

  await subscribePush(subscription.toJSON());
  return subscription;
}

export async function unsubscribeFromPush() {
  if (!isPushSupported()) return;
  const savedToken = localStorage.getItem('token');
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    const subscription = await reg?.pushManager.getSubscription();
    if (!subscription) return;

    const endpoint = subscription.endpoint;
    if (savedToken) {
      await unsubscribePush(endpoint, savedToken).catch(() => {});
    }
    await subscription.unsubscribe();
  } catch {
    // Best-effort cleanup
  }
}

export async function syncExistingPushSubscription() {
  if (!isPushSupported() || Notification.permission !== 'granted') return;
  if (!localStorage.getItem('token')) return;
  try {
    const reg = await getReadyRegistration();
    const subscription = await reg?.pushManager.getSubscription();
    if (subscription) {
      await subscribePush(subscription.toJSON()).catch(() => {});
    }
  } catch {
    // Silent sync failure
  }
}
