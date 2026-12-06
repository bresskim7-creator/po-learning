// '오늘의 한 장'에서 실제로 제출한 선다형 답을 기기에 보관한 뒤 등록된 시트에 보낸다.
(function () {
  'use strict';

  const prefix = 'po_daily_quiz_rec_v1_';
  const recoveryPrefix = 'po_daily_quiz_recovery_v1_';
  const startKey = 'po_daily_quiz_start_v1';
  const changeLock = 'po_daily_quiz_records_v1';
  const dayFormat = /^\d{4}-\d{2}-\d{2}$/;
  const idFormat = /^[a-f0-9]{32}$/;
  const syncStates = ['pending', 'synced', 'superseded', 'rejected'];
  const capability = new Map();
  const unsupportedType = new Set();
  const deniedToken = new Map();
  const probing = new Set();
  const failedSaves = new Map();
  let lockDatabase;
  let busy = false;
  let runAgain = false;
  let retryTimer;
  let retryDelay = 5000;
  let notice = '';

  function dailyQuizOutcome(r) {
    var t = r && r.tries;
    if (!Array.isArray(t) || t.length < 1 || t.length > 2) return 'invalid';
    for (var i = 0; i < t.length; i++) {
      var x = t[i];
      if (!x || typeof x.choice !== 'number' || typeof x.correct !== 'boolean' || typeof x.at !== 'string') return 'invalid';
    }
    var revealed = r.revealedAt !== null && r.revealedAt !== undefined;
    if (revealed && typeof r.revealedAt !== 'string') return 'invalid';
    if (t.length === 1) {
      if (revealed) return 'invalid';
      return t[0].correct ? 'first_correct' : 'first_wrong_open';
    }
    if (t[0].correct !== false || t[1].choice === t[0].choice) return 'invalid';
    if (t[1].correct) return revealed ? 'invalid' : 'retry_correct';
    return revealed ? 'revealed_after_two_wrong' : 'two_wrong_open';
  }

  function localTimestamp() {
    const now = new Date();
    const offset = -now.getTimezoneOffset();
    const two = n => String(n).padStart(2, '0');
    return now.getFullYear() + '-' + two(now.getMonth() + 1) + '-' + two(now.getDate()) +
      'T' + two(now.getHours()) + ':' + two(now.getMinutes()) + ':' + two(now.getSeconds()) +
      '.' + String(now.getMilliseconds()).padStart(3, '0') +
      (offset < 0 ? '-' : '+') + two(Math.floor(Math.abs(offset) / 60)) + ':' + two(Math.abs(offset) % 60);
  }

  function endpoint() {
    const url = getSettings().sheetsUrl;
    return typeof url === 'string' && /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(url) &&
      new URL(url).href === url ? url : '';
  }

  function tokenFor(url) {
    return url && window.poConditionActiveToken && window.poConditionActiveToken(url);
  }

  // 한 저장소의 회차 번호 배정, 답 갱신, 서버 응답 반영에 같은 잠금을 쓴다.
  function withStorageLock(change) {
    if (navigator.locks) return navigator.locks.request(changeLock, change);
    if (!lockDatabase) {
      lockDatabase = new Promise((resolve, reject) => {
        const open = indexedDB.open('po_daily_quiz_locks', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('locks');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => resolve(open.result);
      }).catch(error => { lockDatabase = null; throw error; });
    }
    return lockDatabase.then(db => new Promise((resolve, reject) => {
      const tx = db.transaction('locks', 'readwrite');
      const request = tx.objectStore('locks').get(changeLock);
      let result;
      tx.onabort = () => reject(tx.error || new Error('Storage lock unavailable'));
      tx.oncomplete = () => resolve(result);
      request.onsuccess = () => {
        try { result = change(); }
        catch (error) { reject(error); tx.abort(); }
      };
    }));
  }

  function readStart() {
    const raw = localStorage.getItem(startKey);
    if (raw === null) return null;
    const start = JSON.parse(raw);
    if (!start || start.v !== 1 || !syncStates.includes(start.sync) ||
        typeof start.startedAt !== 'string' || !dayFormat.test(start.lastIndexDate) ||
        !(start.firstUnreadDate === null || dayFormat.test(start.firstUnreadDate))) throw new Error('Invalid start marker');
    return start;
  }

  function recoveryKey(record) {
    return recoveryPrefix + record.id + '_' + record.rev;
  }

  function validRecord(record, key, recovery) {
    return !!record && record.v === 1 && idFormat.test(record.id) &&
      Number.isSafeInteger(record.rev) && record.rev > 0 &&
      dailyQuizOutcome(record) !== 'invalid' &&
      record.rev === record.tries.length + (record.revealedAt ? 1 : 0) &&
      typeof record.createdAt === 'string' && dayFormat.test(record.cardDate) &&
      (recovery ? key === recoveryKey(record) && record.sync === 'pending' :
        key === prefix + record.id && syncStates.includes(record.sync) &&
        Number.isSafeInteger(record.round) && record.round > 0);
  }

  function scan() {
    const records = [];
    const recoveries = [];
    let damaged = 0;
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !(key.startsWith(prefix) || key.startsWith(recoveryPrefix))) continue;
      try {
        const raw = localStorage.getItem(key);
        if (raw === null) continue;
        const record = JSON.parse(raw);
        const recovery = key.startsWith(recoveryPrefix);
        if (!validRecord(record, key, recovery)) throw new Error();
        (recovery ? recoveries : records).push(record);
      } catch (error) { damaged++; }
    }
    let start = null;
    try { start = readStart(); } catch (error) { damaged++; }
    return {records, recoveries, damaged, start};
  }

  function shortDay(day) {
    return Number(day.slice(5, 7)) + '/' + Number(day.slice(8, 10));
  }

  function renderStatus() {
    const element = document.getElementById('daily-quiz-log-status');
    if (!element) return;
    try {
      const {records, recoveries, damaged, start} = scan();
      const latest = new Map(records.map(r => [r.id, r]));
      for (const copy of recoveries) {
        const current = latest.get(copy.id);
        if (!current || current.rev < copy.rev) latest.set(copy.id, copy);
      }
      const count = state => Array.from(latest.values()).filter(r => r.sync === state).length;
      const lines = [
        '풀이 기록: 시트 반영 ' + count('synced') + ' · 전송 대기 ' + count('pending') +
          ' · 시트 거부 ' + count('rejected') + ' · 기기 저장 실패 ' + failedSaves.size,
        start ? '이 기기 기록 시작: ' + Number(start.startedAt.slice(5, 7)) + '월 ' +
          Number(start.startedAt.slice(8, 10)) + '일 · ' + (start.firstUnreadDate ?
            shortDay(start.firstUnreadDate) + ' 글부터' : shortDay(start.lastIndexDate) + ' 다음 새 글부터') :
          '기록 시작 기준: 시트 읽음 확인 대기'
      ];
      if (damaged) lines.push('확인할 수 없는 기기 기록 ' + damaged + '건');
      if (count('superseded')) lines.push('시트에 더 새 기록 ' + count('superseded') + '건');
      if (start && start.sync === 'rejected') lines.push('기록 시작 표시를 시트가 거부했어요.');
      const url = endpoint();
      let status = notice;
      if (navigator.onLine === false) status = '인터넷 연결 대기';
      else if (!url) status = '시트 주소 설정 대기';
      else if (unsupportedType.has(url)) status = 'Apps Script 확인 필요';
      else if (!tokenFor(url) || deniedToken.get(url) === tokenFor(url)) status = '기기 등록 대기';
      if (status) lines.push(status);
      element.textContent = lines.join('\n');
    } catch (error) {
      element.textContent = '풀이 기록: 이 기기의 저장 공간을 확인해 주세요.';
    }
  }

  function noteSaveFailure(id, rev = 0) {
    failedSaves.set(id, Math.max(rev, failedSaves.get(id) || 0));
    console.error('오늘의 한 장 풀이 기록을 기기에 저장하지 못했습니다.');
    renderStatus();
  }

  // Only the originating quiz item writes this ID/revision's recovery key. Newer
  // revisions have distinct keys, so cleanup in another tab cannot remove them.
  function promoteUnderLock(copy) {
    const key = prefix + copy.id;
    const raw = localStorage.getItem(key);
    const current = JSON.parse(raw);
    if (raw !== null && !validRecord(current, key, false)) throw new Error('Invalid saved quiz record');

    let saved = current;
    if (!current || current.rev < copy.rev) {
      const round = current ? current.round : scan().records.reduce((max, other) =>
        other.cardDate === copy.cardDate && other.qIndex === copy.qIndex ? Math.max(max, other.round) : max, 0) + 1;
      saved = {...copy, round, sync: 'pending'};
      localStorage.setItem(key, JSON.stringify(saved));
    }
    // Keep the only durable copy if the canonical write could not be confirmed.
    const confirmed = JSON.parse(localStorage.getItem(key));
    if (!validRecord(confirmed, key, false) || confirmed.rev < copy.rev || confirmed.round !== saved.round) {
      throw new Error('Quiz write could not be confirmed');
    }
    const journalKey = recoveryKey(copy);
    const journal = JSON.parse(localStorage.getItem(journalKey));
    if (journal && journal.id === confirmed.id && journal.rev === copy.rev) {
      localStorage.removeItem(journalKey);
    }
    if ((failedSaves.get(copy.id) || 0) <= confirmed.rev) failedSaves.delete(copy.id);
  }

  function recoveryOrder(a, b) {
    return Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id) || b.rev - a.rev;
  }

  async function promote(copy) {
    try {
      await withStorageLock(() => {
        if (localStorage.getItem(prefix + copy.id) === null) {
          // The first submitter might have closed its tab or failed its first
          // write. Assign that earlier round before giving a later one a number.
          const earlier = scan().recoveries.filter(other =>
            other.id !== copy.id && other.cardDate === copy.cardDate && other.qIndex === copy.qIndex &&
            recoveryOrder(other, copy) < 0).sort(recoveryOrder);
          for (const other of earlier) {
            if (localStorage.getItem(prefix + other.id) === null) promoteUnderLock(other);
          }
        }
        promoteUnderLock(copy);
      });
      return true;
    } catch (_) {
      noteSaveFailure(copy.id, copy.rev);
      return false;
    }
  }

  function createItem(d, ctx, question, qIndex, qNo) {
    let record;

    function save(snapshot) {
      // This write happens in the click handler, before a Promise or a lock wait.
      try { localStorage.setItem(recoveryKey(snapshot), JSON.stringify(snapshot)); }
      catch (_) { noteSaveFailure(snapshot.id, snapshot.rev); }
      renderStatus();
      // Even if the recovery write failed, the live tab can still save the answer.
      return promote(snapshot).then(saved => {
        renderStatus();
        if (saved) syncPending();
        else if (!retryTimer) retryTimer = setTimeout(syncPending, retryDelay);
      });
    }

    function submit(choice) {
      const at = localTimestamp();
      if (!Number.isInteger(choice) || choice < 0 || choice >= question.options.length) return;
      if (!record) {
        const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
        record = {
          v: 1, id, rev: 0, cardDate: d.date || ctx.date, cardTitle: d.title || '',
          qNo, qIndex, qKind: ['핵심', '관계', '적용'].includes(question.kind) ? question.kind : '',
          situation: question.situation || '', question: question.question, options: question.options.slice(),
          answer: question.answer, tries: [], revealedAt: null, entry: ctx.fromQueue ? 'queue' : 'archive',
          readAtFirstSubmit: loadDailyReadIds().includes(d.date || ctx.date), appVersion: APP_VERSION,
          createdAt: at, sync: 'pending'
        };
      }
      const next = {...record, rev: record.rev + 1,
        tries: record.tries.concat({choice, correct: choice === record.answer, at})};
      if (dailyQuizOutcome(next) === 'invalid') return;
      record = next;
      return save({...record});
    }

    function reveal() {
      if (!record || dailyQuizOutcome(record) !== 'two_wrong_open') return;
      record = {...record, rev: record.rev + 1, revealedAt: localTimestamp()};
      return save({...record});
    }
    return {submit, reveal};
  }

  async function requestJson(url, options) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(url, {...options, credentials: 'omit', signal: controller.signal});
      if (!response.ok) throw new Error('Request failed');
      return await response.json();
    } finally { clearTimeout(timeout); }
  }

  function getAction(url, action) {
    const target = new URL(url);
    target.searchParams.set('action', action);
    target.searchParams.set('nonce', Date.now() + '-' + Math.random().toString(36).slice(2));
    return requestJson(target.href, {cache: 'no-store'});
  }

  async function confirmBaseline(url) {
    if (!url || navigator.onLine === false || probing.has(url) ||
        !Array.isArray(DAILY_INDEX_DATA) || !DAILY_INDEX_DATA.length) return;
    probing.add(url);
    try {
      if (localStorage.getItem(startKey) !== null) return;
      const value = await getAction(url, 'daily_quiz_read_baseline');
      if (!value || Object.keys(value).length !== 6 || value.status !== 'ok' || value.protocol !== 1 ||
          value.action !== 'daily_quiz_read_baseline' || value.verified !== true || typeof value.syncedAt !== 'string' ||
          !Array.isArray(value.dates) || !value.dates.every(day => typeof day === 'string' && dayFormat.test(day))) return;
      await withStorageLock(() => {
        if (url !== endpoint() || localStorage.getItem(startKey) !== null) return;
        const indexDates = DAILY_INDEX_DATA.map(card => card.date).filter(day => dayFormat.test(day)).sort();
        if (!indexDates.length) return;
        const read = new Set(loadDailyReadIds().concat(value.dates));
        const start = {v: 1, startedAt: localTimestamp(), appVersion: APP_VERSION,
          firstUnreadDate: indexDates.find(day => !read.has(day)) || null,
          lastIndexDate: indexDates[indexDates.length - 1], sync: 'pending'};
        try { localStorage.setItem(startKey, JSON.stringify(start)); failedSaves.delete(startKey); }
        catch (error) { noteSaveFailure(startKey); }
      });
      syncPending();
    } catch (error) {
      // 정상 빈 배열과 조회 실패를 구분한다. 다음 활성화·연결 때 다시 확인한다.
    } finally {
      probing.delete(url);
      renderStatus();
    }
  }

  async function supported(url) {
    if (!capability.has(url)) {
      const value = await getAction(url, 'daily_quiz_capability');
      capability.set(url, !!value && Object.keys(value).length === 3 && value.status === 'ok' &&
        value.protocol === 1 && value.action === 'daily_quiz_capability');
    }
    return capability.get(url);
  }

  async function acknowledge(url, token, key, sent, sync) {
    await withStorageLock(() => {
      if (url !== endpoint() || tokenFor(url) !== token) return;
      const current = JSON.parse(localStorage.getItem(key));
      if (!current || current.sync !== 'pending' || current.rev !== sent.rev ||
          (key === startKey && current.startedAt !== sent.startedAt)) return;
      current.sync = sync;
      localStorage.setItem(key, JSON.stringify(current));
    });
  }

  async function send(url, key, record) {
    const token = tokenFor(url);
    if (url !== endpoint() || !token || deniedToken.get(url) === token || navigator.onLine === false) return 'stop';
    const marker = key === startKey;
    const {sync, ...data} = record;
    const payload = {type: marker ? 'daily_quiz_start_sync' : 'daily_quiz_sync',
      protocol: 1, deviceToken: token, deviceId: poGetDeviceId()};
    payload[marker ? 'start' : 'record'] = data;
    const result = await requestJson(url, {method: 'POST', headers: {'Content-Type': 'text/plain;charset=utf-8'},
      body: JSON.stringify(payload)});
    if (!result || url !== endpoint() || tokenFor(url) !== token) return 'retry';
    if (result.status === 'error') {
      if (result.action === 'daily_quiz_device_required') { deniedToken.set(url, token); return 'stop'; }
      if (result.action === 'daily_quiz_unknown') { unsupportedType.add(url); return 'stop'; }
      if (result.action === 'daily_quiz_invalid' || result.action === 'daily_quiz_conflict') {
        await acknowledge(url, token, key, record, 'rejected');
        return 'done';
      }
      if (result.action === 'daily_quiz_sheet_error') notice = '시트 확인 필요';
      return 'retry';
    }
    if (marker && result.status === 'ok' && result.action === 'daily_quiz_start_saved') {
      await acknowledge(url, token, key, record, 'synced');
      return 'done';
    }
    if (!marker && result.id === record.id && result.rev === record.rev) {
      if (result.status === 'ok' && result.action === 'daily_quiz_saved') {
        await acknowledge(url, token, key, record, 'synced');
        return 'done';
      }
      if (result.status === 'superseded' && result.action === 'daily_quiz_newer' &&
          Number.isSafeInteger(result.storedRev) && result.storedRev > record.rev) {
        await acknowledge(url, token, key, record, 'superseded');
        return 'done';
      }
    }
    return 'retry';
  }

  async function syncPending() {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    if (busy) { runAgain = true; return; }
    busy = true;
    let retry = false;
    let localRetry = false;
    try {
      // Apply the newest available revision first. A stale copy can then only
      // be removed; it cannot turn a synced record back into a pending one.
      const copies = scan().recoveries.sort(recoveryOrder);
      for (const copy of copies) {
        if (!await promote(copy)) localRetry = true;
      }
      const {records, recoveries, start} = scan();
      const pending = records.filter(r => r.sync === 'pending' &&
        !recoveries.some(copy => copy.id === r.id && copy.rev > r.rev))
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
      if (start && start.sync === 'pending') pending.unshift(start);
      const url = endpoint();
      notice = '';
      if (!pending.length || !url || navigator.onLine === false || unsupportedType.has(url)) return;
      const token = tokenFor(url);
      if (!token || token === deniedToken.get(url)) { retry = true; return; }
      if (!await supported(url)) { notice = '시트가 아직 풀이 기록을 받지 않음 (Apps Script 갱신 필요)'; return; }
      for (const sent of pending) {
        const key = sent === start ? startKey : prefix + sent.id;
        try {
          const current = JSON.parse(localStorage.getItem(key));
          if (!current || current.sync !== 'pending') continue;
          const action = await send(url, key, current);
          if (action === 'stop') { retry = !unsupportedType.has(url); break; }
          if (action === 'retry') retry = true;
        } catch (error) { retry = true; }
      }
    } catch (error) { retry = true; }
    finally {
      busy = false;
      renderStatus();
      if (runAgain) {
        runAgain = false;
        Promise.resolve().then(syncPending);
      } else if (localRetry || (retry && navigator.onLine !== false)) {
        retryTimer = setTimeout(syncPending, retryDelay);
        retryDelay = Math.min(300000, 2 * retryDelay);
      } else retryDelay = 5000;
    }
  }

  function refresh() {
    try {
      const url = endpoint();
      if (capability.get(url) === false) capability.delete(url);
      confirmBaseline(url);
      syncPending();
    } catch (error) { renderStatus(); }
  }

  window.PODailyQuizLog = Object.freeze({createItem, refresh, outcome: dailyQuizOutcome});
  window.addEventListener('online', refresh);
  window.addEventListener('pageshow', event => { if (event.persisted) refresh(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  window.addEventListener('storage', event => {
    if (!event.key || event.key === 'po_v4_settings' || event.key.startsWith('po_condition_device_')) { refresh(); return; }
    if (event.key.startsWith(recoveryPrefix)) {
      renderStatus();
      if (event.newValue) syncPending();
      return;
    }
    if (event.key === startKey || event.key.startsWith(prefix)) {
      renderStatus();
      try { if (event.newValue && JSON.parse(event.newValue).sync === 'pending') syncPending(); }
      catch (error) { /* 손상된 기록은 원본을 보존한다. */ }
    }
  });
  refresh();
})();
