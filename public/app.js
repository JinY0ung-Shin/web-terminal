'use strict';
/* 웹 터미널 클라이언트 (멀티 워크스페이스)
 * - 왼쪽 사이드바: 작업 폴더 목록, 클릭으로 전환 (폴더마다 독립 claude 세션)
 * - 출력: xterm.js 터미널 / 입력: 하단 textarea (네이티브 IME → 한글 안 깨짐)
 */

(() => {
  const $ = (id) => document.getElementById(id);
  const isTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
  const narrow = () => window.matchMedia('(max-width: 899px)').matches;

  // ── 터미널 ───────────────────────────────────────────────────────────────
  const savedFont = parseInt(localStorage.getItem('ccw_font') || '', 10);
  const term = new Terminal({
    fontSize: Number.isFinite(savedFont) ? savedFont : (isTouch ? 13 : 15),
    fontFamily: "'JetBrains Mono', 'Cascadia Mono', 'D2Coding', Menlo, Consolas, monospace",
    cursorBlink: true,
    scrollback: 8000,
    theme: {
      background: '#0d1117',
      foreground: '#e6edf3',
      cursor: '#d97757',
      selectionBackground: 'rgba(217,119,87,0.35)',
    },
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open($('term'));

  // WebGL 렌더러 — 기본 DOM 렌더러는 한 프레임마다 화면 전체 줄을 DOM으로 다시 만들어서,
  // agy처럼 크기가 바뀔 때 대화 기록 전체를 다시 출력하는 프로그램이 몰아 보내는 출력을
  // 태블릿에서 한참 걸려 그린다. WebGL을 못 쓰는 환경(애드온 미로드·컨텍스트 생성 실패)은
  // 그대로 DOM 렌더러로 남는다.
  //
  // 주의: 화면 배율이 정수가 아니면(1.25, 2.625 등) WebGL과 DOM 렌더러의 글자 칸 너비가
  // 달라 같은 창에서도 cols가 달라진다 (예: 163 ↔ 167). 렌더러가 바뀌면 곧 pty 크기가
  // 바뀌고, agy는 그때마다 대화 전체를 다시 출력한다. 그래서 GL 컨텍스트를 잃어도 DOM으로
  // 물러나지 않고 WebGL을 곧바로 새로 붙여 칸 수를 유지하고, 그것마저 안 될 때만 DOM으로
  // 내려가 그 페이지에서는 다시 올리지 않는다 (렌더러가 오락가락하지 않도록).
  let webgl = null;
  let webglRetries = 3;
  function enableWebgl() {
    if (webgl || !window.WebglAddon) return;
    try {
      const addon = new WebglAddon.WebglAddon();
      addon.onContextLoss(() => {
        try { addon.dispose(); } catch {}
        if (webgl !== addon) return;
        webgl = null;
        if (webglRetries-- > 0) setTimeout(enableWebgl, 0);
      });
      term.loadAddon(addon);
      webgl = addon;
    } catch {
      webgl = null;
      webglRetries = 0;
    }
  }
  enableWebgl();

  // ── 상태 ─────────────────────────────────────────────────────────────────
  let ws = null;
  let retryMs = 800;
  let pingTimer = null;
  let sessions = [];                 // [{id, dir, name, alive}]
  let activeId = localStorage.getItem('ccw_active') || null;
  const unreadTabs = new Set();
  let reordering = false;

  const dot = $('dot'), conn = $('conn'), exitbar = $('exitbar');

  function setStatus(state, text) {
    dot.className = 'dot ' + state;
    conn.textContent = text || '';
  }
  function send(obj) {
    if (!ws || ws.readyState !== 1) return false; // 끊긴 상태 — 호출한 쪽이 판단
    ws.send(JSON.stringify(obj));
    return true;
  }

  // ── 사이드바 ─────────────────────────────────────────────────────────────
  const sidebar = $('sidebar'), scrim = $('scrim'), sblist = $('sblist');

  function openDrawer(open) {
    sidebar.classList.toggle('open', open);
    scrim.classList.toggle('hidden', !open);
  }
  $('menuBtn').addEventListener('click', () => openDrawer(!sidebar.classList.contains('open')));
  scrim.addEventListener('click', () => openDrawer(false));

  // ── cswap 계정·사용량 (탭을 바꿔도 하단에 유지) ────────────────────────
  const cswapList = $('cswapList'), cswapStatus = $('cswapStatus');
  const cswapRefresh = $('cswapRefresh');
  const cswapSection = $('cswap'), cswapToggle = $('cswapToggle');
  const cswapCurrent = $('cswapCurrent');
  let cswapLoading = false;
  let cswapSwitching = false;
  let cswapRevision = 0;
  const cswapExpanded = new Set();

  function setCswapCollapsed(collapsed) {
    cswapSection.classList.toggle('collapsed', collapsed);
    cswapToggle.setAttribute('aria-expanded', String(!collapsed));
    cswapToggle.title = collapsed ? '계정 목록 펼치기' : '계정 목록 접기';
    cswapStatus.hidden = collapsed && !cswapStatus.classList.contains('error');
    cswapRefresh.hidden = collapsed;
  }
  setCswapCollapsed(localStorage.getItem('ccw_cswap_collapsed') === '1');
  cswapToggle.addEventListener('click', () => {
    const collapsed = cswapToggle.getAttribute('aria-expanded') === 'true';
    setCswapCollapsed(collapsed);
    localStorage.setItem('ccw_cswap_collapsed', collapsed ? '1' : '0');
  });

  function setCswapBusy() {
    cswapRefresh.disabled = cswapLoading || cswapSwitching;
    cswapList.setAttribute('aria-busy', String(cswapSwitching));
    for (const button of cswapList.querySelectorAll('.cswap-select')) button.disabled = cswapSwitching;
  }

  function setCswapStatus(message, detail = '', error = false) {
    cswapStatus.classList.toggle('error', error);
    cswapStatus.textContent = message;
    cswapStatus.title = detail;
    cswapStatus.hidden = cswapSection.classList.contains('collapsed') && !error;
  }

  function usageAge(timestamp) {
    const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(timestamp)) / 60000));
    if (!Number.isFinite(minutes)) return '';
    if (minutes < 1) return '방금';
    if (minutes < 60) return `${minutes}분 전`;
    if (minutes < 1440) return `${Math.floor(minutes / 60)}시간 전`;
    return `${Math.floor(minutes / 1440)}일 전`;
  }

  function resetCountdown(timestamp) {
    const resetsAt = Date.parse(timestamp);
    if (!Number.isFinite(resetsAt)) return '';
    const remaining = resetsAt - Date.now();
    if (remaining <= 0) return '시각 지남';
    const minutes = Math.ceil(remaining / 60000);
    if (minutes < 60) return `${minutes}분 후`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}시간${minutes % 60 ? ` ${minutes % 60}분` : ''} 후`;
    return `${Math.floor(hours / 24)}일${hours % 24 ? ` ${hours % 24}시간` : ''} 후`;
  }

  function updateCswapCountdowns() {
    for (const countdown of cswapList.querySelectorAll('.cswap-countdown[data-resets-at]')) {
      countdown.textContent = resetCountdown(countdown.dataset.resetsAt);
    }
  }

  function renderCswap(data) {
    const focusKey = cswapList.contains(document.activeElement) ? document.activeElement.dataset.focusKey : null;
    const scrollTop = cswapList.scrollTop;
    const current = data.accounts.find((account) => account.number === data.activeAccountNumber)
      || data.accounts.find((account) => account.active);
    const currentLabel = current ? `${current.number}. ${current.alias || current.email || '계정'}` : '';
    cswapCurrent.hidden = !current;
    cswapCurrent.textContent = current ? `● ${currentLabel}` : '';
    cswapCurrent.title = current ? `현재 사용 중: ${currentLabel}${current.alias && current.email ? ` (${current.email})` : ''}` : '';
    const rows = document.createDocumentFragment();
    for (const account of data.accounts) {
      const active = account === current;
      const row = document.createElement('div');
      row.className = 'cswap-account' + (active ? ' active' : '');
      const select = document.createElement('button');
      select.type = 'button';
      select.className = 'cswap-select';
      const accountKey = account.email || String(account.number);
      select.dataset.focusKey = `select:${accountKey}`;
      select.title = [account.email, active ? '현재 사용 중인 계정' : '클릭하여 이 계정으로 전환'].filter(Boolean).join(' · ');
      select.setAttribute('aria-pressed', String(!!active));
      if (active) select.setAttribute('aria-describedby', 'cswapCurrent');
      select.addEventListener('click', () => { if (!active) switchCswap(account); });
      const name = document.createElement('div');
      name.className = 'cswap-name';
      const label = document.createElement('span');
      label.className = 'cswap-name-text';
      label.textContent = `${account.number}. ${account.alias || account.email || '계정'}`;
      name.append(label);
      if (active) {
        const badge = document.createElement('span');
        badge.className = 'cswap-active';
        badge.textContent = '● 사용 중';
        name.append(badge);
      }
      select.append(name);
      row.append(select);
      const previous = !account.usage && !!account.lastGoodUsage;
      const usage = account.usage || account.lastGoodUsage;
      if (usage) {
        const meters = document.createElement('div');
        meters.className = 'cswap-usage';
        const details = document.createElement('div');
        details.id = `cswap-details-${account.number}`;
        details.className = 'cswap-details';
        details.hidden = !cswapExpanded.has(account.number);
        const limits = [
          ['5시간', usage.fiveHour], ['7일', usage.sevenDay],
          ...(usage.scoped || []).map((limit) => [limit.name, limit]),
        ];
        for (const [title, limit] of limits) {
          if (!limit || typeof limit.pct !== 'number') continue;
          const limitEl = document.createElement('span');
          limitEl.className = 'cswap-limit';
          const meter = document.createElement('span');
          meter.className = 'cswap-meter';
          const value = document.createElement('span');
          value.textContent = `${title} ${limit.pct}% 사용`;
          value.className = limit.pct >= 100 ? 'full' : limit.pct >= 90 ? 'high' : '';
          meter.append(value);
          const countdownText = resetCountdown(limit.resetsAt);
          const resetRow = document.createElement('div');
          resetRow.className = 'cswap-reset-row';
          const resetLabel = document.createElement('span');
          resetLabel.textContent = `${title} 초기화`;
          const reset = document.createElement(countdownText ? 'time' : 'span');
          reset.className = 'cswap-reset';
          if (countdownText) {
            const date = new Date(limit.resetsAt);
            const countdown = document.createElement('span');
            countdown.className = 'cswap-countdown';
            countdown.dataset.resetsAt = limit.resetsAt;
            countdown.textContent = countdownText;
            countdown.title = '초기화까지 남은 시간';
            meter.append(countdown);
            reset.dateTime = date.toISOString();
            reset.textContent = date.toLocaleString('ko-KR', {
              month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
            });
            reset.title = date.toLocaleString('ko-KR', { timeZoneName: 'short' });
          } else {
            const unknown = document.createElement('span');
            unknown.className = 'cswap-countdown';
            unknown.textContent = '시간 미제공';
            meter.append(unknown);
            reset.textContent = '시간 미제공';
          }
          limitEl.append(meter);
          meters.append(limitEl);
          resetRow.append(resetLabel, reset);
          details.append(resetRow);
        }
        select.append(meters);
        if (details.childElementCount) {
          const toggle = document.createElement('button');
          toggle.type = 'button';
          toggle.className = 'cswap-details-toggle';
          toggle.dataset.focusKey = `details:${accountKey}`;
          toggle.textContent = '⌄';
          toggle.title = '초기화 시각 자세히 보기';
          toggle.setAttribute('aria-label', `${account.alias || account.email || account.number} 초기화 시각 자세히 보기`);
          toggle.setAttribute('aria-controls', details.id);
          toggle.setAttribute('aria-expanded', String(!details.hidden));
          toggle.addEventListener('click', () => {
            details.hidden = !details.hidden;
            toggle.setAttribute('aria-expanded', String(!details.hidden));
            if (details.hidden) cswapExpanded.delete(account.number);
            else cswapExpanded.add(account.number);
          });
          row.append(toggle, details);
        }
      }
      if (previous || !usage) {
        const note = document.createElement('div');
        note.className = 'cswap-note';
        note.textContent = previous
          ? ['이전 기록', usageAge(account.lastGoodFetchedAt)].filter(Boolean).join(' · ')
          : '사용량 조회 불가';
        note.title = account.usageError || '';
        select.append(note);
      }
      rows.append(row);
    }
    cswapList.replaceChildren(rows);
    cswapList.scrollTop = scrollTop;
    setCswapStatus(data.stale ? '갱신 실패 · 이전 목록 표시 중'
      : data.accounts.length ? '30초마다 자동 갱신' : '등록된 계정이 없습니다', data.error || '', !!data.stale);
    setCswapBusy();
    if (focusKey) {
      const replacement = [...cswapList.querySelectorAll('[data-focus-key]')]
        .find((button) => button.dataset.focusKey === focusKey);
      const target = replacement && !replacement.disabled && replacement.getClientRects().length
        ? replacement : cswapToggle;
      target.focus({ preventScroll: true });
    }
  }

  async function refreshCswap() {
    updateCswapCountdowns();
    if (cswapLoading || cswapSwitching) return;
    const revision = cswapRevision;
    cswapLoading = true;
    setCswapBusy();
    try {
      const response = await fetch('/api/cswap/accounts', { cache: 'no-store' });
      if (response.status === 401) { location.reload(); return; }
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || '계정 목록 조회 실패');
      if (revision !== cswapRevision) return;
      renderCswap(data);
    } catch (err) {
      if (revision !== cswapRevision) return;
      setCswapStatus(cswapList.childElementCount ? '갱신 실패 · 이전 목록 표시 중' : '계정 목록을 불러올 수 없습니다', err.message, true);
    } finally {
      cswapLoading = false;
      setCswapBusy();
    }
  }

  async function switchCswap(account) {
    if (cswapSwitching) return;
    cswapSwitching = true;
    cswapRevision++;
    setCswapBusy();
    const label = account.alias || account.email || `${account.number}번 계정`;
    setCswapStatus(`${label}(으)로 전환 중…`);
    try {
      const response = await fetch('/api/cswap/switch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ number: account.number }),
      });
      if (response.status === 401) { location.reload(); return; }
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || '계정 전환 실패');
      renderCswap(data);
      toast(`${label}(으)로 전환했습니다`);
    } catch (err) {
      setCswapStatus('계정 전환 실패 · 다시 시도해 주세요', err.message, true);
      toast(err.message);
    } finally {
      cswapSwitching = false;
      setCswapBusy();
    }
  }
  cswapRefresh.addEventListener('click', refreshCswap);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshCswap();
  });

  let creatingShell = false;

  async function newShell() {
    if (creatingShell) return;
    creatingShell = true;
    try {
      const r = await fetch('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'shell' }),
      });
      if (r.status === 401) { location.reload(); return; }
      const data = await r.json().catch(() => ({}));
      if (!r.ok) { alert(data.error || '추가 실패'); return; }
      await refreshSessions();
      attach(data.id);
    } catch {} finally {
      creatingShell = false;
    }
  }

  function updateTitle() {
    const s = sessions.find((x) => x.id === activeId);
    if (!s) return;
    const nm = (s.kind === 'shell' ? '$ ' : '') + s.name;
    $('title').textContent = nm;
    document.title = `${nm} — 웹 터미널`;
  }

  async function refreshSessions() {
    try {
      const r = await fetch('/api/sessions');
      if (r.status === 401) { location.reload(); return; }
      sessions = await r.json();
    } catch { return; }
    renderSidebar();
    updateTitle();
    if (!sessions.find((s) => s.id === activeId)) {
      if (sessions.length) attach(sessions[0].id);
      else newShell(); // 탭이 하나도 없으면 쉘 하나 자동 생성
    }
  }

  function renderSidebar() {
    if (reordering) return;
    sblist.innerHTML = '';
    for (const s of sessions) {
      const item = document.createElement('div');
      item.className = 'sb-item' + (s.id === activeId ? ' active' : '');
      item.dataset.id = s.id;
      item.title = s.cwd || s.dir;

      const drag = document.createElement('span');
      drag.className = 'sb-drag';
      drag.textContent = '⋮⋮';
      drag.title = '드래그하여 순서 변경';
      drag.addEventListener('click', (e) => e.stopPropagation());
      drag.addEventListener('pointerdown', (e) => {
        if (sessions.length < 2) return;
        e.stopPropagation();
        e.preventDefault();
        reordering = true;
        item.classList.add('dragging');
        try { drag.setPointerCapture(e.pointerId); } catch {}

        const onMove = (ev) => {
          const items = [...sblist.children].filter((el) => el !== item);
          for (const other of items) {
            const r = other.getBoundingClientRect();
            const mid = r.top + r.height / 2;
            if (ev.clientY < mid) {
              if (item.nextSibling !== other) sblist.insertBefore(item, other);
              return;
            }
          }
          sblist.appendChild(item);
        };

        const onEnd = async () => {
          drag.removeEventListener('pointermove', onMove);
          drag.removeEventListener('pointerup', onEnd);
          drag.removeEventListener('pointercancel', onEnd);
          item.classList.remove('dragging');
          reordering = false;
          const ids = [...sblist.children].map((el) => el.dataset.id).filter(Boolean);
          const changed = ids.length === sessions.length && ids.some((id, idx) => sessions[idx].id !== id);
          if (!changed) return;
          const map = new Map(sessions.map((x) => [x.id, x]));
          sessions = ids.map((id) => map.get(id)).filter(Boolean);
          try {
            const r = await fetch('/api/sessions/order', {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ids }),
            });
            if (r.status === 401) { location.reload(); return; }
          } catch {}
        };

        drag.addEventListener('pointermove', onMove);
        drag.addEventListener('pointerup', onEnd);
        drag.addEventListener('pointercancel', onEnd);
      });

      const d = document.createElement('span');
      d.className = 'sb-dot' + (s.alive ? ' on' : '');

      const body = document.createElement('div');
      body.className = 'sb-body';
      const name = document.createElement('div');
      name.className = 'sb-name';
      name.textContent = s.name;
      if (s.kind === 'shell') {
        const k = document.createElement('span');
        k.className = 'sb-kind';
        k.textContent = '$';
        name.prepend(k);
      }
      // 현재 폴더는 이름 아래 줄에. 좁은 사이드바에서 잘릴 땐 앞쪽(…/)이 잘리도록
      // CSS에서 direction:rtl을 쓰는데, 그러면 맨 앞 '~/'가 오른쪽 끝으로 튀어간다.
      // 앞에 LRM(왼쪽→오른쪽 표시)을 하나 붙여 경로 전체를 한 덩어리 LTR로 묶어 둔다.
      const cwd = document.createElement('div');
      cwd.className = 'sb-path';
      cwd.textContent = '\u200e' + (s.short || s.cwd || s.dir || '');
      body.append(name, cwd);

      const ren = document.createElement('button');
      ren.className = 'sb-act';
      ren.textContent = '✎';
      ren.title = '탭 이름 바꾸기';
      ren.addEventListener('click', async (e) => {
        e.stopPropagation();
        const next = prompt(`탭 이름 (비우면 폴더 이름으로)\n${s.short || s.cwd || s.dir}`, s.label || '');
        if (next === null) return;
        try {
          const r = await fetch('/api/sessions/' + s.id, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ label: next }),
          });
          if (r.status === 401) { location.reload(); return; }
          if (!r.ok) { toast('이름 변경 실패'); return; }
        } catch { toast('이름 변경 실패 (네트워크)'); return; }
        refreshSessions();
      });

      const del = document.createElement('button');
      del.className = 'sb-act sb-del';
      del.textContent = '✕';
      del.title = '목록에서 제거 (세션 종료)';
      del.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!confirm(`"${s.name}" 탭을 닫을까요? (세션 종료)\n${s.cwd || s.dir}`)) return;
        try {
          const r = await fetch('/api/sessions/' + s.id, { method: 'DELETE' });
          if (r.status === 401) { location.reload(); return; }
          if (!r.ok) { toast('탭 삭제 실패'); return; }
        } catch { toast('탭 삭제 실패 (네트워크)'); return; }
        refreshSessions();
      });

      item.append(drag, d, body);
      if (unreadTabs.has(s.id)) {
        const badge = document.createElement('span');
        badge.className = 'sb-badge';
        badge.title = '작업 완료 / 새 알림';
        item.append(badge);
      }
      item.append(ren, del);
      item.addEventListener('click', () => attach(s.id));
      sblist.appendChild(item);
    }
  }

  // attach에 현재 터미널 크기를 실어 보낸다 — 서버가 화면 스냅샷을 그리기 "전에"
  // pty/서버측 화면 크기를 맞춰 두어야, 옛 크기로 그린 화면이 왔다가 리사이즈로
  // 다시 그려지는 낭비가 없다
  function sendAttach(id) {
    fitNow();
    send({ t: 'attach', id, cols: term.cols, rows: term.rows });
  }

  function attach(id) {
    activeId = id;
    unreadTabs.delete(id);
    localStorage.setItem('ccw_active', id);
    renderSidebar();
    updateTitle();
    exitbar.classList.add('hidden');
    sendAttach(id);
    if (narrow()) openDrawer(false);
    sendResize();
    setTimeout(sendResize, 350); // 레이아웃이 늦게 안정되는 경우(드로어·키보드) 안전망
  }

  $('addWs').addEventListener('click', newShell);

  // ── WebSocket ────────────────────────────────────────────────────────────
  function connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws`);

    ws.onopen = () => {
      retryMs = 800;
      setStatus('on', '연결됨');
      clearInterval(pingTimer);
      pingTimer = setInterval(() => send({ t: 'ping' }), 30000);
      if (activeId) {
        sendAttach(activeId);
        sendResize();
        setTimeout(sendResize, 350);
      }
    };

    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      switch (m.t) {
        case 'hello': {
          term.reset();
          exitbar.classList.add('hidden');
          updateScrollBottomBtn();
          // 이름은 서버가 정해서 준다 (사용자가 붙인 이름 > 현재 폴더 이름)
          const base = m.name || (m.cwd || m.dir || '').split('/').filter(Boolean).pop() || 'claude';
          const nm = (m.kind === 'shell' ? '$ ' : '') + base;
          $('title').textContent = nm;
          document.title = `${nm} — 웹 터미널`;
          break;
        }
        case 'data':
          term.write(m.d);
          break;
        case 'reset':
          term.reset();
          exitbar.classList.add('hidden');
          updateScrollBottomBtn();
          break;
        case 'exit':
          exitbar.classList.remove('hidden');
          break;
        case 'sessions_changed':
          refreshSessions();
          break;
        case 'attach_error':
          refreshSessions();
          break;
        case 'bell':
        case 'idle':
          handleTabAlert(m.id, m.t);
          break;
      }
    };

    ws.onclose = () => {
      setStatus('off', '재연결 중…');
      clearInterval(pingTimer);
      setTimeout(connect, retryMs);
      retryMs = Math.min(retryMs * 1.7, 8000);
    };
    ws.onerror = () => { try { ws.close(); } catch {} };
  }

  // ── 크기 맞춤 ────────────────────────────────────────────────────────────
  let resizeTimer = null;
  let sentSize = { cols: 0, rows: 0 };
  function fitNow() { try { fit.fit(); } catch {} }
  function sendResize() {
    fitNow();
    sentSize = { cols: term.cols, rows: term.rows };
    send({ t: 'resize', cols: term.cols, rows: term.rows });
  }
  function scheduleResize() {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(sendResize, 150);
  }
  window.addEventListener('resize', scheduleResize);
  window.addEventListener('orientationchange', scheduleResize);

  if (window.visualViewport) {
    const vv = window.visualViewport;
    const adjust = () => {
      document.documentElement.style.setProperty('--vvh', vv.height + 'px');
      scheduleResize();
    };
    vv.addEventListener('resize', adjust);
    adjust();
  }

  term.onData((d) => send({ t: 'input', d }));

  // 블록 선택 모드 — 켜져 있는 동안 터치/마우스 드래그는 스크롤·앱 전달 대신
  // 범위 선택에 쓰인다 (아래 "블록 선택 모드" 블록 참고)
  let selectMode = false;

  // ── 터치 스크롤 ─────────────────────────────────────────────────────────
  // 터치 스와이프를 두 갈래로 처리한다.
  //  ① 휠 브리지 — Claude Code 같은 TUI는 대체 화면(alt screen)에서 마우스 트래킹으로
  //     자체 스크롤을 처리하므로, 터치 이동을 합성 wheel 이벤트로 바꿔 xterm에 넣어준다.
  //     마우스 트래킹 앱(claude)엔 휠 마우스 리포트로 전달되고, 그 외 TUI(less/vim)엔
  //     xterm이 방향키로 변환해 준다.
  //  ② 스크롤백 — 평범한 쉘 화면(일반 버퍼)은 xterm 스크롤백을 직접 굴린다. xterm 6.0의
  //     뷰포트는 자체 스크롤바 구현이라 브라우저 네이티브 터치 스크롤이 먹지 않고,
  //     xterm에도 터치 처리가 없어서 직접 해 주지 않으면 스와이프로 이전 출력을 볼 수 없다.
  //     손을 뗀 뒤에는 관성으로 조금 더 굴러간다.
  {
    const termEl = $('term');
    let panY = null, panLine = 16;
    let lastY = 0, lastT = 0, vel = 0;      // 관성용: 마지막 터치 위치·시각, 속도(px/ms)
    let flingRaf = 0;

    // 휠을 앱으로 넘겨야 하는 상태인지. alt 버퍼면 당연히 그렇고, 일반 버퍼라도 앱이
    // 마우스 트래킹을 켜 뒀으면 휠은 앱 몫이다 (less/htop처럼 alt 없이 트래킹만
    // 켜는 TUI도 있다).
    const wheelBridge = () =>
      term.buffer.active.type === 'alternate' || term.modes.mouseTrackingMode !== 'none';

    const stopFling = () => {
      if (flingRaf) cancelAnimationFrame(flingRaf);
      flingRaf = 0;
    };

    function startFling() {
      let acc = 0, prev = performance.now();
      const tick = (now) => {
        flingRaf = 0;
        const dt = Math.min(64, now - prev);
        prev = now;
        acc += vel * dt;
        vel *= Math.exp(-dt / 325);           // 감속 (시간 상수 325ms)
        const steps = Math.trunc(acc / panLine);
        if (steps) {
          acc -= steps * panLine;
          term.scrollLines(steps);
        }
        const buf = term.buffer.active;
        const atEdge = vel < 0 ? buf.viewportY <= 0 : buf.viewportY >= buf.baseY;
        if (Math.abs(vel) < 0.05 || atEdge || wheelBridge()) return;
        flingRaf = requestAnimationFrame(tick);
      };
      flingRaf = requestAnimationFrame(tick);
    }

    termEl.addEventListener('touchstart', (e) => {
      stopFling();
      panY = null;
      if (selectMode) return; // 블록 선택 모드: 스와이프는 선택에 쓰인다
      if (e.touches.length !== 1) return;
      panY = lastY = e.touches[0].clientY;
      lastT = e.timeStamp;
      vel = 0;
      panLine = Math.max(8, termEl.clientHeight / (term.rows || 24));
    }, { passive: true });
    termEl.addEventListener('touchmove', (e) => {
      if (panY == null || selectMode) return;
      e.preventDefault(); // 페이지 스크롤/바운스 방지
      const t = e.touches[0];
      const dt = e.timeStamp - lastT;
      if (dt > 0) {
        vel = 0.7 * ((lastY - t.clientY) / dt) + 0.3 * vel;
        lastY = t.clientY;
        lastT = e.timeStamp;
      }
      const steps = Math.trunc((panY - t.clientY) / panLine); // 손가락 위로 = 아래로 스크롤
      if (!steps) return;
      panY -= steps * panLine;
      if (!wheelBridge()) {
        term.scrollLines(steps);
        return;
      }
      const target = term.element.querySelector('.xterm-screen') || termEl;
      const dir = steps > 0 ? 1 : -1;
      // 줄 단위(deltaMode:1)로 보내야 xterm의 픽셀 감쇠(|ΔY|<50 → ×0.3) 없이
      // 이벤트 1개 = 휠 리포트 1개로 정확히 전달됨
      for (let i = Math.min(Math.abs(steps), 40); i > 0; i--) {
        target.dispatchEvent(new WheelEvent('wheel', {
          deltaY: dir, deltaMode: 1, // DOM_DELTA_LINE
          clientX: t.clientX, clientY: t.clientY,
          bubbles: true, cancelable: true,
        }));
      }
    }, { passive: false });
    termEl.addEventListener('touchend', (e) => {
      const panning = panY != null;
      panY = null;
      // 손가락을 멈췄다 떼면(마지막 이동 후 80ms 초과) 관성 없이 그 자리에 선다
      if (!panning || selectMode || wheelBridge()) return;
      if (e.timeStamp - lastT > 80 || Math.abs(vel) < 0.3) return;
      startFling();
    }, { passive: true });
    termEl.addEventListener('touchcancel', () => { panY = null; }, { passive: true });
  }

  // ── 블록 선택 모드 (원하는 범위 드래그 → 복사) ──────────────────────────
  // 터치에선 드래그가 스크롤에 쓰이고, 마우스 트래킹을 켠 TUI(claude)에선
  // 마우스 드래그마저 앱으로 넘어가 텍스트 선택이 불가능하다. 🔲 모드를 켜면
  // 포인터 이벤트를 캡처 단계에서 가로채(xterm 자체 선택·마우스 리포트·스크롤
  // 브리지 모두 차단) 좌표를 버퍼 셀로 환산해 term.select()로 직접 선택한다.
  // 선택이 만들어지면 기존 자동 복사(onSelectionChange)가 이어받고 모드는
  // 저절로 꺼진다. 탭(드래그 없음)은 선택만 지우고 모드를 유지한다.
  {
    const termEl = $('term');
    const selBtn = $('selBtn');
    let anchor = null;   // 드래그 시작점 — 버퍼 전체 기준 선형 셀 위치(row*cols+col)
    let last = null;
    let dragged = false;

    function setSelectMode(on) {
      selectMode = on;
      selBtn.classList.toggle('toggled', on);
      termEl.classList.toggle('selecting', on);
      anchor = last = null;
      if (on) toast('블록 선택: 복사할 범위를 드래그하세요');
    }
    selBtn.addEventListener('click', () => setSelectMode(!selectMode));

    // 화면 좌표 → 버퍼 셀의 선형 위치. 스크롤백 포함 절대 행 기준이라
    // 드래그 도중 새 출력에 밀려도 처음 잡은 글자를 그대로 가리킨다.
    function cellAt(x, y) {
      const screen = term.element && term.element.querySelector('.xterm-screen');
      if (!screen) return null;
      const r = screen.getBoundingClientRect();
      if (!r.width || !r.height) return null;
      const col = Math.max(0, Math.min(term.cols - 1, Math.floor((x - r.left) * term.cols / r.width)));
      const vrow = Math.max(0, Math.min(term.rows - 1, Math.floor((y - r.top) * term.rows / r.height)));
      const buf = term.buffer.active;
      const row = Math.max(0, Math.min(buf.length - 1, buf.viewportY + vrow));
      return row * term.cols + col;
    }

    termEl.addEventListener('pointerdown', (e) => {
      if (!selectMode || !e.isPrimary) return;
      e.preventDefault();
      e.stopPropagation();
      dragged = false;
      last = null;
      anchor = cellAt(e.clientX, e.clientY);
      try { termEl.setPointerCapture(e.pointerId); } catch {}
      term.clearSelection();
    }, true);

    termEl.addEventListener('pointermove', (e) => {
      if (!selectMode) return;
      e.stopPropagation();
      if (anchor == null || !e.isPrimary) return;
      e.preventDefault();
      const cur = cellAt(e.clientX, e.clientY);
      if (cur == null || cur === last) return;
      last = cur;
      if (cur !== anchor) dragged = true;
      const a = Math.min(anchor, cur), b = Math.max(anchor, cur);
      term.select(a % term.cols, Math.floor(a / term.cols), b - a + 1);
    }, true);

    termEl.addEventListener('pointerup', (e) => {
      if (!selectMode) return;
      e.stopPropagation();
      anchor = null;
      // 실제 선택이 만들어졌으면 임무 완료 — 모드 자동 종료 후 복사
      if (dragged && term.hasSelection()) {
        setSelectMode(false);
        scheduleAutoCopy();
      }
    }, true);
    termEl.addEventListener('pointercancel', () => { anchor = null; }, true);

    // 선택 모드 동안엔 이 제스처가 xterm 내부(포커스/소프트 키보드·자체 선택·
    // 마우스 리포트·뷰포트 스크롤)나 페이지 기본 동작으로 새지 않게 차단
    for (const type of ['mousedown', 'mousemove', 'mouseup', 'click', 'dblclick',
                        'touchstart', 'touchmove', 'touchend', 'contextmenu']) {
      termEl.addEventListener(type, (e) => {
        if (!selectMode) return;
        e.stopPropagation();
        if (e.cancelable) e.preventDefault();
      }, { capture: true, passive: false });
    }
  }

  // ── 입력창 (IME 안전) ────────────────────────────────────────────────────
  const input = $('input');
  const enterSend = $('enterSend');
  enterSend.checked = localStorage.getItem('ccw_enterSend') !== '0';
  function applyEnterHint() {
    // 소프트 키보드의 엔터키 모양을 실제 동작에 맞춤
    input.setAttribute('enterkeyhint', enterSend.checked ? 'send' : 'enter');
  }
  enterSend.addEventListener('change', () => {
    localStorage.setItem('ccw_enterSend', enterSend.checked ? '1' : '0');
    applyEnterHint();
  });
  applyEnterHint();

  function autosize() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 140) + 'px';
  }
  input.addEventListener('input', autosize);

  // IME 조합 상태 추적 — 조합 중에 value를 비우면 IME 내부 버퍼와 어긋나서
  // 다음 입력 때 마지막 음절이 되살아난다(한글 재조합 버그). 확정시킨 뒤 보낸다.
  let composing = false, pendingSubmit = false, commitTimer = null;
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => {
    composing = false;
    clearTimeout(commitTimer);
    if (pendingSubmit) { pendingSubmit = false; setTimeout(submitNow, 0); }
  });

  function submitNow() {
    const text = input.value;
    if (!send({ t: 'submit', text })) { // 끊겼으면 입력 내용을 지우지 않는다
      toast('연결이 끊겼습니다 — 재연결 후 다시 전송하세요');
      return;
    }
    input.value = '';
    autosize();
    input.focus();
  }

  function submit() {
    if (!composing) { submitNow(); return; }
    // 조합 중이면 blur로 먼저 확정시키고(→ compositionend) 곧바로 포커스를 되돌려
    // 소프트 키보드를 유지한다. compositionend가 안 오는 IME 대비 안전망 타이머.
    pendingSubmit = true;
    clearTimeout(commitTimer);
    commitTimer = setTimeout(() => {
      if (!pendingSubmit) return;
      pendingSubmit = false; composing = false;
      submitNow();
    }, 150);
    input.blur();
    input.focus();
  }

  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return; // 한글 조합 중 Enter 무시
    if (e.key === 'Enter' && !e.shiftKey && enterSend.checked) {
      e.preventDefault();
      submit();
    }
  });

  const sendBtn = $('send');
  sendBtn.addEventListener('pointerdown', (e) => e.preventDefault());
  sendBtn.addEventListener('click', submit);

  // ── 단축키 버튼 ──────────────────────────────────────────────────────────
  for (const btn of document.querySelectorAll('#keys button[data-key]')) {
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      send({ t: 'key', name: btn.dataset.key });
    });
    btn.addEventListener('click', (e) => e.preventDefault());
  }

  // ── 키보드 단축키 ────────────────────────────────────────────────────────
  // Ctrl+Tab / Ctrl+Shift+Tab 으로 탭 순환. xterm이 자기 textarea에서 키를 먼저
  // 처리해 pty로 흘려보내므로, document 캡처 단계에서 가로채 stopPropagation 한다.
  function cycleTab(delta) {
    if (sessions.length < 2) return;
    const i = sessions.findIndex((s) => s.id === activeId);
    const next = sessions[((i < 0 ? 0 : i + delta) + sessions.length) % sessions.length];
    if (!next) return;
    attach(next.id);
    toast((next.kind === 'shell' ? '$ ' : '') + next.name);
  }

  //
  // Android 태블릿의 설치 앱에서는 Ctrl+Tab이 동작하지 않는다 (2026-11 확인 — 앱 코드가 아니라
  // 기기/브라우저 쪽 문제로, keyup 폴백·수식키 직접 추적 모두 효과 없었음). 그래서 왼손만으로
  // 누를 수 있는 Ctrl+Shift+W(다음 탭) / Ctrl+Shift+Q(이전 탭)를 같은 동작의 단축키로 둔다
  // (사용자 지정). 주의: 설치 앱이 아닌 일반 브라우저 탭에서는 Ctrl+Shift+W가 브라우저의
  // '창 닫기'라 페이지에 오지 않는다. Shift를 놓치면 Ctrl+W(단어 삭제)가 터미널로 들어간다.
  // 한글 자판 상태에서도 잡히도록 e.key 대신 물리 키 위치(e.code)를 우선 본다.
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      e.stopPropagation();
      openSearch();
      return;
    }
    if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey) {
      const k = e.key.toLowerCase();
      const fwd = e.code === 'KeyW' || (!e.code && k === 'w');
      const back = e.code === 'KeyQ' || (!e.code && k === 'q');
      if (fwd || back) {
        e.preventDefault();
        e.stopPropagation();
        cycleTab(fwd ? 1 : -1);
        return;
      }
    }
    if (e.key !== 'Tab' || !e.ctrlKey || e.altKey || e.metaKey) return;
    e.preventDefault();
    e.stopPropagation();
    cycleTab(e.shiftKey ? -1 : 1);
  }, true);

  // ── 토스트 ───────────────────────────────────────────────────────────────
  const toastEl = $('toast');
  let toastTimer = null;
  function toast(msg, ms = 2400) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), ms);
  }

  // ── 파일 업로드 → 경로 자동 입력 (스크린샷 등을 Claude에 전달) ──────────
  const UPLOAD_MAX = 30 * 1024 * 1024;

  function insertAtCursor(text) {
    const s = input.selectionStart ?? input.value.length;
    const e = input.selectionEnd ?? s;
    input.value = input.value.slice(0, s) + text + input.value.slice(e);
    input.selectionStart = input.selectionEnd = s + text.length;
    autosize();
  }

  // 경로를 입력 중인 곳(입력창 or 터미널)에 끼워 넣음
  function insertPathRef(p) {
    const quoted = /[\s'"]/.test(p) ? `'${p.replace(/'/g, `'\\''`)}'` : p;
    typeText(quoted + ' ');
  }

  function typeText(t) {
    if (!t) return;
    if (composerOn) { insertAtCursor(t); input.focus(); }
    else if (!send({ t: 'type', text: t })) toast('연결이 끊겼습니다');
  }

  async function uploadFiles(files) {
    if (!files || !files.length) return;
    if (!activeId) { toast('연결된 세션이 없습니다'); return; }
    for (const f of files) {
      if (f.size > UPLOAD_MAX) { toast(`30MB 초과: ${f.name}`); continue; }
      toast(`업로드 중… ${f.name || '클립보드 이미지'}`);
      try {
        const r = await fetch('/api/upload?id=' + encodeURIComponent(activeId), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Filename': encodeURIComponent(f.name || 'clipboard.png'),
          },
          body: f,
        });
        if (r.status === 401) { location.reload(); return; }
        const data = await r.json().catch(() => ({}));
        if (!r.ok) { toast(data.error || `업로드 실패 (${r.status})`); continue; }
        insertPathRef(data.path);
        toast(`경로 입력됨: ${data.name}`);
      } catch { toast('업로드 실패 (네트워크)'); }
    }
  }

  // 붙여넣기에 파일(스크린샷)이 들어 있으면 업로드로 처리 (텍스트는 기존 동작 유지)
  document.addEventListener('paste', (e) => {
    const files = Array.from((e.clipboardData && e.clipboardData.files) || []);
    if (files.length) { e.preventDefault(); uploadFiles(files); }
  });

  // 드래그&드롭 업로드
  {
    const main = $('main');
    let depth = 0;
    main.addEventListener('dragenter', (e) => {
      if (!Array.from(e.dataTransfer.types || []).includes('Files')) return;
      e.preventDefault();
      depth++;
      main.classList.add('drop-hover');
    });
    main.addEventListener('dragover', (e) => e.preventDefault());
    main.addEventListener('dragleave', () => {
      if (--depth <= 0) { depth = 0; main.classList.remove('drop-hover'); }
    });
    main.addEventListener('drop', (e) => {
      e.preventDefault();
      depth = 0;
      main.classList.remove('drop-hover');
      uploadFiles(Array.from(e.dataTransfer.files || []));
    });
  }

  // 📎 파일 선택 업로드
  const fileInput = $('fileInput');
  $('attachBtn').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    uploadFiles(Array.from(fileInput.files || []));
    fileInput.value = '';
  });

  // ── 클립보드 ─────────────────────────────────────────────────────────────
  // 📋 붙여넣기 버튼: 이미지가 들어 있으면 업로드, 텍스트면 그대로 입력
  async function pasteFromClipboard() {
    try {
      if (navigator.clipboard && navigator.clipboard.read) {
        const items = await navigator.clipboard.read();
        let done = false;
        for (const it of items) {
          const img = it.types.find((t) => t.startsWith('image/'));
          if (img) {
            const blob = await it.getType(img);
            const ext = (img.split('/')[1] || 'png').replace('+xml', '');
            await uploadFiles([new File([blob], 'clipboard.' + ext, { type: img })]);
            done = true;
          } else if (it.types.includes('text/plain')) {
            typeText(await (await it.getType('text/plain')).text());
            done = true;
          }
        }
        if (!done) toast('클립보드가 비어 있습니다');
      } else if (navigator.clipboard && navigator.clipboard.readText) {
        typeText(await navigator.clipboard.readText());
      } else {
        toast('클립보드 읽기 미지원 — HTTPS 또는 localhost 접속에서만 가능합니다');
      }
    } catch {
      toast('클립보드 접근이 거부되었습니다');
    }
  }
  const pasteBtn = $('pasteBtn');
  pasteBtn.addEventListener('pointerdown', (e) => e.preventDefault());
  pasteBtn.addEventListener('click', pasteFromClipboard);

  // 터미널에서 드래그로 선택하면 자동 복사 (블록 선택 모드 중에는 드래그 완료 후 복사)
  let skipAutoCopy = false;
  let selTimer = null;
  function scheduleAutoCopy() {
    clearTimeout(selTimer);
    selTimer = setTimeout(() => {
      const sel = term.getSelection();
      if (!sel || !(navigator.clipboard && navigator.clipboard.writeText)) return;
      navigator.clipboard.writeText(sel).then(() => toast('선택 영역 복사됨'), () => {});
    }, 350);
  }
  term.onSelectionChange(() => {
    if (!selectMode && !skipAutoCopy) scheduleAutoCopy();
  });

  // ── 화면 꺼짐 방지 (Wake Lock) ───────────────────────────────────────────
  const wakeBtn = $('wakeBtn');
  let wakeLock = null;
  let wakeOn = localStorage.getItem('ccw_wake') === '1';
  async function applyWakeLock() {
    wakeBtn.classList.toggle('toggled', wakeOn);
    if (wakeOn && !wakeLock && document.visibilityState === 'visible') {
      try {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      } catch {
        wakeOn = false;
        localStorage.setItem('ccw_wake', '0');
        wakeBtn.classList.remove('toggled');
        toast('화면 꺼짐 방지를 켤 수 없습니다');
      }
    } else if (!wakeOn && wakeLock) {
      try { wakeLock.release(); } catch {}
      wakeLock = null;
    }
  }
  if ('wakeLock' in navigator) {
    wakeBtn.addEventListener('click', () => {
      wakeOn = !wakeOn;
      localStorage.setItem('ccw_wake', wakeOn ? '1' : '0');
      toast(wakeOn ? '화면 꺼짐 방지 켜짐' : '화면 꺼짐 방지 꺼짐');
      applyWakeLock();
    });
    // 탭을 벗어나면 OS가 잠금을 해제하므로 돌아올 때 다시 요청
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') applyWakeLock();
    });
    applyWakeLock();
  } else {
    wakeBtn.style.display = 'none';
  }

  // ── 입력창 표시/숨김 (기본: 숨김 — 터미널에 직접 입력) ──────────────────
  let composerOn = localStorage.getItem('ccw_composer') === '1';
  function applyComposer() {
    document.body.classList.toggle('no-composer', !composerOn);
    $('composerToggle').classList.toggle('toggled', composerOn);
    if (isTouch && term.textarea) {
      // 입력창 사용 중엔 터미널 탭 시 소프트 키보드가 안 뜨게, 직접 입력 모드에선 뜨게
      if (composerOn) term.textarea.setAttribute('inputmode', 'none');
      else term.textarea.removeAttribute('inputmode');
    }
    scheduleResize();
  }
  $('composerToggle').addEventListener('click', () => {
    composerOn = !composerOn;
    localStorage.setItem('ccw_composer', composerOn ? '1' : '0');
    applyComposer();
    if (composerOn) input.focus();
  });

  // ── 글자 크기 ────────────────────────────────────────────────────────────
  function bumpFont(delta) {
    const size = Math.max(9, Math.min(26, term.options.fontSize + delta));
    term.options.fontSize = size;
    localStorage.setItem('ccw_font', String(size));
    sendResize();
  }
  $('fontPlus').addEventListener('click', () => bumpFont(1));
  $('fontMinus').addEventListener('click', () => bumpFont(-1));

  // ── 재시작 ───────────────────────────────────────────────────────────────
  $('restart').addEventListener('click', () => send({ t: 'restart' }));

  // ── 맨 아래로 스크롤 버튼 ────────────────────────────────────────────────
  const scrollBottomBtn = $('scrollBottomBtn');
  function updateScrollBottomBtn() {
    const buf = term.buffer.active;
    const show = buf.type === 'normal' && buf.viewportY < buf.baseY;
    scrollBottomBtn.classList.toggle('hidden', !show);
  }
  term.onScroll(updateScrollBottomBtn);
  term.onWriteParsed(updateScrollBottomBtn);
  scrollBottomBtn.addEventListener('click', () => {
    term.scrollToBottom();
    updateScrollBottomBtn();
    if (!composerOn) term.focus();
  });

  // ── 터미널 출력 검색 ─────────────────────────────────────────────────────
  const searchBar = $('searchBar'), searchInput = $('searchInput'), searchCount = $('searchCount');
  let searchMatches = [];
  let searchIdx = -1;

  function findMatches(query) {
    searchMatches = [];
    searchIdx = -1;
    if (!query) {
      searchCount.textContent = '0/0';
      term.clearSelection();
      return;
    }
    const q = query.toLowerCase();
    const buf = term.buffer.active;
    for (let row = 0; row < buf.length; row++) {
      const line = buf.getLine(row);
      if (!line) continue;
      const text = line.translateToString(true).toLowerCase();
      let from = 0;
      while ((from = text.indexOf(q, from)) !== -1) {
        searchMatches.push({ row, col: from, len: query.length });
        from += Math.max(1, q.length);
      }
    }
    if (searchMatches.length) {
      // 현재 뷰포트 근처 또는 마지막 매치부터 시작
      searchIdx = searchMatches.length - 1;
      selectMatch(searchIdx);
    } else {
      searchCount.textContent = '0/0';
      term.clearSelection();
    }
  }

  function selectMatch(idx) {
    if (!searchMatches.length) return;
    searchIdx = ((idx % searchMatches.length) + searchMatches.length) % searchMatches.length;
    const m = searchMatches[searchIdx];
    searchCount.textContent = `${searchIdx + 1}/${searchMatches.length}`;
    term.scrollToLine(Math.max(0, m.row - Math.floor(term.rows / 3)));
    skipAutoCopy = true;
    term.select(m.col, m.row, m.len);
    skipAutoCopy = false;
  }

  function openSearch() {
    searchBar.classList.remove('hidden');
    scheduleResize();
    searchInput.focus();
    searchInput.select();
    if (searchInput.value) findMatches(searchInput.value);
  }

  function closeSearch() {
    searchBar.classList.add('hidden');
    term.clearSelection();
    scheduleResize();
    if (!composerOn) term.focus();
  }

  $('searchBtn').addEventListener('click', () => {
    if (searchBar.classList.contains('hidden')) openSearch();
    else closeSearch();
  });
  $('searchClose').addEventListener('click', closeSearch);
  $('searchPrev').addEventListener('click', () => selectMatch(searchIdx - 1));
  $('searchNext').addEventListener('click', () => selectMatch(searchIdx + 1));
  searchInput.addEventListener('input', () => findMatches(searchInput.value));
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (!searchMatches.length) findMatches(searchInput.value);
      else selectMatch(searchIdx + (e.shiftKey ? -1 : 1));
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeSearch();
    }
  });

  // ── 작업 완료 / 벨 알림 ──────────────────────────────────────────────────
  const notifyBtn = $('notifyBtn');
  let notifyOn = localStorage.getItem('ccw_notify') === '1';
  function applyNotifyBtn() {
    notifyBtn.classList.toggle('toggled', notifyOn);
  }
  applyNotifyBtn();
  notifyBtn.addEventListener('click', async () => {
    notifyOn = !notifyOn;
    if (notifyOn && 'Notification' in window && Notification.permission === 'default') {
      try { await Notification.requestPermission(); } catch {}
    }
    if (notifyOn && 'Notification' in window && Notification.permission === 'denied') {
      toast('브라우저 알림 권한이 차단되어 있습니다 (사이드바 배지는 표시됨)');
    } else {
      toast(notifyOn ? '작업 완료 알림 켜짐' : '작업 완료 알림 꺼짐');
    }
    localStorage.setItem('ccw_notify', notifyOn ? '1' : '0');
    applyNotifyBtn();
  });

  function handleTabAlert(id, kind) {
    if (!id) return;
    if (id === activeId && !document.hidden) return;
    if (!unreadTabs.has(id)) {
      unreadTabs.add(id);
      renderSidebar();
    }
    if (notifyOn && 'Notification' in window && Notification.permission === 'granted') {
      const s = sessions.find((x) => x.id === id);
      const label = s ? s.name : '터미널';
      const body = kind === 'bell' ? '벨 알림이 발생했습니다' : '작업이 완료되었거나 입력을 기다리고 있습니다';
      try {
        const n = new Notification(`${label} — 웹 터미널`, { body, tag: 'ccw-' + id });
        n.onclick = () => { window.focus(); attach(id); n.close(); };
      } catch {}
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && activeId && unreadTabs.delete(activeId)) {
      renderSidebar();
    }
  });

  // ── 로그아웃 / 비밀번호 변경 ─────────────────────────────────────────────
  $('logoutBtn').addEventListener('click', async () => {
    if (!confirm('현재 기기에서 로그아웃할까요?')) return;
    try { await fetch('/api/logout', { method: 'POST' }); } catch {}
    location.reload();
  });

  const pwModal = $('pwModal'), pwForm = $('pwForm'), pwErr = $('pwErr');
  const pwCurrent = $('pwCurrent'), pwNext = $('pwNext'), pwConfirm = $('pwConfirm');
  function closePwModal() {
    pwModal.classList.add('hidden');
    pwForm.reset();
    pwErr.textContent = '';
  }
  $('pwBtn').addEventListener('click', () => {
    pwErr.textContent = '';
    pwModal.classList.remove('hidden');
    if (narrow()) openDrawer(false);
    pwCurrent.focus();
  });
  $('pwCancel').addEventListener('click', closePwModal);
  pwModal.addEventListener('click', (e) => { if (e.target === pwModal) closePwModal(); });
  pwForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    pwErr.textContent = '';
    if (pwNext.value.length < 6) { pwErr.textContent = '새 비밀번호는 6자 이상이어야 합니다.'; return; }
    if (pwNext.value !== pwConfirm.value) { pwErr.textContent = '새 비밀번호가 서로 다릅니다.'; return; }
    try {
      const r = await fetch('/api/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ current: pwCurrent.value, next: pwNext.value, confirm: pwConfirm.value }),
      });
      if (r.status === 401) { location.reload(); return; }
      const data = await r.json().catch(() => ({}));
      if (!r.ok) { pwErr.textContent = data.error || '비밀번호 변경에 실패했습니다.'; return; }
      closePwModal();
      toast('비밀번호가 변경되었습니다');
    } catch {
      pwErr.textContent = '네트워크 오류가 발생했습니다.';
    }
  });

  // ── 시작 ─────────────────────────────────────────────────────────────────
  // PWA 서비스워커 (설치 요건 — HTTPS/localhost에서만 동작)
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  setStatus('off', '연결 중…');
  applyComposer();
  fitNow();
  refreshCswap();
  setInterval(refreshCswap, 30000);
  refreshSessions().then(() => {
    if (!activeId && sessions.length) activeId = sessions[0].id;
    connect();
  });
  setInterval(() => {
    refreshSessions();
    // 크기 자가 복구: 리사이즈 이벤트를 놓친 경우
    // 실제 크기와 마지막 전송값이 다르면 다시 보낸다
    fitNow();
    if (term.cols !== sentSize.cols || term.rows !== sentSize.rows) sendResize();
  }, 7000); // 탭 이름(현재 폴더)·상태 주기 갱신
})();
