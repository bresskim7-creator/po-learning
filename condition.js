// 먼저 날짜별로 기기에 저장하고, 컨디션을 지원하는 설정된 시트에만 보낸다.
(function () {
  'use strict';

  const prefix = 'po_condition_day_';
  const questions = ['sleep', 'body', 'focus', 'mood'];
  const tile = document.getElementById('tile-condition');
  const subtitle = document.getElementById('tile-condition-sub');
  const emptySubtitle = subtitle.textContent;
  const page = document.getElementById('page-condition');
  const form = document.getElementById('condition-form');
  const date = document.getElementById('condition-date');
  const pain = document.getElementById('condition-pain');
  const painWrap = document.getElementById('condition-pain-wrap');
  const save = document.getElementById('condition-save');
  const message = document.getElementById('condition-message');
  const syncStatus = document.getElementById('condition-sync-status');
  const codeInput = document.getElementById('condition-registration-code');
  const registerButton = document.getElementById('condition-register-button');
  const registerControls = document.getElementById('condition-registration-controls');
  const registerStatus = document.getElementById('condition-registration-status');
  const sheetInput = document.getElementById('set-sheets-url');
  const credentialPrefix = 'po_condition_device_';
  const deniedTokens = new Set();
  let registering = false;
  let registerNotice = '';
  const statusText = {
    local: '이 기기에만 저장한 기록이야',
    pending: '기기에 저장했어 · 컨디션 시트 반영 대기 중',
    synced: '기기와 컨디션 시트에 저장했어',
    superseded: '기기에 저장했어 · 시트에는 다른 기록이 남아 있어'
  };
  let openedDay;
  let openedRecord;
  let homeNoticeDay;

  function sheetEndpoint() {
    const url = getSettings().sheetsUrl;
    return typeof url === 'string' && /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(url) &&
      new URL(url).href === url ? url : '';
  }

  function credentialKey(endpoint) { return credentialPrefix + endpoint; }

  function credentialFor(endpoint) {
    if (!endpoint) return null;
    try {
      const device = JSON.parse(localStorage.getItem(credentialKey(endpoint)));
      if (!device || device.endpoint !== endpoint || !/^[0-9a-f]{64}$/.test(device.token) ||
          !['candidate', 'active', 'denied'].includes(device.state)) return null;
      if (deniedTokens.has(device.token)) device.state = 'denied';
      return device;
    } catch (error) { return null; }
  }

  function activeDevice(endpoint) {
    const device = credentialFor(endpoint);
    return device && device.state === 'active' ? device : null;
  }

  window.poConditionActiveToken = function (endpoint) {
    const device = activeDevice(endpoint);
    return device ? device.token : null;
  };

  function recordStatus(record) {
    if (record.sync === 'pending' && !activeDevice(sheetEndpoint())) {
      return '기기에 저장했어 · 보호자의 기기 등록 대기 중';
    }
    return statusText[record.sync];
  }

  function dateLabel(day) {
    return new Date(day + 'T12:00:00').toLocaleDateString('ko-KR', {
      month: 'long', day: 'numeric', weekday: 'long'
    });
  }

  function isChoice(controls, value) {
    return Array.from(controls).some(control => control.value === value);
  }

  function readDay(day) {
    const raw = localStorage.getItem(prefix + day);
    if (raw === null) return null;
    const data = JSON.parse(raw);
    const fields = data && (data.answers || data);
    if (!fields || !questions.every(name => isChoice(form.elements[name], fields[name])) ||
        (fields.pain !== undefined && (fields.body !== 'pain' || !isChoice(pain.options, fields.pain)))) {
      throw new Error('Invalid condition record');
    }
    const answers = {};
    questions.forEach(name => { answers[name] = fields[name]; });
    if (fields.pain) answers.pain = fields.pain;
    // 이전 기기 전용 기록은 다시 저장할 때만 시트 전송 대상이 된다.
    if (!data.answers) return { answers, revision: 0, sync: 'local' };
    if (!Number.isSafeInteger(data.revision) || data.revision <= 0 ||
        !['pending', 'synced', 'superseded'].includes(data.sync) ||
        (data.sync === 'superseded' && (!Number.isSafeInteger(data.storedRevision) || data.storedRevision < data.revision))) {
      throw new Error('Invalid condition sync state');
    }
    const record = { answers, revision: data.revision, sync: data.sync };
    if (data.sync === 'superseded') record.storedRevision = data.storedRevision;
    return record;
  }

  function sameEntry(first, second) {
    if (!first || !second) return first === second;
    return first.revision === second.revision && questions.every(name => first.answers[name] === second.answers[name]) &&
      first.answers.pain === second.answers.pain;
  }

  function refreshTile() {
    const today = getTodayDateStr();
    try {
      if (homeNoticeDay && homeNoticeDay !== today) {
        const saved = readDay(homeNoticeDay);
        subtitle.textContent = dateLabel(homeNoticeDay) + ' · ' + (saved ? recordStatus(saved) : '오늘 기록하기');
      } else {
        const record = readDay(today);
        subtitle.textContent = record ? recordStatus(record) : emptySubtitle;
      }
    } catch (error) {
      subtitle.textContent = '기기에 저장한 기록을 확인할 수 없어';
    }
  }

  function updatePain() {
    const show = form.elements.body.value === 'pain';
    painWrap.hidden = !show;
    pain.disabled = !show;
    if (!show) pain.value = '';
  }

  function openCondition() {
    openedDay = getTodayDateStr();
    homeNoticeDay = null;
    date.dateTime = openedDay;
    date.textContent = dateLabel(openedDay);
    form.reset();
    save.disabled = false;
    message.textContent = '';
    syncStatus.textContent = '';
    try {
      openedRecord = readDay(openedDay);
      if (openedRecord) {
        const answers = openedRecord.answers;
        questions.forEach(name => { form.elements[name].value = answers[name]; });
        pain.value = answers.pain || '';
        message.textContent = '오늘 기록한 답이야. 바꾸고 다시 저장할 수 있어.';
        syncStatus.textContent = recordStatus(openedRecord);
      }
    } catch (error) {
      save.disabled = true;
      message.textContent = '기기에서 기록을 읽을 수 없어. 홈으로 갔다가 다시 열어줘.';
    }
    updatePain();
    showPage('page-condition');
    document.getElementById('condition-title').focus();
    retryConditionSync();
  }

  function returnHome(savedDay) {
    homeNoticeDay = savedDay && savedDay !== getTodayDateStr() ? savedDay : null;
    showPage('page-home');
    refreshTile();
    tile.focus();
  }

  async function saveCondition(event) {
    event.preventDefault();
    if (save.disabled) return;
    const answers = {};
    for (const name of questions) {
      const group = form.elements[name];
      if (!isChoice(group, group.value)) {
        message.textContent = '아직 고르지 않은 항목이 있어. 하나씩 골라줘.';
        group[0].focus();
        return;
      }
      answers[name] = group.value;
    }
    if (answers.body === 'pain' && pain.value && isChoice(pain.options, pain.value)) {
      answers.pain = pain.value;
    }
    const day = openedDay;
    const expected = openedRecord;
    save.disabled = true;
    try {
      const saved = await withStorageLock(prefix + day, () => {
        const current = readDay(day);
        if (!sameEntry(current, expected)) return false;
        const last = current ? Math.max(current.revision, current.storedRevision || 0) : 0;
        const revision = Math.max(Date.now(), last + 1);
        if (!Number.isSafeInteger(revision)) throw new Error('Invalid condition revision');
        localStorage.setItem(prefix + day, JSON.stringify({ answers, revision, sync: 'pending' }));
        return true;
      });
      if (!saved) {
        message.textContent = '기록이 달라졌어. 홈으로 갔다가 다시 열어 확인해 줘.';
        return;
      }
    } catch (error) {
      save.disabled = false;
      message.textContent = '기기에 저장하지 못했어. 고른 답은 그대로야. 다시 저장해 줘.';
      return;
    }
    if (page.classList.contains('active') && openedDay === day) returnHome(day);
    retryConditionSync();
  }

  // 답의 저장과 전송 확인의 읽기-수정-쓰기를 탭 사이에서 직렬화한다.
  // Web Locks가 없는 구형 브라우저는 IndexedDB 쓰기 트랜잭션의 배타성을 사용한다.
  let lockDatabase;
  function withStorageLock(key, change) {
    if (navigator.locks) return navigator.locks.request(key, change);
    if (!lockDatabase) {
      lockDatabase = new Promise((resolve, reject) => {
        const open = indexedDB.open('po_condition_locks', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('locks');
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      }).catch(error => { lockDatabase = null; throw error; });
    }
    return lockDatabase.then(db => new Promise((resolve, reject) => {
      const transaction = db.transaction('locks', 'readwrite');
      const request = transaction.objectStore('locks').get(key);
      transaction.onabort = () => reject(transaction.error || new Error('Lock unavailable'));
      request.onsuccess = () => {
        try { resolve(change()); } catch (error) { reject(error); }
      };
    }));
  }

  function pendingDays() {
    const days = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(prefix)) continue;
      const day = key.slice(prefix.length);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
      try {
        const record = readDay(day);
        if (record && record.sync === 'pending') days.push(day);
      } catch (error) { /* 손상된 날짜는 보존하고 다른 날짜를 계속 보낸다. */ }
    }
    return days.sort();
  }

  async function requestJson(url, options) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(url, Object.assign({ credentials: 'omit', signal: controller.signal }, options));
      if (!response.ok) throw new Error('Condition service unavailable');
      return await response.json();
    } finally { clearTimeout(timeout); }
  }

  async function acceptsCondition(endpoint) {
    const url = new URL(endpoint);
    url.searchParams.set('action', 'condition_capability');
    url.searchParams.set('nonce', Date.now() + '-' + Math.random().toString(36).slice(2));
    const result = await requestJson(url.href, { cache: 'no-store' });
    return result && Object.keys(result).length === 3 && result.status === 'ok' &&
      result.action === 'condition_capability' && result.protocol === 2;
  }

  function postCondition(endpoint, payload) {
    if (!endpoint || sheetEndpoint() !== endpoint) throw new Error('Condition destination changed');
    return requestJson(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(payload)
    });
  }

  // 등록과 전송 응답은 그 요청에 쓰인 토큰·상태와 일치할 때만 반영한다.
  function changeDeviceState(device, nextState) {
    const key = credentialKey(device.endpoint);
    return withStorageLock(key, () => {
      const current = credentialFor(device.endpoint);
      if (!current || current.token !== device.token || current.state !== device.state) return false;
      current.state = nextState;
      localStorage.setItem(key, JSON.stringify(current));
      return true;
    });
  }

  function renderRegistration() {
    const endpoint = sheetEndpoint();
    const device = credentialFor(endpoint);
    const unsaved = sheetInput.value.trim() !== (getSettings().sheetsUrl || '');
    const active = !unsaved && device && device.state === 'active';
    if (active) codeInput.value = '';
    registerControls.hidden = !!active;
    codeInput.disabled = registerButton.disabled = !endpoint || unsaved || registering || !!active;
    if (active) registerStatus.textContent = '이 기기는 컨디션 시트에 기록하도록 등록됐어요.';
    else if (registerNotice) registerStatus.textContent = registerNotice;
    else if (unsaved || !endpoint) registerStatus.textContent = '위에서 Apps Script 주소를 먼저 저장한 뒤 기기를 등록해 주세요.';
    else if (device && device.state === 'candidate') registerStatus.textContent = '등록 확인이 남아 있어요. 사용한 코드나 새 코드를 다시 입력해 주세요.';
    else if (device && device.state === 'denied') registerStatus.textContent = '이 기기를 다시 등록해 주세요. 저장해 둔 답은 기기에 남아 있어요.';
    else registerStatus.textContent = '아직 등록되지 않았어요. 시트의 ‘PO 컨디션’ 메뉴에서 코드를 받을 수 있어요.';
  }

  function registrationCandidate(endpoint) {
    const key = credentialKey(endpoint);
    return withStorageLock(key, () => {
      const current = credentialFor(endpoint);
      // 응답이 끊긴 뒤 같은 기기로 재시도할 수 있게 POST보다 먼저 보관한다.
      if (current && current.state !== 'denied') return current;
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      const token = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
      const candidate = { endpoint, token, state: 'candidate' };
      localStorage.setItem(key, JSON.stringify(candidate));
      return candidate;
    });
  }

  async function registerDevice() {
    if (registering || !document.getElementById('page-settings').classList.contains('active')) return;
    const code = codeInput.value.replace(/[\s-]/g, '').toLowerCase();
    codeInput.value = '';
    const endpoint = sheetEndpoint();
    registerNotice = '';
    if (!endpoint || endpoint !== sheetInput.value.trim()) { renderRegistration(); return; }
    if (!/^[0-9a-f]{20}$/.test(code)) {
      registerNotice = '숫자와 A~F로 된 20자리 코드를 입력해 주세요.';
      renderRegistration(); codeInput.focus(); return;
    }
    if (navigator.onLine === false) {
      registerNotice = '인터넷에 연결한 뒤 코드를 다시 입력해 주세요.';
      renderRegistration(); return;
    }
    registering = true;
    registerNotice = '등록을 확인하고 있어요.';
    renderRegistration();
    try {
      if (!await acceptsCondition(endpoint)) {
        registerNotice = '시트가 기기 등록을 지원하는지 확인하지 못했어요. 배포 상태를 확인해 주세요.';
        return;
      }
      if (sheetEndpoint() !== endpoint || endpoint !== sheetInput.value.trim()) { registerNotice = ''; return; }
      const device = await registrationCandidate(endpoint);
      if (device.state === 'active') { registerNotice = ''; return; }
      if (sheetEndpoint() !== endpoint || endpoint !== sheetInput.value.trim()) { registerNotice = ''; return; }
      const current = credentialFor(endpoint);
      if (!current || current.token !== device.token || current.state !== 'candidate') { registerNotice = ''; return; }
      const result = await postCondition(endpoint, { type: 'condition_register_device', code, deviceToken: device.token });
      if (result && Object.keys(result).length === 2 && result.status === 'ok' && result.action === 'condition_device_registered') {
        await changeDeviceState(device, 'active');
        registerNotice = '';
        retryConditionSync();
      } else if (result && result.status === 'error' && result.action === 'condition_registration_denied') {
        registerNotice = '코드를 확인하지 못했어요. 시트에서 새 등록 코드를 받아 입력해 주세요.';
      } else {
        registerNotice = '등록 확인을 받지 못했어요. 사용한 코드를 다시 입력해 주세요.';
      }
    } catch (error) {
      registerNotice = '등록 확인을 받지 못했어요. 기기 저장과 인터넷 연결을 확인하고 코드를 다시 입력해 주세요.';
    } finally {
      registering = false;
      if (endpoint !== sheetEndpoint()) registerNotice = '';
      renderRegistration();
      refreshDate();
    }
  }

  async function sendDay(device, day, sent) {
    const endpoint = device.endpoint;
    const active = activeDevice(endpoint);
    if (!active || active.token !== device.token) return false;
    const result = await postCondition(endpoint, {
      type: 'condition_sync', date: day, revision: sent.revision, answers: sent.answers, deviceToken: device.token
    });
    if (result && Object.keys(result).length === 2 && result.status === 'error' && result.action === 'condition_device_required') {
      try { await changeDeviceState(device, 'denied'); }
      finally {
        // 저장 공간이 꽉 차 권한 취소를 쓰지 못하더라도 이 창의 재전송은 중단한다.
        deniedTokens.add(device.token);
        renderRegistration(); refreshDate();
      }
      return true;
    }
    if (!result || result.date !== day || result.revision !== sent.revision) return false;
    const synced = Object.keys(result).length === 4 && result.status === 'ok' && result.action === 'condition_saved';
    const newer = Object.keys(result).length === 5 && result.status === 'superseded' && result.action === 'condition_newer' &&
      Number.isSafeInteger(result.storedRevision) && result.storedRevision >= sent.revision;
    if (!synced && !newer) return false;
    await withStorageLock(prefix + day, () => {
      const currentDevice = activeDevice(endpoint);
      if (endpoint !== sheetEndpoint() || !currentDevice || currentDevice.token !== device.token) return;
      const current = readDay(day);
      if (!sameEntry(current, sent) || current.sync !== 'pending') return;
      current.sync = synced ? 'synced' : 'superseded';
      if (newer) current.storedRevision = result.storedRevision;
      localStorage.setItem(prefix + day, JSON.stringify(current));
    });
    refreshDate();
    return true;
  }

  let syncing = false;
  let runAgain = false;
  let timer;
  let retryDelay = 5000;
  async function retryConditionSync() {
    clearTimeout(timer);
    if (syncing) { runAgain = true; return; }
    syncing = true;
    let failed = false;
    try {
      const endpoint = sheetEndpoint();
      if (!activeDevice(endpoint) || navigator.onLine === false) return;
      for (const day of pendingDays()) {
        // 구버전 GAS가 모르는 POST를 학습 기록으로 받으므로 매번 GET으로 확인한다.
        const device = activeDevice(endpoint);
        if (!device || endpoint !== sheetEndpoint() || navigator.onLine === false) break;
        if (!await acceptsCondition(endpoint)) { failed = true; break; }
        const sent = readDay(day);
        if (!sent || sent.sync !== 'pending') continue;
        if (endpoint !== sheetEndpoint() || navigator.onLine === false) break;
        try { if (!await sendDay(device, day, sent)) failed = true; }
        catch (error) { failed = true; }
      }
    } catch (error) { failed = true; }
    finally {
      syncing = false;
      if (runAgain) {
        runAgain = false;
        timer = setTimeout(retryConditionSync, 0);
      } else if (failed && navigator.onLine !== false) {
        timer = setTimeout(retryConditionSync, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 300000);
      } else {
        retryDelay = 5000;
      }
    }
  }

  function refreshDate() {
    if (document.hidden) return;
    if (document.getElementById('page-home').classList.contains('active')) {
      refreshTile();
    } else if (page.classList.contains('active') && !save.disabled) {
      try {
        const current = readDay(openedDay);
        if (!sameEntry(current, openedRecord)) {
          syncStatus.textContent = '다른 창에서 기록이 바뀌었어. 홈으로 갔다가 다시 열어줘.';
        } else if (current && (questions.some(name => form.elements[name].value !== current.answers[name]) ||
                   pain.value !== (current.answers.pain || ''))) {
          syncStatus.textContent = '고친 답은 저장하기를 누르면 기록돼.';
        } else {
          syncStatus.textContent = current ? recordStatus(current) : '';
        }
      } catch (error) { /* 읽기에 실패해도 작성 중인 답을 유지한다. */ }
      if (openedDay !== getTodayDateStr()) {
        message.textContent = '날짜가 바뀌었어. 지금 고른 답은 ' + dateLabel(openedDay) + ' 기록으로 저장할게.';
      }
    }
  }

  tile.addEventListener('click', openCondition);
  registerButton.addEventListener('click', registerDevice);
  codeInput.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); registerDevice(); }
  });
  sheetInput.addEventListener('input', () => { codeInput.value = ''; registerNotice = ''; renderRegistration(); });
  window.conditionSettingsPageChanged = pageId => {
    codeInput.value = '';
    registerNotice = '';
    if (pageId === 'page-settings') renderRegistration();
  };
  window.addEventListener('pagehide', () => { codeInput.value = ''; });
  document.getElementById('condition-back').addEventListener('click', () => returnHome());
  form.addEventListener('change', event => {
    if (event.target.name === 'body') updatePain();
    refreshDate();
  });
  form.addEventListener('invalid', () => {
    message.textContent = '아직 고르지 않은 항목이 있어. 하나씩 골라줘.';
  }, true);
  form.addEventListener('submit', saveCondition);
  window.addEventListener('focus', refreshDate);
  document.addEventListener('visibilitychange', refreshDate);
  window.addEventListener('storage', event => {
    if (event.key === null || (event.key && event.key.startsWith(prefix))) {
      refreshDate();
      try {
        if (event.newValue && JSON.parse(event.newValue).sync === 'pending') retryConditionSync();
      } catch (error) { /* 다른 창의 손상된 기록은 건드리지 않는다. */ }
    }
    if (event.key === null || event.key === 'po_v4_settings' || (event.key && event.key.startsWith(credentialPrefix))) {
      if (event.key === null || event.key === 'po_v4_settings') { codeInput.value = ''; registerNotice = ''; }
      renderRegistration(); refreshDate(); retryConditionSync();
    }
  });
  window.retryConditionSync = retryConditionSync;
  // [v5.112.0] 오늘의 한 장 끝 버튼용. 오늘 저장한 기록이 없을 때만 true(읽기 오류면 false — 버튼을 숨긴다).
  //   여는 화면은 홈 컨디션 타일과 같다(openCondition).
  window.poConditionNeedsToday = function () {
    try { return !readDay(getTodayDateStr()); } catch (error) { return false; }
  };
  window.poOpenCondition = openCondition;
  window.addEventListener('online', retryConditionSync);
  window.addEventListener('pageshow', event => { if (event.persisted) retryConditionSync(); });
  refreshTile();
  retryConditionSync();
})();
