#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const express = require('express');
const { WebSocketServer } = require('ws');
const pty = require('node-pty');
const { Terminal: HeadlessTerminal } = require('@xterm/headless');
const { SerializeAddon } = require('@xterm/addon-serialize');

// ---------------------------------------------------------------------------
// 설정 (환경변수)
// ---------------------------------------------------------------------------
const APP_DIR = __dirname;
const PORT = parseInt(process.env.PORT || '38080', 10);
const HOST = process.env.HOST || '127.0.0.1'; // 기본: localhost 전용 (LAN 노출은 HOST=0.0.0.0)
const CLAUDE_CMD = process.env.CLAUDE_CMD || 'claude';
const CLAUDE_ARGS = (process.env.CLAUDE_ARGS || '').split(' ').filter(Boolean);
// 재접속 복원용 서버측 headless 터미널이 유지하는 스크롤백 줄 수
const SCROLLBACK = 4000;

const AUTH_FILE = path.join(APP_DIR, '.auth.json');        // 관리자 비밀번호 해시
const SESS_FILE = path.join(APP_DIR, '.sessions.json');    // 로그인 세션 (쿠키)
const WS_FILE = path.join(APP_DIR, '.workspaces.json');    // 작업 폴더 목록

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
}

// ---------------------------------------------------------------------------
// 인증: 최초 접속자가 관리자 비밀번호 설정 → 이후 비밀번호 로그인
// ---------------------------------------------------------------------------
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

let auth = readJson(AUTH_FILE, null); // { salt, hash, createdAt }

function passwordSet() { return !!(auth && auth.salt && auth.hash); }

function hashPassword(pw, saltHex) {
  const salt = Buffer.from(saltHex, 'hex');
  return crypto.scryptSync(String(pw), salt, SCRYPT.keylen, SCRYPT).toString('hex');
}

function setPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  auth = { salt, hash: hashPassword(pw, salt), createdAt: new Date().toISOString() };
  writeJson(AUTH_FILE, auth);
}

function verifyPassword(pw) {
  if (!passwordSet()) return false;
  const a = Buffer.from(hashPassword(pw, auth.salt), 'hex');
  const b = Buffer.from(auth.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// 로그인 세션 (서버 재시작해도 유지, 30일)
const SESSION_TTL = 30 * 24 * 3600 * 1000;
const loginSessions = new Map(Object.entries(readJson(SESS_FILE, {}))); // sha256(token) -> {created}

function pruneSessions() {
  const now = Date.now();
  for (const [k, v] of loginSessions) if (!v.created || now - v.created > SESSION_TTL) loginSessions.delete(k);
}
function saveSessions() {
  pruneSessions();
  writeJson(SESS_FILE, Object.fromEntries(loginSessions));
}
function issueSession(res) {
  const token = crypto.randomBytes(32).toString('hex');
  loginSessions.set(sha256(token), { created: Date.now() });
  saveSessions();
  res.cookie('ccw_sess', token, { httpOnly: true, sameSite: 'lax', maxAge: SESSION_TTL });
}
function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) {
      const k = part.slice(0, i).trim();
      const v = part.slice(i + 1).trim();
      try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
    }
  }
  return out;
}

function isAuthed(req) {
  const t = parseCookies(req)['ccw_sess'];
  if (!t) return false;
  const rec = loginSessions.get(sha256(t));
  if (!rec) return false;
  if (Date.now() - rec.created > SESSION_TTL) { loginSessions.delete(sha256(t)); return false; }
  return true;
}

// 로그인 무차별 대입 방지 (IP당 실패 8회 → 60초 잠금)
const loginFails = new Map(); // ip -> {count, until}
function rateCheck(ip) {
  const rec = loginFails.get(ip);
  if (rec && rec.until && Date.now() < rec.until) return false;
  return true;
}
function rateFail(ip) {
  const rec = loginFails.get(ip) || { count: 0, until: 0 };
  rec.count += 1;
  if (rec.count >= 8) { rec.until = Date.now() + 60 * 1000; rec.count = 0; }
  loginFails.set(ip, rec);
}
function rateOk(ip) { loginFails.delete(ip); }

// ---------------------------------------------------------------------------
// 로그인/설정 페이지
// ---------------------------------------------------------------------------
const pageShell = (title, body) => `<!doctype html>
<html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
body{margin:0;display:flex;align-items:center;justify-content:center;height:100dvh;background:#0d1117;color:#e6edf3;font-family:system-ui,sans-serif}
form{display:flex;flex-direction:column;gap:12px;width:min(340px,88vw)}
h1{font-size:18px;margin:0;font-weight:600}
p.desc{color:#8b949e;font-size:13px;margin:0;line-height:1.5}
input{padding:12px;border-radius:8px;border:1px solid #30363d;background:#161b22;color:#e6edf3;font-size:16px}
input:focus{outline:none;border-color:#d97757}
button{padding:12px;border-radius:8px;border:0;background:#d97757;color:#fff;font-size:16px;font-weight:600;cursor:pointer}
.err{color:#f85149;font-size:13px;min-height:16px;margin:0}
</style></head><body>${body}</body></html>`;

