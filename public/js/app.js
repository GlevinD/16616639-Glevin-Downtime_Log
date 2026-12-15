/* The CNC Shop-Floor Downtime Log - vanilla JS single-page app (ES2018-safe for 2018 Android Chrome).
 * No optional chaining, no nullish coalescing, no frameworks, no build step.
 * Security: session token and user live in memory only; IndexedDB holds only queued tag payloads.
 */
(function () {
  'use strict';

  var TAXONOMY = window.CNC_TAXONOMY_V3;
  var QUEUE = window.CncQueue;
  var DEMO_DATE = '2026-11-10'; // matches seeded demo day; override with ?date=YYYY-MM-DD
  var SSE_EVENTS = ['tag-created', 'stop-confirmed', 'dispute-resolved', 'stop-split', 'stop-merged', 'shift-signed-off', 'amendment-filed'];

  var state = {
    token: null,
    user: null,
    view: 'login',
    // tablet
    tabletId: 'TAB-C1',
    tabletCtx: null,
    selectedStopId: null,
    selectedReasonCode: null,
    pendingSub: null,
    detailComment: '',
    detailPart: '',
    busy: false,
    // offline queue
    queueCount: 0,
    queuedStopIds: [],
    flushing: false,
    syncMessage: '',
    // supervisor
    supDate: DEMO_DATE,
    supShift: 'A',
    supStops: [],
    supStopsLoaded: false,
    supReport: null,
    auditResult: null,
    // dashboard
    dashDate: DEMO_DATE,
    dashShift: 'A',
    dashReport: null,
    dashDaily: null,
    // live updates and timers
    eventSource: null,
    sseStatus: 'disconnected',
    refreshTimer: null,
    dashPollTimer: null,
    queueTimer: null,
    toastTimer: null
  };

  // -------------------------------------------------------------------------
  // Small helpers
  // -------------------------------------------------------------------------

  function $(id) { return document.getElementById(id); }

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clear(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
  }

  function show(node, visible) {
    if (!node) return;
    if (visible) node.classList.remove('hidden');
    else node.classList.add('hidden');
  }

  function getParam(name) {
    var re = new RegExp('[?&]' + name + '=([^&]*)');
    var m = re.exec(window.location.search);
    return m ? decodeURIComponent(m[1].replace(/\+/g, ' ')) : null;
  }

  function showToast(message, kind) {
    var t = $('toast');
    if (!t) return;
    t.textContent = message;
    t.className = 'toast' + (kind ? ' ' + kind : '');
    show(t, true);
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () { show(t, false); }, kind === 'error' ? 6000 : 3500);
  }

  function uuidv4() {
    var bytes = new Uint8Array(16);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(bytes);
    } else {
      for (var i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    var hex = [];
    for (var j = 0; j < 16; j++) hex.push((bytes[j] + 0x100).toString(16).slice(1));
    return hex.slice(0, 4).join('') + '-' + hex.slice(4, 6).join('') + '-' + hex.slice(6, 8).join('') +
      '-' + hex.slice(8, 10).join('') + '-' + hex.slice(10, 16).join('');
  }

  function setLoginError(message) {
    var node = $('loginError');
    if (node) node.textContent = message || '';
  }

  // Fetch wrapper. Adds the in-memory bearer token; on 401 clears the in-memory session.
  function api(method, path, body) {
    var headers = { 'Content-Type': 'application/json' };
    if (state.token) headers.Authorization = 'Bearer ' + state.token;
    var opts = { method: method, headers: headers, cache: 'no-store' };
    if (body !== undefined) opts.body = JSON.stringify(body);
    return fetch(path, opts).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        if (text) { try { data = JSON.parse(text); } catch (e) { data = null; } }
        if (!res.ok) {
          var err = new Error((data && data.error) ? data.error : ('Request failed (' + res.status + ')'));
          err.status = res.status;
          if (res.status === 401 && state.token) sessionExpired();
          throw err;
        }
        return data;
      });
    });
  }

  // -------------------------------------------------------------------------
  // Network badge and session lifecycle
  // -------------------------------------------------------------------------

  function updateNetBadge() {
    var online = navigator.onLine !== false;
    var badge = $('netBadge');
    if (badge) {
      badge.textContent = online ? 'Online' : 'Offline';
      badge.className = 'badge ' + (online ? 'badge-online' : 'badge-offline');
    }
    show($('offlineNotice'), !online);
  }

  function updateQueueBadges() {
    var badge = $('queueBadge');
    if (!badge) return;
    badge.textContent = state.queueCount === 1 ? '1 queued' : state.queueCount + ' queued';
    badge.className = 'badge badge-queue' + (state.queueCount === 0 ? ' empty' : '');
    var st = $('syncStatus');
    if (st) st.textContent = state.syncMessage || (state.queueCount > 0 ? 'Will sync automatically when online.' : '');
  }

  function setSyncMessage(message) {
    state.syncMessage = message || '';
    updateQueueBadges();
  }

  function teardownSession() {
    closeSSE();
    stopDashPoll();
    state.token = null;
    state.user = null;
    state.tabletCtx = null;
    state.selectedStopId = null;
    state.selectedReasonCode = null;
    state.pendingSub = null;
    state.detailComment = '';
    state.detailPart = '';
    state.supStops = [];
    state.supStopsLoaded = false;
    state.supReport = null;
    state.dashReport = null;
    state.dashDaily = null;
    state.auditResult = null;
    state.busy = false;
    state.flushing = false;
    state.syncMessage = '';
    show($('userBox'), false);
    show($('mainNav'), false);
    showView('login');
    updateNetBadge();
    updateQueueBadges();
  }

  function sessionExpired() {
    if (!state.token) return;
    teardownSession();
    setLoginError('Session expired. Log in again; queued tags stay on this tablet.');
  }

  function logout() {
    teardownSession();
    setLoginError('');
    showToast('Logged out. Queued tags, if any, stay on this tablet.', 'ok');
  }

  // -------------------------------------------------------------------------
  // Offline queue (IndexedDB) and sync
  // -------------------------------------------------------------------------

  function refreshQueue(renderAfter) {
    if (!QUEUE) return Promise.resolve();
    return QUEUE.getAll().then(function (items) {
      state.queueCount = items.length;
      var ids = [];
      items.forEach(function (it) {
        if (it && it.stop_id && ids.indexOf(it.stop_id) === -1) ids.push(it.stop_id);
      });
      state.queuedStopIds = ids;
      updateQueueBadges();
      if (renderAfter && state.view === 'tablet') renderTablet();
    }).catch(function (err) {
      showToast('Offline queue error: ' + err.message, 'error');
    });
  }

  function resetSelectionAfterTag() {
    state.selectedReasonCode = null;
    state.pendingSub = null;
    state.detailComment = '';
    state.detailPart = '';
  }

  function enqueueTag(payload) {
    if (!QUEUE) {
      showToast('Offline storage is not available on this browser.', 'error');
      return;
    }
    QUEUE.put(payload).then(function () {
      resetSelectionAfterTag();
      return refreshQueue(true);
    }).then(function () {
      showToast('Offline: tag queued on this tablet. It syncs automatically when online.', 'ok');
      if (navigator.onLine !== false) flushQueue(); // transient network failure: retry if possible
    }).catch(function (err) {
      showToast('Could not queue tag: ' + err.message, 'error');
    });
  }

  // Syncs this user's queued payloads via POST /sync. Accepted/duplicate/rejected items leave the
  // queue; network failures keep everything for the next attempt. Other users' items are untouched.
  function flushQueue() {
    if (state.flushing || !state.token || !state.user || !QUEUE) return Promise.resolve();
    if (navigator.onLine === false) return Promise.resolve();
    state.flushing = true;
    var currentUser = state.user.id;
    return QUEUE.getAll().then(function (all) {
      var mine = all.filter(function (it) {
        return it && it.user_id === currentUser;
      }).sort(function (a, b) {
        return (a.created_at || 0) - (b.created_at || 0);
      });
      if (mine.length === 0) {
        state.flushing = false;
        return refreshQueue(false);
      }
      setSyncMessage('Syncing ' + mine.length + ' queued tag(s)...');
      return api('POST', '/sync', { events: mine }).then(function (data) {
        var results = (data && data.results) || [];
        var okCount = 0, duplicateCount = 0, rejectedMsgs = [], removals = [];
        results.forEach(function (r) {
          if (r.status === 'accepted') { okCount++; removals.push(r.event_uuid); }
          else if (r.status === 'duplicate') { duplicateCount++; removals.push(r.event_uuid); }
          else {
            rejectedMsgs.push(r.error || 'Rejected');
            if (r.event_uuid) removals.push(r.event_uuid);
          }
        });
        var chain = Promise.resolve();
        removals.forEach(function (uuid) {
          chain = chain.then(function () { return QUEUE.remove(uuid); });
        });
        return chain.then(function () {
          state.flushing = false;
          setSyncMessage('');
          return refreshQueue(false).then(function () {
            var synced = okCount + duplicateCount;
            if (synced > 0) {
              showToast('Synced ' + synced + ' queued tag(s)' +
                (duplicateCount ? ' (' + duplicateCount + ' already on the server)' : '') + '.', 'ok');
              if (state.view === 'tablet') loadTablet();
              else if (state.view === 'dashboard') loadDashboard();
              else if (state.view === 'supervisor') loadSupervisorData();
            }
            if (rejectedMsgs.length > 0) {
              showToast(rejectedMsgs.length + ' queued tag(s) rejected: ' + rejectedMsgs[0], 'error');
            }
          });
        });
      }).catch(function (err) {
        state.flushing = false;
        if (err && err.status === 401) { setSyncMessage(''); return; }
        if (err && err.status) {
          setSyncMessage('');
          showToast('Sync failed: ' + err.message, 'error');
        } else {
          setSyncMessage('Offline - ' + mine.length + ' tag(s) still queued.');
        }
      });
    }).catch(function (err) {
      state.flushing = false;
      setSyncMessage('Queue error: ' + err.message);
    });
  }

  // -------------------------------------------------------------------------
  // Taxonomy helpers (local offline copy)
  // -------------------------------------------------------------------------

  function findReason(code) {
    if (!TAXONOMY) return null;
    for (var i = 0; i < TAXONOMY.reasons.length; i++) {
      if (TAXONOMY.reasons[i].code === code) return TAXONOMY.reasons[i];
    }
    return null;
  }

  function findSub(reason, code) {
    if (!reason) return null;
    for (var i = 0; i < reason.subreasons.length; i++) {
      if (reason.subreasons[i].code === code) return reason.subreasons[i];
    }
    return null;
  }

  function ruleFor(reason, sub) {
    var comment = !!(reason.requires_comment || sub.requires_comment);
    var minLen = 0;
    if (reason.requires_comment) minLen = Math.max(minLen, reason.comment_min_length || 10);
    if (sub.requires_comment) minLen = Math.max(minLen, sub.comment_min_length || 10);
    if (comment && minLen === 0) minLen = 10;
    return {
      comment: comment,
      minLen: minLen,
      part: !!(reason.requires_part_number || sub.requires_part_number)
    };
  }

  function tagText(tag) {
    if (!tag) return '';
    return tag.reason_label + ' / ' + tag.subreason_label;
  }

  function newValueLabel(nv) {
    if (!nv) return '';
    var r = findReason(nv.reason_code);
    var s = r ? findSub(r, nv.subreason_code) : null;
    return (r ? r.label : nv.reason_code) + ' / ' + (s ? s.label : nv.subreason_code);
  }

  function stateBadge(st) {
    var labels = { untagged: 'UNTAGGED', uncontested: 'UNCONTESTED', confirmed: 'CONFIRMED', disputed: 'DISPUTED' };
    return el('span', 'badge badge-' + st, labels[st] || st);
  }

  function stopDurationText(stop) {
    if (stop.open) return 'OPEN (counts to now / shift end)';
    return stop.minutes + ' min';
  }

  function summaryLine(s) {
    return 'Total ' + s.total_minutes + ' min | tagged ' + s.tagged_pct + '% | confirmed-only ' +
      s.confirmed_only_pct + '% | confirmed ' + s.confirmed_minutes + ' | uncontested ' +
      s.uncontested_minutes + ' | disputed ' + s.disputed_minutes + ' | untagged ' + s.untagged_minutes;
  }

  // -------------------------------------------------------------------------
  // Views, login, navigation
  // -------------------------------------------------------------------------

  function showView(name) {
    var names = ['login', 'tablet', 'supervisor', 'dashboard'];
    names.forEach(function (v) { show($('view-' + v), v === name); });
    state.view = name;
    var navSup = $('navSupervisor');
    var navDash = $('navDashboard');
    if (navSup) navSup.classList.toggle('active', name === 'supervisor');
    if (navDash) navDash.classList.toggle('active', name === 'dashboard');
    if (name !== 'dashboard') { closeSSE(); stopDashPoll(); }
    if (name === 'tablet') { renderTablet(); loadTablet(); }
    if (name === 'supervisor') loadSupervisorData();
    if (name === 'dashboard') { connectSSE(); startDashPoll(); loadDashboard(); }
  }

  function enterApp() {
    var user = state.user;
    $('userLabel').textContent = user.name + ' (' + user.role + ')';
    show($('userBox'), true);
    show($('mainNav'), true);
    show($('navSupervisor'), user.role === 'supervisor');
    show($('navDashboard'), user.role === 'supervisor' || user.role === 'manager');
    setLoginError('');
    if (user.role === 'operator') {
      state.tabletId = $('loginTablet').value || state.tabletId;
      showView('tablet');
      refreshQueue(false).then(function () { flushQueue(); });
    } else if (user.role === 'supervisor') {
      showView('supervisor');
    } else {
      showView('dashboard');
    }
    updateNetBadge();
  }

  function handleLogin(ev) {
    ev.preventDefault();
    var username = $('loginUsername').value.trim();
    var pin = $('loginPin').value;
    if (!username || !pin) {
      setLoginError('Enter your user name and PIN.');
      return;
    }
    var btn = $('loginBtn');
    btn.disabled = true;
    btn.textContent = 'Signing in...';
    setLoginError('');
    api('POST', '/auth/login', { username: username, pin: pin }).then(function (data) {
      state.token = data.token;
      state.user = data.user;
      $('loginPin').value = '';
      btn.disabled = false;
      btn.textContent = 'Log in';
      enterApp();
    }).catch(function (err) {
      btn.disabled = false;
      btn.textContent = 'Log in';
      setLoginError(err && err.status ? err.message : 'Cannot reach the server. Check the network and try again.');
    });
  }

  // -------------------------------------------------------------------------
  // Operator tablet
  // -------------------------------------------------------------------------

  function tabletStopById(id) {
    if (!state.tabletCtx || !state.tabletCtx.stops) return null;
    for (var i = 0; i < state.tabletCtx.stops.length; i++) {
      if (state.tabletCtx.stops[i].id === id) return state.tabletCtx.stops[i];
    }
    return null;
  }

  function replaceStopInContext(stopView) {
    if (!stopView || !state.tabletCtx || !state.tabletCtx.stops) return;
    var stops = state.tabletCtx.stops;
    for (var i = 0; i < stops.length; i++) {
      if (stops[i].id === stopView.id) { stops[i] = stopView; return; }
    }
    stops.push(stopView);
    stops.sort(function (a, b) { return (a.start_at - b.start_at) || (a.id < b.id ? -1 : 1); });
  }

  function loadTablet() {
    if (!state.tabletId || !state.token) return Promise.resolve();
    return api('GET', '/tablets/' + encodeURIComponent(state.tabletId) + '/stops').then(function (data) {
      state.tabletCtx = data;
      if (state.selectedStopId && !tabletStopById(state.selectedStopId)) {
        state.selectedStopId = null;
        resetSelectionAfterTag();
      }
      if (state.view === 'tablet') renderTablet();
    }).catch(function (err) {
      if (err && err.status === 401) return;
      if (state.view === 'tablet') {
        if (!state.tabletCtx) renderTablet();
        showToast('Could not load tablet stops: ' + err.message, 'error');
      }
    });
  }

  function renderTablet() {
    var ctx = state.tabletCtx;
    $('tabletTitle').textContent = ctx ? (ctx.tablet.label + ' - ' + ctx.cell.name) : (state.tabletId || 'Tablet');
    if (ctx) {
      var machineIds = (ctx.machines || []).map(function (m) { return m.id; });
      $('tabletSub').textContent = 'Tablet ' + ctx.tablet.id + ' shows only active stops in cell ' +
        ctx.tablet.cell_id + (machineIds.length ? ' (' + machineIds.join(', ') + ')' : '') + '.';
    } else {
      $('tabletSub').textContent = navigator.onLine === false
        ? 'Offline. Stops were not loaded on this screen yet.'
        : 'Loading stops...';
    }
    updateQueueBadges();

    var list = $('stopList');
    clear(list);
    if (!ctx || !ctx.stops || ctx.stops.length === 0) {
      list.appendChild(el('p', 'muted', ctx ? 'No active stops in this cell.' : 'No stops loaded.'));
    } else {
      ctx.stops.forEach(function (stop) {
        var btn = el('button', 'stop-btn' + (state.selectedStopId === stop.id ? ' selected' : ''));
        btn.type = 'button';
        var title = el('div');
        title.appendChild(el('span', 'stop-id', stop.id));
        title.appendChild(stateBadge(stop.state));
        if (state.queuedStopIds.indexOf(stop.id) !== -1) {
          title.appendChild(document.createTextNode(' '));
          title.appendChild(el('span', 'badge badge-queued', 'queued'));
        }
        btn.appendChild(title);
        btn.appendChild(el('div', 'stop-meta', stop.machine_id + ' (' + (stop.cell_id || '') + ') - ' + String(stop.start_ist).slice(0, 16)));
        btn.appendChild(el('div', 'stop-meta', stopDurationText(stop)));
        var tagLine;
        if (stop.tag) {
          tagLine = 'Tag: ' + tagText(stop.tag) + (stop.tag.needs_mapping ? ' (needs mapping)' : '');
          if (stop.state === 'uncontested') tagLine += ' - provisional (' + stop.tag.user_name + ')';
          else if (stop.state === 'confirmed') tagLine += ' - confirmed (' + stop.tag.user_name + ')';
        } else if (stop.state === 'disputed') {
          tagLine = 'DISPUTED - ' + stop.tags.length + ' tags kept; waiting for supervisor';
        } else {
          tagLine = 'No tag yet';
        }
        btn.appendChild(el('div', 'stop-tag', tagLine));
        btn.addEventListener('click', function () { selectStop(stop.id); });
        list.appendChild(btn);
      });
    }
    renderTagPanel();
  }

  function selectStop(stopId) {
    if (!tabletStopById(stopId)) return;
    state.selectedStopId = stopId;
    resetSelectionAfterTag();
    renderTablet();
  }

  function renderTagPanel() {
    var panel = $('tagPanel');
    var stop = tabletStopById(state.selectedStopId);
    if (!stop || !state.user || !TAXONOMY) {
      show(panel, false);
      return;
    }
    show(panel, true);
    $('reasonHeading').textContent = '2. Tap reason for ' + stop.id + ' (' + stop.machine_id + ')';

    var grid = $('reasonGrid');
    clear(grid);
    TAXONOMY.reasons.forEach(function (reason) {
      if (reason.supervisor_only && state.user.role !== 'supervisor') return;
      var b = el('button', 'reason-btn' + (state.selectedReasonCode === reason.code ? ' selected' : ''));
      b.type = 'button';
      b.appendChild(document.createTextNode(reason.label));
      b.setAttribute('data-reason', reason.code);
      b.addEventListener('click', function () {
        state.selectedReasonCode = reason.code;
        state.pendingSub = null;
        state.detailComment = '';
        state.detailPart = '';
        renderTagPanel();
      });
      grid.appendChild(b);
    });

    var subPanel = $('subPanel');
    var reason = state.selectedReasonCode ? findReason(state.selectedReasonCode) : null;
    if (!reason) {
      show(subPanel, false);
      return;
    }
    show(subPanel, true);
    $('subHeading').textContent = 'Tap sub-reason under "' + reason.label + '" to save';

    var subGrid = $('subGrid');
    clear(subGrid);
    reason.subreasons.forEach(function (sub) {
      if (sub.supervisor_only && state.user.role !== 'supervisor') return;
      var needs = ruleFor(reason, sub);
      var b = el('button', 'reason-btn' + (state.pendingSub && state.pendingSub.subCode === sub.code ? ' selected' : ''));
      b.type = 'button';
      b.appendChild(document.createTextNode(sub.label));
      if (needs.comment || needs.part) {
        var hint = [];
        if (needs.comment) hint.push('comment needed');
        if (needs.part) hint.push('part no. needed');
        b.appendChild(el('small', '', hint.join(' + ')));
      }
      b.addEventListener('click', function () { onSubClick(reason, sub, needs); });
      subGrid.appendChild(b);
    });

    renderDetails(reason);
  }

  function renderDetails(reason) {
    var form = $('detailsForm');
    var ps = state.pendingSub;
    if (!ps) {
      show(form, false);
      return;
    }
    var sub = findSub(reason, ps.subCode);
    if (!sub) {
      show(form, false);
      return;
    }
    var needs = ruleFor(reason, sub);
    show(form, true);
    show($('detailCommentWrap'), needs.comment);
    show($('detailPartWrap'), needs.part);
    var ruleText = [];
    if (needs.comment) ruleText.push('A comment of at least ' + needs.minLen + ' characters is required.');
    if (needs.part) ruleText.push('A part number like PN-12345 is required.');
    $('detailRule').textContent = ruleText.join(' ');
    $('detailComment').value = state.detailComment || '';
    $('detailPart').value = state.detailPart || '';
    $('detailError').textContent = '';
    $('detailSubmit').disabled = !!state.busy;
  }

  function onSubClick(reason, sub, needs) {
    if (state.busy) return;
    if (needs.comment || needs.part) {
      // Second tap selected a sub-reason that needs extra detail: show the small inline form.
      state.pendingSub = { reasonCode: reason.code, subCode: sub.code };
      state.detailComment = '';
      state.detailPart = '';
      renderTagPanel();
      var focusField = needs.comment ? $('detailComment') : $('detailPart');
      if (focusField && focusField.focus) focusField.focus();
      return;
    }
    submitTag(reason.code, sub.code, '', null);
  }

  function submitFromDetails() {
    if (state.busy || !state.selectedReasonCode || !state.pendingSub) return;
    var reason = findReason(state.selectedReasonCode);
    var sub = reason ? findSub(reason, state.pendingSub.subCode) : null;
    if (!reason || !sub) return;
    var needs = ruleFor(reason, sub);
    var comment = ($('detailComment').value || '').trim();
    var part = ($('detailPart').value || '').trim();
    state.detailComment = $('detailComment').value;
    state.detailPart = $('detailPart').value;
    if (needs.comment && comment.length < needs.minLen) {
      $('detailError').textContent = 'Comment must be at least ' + needs.minLen + ' characters.';
      return;
    }
    if (part && !/^PN-\d{5}$/.test(part)) {
      $('detailError').textContent = 'Part number must look like PN-12345 (PN- followed by 5 digits).';
      return;
    }
    if (needs.part && !part) {
      $('detailError').textContent = 'Part number is required (format PN-12345).';
      return;
    }
    submitTag(reason.code, sub.code, comment, part || null);
  }

  function submitTag(reasonCode, subCode, comment, partNumber) {
    if (state.busy) return;
    var stop = tabletStopById(state.selectedStopId);
    if (!stop || !state.user) {
      showToast('Select a stop first.', 'error');
      return;
    }
    // Queued payload = tag payload only. No PIN, no token.
    var payload = {
      event_uuid: uuidv4(),
      stop_id: stop.id,
      tablet_id: state.tabletId,
      user_id: state.user.id,
      reason_code: reasonCode,
      subreason_code: subCode,
      comment: comment || '',
      part_number: partNumber || null,
      taxonomy_version: TAXONOMY.version,
      created_at: Date.now()
    };

    if (navigator.onLine === false) {
      enqueueTag(payload);
      return;
    }

    state.busy = true;
    var submitBtn = $('detailSubmit');
    if (submitBtn) submitBtn.disabled = true;
    api('POST', '/tags', payload).then(function (data) {
      state.busy = false;
      replaceStopInContext(data.stop);
      var ev = data.event || {};
      showToast('Tag saved: ' + ev.reason_label + ' / ' + ev.subreason_label +
        (ev.needs_mapping ? ' (needs mapping: taxonomy v' + ev.taxonomy_version + ')' : ''), 'ok');
      resetSelectionAfterTag();
      renderTablet();
      flushQueue();
    }).catch(function (err) {
      state.busy = false;
      if (submitBtn) submitBtn.disabled = false;
      if (err && err.status === 401) return; // sessionExpired() already moved to login
      if (err && err.status) {
        // The server rejected the tag (validation, supervisor-only, signed shift...). Do not queue it.
        var msg = err.message || 'Tag rejected';
        $('detailError').textContent = msg;
        showToast(msg, 'error');
        if (err.status === 409 && state.selectedStopId) loadTablet();
      } else {
        // Network failure: keep the tag safely in the IndexedDB queue.
        enqueueTag(payload);
      }
    });
  }

  // -------------------------------------------------------------------------
  // Supervisor screen
  // -------------------------------------------------------------------------

  function loadSupervisorData() {
    if (!state.token) return Promise.resolve();
    var q = '/reports/shift?date=' + encodeURIComponent(state.supDate) + '&shift=' + encodeURIComponent(state.supShift);
    return Promise.all([api('GET', '/stops'), api('GET', q)]).then(function (res) {
      state.supStops = (res[0] && res[0].stops) || [];
      state.supStopsLoaded = true;
      state.supReport = res[1];
      if (state.view === 'supervisor') renderSupervisor();
    }).catch(function (err) {
      if (err && err.status === 401) return;
      showToast('Could not load supervisor data: ' + err.message, 'error');
    });
  }

  function renderSupervisor() {
    renderDisputes();
    renderSupStops();
    populateSplitMergeSelects();
    renderSignoffPanel();
    populateAmendStops();
    populateAmendReasons();
    renderAmendmentsList();
    renderAuditResult();
  }

  function renderDisputes() {
    var panel = $('disputesPanel');
    clear(panel);
    var disputes = state.supStops.filter(function (s) { return s.state === 'disputed'; });
    if (disputes.length === 0) {
      panel.appendChild(el('p', 'muted', 'No open disputes.'));
      return;
    }
    disputes.forEach(function (stop) {
      var card = el('div', 'dispute-card');
      card.appendChild(el('div', 'dispute-head', stop.id + ' - ' + stop.machine_id + ' (' + (stop.cell_id || '') + ') - ' +
        String(stop.start_ist).slice(0, 16) + ' to ' + (stop.end_ist ? String(stop.end_ist).slice(11, 16) : 'open') + ' - ' + stopDurationText(stop)));
      card.appendChild(el('p', 'muted small', 'Two different reasons from different users/tablets. Both tags are kept; choose the correct one.'));
      card.appendChild(el('label', '', 'Resolution note (optional)'));
      var noteInput = el('input');
      noteInput.type = 'text';
      noteInput.placeholder = 'Why this tag is the right one';
      noteInput.maxLength = 500;
      noteInput.setAttribute('aria-label', 'Resolution note for ' + stop.id);
      card.appendChild(noteInput);

      stop.tags.forEach(function (tag) {
        var opt = el('div', 'tag-option');
        opt.appendChild(el('div', 'tag-line', tagText(tag)));
        opt.appendChild(el('div', 'tag-meta', 'By ' + tag.user_name + ' on ' + (tag.tablet_id || 'web') + ' at ' + tag.created_at_ist + ' - taxonomy v' + tag.taxonomy_version));
        if (tag.comment) opt.appendChild(el('div', 'tag-comment', 'Comment: ' + tag.comment));
        if (tag.part_number) opt.appendChild(el('div', 'tag-comment', 'Part: ' + tag.part_number));
        if (tag.needs_mapping) opt.appendChild(el('span', 'badge badge-mapping', 'needs mapping'));
        var b = el('button', 'btn btn-primary small-btn', 'Resolve with this tag');
        b.type = 'button';
        b.style.marginTop = '8px';
        b.addEventListener('click', function () { resolveDispute(stop.id, tag.event_id, noteInput.value, b); });
        opt.appendChild(b);
        card.appendChild(opt);
      });
      panel.appendChild(card);
    });
  }

  function resolveDispute(stopId, eventId, note, btn) {
    if (btn) btn.disabled = true;
    api('POST', '/stops/' + encodeURIComponent(stopId) + '/resolve', { event_id: eventId, note: note }).then(function (data) {
      showToast(stopId + ' resolved: ' + tagText(data.stop.tag) + ' confirmed.', 'ok');
      loadSupervisorData();
    }).catch(function (err) {
      if (btn) btn.disabled = false;
      if (!err || err.status !== 401) showToast(err && err.message ? err.message : 'Resolve failed', 'error');
    });
  }

  function renderSupStops() {
    var panel = $('supStopsPanel');
    clear(panel);
    if (!state.supStops.length) {
      panel.appendChild(el('p', 'muted', state.supStopsLoaded ? 'No active stops.' : 'Loading stops...'));
      return;
    }
    state.supStops.forEach(function (stop) {
      var row = el('div', 'stop-row');
      var main = el('div', 'stop-row-main');
      var title = el('div', 'stop-row-title');
      title.appendChild(document.createTextNode(stop.id + ' - ' + stop.machine_id + ' (' + (stop.cell_id || '') + ') - ' + stopDurationText(stop) + ' '));
      title.appendChild(stateBadge(stop.state));
      if (stop.tag && stop.tag.needs_mapping) {
        title.appendChild(document.createTextNode(' '));
        title.appendChild(el('span', 'badge badge-mapping', 'needs mapping'));
      }
      main.appendChild(title);
      main.appendChild(el('div', 'tag-meta', stop.start_ist + ' to ' + (stop.end_ist || 'open') + ' - ' + stop.tags.length + ' tag event(s)'));
      if (stop.tag) {
        main.appendChild(el('div', '', 'Counted: ' + tagText(stop.tag) + ' - ' + stop.tag.user_name +
          (stop.state === 'uncontested' ? ' (provisional)' : ' (confirmed)')));
      } else if (stop.state === 'disputed') {
        main.appendChild(el('div', '', 'Tags: ' + stop.tags.map(function (t) { return t.user_name + ': ' + tagText(t); }).join(' | ')));
      }
      row.appendChild(main);
      if (stop.state === 'uncontested') {
        var b = el('button', 'btn small-btn', 'Confirm tag');
        b.type = 'button';
        b.addEventListener('click', function () {
          b.disabled = true;
          api('POST', '/stops/' + encodeURIComponent(stop.id) + '/confirm', {}).then(function () {
            showToast(stop.id + ' confirmed.', 'ok');
            loadSupervisorData();
          }).catch(function (err) {
            b.disabled = false;
            if (!err || err.status !== 401) showToast(err && err.message ? err.message : 'Confirm failed', 'error');
          });
        });
        row.appendChild(b);
      }
      panel.appendChild(row);
    });
  }

  function populateSplitMergeSelects() {
    var closed = state.supStops.filter(function (s) { return s.status === 'active' && !s.open; });
    var splitSel = $('splitStop');
    var prevSplit = splitSel.value;
    var mergeSel = $('mergeStops');
    var prevMerge = [];
    for (var i = 0; i < mergeSel.options.length; i++) {
      if (mergeSel.options[i].selected) prevMerge.push(mergeSel.options[i].value);
    }
    clear(splitSel);
    clear(mergeSel);
    closed.forEach(function (s) {
      var base = s.id + ' - ' + s.machine_id + ' - ' + s.minutes + ' min - ' + s.state;
      var o1 = el('option', '', base + (s.cell_id ? ' - ' + s.cell_id : ''));
      o1.value = s.id;
      splitSel.appendChild(o1);
      var o2 = el('option', '', base + ' (' + String(s.start_ist).slice(0, 16) + ')' + (s.cell_id ? ' [' + s.cell_id + ']' : ''));
      o2.value = s.id;
      mergeSel.appendChild(o2);
    });
    if (prevSplit) {
      splitSel.value = prevSplit;
      if (splitSel.value !== prevSplit && splitSel.options.length) splitSel.selectedIndex = 0;
    }
    for (var j = 0; j < mergeSel.options.length; j++) {
      if (prevMerge.indexOf(mergeSel.options[j].value) !== -1) mergeSel.options[j].selected = true;
    }
  }

  function renderSignoffPanel() {
    var info = $('signoffInfo');
    var report = state.supReport;
    clear(info);
    var btn = $('signoffBtn');
    if (!report) {
      info.className = 'signoff-info not-signed';
      info.textContent = 'Loading shift...';
      return;
    }
    if (!report.signed) {
      info.className = 'signoff-info not-signed';
      info.appendChild(el('div', '', 'Shift ' + report.shift_code + ' ' + report.shift_date + ' is NOT signed off yet (live data).'));
      info.appendChild(el('div', 'summary-line', 'Current: ' + summaryLine(report.current.summary)));
      btn.disabled = false;
      btn.textContent = 'Sign off shift';
    } else {
      var so = report.signoff;
      info.className = 'signoff-info';
      info.appendChild(el('div', '', 'Signed off by ' + so.signed_by_name + ' at ' + so.signed_at_ist + ' (sign-off #' + so.id + ').'));
      info.appendChild(el('div', 'summary-line', 'As signed: ' + summaryLine(report.as_signed.summary)));
      info.appendChild(el('div', 'summary-line', 'Current: ' + summaryLine(report.current.summary) +
        (report.amendments.length ? ' (after ' + report.amendments.length + ' amendment(s))' : '')));
      info.appendChild(el('div', 'hash-line', 'snapshot_hash: ' + so.snapshot_hash));
      info.appendChild(el('div', 'hash-line', 'prev_hash: ' + so.prev_hash));
      info.appendChild(el('div', 'hash-line', 'chain_hash: ' + so.chain_hash));
      btn.disabled = true;
      btn.textContent = 'Signed off';
    }
  }

  function populateAmendStops() {
    var sel = $('amendStop');
    var prev = sel.value;
    clear(sel);
    var report = state.supReport;
    if (!report) return;
    report.current.entries.forEach(function (e) {
      var o = el('option', '', e.stop_id + ' - ' + e.minutes + ' min - ' + e.state + (e.tag ? ' - ' + tagText(e.tag) : ''));
      o.value = e.stop_id;
      sel.appendChild(o);
    });
    if (prev) {
      sel.value = prev;
      if (sel.value !== prev && sel.options.length) sel.selectedIndex = 0;
    }
  }

  function populateAmendReasons() {
    var rsel = $('amendReason');
    var prevR = rsel.value;
    clear(rsel);
    if (!TAXONOMY) return;
    TAXONOMY.reasons.forEach(function (r) {
      var o = el('option', '', r.label + (r.supervisor_only ? ' (supervisor)' : ''));
      o.value = r.code;
      rsel.appendChild(o);
    });
    if (prevR) {
      rsel.value = prevR;
      if (rsel.value !== prevR && rsel.options.length) rsel.selectedIndex = 0;
    }
    populateAmendSubs();
  }

  function populateAmendSubs() {
    var ssel = $('amendSub');
    var prevS = ssel.value;
    clear(ssel);
    var r = findReason($('amendReason').value);
    if (!r) return;
    r.subreasons.forEach(function (s) {
      var o = el('option', '', s.label);
      o.value = s.code;
      ssel.appendChild(o);
    });
    if (prevS) {
      ssel.value = prevS;
      if (ssel.value !== prevS && ssel.options.length) ssel.selectedIndex = 0;
    }
  }

  function renderAmendmentsList() {
    var box = $('amendmentsList');
    clear(box);
    var report = state.supReport;
    if (!report || !report.signed) return;
    if (!report.amendments.length) {
      box.appendChild(el('p', 'muted small', 'No amendments filed for this signed shift.'));
      return;
    }
    report.amendments.forEach(function (a) {
      var item = el('div', 'amendment-item');
      var orig = a.original_value || {};
      var origTag = orig.tag;
      var line1 = '#' + a.id + ' ' + a.stop_id + ': ' +
        (origTag ? ('[' + orig.state + '] ' + tagText(origTag)) : ('[' + (orig.state || 'untagged') + '] no counted tag')) +
        ' -> ' + newValueLabel(a.new_value);
      item.appendChild(el('div', '', line1));
      item.appendChild(el('div', 'tag-meta', 'By ' + a.amended_by_name + ' at ' + a.amended_at_ist + ' - why: ' + a.why));
      box.appendChild(item);
    });
  }

  function renderAuditResult() {
    var box = $('auditResult');
    clear(box);
    var r = state.auditResult;
    if (!r) return;
    if (r.ok) {
      box.appendChild(el('div', 'audit-ok', 'Chain OK - ' + r.checked + ' sign-off(s) verified; every snapshot hash and chain link matches.'));
    } else {
      box.appendChild(el('div', 'audit-bad', 'TAMPER DETECTED - ' + r.problems.length + ' problem(s) in ' + r.checked + ' sign-off(s):'));
      r.problems.forEach(function (p) {
        box.appendChild(el('div', 'error-text', 'sign-off #' + p.signoff_id + ' (' + p.shift_code + ' ' + p.shift_date + '): ' + p.problem +
          (p.stored ? ' (stored ' + String(p.stored).slice(0, 16) + '... expected ' + String(p.expected).slice(0, 16) + '...)' : '')));
      });
    }
  }

  function handleSignoff() {
    var date = $('supDate').value || state.supDate;
    var shift = $('supShift').value || state.supShift;
    if (!window.confirm('Sign off shift ' + shift + ' ' + date + '? The snapshot is frozen; later corrections must be amendments.')) return;
    var btn = $('signoffBtn');
    btn.disabled = true;
    api('POST', '/shifts/signoff', { shift_date: date, shift_code: shift }).then(function (data) {
      state.auditResult = null;
      showToast('Shift ' + shift + ' ' + date + ' signed off. Snapshot hash ' + data.signoff.snapshot_hash.slice(0, 16) + '...', 'ok');
      loadSupervisorData();
    }).catch(function (err) {
      btn.disabled = false;
      if (!err || err.status !== 401) showToast(err && err.message ? err.message : 'Sign-off failed', 'error');
    });
  }

  function handleSplit() {
    var stopId = $('splitStop').value;
    if (!stopId) { showToast('Select a stop to split.', 'error'); return; }
    var raw = ($('splitParts').value || '').trim();
    if (!raw) { showToast('Enter part durations in minutes, e.g. 30,30', 'error'); return; }
    var tokens = raw.split(',');
    var parts = [];
    for (var i = 0; i < tokens.length; i++) {
      var token = tokens[i].trim();
      if (!/^\d+$/.test(token) || parseInt(token, 10) <= 0) {
        showToast('Each part must be a positive whole number of minutes.', 'error');
        return;
      }
      parts.push({ minutes: parseInt(token, 10) });
    }
    if (parts.length < 2) { showToast('Enter at least two parts separated by commas.', 'error'); return; }
    var btn = $('splitBtn');
    btn.disabled = true;
    api('POST', '/stops/' + encodeURIComponent(stopId) + '/split', { parts: parts }).then(function (data) {
      btn.disabled = false;
      showToast('Split ' + stopId + ' into ' + data.parts.map(function (p) { return p.id; }).join(', ') + '.', 'ok');
      $('splitParts').value = '';
      loadSupervisorData();
    }).catch(function (err) {
      btn.disabled = false;
      if (!err || err.status !== 401) showToast(err && err.message ? err.message : 'Split failed', 'error');
    });
  }

  function handleMergeClick() {
    var sel = $('mergeStops');
    var ids = [];
    for (var i = 0; i < sel.options.length; i++) {
      if (sel.options[i].selected) ids.push(sel.options[i].value);
    }
    if (ids.length < 2) { showToast('Select at least two stops to merge (hold Ctrl/Cmd to select multiple).', 'error'); return; }
    var btn = $('mergeBtn');
    btn.disabled = true;
    api('POST', '/stops/merge', { stop_ids: ids }).then(function (data) {
      btn.disabled = false;
      showToast('Merged into ' + data.merged.id + ' (' + data.merged.minutes + ' min).', 'ok');
      loadSupervisorData();
    }).catch(function (err) {
      btn.disabled = false;
      if (!err || err.status !== 401) showToast(err && err.message ? err.message : 'Merge failed', 'error');
    });
  }

  function handleAmendment() {
    var report = state.supReport;
    var msg = $('amendMsg');
    msg.textContent = '';
    if (!report) return;
    if (!report.signed) { msg.textContent = 'Sign off this shift first; amendments apply to signed shifts only.'; return; }
    var stopId = $('amendStop').value;
    var reasonCode = $('amendReason').value;
    var subCode = $('amendSub').value;
    var comment = ($('amendComment').value || '').trim();
    var part = ($('amendPart').value || '').trim();
    var why = ($('amendWhy').value || '').trim();
    if (!stopId || !reasonCode || !subCode) { msg.textContent = 'Select a stop, reason and sub-reason.'; return; }
    if (!why) { msg.textContent = 'Why is required: explain the correction.'; return; }
    if (part && !/^PN-\d{5}$/.test(part)) { msg.textContent = 'Part number must look like PN-12345.'; return; }
    var btn = $('amendBtn');
    btn.disabled = true;
    api('POST', '/amendments', {
      shift_date: report.shift_date,
      shift_code: report.shift_code,
      stop_id: stopId,
      new_value: {
        reason_code: reasonCode,
        subreason_code: subCode,
        comment: comment,
        part_number: part || null,
        taxonomy_version: TAXONOMY.version
      },
      why: why
    }).then(function (data) {
      btn.disabled = false;
      $('amendComment').value = '';
      $('amendPart').value = '';
      $('amendWhy').value = '';
      showToast('Amendment #' + data.amendment.id + ' filed for ' + data.amendment.stop_id + '.', 'ok');
      loadSupervisorData();
    }).catch(function (err) {
      btn.disabled = false;
      if (err && err.status === 401) return;
      var text = err && err.message ? err.message : 'Amendment failed';
      msg.textContent = text;
      showToast(text, 'error');
    });
  }

  function handleAudit() {
    var btn = $('auditBtn');
    btn.disabled = true;
    api('GET', '/audit/verify').then(function (data) {
      btn.disabled = false;
      state.auditResult = data;
      renderAuditResult();
      showToast(data.ok ? 'Audit chain OK (' + data.checked + ' sign-off(s) checked).' : 'AUDIT FAILED: tampering detected.', data.ok ? 'ok' : 'error');
    }).catch(function (err) {
      btn.disabled = false;
      if (!err || err.status !== 401) showToast(err && err.message ? err.message : 'Audit failed', 'error');
    });
  }

  // -------------------------------------------------------------------------
  // Manager dashboard + SSE
  // -------------------------------------------------------------------------

  function loadDashboard() {
    if (!state.token) return Promise.resolve();
    var date = state.dashDate;
    var shift = state.dashShift;
    return Promise.all([
      api('GET', '/reports/shift?date=' + encodeURIComponent(date) + '&shift=' + encodeURIComponent(shift)),
      api('GET', '/reports/daily?date=' + encodeURIComponent(date))
    ]).then(function (res) {
      state.dashReport = res[0];
      state.dashDaily = res[1];
      if (state.view === 'dashboard') renderDashboard();
    }).catch(function (err) {
      if (err && err.status === 401) return;
      showToast('Dashboard refresh failed: ' + (err && err.message ? err.message : 'network error'), 'error');
    });
  }

  function metricCard(value, label, cls) {
    var c = el('div', 'metric' + (cls ? ' ' + cls : ''));
    c.appendChild(el('div', 'metric-value', value));
    c.appendChild(el('div', 'metric-label', label));
    return c;
  }

  function renderDashboard() {
    var report = state.dashReport;
    if (!report) return;
    $('dashDate').value = state.dashDate;
    $('dashShift').value = state.dashShift;
    $('dashUpdated').textContent = 'Updated ' + new Date().toLocaleTimeString();
    updateSseBadge();

    var cur = report.current;
    var s = cur.summary;
    var cards = $('dashCards');
    clear(cards);
    cards.appendChild(metricCard(s.tagged_pct + '%', '% tagged (confirmed + uncontested)', s.tagged_pct >= 80 ? 'good' : (s.tagged_pct >= 50 ? 'warn' : 'bad')));
    cards.appendChild(metricCard(s.confirmed_only_pct + '%', '% confirmed only', ''));
    cards.appendChild(metricCard(String(s.total_minutes), 'Total downtime (min)', 'muted-metric'));
    cards.appendChild(metricCard(String(s.untagged_minutes), 'Untagged (min)', s.untagged_minutes > 0 ? 'warn' : 'muted-metric'));
    cards.appendChild(metricCard(String(s.disputed_minutes), 'Disputed (min)', s.disputed_minutes > 0 ? 'bad' : 'muted-metric'));
    cards.appendChild(metricCard(String(s.confirmed_minutes), 'Confirmed (min)', ''));
    cards.appendChild(metricCard(String(s.uncontested_minutes), 'Uncontested (min)', ''));

    var info = $('dashSignedInfo');
    clear(info);
    var banner = el('div', 'signed-banner ' + (report.signed ? 'signed' : 'live'));
    if (report.signed) {
      banner.textContent = 'Signed off (' + report.signoff.shift_code + ' ' + report.signoff.shift_date + ') by ' +
        report.signoff.signed_by_name + ' at ' + report.signoff.signed_at_ist +
        '. Showing current view = as-signed snapshot + ' + report.amendments.length + ' amendment(s).';
      info.appendChild(banner);
      info.appendChild(el('div', 'summary-line', 'As signed: ' + summaryLine(report.as_signed.summary)));
      info.appendChild(el('div', 'summary-line', 'Current:   ' + summaryLine(cur.summary)));
      report.amendments.forEach(function (a) {
        info.appendChild(el('div', 'tag-meta', 'Amendment #' + a.id + ' - ' + a.stop_id + ': ' + newValueLabel(a.new_value) +
          ' - by ' + a.amended_by_name + ' at ' + a.amended_at_ist + ' - why: ' + a.why));
      });
    } else {
      banner.textContent = 'Live data for shift ' + report.shift_code + ' ' + report.shift_date + ' (not signed off yet).';
      info.appendChild(banner);
    }

    var driversBox = $('dashDrivers');
    clear(driversBox);
    if (!cur.top_drivers || cur.top_drivers.length === 0) {
      driversBox.appendChild(el('p', 'muted', 'No counted tags yet. Untagged and disputed time do not appear as drivers.'));
    } else {
      cur.top_drivers.forEach(function (d, idx) {
        var row = el('div', 'driver-row');
        var left = el('div');
        left.style.flex = '1 1 45%';
        left.appendChild(el('div', '', (idx + 1) + '. ' + d.reason_label));
        var bar = el('div', 'driver-bar');
        bar.style.width = Math.max(2, Math.min(100, Math.round(d.pct_of_total))) + '%';
        left.appendChild(bar);
        row.appendChild(left);
        row.appendChild(el('div', '', d.minutes + ' min - ' + d.pct_of_total + '% of total, ' + d.pct_of_tagged + '% of tagged'));
        driversBox.appendChild(row);
      });
    }

    renderDashEntries(cur.entries);
    renderDashDaily(state.dashDaily);
  }

  function renderDashEntries(entries) {
    var box = $('dashEntries');
    clear(box);
    if (!entries || !entries.length) {
      box.appendChild(el('p', 'muted', 'No active stops in this shift.'));
      return;
    }
    var table = el('table');
    var thead = el('thead');
    var headRow = el('tr');
    ['Stop', 'Machine', 'Cell', 'Time (IST)', 'Min', 'State', 'Counted tag / kept tags'].forEach(function (h) {
      headRow.appendChild(el('th', '', h));
    });
    thead.appendChild(headRow);
    table.appendChild(thead);
    var tbody = el('tbody');
    entries.forEach(function (e) {
      var row = el('tr');
      row.appendChild(el('td', '', e.stop_id));
      row.appendChild(el('td', '', e.machine_id));
      row.appendChild(el('td', '', e.cell_id || ''));
      row.appendChild(el('td', '', String(e.start_ist).slice(11, 16) + '-' + String(e.end_ist).slice(11, 16) + (e.open_stop ? ' (open)' : '')));
      row.appendChild(el('td', '', String(e.minutes)));
      var tdState = el('td');
      tdState.appendChild(stateBadge(e.state));
      row.appendChild(tdState);
      var tdTag = el('td');
      if (e.tag) {
        tdTag.appendChild(document.createTextNode(tagText(e.tag) + ' (' + e.tag.user_name +
          (e.state === 'confirmed' ? ', confirmed' : ', provisional') + ')'));
        if (e.tag.needs_mapping) {
          tdTag.appendChild(document.createTextNode(' '));
          tdTag.appendChild(el('span', 'badge badge-mapping', 'needs mapping'));
        }
        if (e.amended) tdTag.appendChild(el('div', 'tag-meta', 'amended'));
      } else if (e.state === 'disputed') {
        e.tags.forEach(function (t, i) {
          if (i > 0) tdTag.appendChild(el('br'));
          tdTag.appendChild(document.createTextNode(t.user_name + ' (' + (t.tablet_id || 'web') + '): ' + tagText(t) +
            (t.comment ? ' - "' + t.comment + '"' : '') + (t.part_number ? ' - ' + t.part_number : '')));
        });
      } else {
        tdTag.appendChild(document.createTextNode(e.open_stop ? 'Untagged (open stop counted to now / shift end)' : 'Untagged'));
      }
      row.appendChild(tdTag);
      tbody.appendChild(row);
    });
    table.appendChild(tbody);
    box.appendChild(table);
  }

  function renderDashDaily(daily) {
    var box = $('dashDaily');
    clear(box);
    if (!daily) return;
    $('dashDailyDate').textContent = daily.date;
    var table = el('table');
    var thead = el('thead');
    var headRow = el('tr');
    ['Shift', 'Status', 'Total min', 'Tagged %', 'Confirmed-only %', 'Confirmed', 'Uncontested', 'Disputed', 'Untagged', 'Top driver'].forEach(function (h) {
      headRow.appendChild(el('th', '', h));
    });
    thead.appendChild(headRow);
    table.appendChild(thead);
    var tbody = el('tbody');
    ['A', 'B', 'C'].forEach(function (code) {
      var sr = daily.shifts[code];
      var s = sr.current.summary;
      var row = el('tr');
      row.appendChild(el('td', '', code));
      var tdSt = el('td');
      tdSt.appendChild(el('span', 'badge ' + (sr.signed ? 'badge-signed' : 'badge-unsigned'), sr.signed ? 'signed' : 'live'));
      if (sr.signed) {
        tdSt.appendChild(document.createTextNode(' '));
        tdSt.appendChild(el('span', 'tag-meta', 'current' + (sr.amendments.length ? ' (' + sr.amendments.length + ' amdt)' : '')));
      }
      row.appendChild(tdSt);
      row.appendChild(el('td', '', String(s.total_minutes)));
      row.appendChild(el('td', '', s.tagged_pct + '%'));
      row.appendChild(el('td', '', s.confirmed_only_pct + '%'));
      row.appendChild(el('td', '', String(s.confirmed_minutes)));
      row.appendChild(el('td', '', String(s.uncontested_minutes)));
      row.appendChild(el('td', '', String(s.disputed_minutes)));
      row.appendChild(el('td', '', String(s.untagged_minutes)));
      row.appendChild(el('td', '', sr.current.top_drivers.length
        ? (sr.current.top_drivers[0].reason_label + ' (' + sr.current.top_drivers[0].minutes + ' min)')
        : '-'));
      tbody.appendChild(row);
    });
    var t = daily.totals;
    var totalRow = el('tr', 'total-row');
    totalRow.appendChild(el('td', '', 'Day'));
    totalRow.appendChild(el('td', '', 'A+B+C'));
    totalRow.appendChild(el('td', '', String(t.total_minutes)));
    totalRow.appendChild(el('td', '', t.tagged_pct + '%'));
    totalRow.appendChild(el('td', '', t.confirmed_only_pct + '%'));
    totalRow.appendChild(el('td', '', String(t.confirmed_minutes)));
    totalRow.appendChild(el('td', '', String(t.uncontested_minutes)));
    totalRow.appendChild(el('td', '', String(t.disputed_minutes)));
    totalRow.appendChild(el('td', '', String(t.untagged_minutes)));
    totalRow.appendChild(el('td', '', '-'));
    tbody.appendChild(totalRow);
    table.appendChild(tbody);
    box.appendChild(table);
  }

  function updateSseBadge() {
    var b = $('sseBadge');
    if (!b) return;
    var labels = { live: 'live (SSE)', connecting: 'connecting', reconnecting: 'reconnecting', offline: 'offline (polling)', disconnected: 'disconnected' };
    b.textContent = labels[state.sseStatus] || state.sseStatus;
    b.className = 'badge badge-sse' + (state.sseStatus === 'live' ? ' live' : '') +
      ((state.sseStatus === 'reconnecting' || state.sseStatus === 'connecting') ? ' reconnecting' : '');
  }

  function connectSSE() {
    closeSSE();
    if (!state.token || typeof EventSource === 'undefined' || navigator.onLine === false) {
      state.sseStatus = 'offline';
      updateSseBadge();
      return;
    }
    state.sseStatus = 'connecting';
    updateSseBadge();
    var es;
    try {
      es = new EventSource('/events?token=' + encodeURIComponent(state.token));
    } catch (e) {
      state.sseStatus = 'offline';
      updateSseBadge();
      return;
    }
    state.eventSource = es;
    es.onopen = function () {
      if (state.eventSource !== es) return;
      state.sseStatus = 'live';
      updateSseBadge();
    };
    es.onerror = function () {
      if (state.eventSource !== es) return;
      state.sseStatus = navigator.onLine === false ? 'offline' : 'reconnecting';
      updateSseBadge();
    };
    SSE_EVENTS.forEach(function (name) {
      es.addEventListener(name, function () {
        if (state.eventSource !== es) return;
        state.sseStatus = 'live';
        updateSseBadge();
        // The event payload is only a hint; the dashboard fetches fresh reports (debounced).
        if (state.refreshTimer) clearTimeout(state.refreshTimer);
        state.refreshTimer = setTimeout(function () {
          if (state.view === 'dashboard' && navigator.onLine !== false) loadDashboard();
        }, 250);
      });
    });
    es.addEventListener('expired', function () {
      if (state.eventSource === es) sessionExpired();
    });
    es.addEventListener('hello', function () {
      if (state.eventSource !== es) return;
      state.sseStatus = 'live';
      updateSseBadge();
    });
  }

  function closeSSE() {
    if (state.eventSource) {
      try { state.eventSource.close(); } catch (e) { /* ignore */ }
      state.eventSource = null;
    }
    if (state.refreshTimer) {
      clearTimeout(state.refreshTimer);
      state.refreshTimer = null;
    }
    state.sseStatus = 'disconnected';
    updateSseBadge();
  }

  function startDashPoll() {
    stopDashPoll();
    state.dashPollTimer = setInterval(function () {
      if (state.view === 'dashboard' && state.token && navigator.onLine !== false && !document.hidden) loadDashboard();
    }, 15000);
  }

  function stopDashPoll() {
    if (state.dashPollTimer) {
      clearInterval(state.dashPollTimer);
      state.dashPollTimer = null;
    }
  }

  // -------------------------------------------------------------------------
  // Connectivity events
  // -------------------------------------------------------------------------

  function onOnline() {
    updateNetBadge();
    if (!state.token) return;
    showToast('Back online - syncing queued tags.', 'ok');
    flushQueue();
    if (state.view === 'tablet') loadTablet();
    else if (state.view === 'supervisor') loadSupervisorData();
    else if (state.view === 'dashboard') { connectSSE(); loadDashboard(); }
  }

  function onOffline() {
    updateNetBadge();
    if (state.token) showToast('Offline - tags are queued on this tablet.', 'ok');
    if (state.view === 'dashboard') {
      state.sseStatus = 'offline';
      updateSseBadge();
    }
  }

  // -------------------------------------------------------------------------
  // Initialisation
  // -------------------------------------------------------------------------

  function init() {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(function () { /* shell caching unavailable; app still works */ });
    }

    var tabletParam = getParam('tablet');
    if (tabletParam && /^TAB-C[1-6]$/.test(tabletParam)) {
      state.tabletId = tabletParam;
      $('loginTablet').value = tabletParam;
    }
    var dateParam = getParam('date');
    if (dateParam && /^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
      state.supDate = dateParam;
      state.dashDate = dateParam;
    }
    var shiftParam = getParam('shift');
    if (shiftParam && /^[ABC]$/.test(shiftParam)) {
      state.supShift = shiftParam;
      state.dashShift = shiftParam;
    }
    $('supDate').value = state.supDate;
    $('supShift').value = state.supShift;
    $('dashDate').value = state.dashDate;
    $('dashShift').value = state.dashShift;

    $('loginForm').addEventListener('submit', handleLogin);
    $('logoutBtn').addEventListener('click', logout);
    $('navSupervisor').addEventListener('click', function () { showView('supervisor'); });
    $('navDashboard').addEventListener('click', function () { showView('dashboard'); });

    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && state.token && navigator.onLine !== false) {
        flushQueue();
        if (state.view === 'dashboard') loadDashboard();
      }
    });

    // Tablet detail inputs (static elements; kept in state so re-renders do not lose typing).
    $('detailComment').addEventListener('input', function () { state.detailComment = this.value; });
    $('detailPart').addEventListener('input', function () { state.detailPart = this.value; });
    $('detailSubmit').addEventListener('click', submitFromDetails);

    // Supervisor controls.
    $('supDate').addEventListener('change', function () { state.supDate = this.value; loadSupervisorData(); });
    $('supShift').addEventListener('change', function () { state.supShift = this.value; loadSupervisorData(); });
    $('supLoadBtn').addEventListener('click', function () {
      state.supDate = $('supDate').value || DEMO_DATE;
      state.supShift = $('supShift').value || 'A';
      loadSupervisorData();
    });
    $('signoffBtn').addEventListener('click', handleSignoff);
    $('splitBtn').addEventListener('click', handleSplit);
    $('mergeBtn').addEventListener('click', handleMergeClick);
    $('amendReason').addEventListener('change', populateAmendSubs);
    $('amendBtn').addEventListener('click', handleAmendment);
    $('auditBtn').addEventListener('click', handleAudit);

    // Dashboard controls.
    $('dashDate').addEventListener('change', function () { state.dashDate = this.value; loadDashboard(); });
    $('dashShift').addEventListener('change', function () { state.dashShift = this.value; loadDashboard(); });
    $('dashRefreshBtn').addEventListener('click', function () {
      state.dashDate = $('dashDate').value || DEMO_DATE;
      state.dashShift = $('dashShift').value || 'A';
      loadDashboard();
    });

    updateNetBadge();
    updateQueueBadges();
    refreshQueue(false);
    // Safety net: while logged in, retry pending sync and refresh the queue badge.
    state.queueTimer = setInterval(function () {
      if (state.token && navigator.onLine !== false) {
        refreshQueue(false);
        if (state.user && state.user.role === 'operator') flushQueue();
      }
    }, 15000);
    showView('login');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
