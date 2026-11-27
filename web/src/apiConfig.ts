import { Capacitor } from '@capacitor/core';

export function getApiBaseUrl(): string {
  const configured = (import.meta.env.VITE_API_URL as string | undefined)?.trim();
  if (configured) return configured.replace(/\/$/, '');

  const runtimeConfigured = window.localStorage.getItem('efhamny_api_url')?.trim();
  if (runtimeConfigured) return runtimeConfigured.replace(/\/$/, '');

  if (Capacitor.isNativePlatform()) {
    throw new Error('لم يتم إعداد عنوان خادم EFHAMNY للإنتاج. استخدم عنوان HTTPS خارجيًا من VITE_API_URL.');
  }

  if (window.location.protocol === 'http:' || window.location.protocol === 'https:') {
    const host = window.location.hostname;
    if (host === 'localhost' || host === '127.0.0.1' || /^((10\.)|(192\.168\.)|(172\.(1[6-9]|2[0-9]|3[01])\.))/.test(host)) {
      return `${window.location.protocol}//${host}:4000`;
    }
    if (window.location.protocol === 'https:' && window.location.hostname !== 'localhost') return window.location.origin;
  }

  throw new Error('لم يتم إعداد عنوان خادم EFHAMNY للإنتاج. افتح التطبيق بعد ضبط VITE_API_URL إلى عنوان HTTPS للسيرفر.');
}