const setupPage = (msg) => pageShell('웹 터미널 — 초기 설정', `
<form method="post" action="/setup">
  <h1>🔧 초기 설정</h1>
  <p class="desc">처음 오셨네요. 이 서버에서 사용할 <b>관리자 비밀번호</b>를 설정하세요.<br>(이후 모든 접속에 이 비밀번호를 사용합니다)</p>
  <p class="err">${msg || ''}</p>
  <input type="password" name="password" placeholder="비밀번호 (6자 이상)" autofocus autocomplete="new-password">
  <input type="password" name="confirm" placeholder="비밀번호 확인" autocomplete="new-password">
  <button type="submit">설정하고 시작</button>
</form>`);

const loginPage = (msg) => pageShell('웹 터미널 — 로그인', `
<form method="post" action="/auth">
  <h1>🖥️ 웹 터미널</h1>
  <p class="err">${msg || ''}</p>
  <input type="password" name="password" placeholder="비밀번호" autofocus autocomplete="current-password">
  <button type="submit">접속</button>
</form>`);

// ---------------------------------------------------------------------------
// PWA 아이콘 — 외부 에셋 없이 서버가 직접 PNG 생성 ('>_' 글리프)
// ---------------------------------------------------------------------------
const PNG_CRC = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  let c = 0xffffffff;
  for (const b of body) c = PNG_CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE((c ^ 0xffffffff) >>> 0, body.length + 4);
  return out;
}

function makeIconPng(size) {
  const px = Buffer.alloc(size * size * 4);
  const rect = (x0, y0, x1, y1, [r, g, b]) => {
    const X0 = Math.max(0, Math.round(x0 * size)), X1 = Math.min(size, Math.round(x1 * size));
    const Y0 = Math.max(0, Math.round(y0 * size)), Y1 = Math.min(size, Math.round(y1 * size));
    for (let y = Y0; y < Y1; y++) {
      for (let x = X0; x < X1; x++) {
        const i = (y * size + x) * 4;
        px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = 255;
      }
    }
  };
  const BG = [13, 17, 23], FG = [217, 119, 87]; // 앱 테마 색
  rect(0, 0, 1, 1, BG);
  const t = 0.075; // 획 두께 (maskable 안전영역 안에 들어오게 중앙 60%만 사용)
  for (let i = 0; i <= 96; i++) {
    const f = i / 96;
    const x = 0.28 + f * 0.185;
    rect(x - t / 2, 0.345 + f * 0.155 - t / 2, x + t / 2, 0.345 + f * 0.155 + t / 2, FG); // '>' 윗획
    rect(x - t / 2, 0.655 - f * 0.155 - t / 2, x + t / 2, 0.655 - f * 0.155 + t / 2, FG); // '>' 아랫획
  }
  rect(0.55, 0.615, 0.77, 0.69, FG); // '_'
  const stride = size * 4 + 1; // 스캔라인마다 필터 바이트(0) 하나
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y++) px.copy(raw, y * stride + 1, y * size * 4, (y + 1) * size * 4);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8비트 RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// Express
// ---------------------------------------------------------------------------
const app = express();
app.disable('x-powered-by');
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

app.post('/setup', (req, res) => {
  if (passwordSet()) return res.status(403).send(loginPage('이미 설정되어 있습니다. 비밀번호로 로그인하세요.'));
  const pw = String((req.body && req.body.password) || '');
  const confirm = String((req.body && req.body.confirm) || '');
  if (pw.length < 6) return res.status(400).send(setupPage('비밀번호는 6자 이상이어야 합니다.'));
  if (pw !== confirm) return res.status(400).send(setupPage('비밀번호가 서로 다릅니다.'));
  setPassword(pw);
  issueSession(res);
  console.log('[인증] 관리자 비밀번호가 설정되었습니다.');
  res.redirect('/');
});

app.post('/auth', (req, res) => {
  const ip = req.socket.remoteAddress || '?';
  if (!passwordSet()) return res.redirect('/');
  if (!rateCheck(ip)) return res.status(429).send(loginPage('시도가 너무 많습니다. 1분 후 다시 시도하세요.'));
  const pw = String((req.body && req.body.password) || '');
  if (verifyPassword(pw)) {
    rateOk(ip);
    issueSession(res);
    return res.redirect('/');
  }
  rateFail(ip);
  res.status(401).send(loginPage('비밀번호가 올바르지 않습니다.'));
});

