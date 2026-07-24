'use strict';
/* 최소 서비스워커 — PWA 설치 요건 충족용.
 * 터미널은 실시간 앱이라 캐싱하지 않음 (항상 네트워크, WebSocket은 SW를 거치지 않음). */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {}); // 기본 네트워크 처리 그대로