// PWA 리소스 — 브라우저가 로그인 쿠키 없이 요청하는 경우가 있어 인증 게이트 앞에 둠
const PWA_ICONS = { 180: makeIconPng(180), 192: makeIconPng(192), 512: makeIconPng(512) };
for (const [sz, buf] of Object.entries(PWA_ICONS)) {
  app.get(`/icon-${sz}.png`, (_req, res) => res.type('png').send(buf));
}
app.get('/apple-touch-icon.png', (_req, res) => res.type('png').send(PWA_ICONS[180]));
app.get('/manifest.json', (_req, res) => res.sendFile(path.join(APP_DIR, 'public', 'manifest.json')));
app.get('/sw.js', (_req, res) => res.sendFile(path.join(APP_DIR, 'public', 'sw.js')));

// 인증 게이트
app.use((req, res, next) => {
  if (!passwordSet()) return res.status(200).send(setupPage(''));
  if (isAuthed(req)) return next();
  res.status(401).send(loginPage(''));
});

app.post('/api/logout', (req, res) => {
  const t = parseCookies(req)['ccw_sess'];
  if (t) {
    loginSessions.delete(sha256(t));
    saveSessions();
  }
  res.clearCookie('ccw_sess');
  res.json({ ok: true });
});

app.post('/api/password', (req, res) => {
  const current = String((req.body && req.body.current) || '');
  const next = String((req.body && req.body.next) || '');
  const confirm = String((req.body && req.body.confirm) || '');
  if (!verifyPassword(current)) return res.status(403).json({ error: '현재 비밀번호가 올바르지 않습니다.' });
  if (next.length < 6) return res.status(400).json({ error: '새 비밀번호는 6자 이상이어야 합니다.' });
  if (next !== confirm) return res.status(400).json({ error: '새 비밀번호가 서로 다릅니다.' });
  setPassword(next);
  loginSessions.clear();
  issueSession(res);
  console.log('[인증] 관리자 비밀번호가 변경되었습니다.');
  res.json({ ok: true });
});

// 정적 파일 + xterm 벤더
const vendor = {
  '/vendor/xterm.js': require.resolve('@xterm/xterm'),
  '/vendor/xterm.css': path.join(path.dirname(require.resolve('@xterm/xterm')), '..', 'css', 'xterm.css'),
  '/vendor/addon-fit.js': require.resolve('@xterm/addon-fit'),
  '/vendor/addon-webgl.js': require.resolve('@xterm/addon-webgl'),
};
for (const [route, file] of Object.entries(vendor)) {
  app.get(route, (_req, res) => res.sendFile(file));
}
app.use(express.static(path.join(APP_DIR, 'public')));

// 여러 브라우저의 조회를 공유한다. 30초 폴링보다 짧게 캐시해 매번 갱신한다.
const execFileAsync = promisify(execFile);
const localCswap = path.join(os.homedir(), '.local', 'bin', 'cswap');
const CSWAP_CMD = process.env.CSWAP_CMD || (fs.existsSync(localCswap) ? localCswap : 'cswap');
let cswapCache = null;
let cswapPending = null;
let cswapNextRefresh = 0;
let cswapError = '';
let cswapSwitching = false;

async function cswapAccounts() {
  if (Date.now() >= cswapNextRefresh && !cswapPending && (!cswapSwitching || !cswapCache)) {
    cswapPending = (async () => {
      try {
        const { stdout } = await execFileAsync(CSWAP_CMD, ['list', '--json'], {
          timeout: 15000, maxBuffer: 1024 * 1024,
        });
        const data = JSON.parse(stdout);
        if (!Array.isArray(data.accounts)) throw new Error('invalid output');
        cswapCache = { ...data, fetchedAt: new Date().toISOString() };
        cswapError = '';
      } catch (err) {
        cswapError = err.code === 'ENOENT' ? 'cswap을 찾을 수 없습니다.' : 'cswap 계정 목록을 가져오지 못했습니다.';
      } finally {
        cswapNextRefresh = Date.now() + 25000;
        cswapPending = null;
      }
    })();
  }
  if (cswapPending) await cswapPending;
  return cswapCache ? { ...cswapCache, stale: !!cswapError, error: cswapError } : null;
}

app.get('/api/cswap/accounts', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  const data = await cswapAccounts();
  if (!data) return res.status(503).json({ error: cswapError });
  res.json(data);
});

app.post('/api/cswap/switch', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const number = req.body && req.body.number;
  if (!Number.isSafeInteger(number) || number < 1) {
    return res.status(400).json({ error: '올바른 계정 번호를 선택해 주세요.' });
  }
  if (cswapSwitching) return res.status(409).json({ error: '계정 전환 중입니다. 잠시 후 다시 시도해 주세요.' });
  cswapSwitching = true;
  try {
    const accounts = await cswapAccounts();
    if (!accounts) return res.status(503).json({ error: cswapError });
    if (!accounts.accounts.some((account) => account.number === number)) {
      return res.status(404).json({ error: '등록된 계정을 찾을 수 없습니다. 목록을 새로고침해 주세요.' });
    }
    const { stdout } = await execFileAsync(CSWAP_CMD, ['switch', String(number), '--json'], {
      timeout: 30000, maxBuffer: 1024 * 1024,
    });
    const result = JSON.parse(stdout);
    if (!result.to || result.to.number !== number) throw new Error('invalid switch result');
    // 전환 결과를 즉시 반영하고 다음 조회에서 실제 목록을 다시 확인한다.
    cswapCache = {
      ...cswapCache,
      activeAccountNumber: number,
      accounts: cswapCache.accounts.map((account) => ({ ...account, active: account.number === number })),
    };
    cswapNextRefresh = 0;
    res.json({ ...cswapCache, stale: !!cswapError, error: cswapError });
  } catch (err) {
    cswapNextRefresh = 0;
    const error = err.code === 'ENOENT' ? 'cswap을 찾을 수 없습니다.'
      : err.killed ? '계정 전환 시간이 초과되었습니다. 목록을 새로고침해 주세요.'
      : '계정 전환에 실패했습니다. 서버에서 cswap 상태를 확인해 주세요.';
    res.status(502).json({ error });
  } finally {
    cswapSwitching = false;
  }
});

// ---------------------------------------------------------------------------
// 워크스페이스 (작업 폴더별 독립 claude 세션)
// ---------------------------------------------------------------------------
const workspaces = new Map(); // id -> {id, dir, kind, pty, hterm, ser, alive, everStarted, cols, rows}

function expandHome(p) {
  return String(p || '').replace(/^~(?=$|\/)/, os.homedir());
}

// 사이드바에 경로를 좁은 폭으로 보여주므로 홈은 ~ 로 줄여서 내려준다
function shortenHome(p) {
  const home = os.homedir();
  return p === home || p.startsWith(home + '/') ? '~' + p.slice(home.length) : p;
}

// 사용자가 붙인 탭 이름 — 제어문자를 걸러 사이드바/제목이 깨지지 않게 한다.
// 빈 문자열은 "이름 없음"이고, 그때는 다시 폴더 이름을 따라간다.
function cleanLabel(v) {
  return String(v || '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 40);
}

// 저장하는 dir은 "마지막으로 작업하던 폴더" — 만든 시점의 폴더가 아니라 현재 cwd다.
// 서버를 재시작하면 pty는 어차피 새로 뜨는데, 그때 원래 폴더로 되돌아가 다시 cd 하게
// 만들지 않으려는 것. (cwd 변화 감시 setInterval에서도 이 함수를 부른다)
function persistWorkspaces() {
  writeJson(WS_FILE, [...workspaces.values()].map((w) => ({ id: w.id, dir: liveCwd(w), kind: w.kind, label: w.label || '' })));
}

function addWorkspace(dir, kind) {
  const w = {
    id: crypto.randomBytes(5).toString('hex'),
    dir,
    label: '',
    kind: kind === 'shell' ? 'shell' : 'claude',
    pty: null, hterm: null, ser: null, encModes: {}, alive: false, everStarted: false,
    cols: 100, rows: 30,
  };
  workspaces.set(w.id, w);
  persistWorkspaces();
  return w;
}

// 부팅 시 목록 복원 (없으면 TARGET_DIR 또는 홈으로 시드)
{
  const saved = readJson(WS_FILE, null);
  if (Array.isArray(saved) && saved.length) {
    for (const s of saved) {
      if (!s || !s.id) continue;
      // 저장된 폴더가 사라졌으면(임시 폴더에서 작업했거나 지웠거나) 탭을 버리지 않고
      // 홈에서 되살린다 — 탭이 소리 없이 사라지는 편이 더 당황스럽다
      const dir = s.dir && fs.existsSync(s.dir) ? s.dir : os.homedir();
      if (s.dir && dir !== s.dir) console.log(`[복원] ${s.dir} 없음 → ${dir} 에서 시작`);
      workspaces.set(s.id, {
        id: s.id, dir,
        label: cleanLabel(s.label),
        kind: s.kind === 'shell' ? 'shell' : 'claude',
        pty: null, hterm: null, ser: null, encModes: {}, alive: false, everStarted: false,
        cols: 100, rows: 30,
      });
    }
  }
  if (workspaces.size === 0) {
    addWorkspace(path.resolve(expandHome(process.env.TARGET_DIR || os.homedir())));
  }
}

// 살아있는 세션은 /proc에서 현재 작업 폴더를 읽어옴 (쉘에서 cd 하면 탭 이름이 따라감)
function liveCwd(w) {
  if (w.alive && w.pty) {
    try { return fs.readlinkSync('/proc/' + w.pty.pid + '/cwd'); } catch {}
  }
  return w.dir;
}

// name = 화면에 쓸 이름. 사용자가 붙인 이름이 있으면 그것, 없으면 예전처럼 현재 폴더 이름
// (이름을 붙여도 아래 줄에 cwd가 따로 나오므로 어느 폴더인지는 계속 보인다)
function wsInfo(w) {
  const cwd = liveCwd(w);
  return {
    id: w.id, dir: w.dir, cwd, short: shortenHome(cwd), kind: w.kind,
    label: w.label || '', name: w.label || path.basename(cwd) || cwd, alive: w.alive,
  };
}

// 서버측 화면 상태 — pty 출력을 headless xterm에 계속 먹여 두면, attach 때 원시
// 출력 히스토리(예전엔 최대 400KB)를 통째로 리플레이하는 대신 "지금 화면 + 스크롤백"만
// 직렬화해 보낼 수 있다 (VS Code 터미널 재접속과 같은 구조). alt screen TUI(claude)는
// 화면 한 장 분량(수 KB)이면 끝이라 태블릿에서도 탭 전환이 즉시 끝난다. 리페인트용으로
// pty 크기를 흔들던 nudgeRepaint도 필요 없어졌다 — 스냅샷이 곧 정확한 현재 화면이므로.
function ensureTerm(w) {
  if (!w.hterm) {
    w.hterm = new HeadlessTerminal({
      cols: w.cols, rows: w.rows, scrollback: SCROLLBACK, allowProposedApi: true,
    });
    w.ser = new SerializeAddon();
    w.hterm.loadAddon(w.ser);
  } else if (w.hterm.cols !== w.cols || w.hterm.rows !== w.rows) {
    try { w.hterm.resize(w.cols, w.rows); } catch {}
  }
  return w.hterm;
}

function startPty(w) {
  if (w.alive) return;
  ensureTerm(w);
  try { w.hterm.reset(); } catch {} // 새 프로세스는 깨끗한 화면·모드에서 시작
  w.encModes = {};
  w.modeTail = '';
  if (!fs.existsSync(w.dir)) w.dir = os.homedir();
  const isShell = w.kind === 'shell';
  const cmd = isShell ? (process.env.SHELL || '/bin/bash') : CLAUDE_CMD;
  const args = isShell ? ['-l'] : CLAUDE_ARGS;
  let p;
  try {
    p = pty.spawn(cmd, args, {
      name: 'xterm-256color',
      cols: w.cols, rows: w.rows,
      cwd: w.dir,
      env: { ...process.env, TERM: 'xterm-256color' },
    });
  } catch (err) {
    console.error(`[세션 시작 실패] ${w.id} (${cmd}):`, err.message);
    w.alive = false;
    broadcastTo(w.id, { t: 'data', d: `\r\n[세션 시작 실패: ${err.message}]\r\n` });
    broadcastTo(w.id, { t: 'exit', code: 1 });
    return;
  }
  w.everStarted = true;
  w.pty = p;
  w.alive = true;
  w.outBytes = 0;
  p.onData((d) => {
    if (!w.alive || !w.hterm) return;
    trackEncodingModes(w, d);
    w.hterm.write(d);
    broadcastTo(w.id, { t: 'data', d });
    if (d.includes('\x07') && Date.now() - (w.lastBell || 0) > 1000) {
      w.lastBell = Date.now();
      broadcastAll({ t: 'bell', id: w.id });
    }
    w.outBytes = (w.outBytes || 0) + d.length;
    clearTimeout(w.idleTimer);
    w.idleTimer = setTimeout(() => {
      const n = w.outBytes;
      w.outBytes = 0;
      if (w.alive && n > 200) broadcastAll({ t: 'idle', id: w.id });
    }, 3000);
  });
  p.onExit(({ exitCode }) => {
    w.alive = false;
    clearTimeout(w.idleTimer);
    w.idleTimer = null;
    if (!workspaces.has(w.id)) return;
    broadcastTo(w.id, { t: 'exit', code: exitCode });
    broadcastAll({ t: 'sessions_changed' });
  });
  console.log(`[세션 시작] ${w.id} (${w.kind}) → ${w.dir}`);
  broadcastAll({ t: 'sessions_changed' });
}

function writePty(w, d) {
  if (w && w.alive && w.pty) w.pty.write(d);
}

// 클라이언트가 알려온 크기를 pty와 headless 화면에 함께 반영
function applySize(w, cols, rows) {
  const c = Math.max(20, Math.min(500, cols | 0));
  const r = Math.max(5, Math.min(300, rows | 0));
  if (!c || !r) return;
  w.cols = c; w.rows = r;
  if (w.hterm) { try { w.hterm.resize(c, r); } catch {} }
  if (w.alive && w.pty) { try { w.pty.resize(c, r); } catch {} }
}

// attach 스냅샷은 serialize 애드온이 만든다 — 화면 내용은 물론 alt screen(?1049),
// 마우스 트래킹(?1000/1002/1003), bracketed paste(?2004) 같은 DEC 모드까지 파서의
// 현재 상태에서 그대로 재선언해 준다. 단 마우스 리포트 "인코딩"(?1005/1006/1015)은
// IModes에 없어 직렬화되지 않는다 — claude가 쓰는 SGR(?1006)이 빠지면 재접속 후
// 좌표 223을 넘는 순간 리포트가 깨지므로, 이것만 pty 출력에서 직접 추적해 스냅샷
// 뒤에 덧붙인다.
const ENC_MODES = ['1005', '1006', '1015'];

function trackEncodingModes(w, d) {
  const s = (w.modeTail || '') + d;
  const re = /\x1b\[\?([\d;]+)([hl])/g;
  let m;
  while ((m = re.exec(s))) {
    const on = m[2] === 'h';
    for (const code of m[1].split(';')) {
      if (ENC_MODES.includes(code)) w.encModes[code] = on;
    }
  }
  // 청크 경계에서 잘린 시퀀스만 다음 청크에 이어붙인다 (완성된 건 다시 세지 않음)
  const tail = s.slice(-24);
  const i = tail.lastIndexOf('\x1b');
  w.modeTail = i >= 0 && /^\x1b\[?[\d;?]*$/.test(tail.slice(i)) ? tail.slice(i) : '';
}

function encodingPrelude(w) {
  let out = '';
  for (const code of ENC_MODES) if (w.encModes && w.encModes[code]) out += `\x1b[?${code}h`;
  return out;
}

// 텍스트를 pty에 주입 — 상대가 bracketed paste를 지원하면 감싸고, 아니면 생짜로.
// 생짜일 때 줄바꿈은 터미널이 Enter로 보내는 CR로 바꾼다. (모드를 켜지 않은
// 프로그램(cat, read, 일부 REPL)에 ESC[200~ 를 보내면 글자로 그대로 박힌다)
function pasteText(w, text) {
  if (w.hterm && w.hterm.modes.bracketedPasteMode) writePty(w, '\x1b[200~' + text + '\x1b[201~');
  else writePty(w, text.replace(/\r\n|\n/g, '\r'));
}

// ── 워크스페이스 API ──
app.get('/api/sessions', (_req, res) => {
  res.json([...workspaces.values()].map(wsInfo));
});

app.post('/api/sessions', (req, res) => {
  let dir = expandHome((req.body && req.body.dir) || '') || os.homedir();
  const kind = (req.body && req.body.kind) === 'claude' ? 'claude' : 'shell';
  dir = path.resolve(dir);
  let st;
  try { st = fs.statSync(dir); } catch { return res.status(400).json({ error: '폴더가 존재하지 않습니다: ' + dir }); }
  if (!st.isDirectory()) return res.status(400).json({ error: '폴더가 아닙니다: ' + dir });
  const w = addWorkspace(dir, kind); // 항상 새 탭 (같은 폴더 여러 개 허용)
  broadcastAll({ t: 'sessions_changed' });
  res.json(wsInfo(w));
});

app.put('/api/sessions/order', (req, res) => {
  const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(String) : null;
  if (!ids) return res.status(400).json({ error: '잘못된 요청입니다.' });
  const next = new Map();
  for (const id of ids) {
    const w = workspaces.get(id);
    if (w) next.set(id, w);
  }
  for (const [id, w] of workspaces) {
    if (!next.has(id)) next.set(id, w);
  }
  workspaces.clear();
  for (const [id, w] of next) workspaces.set(id, w);
  persistWorkspaces();
  broadcastAll({ t: 'sessions_changed' });
  res.json({ ok: true });
});

// 탭 이름 바꾸기 — 빈 문자열이면 이름을 지워 다시 폴더 이름을 따라가게 한다
app.patch('/api/sessions/:id', (req, res) => {
  const w = workspaces.get(req.params.id);
  if (!w) return res.status(404).json({ error: '없는 세션입니다.' });
  w.label = cleanLabel(req.body && req.body.label);
  persistWorkspaces();
  broadcastAll({ t: 'sessions_changed' });
  res.json(wsInfo(w));
});

app.delete('/api/sessions/:id', (req, res) => {
  const w = workspaces.get(req.params.id);
  if (!w) return res.status(404).json({ error: '없는 세션입니다.' });
  w.alive = false;
  clearTimeout(w.idleTimer);
  w.idleTimer = null;
  workspaces.delete(w.id);
  const hterm = w.hterm;
  w.hterm = null;
  w.ser = null;
  try { if (w.pty) w.pty.kill(); } catch {}
  try { if (hterm) hterm.dispose(); } catch {}
  persistWorkspaces();
  broadcastAll({ t: 'sessions_changed' });
  res.json({ ok: true });
});

// 폴더 탐색 (폴더 추가용)
app.get('/api/browse', (req, res) => {
  let p = expandHome(typeof req.query.path === 'string' && req.query.path ? req.query.path : os.homedir());
  p = path.resolve(p);
  let dirs;
  try {
    dirs = fs.readdirSync(p, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b, 'ko'));
  } catch (e) {
    return res.status(400).json({ error: '읽을 수 없습니다: ' + (e.code || '') });
  }
  const parent = path.dirname(p);
  res.json({ path: p, parent: parent !== p ? parent : null, dirs });
});

// 파일 업로드 — 태블릿에서 스크린샷 등을 세션 폴더의 .uploads/에 저장하고 경로를 돌려줌
app.post('/api/upload', express.raw({ type: () => true, limit: '30mb' }), (req, res) => {
  const w = workspaces.get(String(req.query.id || ''));
  if (!w) return res.status(404).json({ error: '없는 세션입니다.' });
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) return res.status(400).json({ error: '빈 파일입니다.' });

  let name = 'file';
  try { name = decodeURIComponent(String(req.headers['x-filename'] || 'file')); } catch {}
  name = (path.basename(name) || 'file')
    .replace(/[\\/:*?"<>|'`$\x00-\x1f]/g, '_')
    .replace(/^\.+/, '')
    .slice(-80) || 'file';

  let dir = path.join(liveCwd(w), '.uploads');
  try { fs.mkdirSync(dir, { recursive: true }); }
  catch { dir = path.join(os.tmpdir(), 'webterm-uploads'); fs.mkdirSync(dir, { recursive: true }); }

  const ext = path.extname(name), stem = name.slice(0, name.length - ext.length) || 'file';
  let file = path.join(dir, name);
  for (let n = 1; fs.existsSync(file) && n < 1000; n++) file = path.join(dir, `${stem}-${n}${ext}`);
  if (fs.existsSync(file)) file = path.join(dir, `${stem}-${Date.now()}${ext}`);

  try { fs.writeFileSync(file, req.body, { mode: 0o644 }); }
  catch (e) { return res.status(500).json({ error: '저장 실패: ' + (e.code || '') }); }
  console.log(`[업로드] ${path.basename(file)} (${Math.round(req.body.length / 1024)}KB) → ${dir}`);
  res.json({ path: file, name: path.basename(file), size: req.body.length });
});

// ---------------------------------------------------------------------------
// WebSocket — 클라이언트가 attach로 원하는 워크스페이스에 연결
// ---------------------------------------------------------------------------
const server = http.createServer(app);
// 터미널 출력은 JSON으로 감싸면 ESC가 \u001b(6바이트)로 불어나고, agy처럼 크기가 바뀔 때
// 대화 기록 전체를 다시 출력하는 프로그램은 한 번에 수~수십 MB를 쏟아낸다. 원격(태블릿)
// 회선에서는 이 전송 시간이 곧 "다시 그리는 데 한참 걸리는" 시간이라, permessage-deflate로
// 줄인다 (ANSI 출력은 30배 안팎으로 압축된다). 키 입력 에코 같은 작은 프레임은 압축하지
// 않고, 압축 레벨은 낮춰 CPU 부담을 줄인다.
const wss = new WebSocketServer({
  noServer: true,
  perMessageDeflate: {
    threshold: 512,
    zlibDeflateOptions: { level: 3 },
  },
});

server.on('upgrade', (req, socket, head) => {
  if (!passwordSet() || !isAuthed(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

// 스냅샷 직렬화가 끝나기 전에 도착한 메시지는 소켓별 큐에 모았다가 스냅샷 뒤에
// 흘려보낸다 (sendSnapshot 주석 참고 — 이 순서가 지켜져야 유실·중복이 없다)
function deliver(c, s) {
  if (c.readyState !== 1) return;
  if (c.pendingFrames) { c.pendingFrames.push(s); return; }
  c.send(s);
}
function broadcastTo(wsId, obj) {
  const s = JSON.stringify(obj);
  for (const c of wss.clients) if (c.wsId === wsId) deliver(c, s);
}
function broadcastAll(obj) {
  const s = JSON.stringify(obj);
  for (const c of wss.clients) deliver(c, s);
}

// attach 응답: 원시 히스토리 리플레이 대신 headless 터미널의 현재 상태를 직렬화해
// 보낸다. headless 파서의 쓰기 큐는 비동기라, 빈 write의 콜백을 "여기까지 전부
// 파싱됨" flush 지점으로 삼는다 — 콜백 시점에 스냅샷을 뜨면 그 앞의 출력은 모두
// 스냅샷에 담겨 있고, 그 뒤의 출력은 pendingFrames 큐에만 쌓여 있으므로 이어서
// 보내면 경계에서 한 바이트도 새거나 겹치지 않는다.
function sendSnapshot(ws, w) {
  if (!w.hterm || !w.ser) return;
  const seq = ws.snapSeq = (ws.snapSeq || 0) + 1;
  ws.pendingFrames = [];
  const finish = (snap) => {
    // 그 사이 다른 탭으로 attach했으면(seq 불일치) 이 스냅샷은 버린다
    if (ws.snapSeq !== seq || !ws.pendingFrames) return;
    const queued = ws.pendingFrames;
    ws.pendingFrames = null;
    if (ws.readyState !== 1) return;
    if (snap) ws.send(JSON.stringify({ t: 'data', d: snap }));
    if (!w.alive && w.everStarted) ws.send(JSON.stringify({ t: 'exit', code: null }));
    for (const s of queued) ws.send(s);
  };
  try {
    w.hterm.write('', () => {
      let snap = '';
      try { snap = w.ser.serialize(); } catch {}
      finish(snap + encodingPrelude(w));
    });
  } catch { finish(''); }
  // 안전망: 파서가 큰 백로그를 소화 중이어도 라이브 스트림이 오래 잠기지 않게
  setTimeout(() => finish(''), 1500);
}

// 쉘에서 cd 하면 사이드바 탭 이름이 바로 바뀌도록 cwd 변화를 감시 (3초 간격 푸시).
// 바뀐 폴더는 목록 파일에도 남긴다 — 붙어 있는 클라이언트가 없어도 기록은 해야
// 재시작 후 마지막 폴더에서 되살아난다. 푸시할 상대가 없을 때만 브로드캐스트를 건너뛴다.
setInterval(() => {
  let changed = false;
  for (const w of workspaces.values()) {
    if (!w.alive) continue;
    const cwd = liveCwd(w);
    if (cwd !== w.lastCwd) { w.lastCwd = cwd; w.dir = cwd; changed = true; }
  }
  if (!changed) return;
  persistWorkspaces();
  if (wss.clients.size) broadcastAll({ t: 'sessions_changed' });
}, 3000);

const KEYS = {
  'esc': '\x1b', 'enter': '\r', 'tab': '\t', 'shift-tab': '\x1b[Z',
  'up': '\x1b[A', 'down': '\x1b[B', 'right': '\x1b[C', 'left': '\x1b[D',
  'ctrl-c': '\x03', 'ctrl-d': '\x04', 'ctrl-r': '\x12', 'backspace': '\x7f',
};

wss.on('connection', (ws) => {
  ws.wsId = null;

  const attached = () => (ws.wsId ? workspaces.get(ws.wsId) : null);

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }

    if (m.t === 'attach') {
      const w = workspaces.get(String(m.id || ''));
      if (!w) { ws.send(JSON.stringify({ t: 'attach_error', error: '없는 세션입니다.' })); return; }
      ws.wsId = w.id;
      // 스냅샷을 그리기 전에 클라이언트 크기부터 반영 — 옛 크기로 그린 화면을
      // 보냈다가 곧바로 리사이즈 리페인트로 덮는 낭비를 없앤다. 첫 attach면
      // pty 자체가 처음부터 이 크기로 뜬다.
      if (m.cols && m.rows) applySize(w, m.cols, m.rows);
      if (!w.everStarted) startPty(w);
      ws.send(JSON.stringify({ t: 'hello', ...wsInfo(w) }));
      sendSnapshot(ws, w);
      return;
    }
    if (m.t === 'ping') { ws.send('{"t":"pong"}'); return; }

    const w = attached();
    if (!w) return;

    switch (m.t) {
      case 'input':
        if (typeof m.d === 'string') writePty(w, m.d);
        break;
      case 'submit': {
        const text = String(m.text ?? '');
        if (text) {
          pasteText(w, text);
          setTimeout(() => writePty(w, '\r'), 40);
        } else {
          writePty(w, '\r');
        }
        break;
      }
      case 'type': {
        const text = String(m.text ?? '');
        if (text) pasteText(w, text);
        break;
      }
      case 'key': {
        const seq = KEYS[m.name];
        if (seq) writePty(w, seq);
        break;
      }
      case 'resize':
        applySize(w, m.cols, m.rows);
        break;
      case 'restart':
        if (!w.alive) {
          startPty(w);
          broadcastTo(w.id, { t: 'reset' });
        }
        break;
    }
  });
});

// ---------------------------------------------------------------------------
// 시작
// ---------------------------------------------------------------------------
server.listen(PORT, HOST, () => {
  console.log('─'.repeat(56));
  console.log('  웹 터미널 실행 중');
  console.log('  인증 상태 :', passwordSet() ? '비밀번호 설정됨' : '⚠ 미설정 — 최초 접속자가 설정하게 됩니다');
  console.log('  워크스페이스:');
  for (const w of workspaces.values()) console.log('    -', w.dir);
  console.log('  바인딩   :', HOST + (HOST === '127.0.0.1' ? ' (localhost 전용 — 이 PC에서만 접속 가능)' : ''));
  console.log('  접속 주소 :');
  console.log(`    http://localhost:${PORT}/`);
  if (HOST !== '127.0.0.1') {
    for (const addrs of Object.values(os.networkInterfaces())) {
      for (const a of addrs || []) {
        if (a.family === 'IPv4' && !a.internal) console.log(`    http://${a.address}:${PORT}/`);
      }
    }
  }
  console.log('─'.repeat(56));
});

function shutdown() {
  for (const w of workspaces.values()) { try { if (w.pty) w.pty.kill(); } catch {} }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
