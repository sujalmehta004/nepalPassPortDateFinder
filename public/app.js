document.addEventListener('DOMContentLoaded', () => {

  // ── Elements ──────────────────────────────────────────────────────────────
  const searchPlacesInput  = document.getElementById('search-places-input');
  const searchSuggestions  = document.getElementById('search-suggestions');
  const monitoredTags      = document.getElementById('monitored-tags');

  const resultsTbody    = document.getElementById('results-tbody');
  const resultsCount    = document.getElementById('results-count');

  const cookieBanner    = document.getElementById('cookie-banner');
  const cookieInput     = document.getElementById('cookie-input');
  const btnApplyCookie  = document.getElementById('btn-apply-cookie');

  const captchaImg         = document.getElementById('captcha-img');
  const btnRefreshCaptcha  = document.getElementById('btn-refresh-captcha');
  const captchaAnswer      = document.getElementById('captcha-answer');
  const btnSubmitCaptcha   = document.getElementById('btn-submit-captcha');

  const timerInput      = document.getElementById('timer-interval');

  const badgeDot        = document.getElementById('badge-dot');
  const badgeLabel      = document.getElementById('badge-label');

  const emailTagsEl     = document.getElementById('email-tags');
  const emailInput      = document.getElementById('email-input');
  const btnAddEmail     = document.getElementById('btn-add-email');

  const modalConfirm    = document.getElementById('modal-confirm');
  const btnCloseModal   = document.getElementById('btn-close-modal');
  const btnModalClose   = document.getElementById('btn-modal-close');
  const summaryOffice   = document.getElementById('summary-office');
  const summaryDate     = document.getElementById('summary-date');
  const summaryTime     = document.getElementById('summary-time');

  const modalLivePrompt    = document.getElementById('modal-live-prompt');
  const btnLiveContinue    = document.getElementById('btn-live-continue');
  const btnLiveCancel      = document.getElementById('btn-live-cancel');

  const toastEl         = document.getElementById('toast');

  const tabBtns         = document.querySelectorAll('.tab-btn');
  const tabContents     = document.querySelectorAll('.tab-content');

  // ── State ─────────────────────────────────────────────────────────────────
  let sessionReady         = false;
  let searchIndex          = [];
  let activeMonitoredItems = [];
  let resolvedOffices      = [];

  // Client-side mirror of server job state (populated via SSE + /api/job/all)
  let officeStates = {};

  // Office ID waiting for user's "Continue / Cancel" decision
  let promptTriggerOfficeId = null;

  const DEFAULT_EMAILS  = ['internationaldigital.mail@gmail.com', 'sujalmehta.mail@gmail.com'];
  let emailRecipients   = [...DEFAULT_EMAILS];

  // ── Server-Sent Events ────────────────────────────────────────────────────
  let eventSource = null;

  function connectSSE() {
    if (eventSource) eventSource.close();

    eventSource = new EventSource('/api/events');

    // job-update: status changed (searching, no-slots, error, idle)
    eventSource.addEventListener('job-update', e => {
      const data = JSON.parse(e.data);
      officeStates[data.officeId] = {
        status      : data.status,
        slots       : data.slots,
        secondsLeft : data.secondsLeft,
        isRunning   : data.isRunning,
        lastError   : data.lastError,
      };
      renderTable();
    });

    // tick: countdown update (fast, no full re-render)
    eventSource.addEventListener('tick', e => {
      const { officeId, secondsLeft } = JSON.parse(e.data);
      if (officeStates[officeId]) officeStates[officeId].secondsLeft = secondsLeft;
      const row = resultsTbody.querySelector(`tr[data-office-id="${officeId}"]`);
      if (row) {
        const badge = row.querySelector('.status-badge-pill');
        if (badge) badge.textContent = `Scanning (${secondsLeft}s)`;
      }
    });

    // slots-found-prompt: dates found, server paused loop — ask user
    eventSource.addEventListener('slots-found-prompt', e => {
      const data = JSON.parse(e.data);
      officeStates[data.officeId] = {
        status      : data.status,
        slots       : data.slots,
        secondsLeft : 0,
        isRunning   : false,
        lastError   : null,
      };
      renderTable();
      playNotificationSound();

      promptTriggerOfficeId = data.officeId;
      modalLivePrompt.classList.remove('hidden');
      showToast(`📅 Slots found at ${data.officeName}!`, 'success');
    });

    // slots-found-bypass: dates found, loop still running (user said Continue)
    eventSource.addEventListener('slots-found-bypass', e => {
      const data = JSON.parse(e.data);
      officeStates[data.officeId] = {
        status      : data.status,
        slots       : data.slots,
        secondsLeft : data.secondsLeft,
        isRunning   : data.isRunning,
        lastError   : null,
      };
      renderTable();
      playNotificationSound();
      showToast(`📅 New dates still available at ${data.officeName} — still scanning…`, 'success');
    });

    // job-removed: office deleted from server
    eventSource.addEventListener('job-removed', e => {
      const { officeId } = JSON.parse(e.data);
      delete officeStates[officeId];
      renderTable();
    });

    eventSource.onerror = () => {
      // auto-reconnects, no action needed
    };
  }

  // Load current server job states on startup / reconnect
  async function loadJobsFromServer() {
    try {
      const r = await fetch('/api/job/all');
      const allJobs = await r.json();
      Object.entries(allJobs).forEach(([officeId, job]) => {
        officeStates[officeId] = {
          status      : job.status,
          slots       : job.slots,
          secondsLeft : job.secondsLeft,
          isRunning   : job.isRunning,
          lastError   : job.lastError,
        };
      });
      renderTable();
    } catch (e) {
      console.warn('Could not load server jobs:', e.message);
    }
  }

  // ── Tab Management ────────────────────────────────────────────────────────
  tabBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      tabBtns.forEach(b => b.classList.remove('active'));
      tabContents.forEach(c => c.classList.add('hidden'));
      btn.classList.add('active');
      document.getElementById(btn.dataset.tab).classList.remove('hidden');
    });
  });

  // ── Toast ─────────────────────────────────────────────────────────────────
  let toastTimer;
  function showToast(msg, type = '') {
    clearTimeout(toastTimer);
    toastEl.textContent = msg;
    toastEl.className   = `toast ${type}`;
    toastEl.classList.remove('hidden');
    toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 3500);
  }

  // ── Notification Sound ────────────────────────────────────────────────────
  function playNotificationSound() {
    try {
      const ctx  = new (window.AudioContext || window.webkitAudioContext)();
      const osc  = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.type = 'sine';
      osc.frequency.setValueAtTime(880, ctx.currentTime);
      gain.gain.setValueAtTime(0.3, ctx.currentTime);
      osc.start();
      osc.stop(ctx.currentTime + 0.35);
    } catch (e) {
      console.warn('Audio Context failed:', e);
    }
  }

  // ── CAPTCHA ───────────────────────────────────────────────────────────────
  function reloadCaptcha() {
    captchaImg.src     = `/api/captcha.gif?t=${Date.now()}`;
    captchaAnswer.value = '';
  }

  btnRefreshCaptcha.addEventListener('click', reloadCaptcha);

  btnSubmitCaptcha.addEventListener('click', async () => {
    const text = captchaAnswer.value.trim();
    if (!text) { showToast('Please enter the CAPTCHA text.', 'danger'); return; }
    btnSubmitCaptcha.disabled     = true;
    btnSubmitCaptcha.textContent  = 'Submitting...';
    try {
      const r = await fetch('/api/solve-captcha', {
        method : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body   : JSON.stringify({ captcha_resp_txt: text }),
      });
      const d = await r.json();
      if (d.ok) {
        showToast('CAPTCHA solved! Session initialized.', 'success');
        cookieBanner.classList.add('hidden');
        badgeDot.className   = 'badge-dot ok';
        badgeLabel.textContent = 'Session active';
        sessionReady = true;
        preloadPlaces();
      } else {
        showToast('Incorrect CAPTCHA. Try again.', 'danger');
        reloadCaptcha();
      }
    } catch (e) {
      showToast('Error: ' + e.message, 'danger');
      reloadCaptcha();
    } finally {
      btnSubmitCaptcha.disabled    = false;
      btnSubmitCaptcha.textContent = 'Submit';
    }
  });

  // ── Session check ─────────────────────────────────────────────────────────
  async function checkSession() {
    badgeDot.className     = 'badge-dot checking';
    badgeLabel.textContent = 'Checking session…';
    try {
      const r = await fetch('/api/session-status');
      const d = await r.json();
      if (d.hasCookie && d.hasToken) {
        badgeDot.className     = 'badge-dot ok';
        badgeLabel.textContent = 'Session active';
        sessionReady           = true;
        cookieBanner.classList.add('hidden');
        preloadPlaces();
      } else {
        const ar = await fetch('/api/refresh-token', { method: 'POST' });
        const ad = await ar.json();
        if (ad.ok) {
          badgeDot.className     = 'badge-dot ok';
          badgeLabel.textContent = 'Session active';
          sessionReady           = true;
          cookieBanner.classList.add('hidden');
          preloadPlaces();
        } else {
          badgeDot.className     = 'badge-dot bad';
          badgeLabel.textContent = 'Verification required';
          cookieBanner.classList.remove('hidden');
          reloadCaptcha();
          searchPlacesInput.placeholder = 'Solve CAPTCHA above to enable search...';
        }
      }
    } catch (e) {
      badgeDot.className     = 'badge-dot bad';
      badgeLabel.textContent = 'Error';
    }

    // Always connect SSE and load job state from server
    connectSSE();
    await loadJobsFromServer();
  }

  // ── Apply cookies ─────────────────────────────────────────────────────────
  btnApplyCookie.addEventListener('click', async () => {
    const val = cookieInput.value.trim();
    if (!val) { showToast('Please paste your cookie string first.', 'danger'); return; }
    btnApplyCookie.disabled    = true;
    btnApplyCookie.textContent = 'Applying…';
    try {
      const r = await fetch('/api/set-cookies', {
        method : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body   : JSON.stringify({ cookieHeader: val }),
      });
      const d = await r.json();
      if (d.ok) {
        showToast('Cookies applied! Loading data…', 'success');
        cookieBanner.classList.add('hidden');
        badgeDot.className     = 'badge-dot ok';
        badgeLabel.textContent = 'Session active';
        sessionReady           = true;
        preloadPlaces();
      } else {
        showToast('Failed: ' + (d.error || 'unknown error'), 'danger');
      }
    } catch (e) {
      showToast('Error: ' + e.message, 'danger');
    } finally {
      btnApplyCookie.disabled    = false;
      btnApplyCookie.textContent = 'Apply';
    }
  });

  // ── Autocomplete Index Preloading ─────────────────────────────────────────
  async function preloadPlaces() {
    searchPlacesInput.placeholder = 'Preloading provinces and districts...';
    searchPlacesInput.disabled    = true;
    searchIndex = [];

    try {
      const provRes  = await fetch('/api/provinces');
      const provData = await provRes.json();
      if (provData.wafBlocked) {
        cookieBanner.classList.remove('hidden');
        reloadCaptcha();
        searchPlacesInput.placeholder = 'Verification required...';
        return;
      }

      if (provData && provData.items) {
        provData.items.forEach(prov => {
          searchIndex.push({ type: 'province', key: prov.key, name: prov.values.en });
        });

        // Phase 1: Load all districts
        const districtPromises = provData.items.map(async prov => {
          try {
            const distRes  = await fetch(`/api/districts?provinceId=${prov.key}`);
            const distData = await distRes.json();
            if (distData.items) {
              distData.items.forEach(dist => {
                searchIndex.push({
                  type      : 'district',
                  key       : dist.key,
                  name      : dist.values.en,
                  parentKey : prov.key,
                  parentName: prov.values.en,
                });
              });
            }
          } catch (e) { console.error('District preload error', e); }
        });
        await Promise.all(districtPromises);

        // Enable search input immediately after districts are ready
        searchPlacesInput.placeholder = 'Search Province, District or Office… (loading offices)';
        searchPlacesInput.disabled    = false;

        // Phase 2: Load all offices per district incrementally in background
        const allDistrictEntries = searchIndex.filter(x => x.type === 'district');
        const CHUNK = 8;
        let districtsDone = 0;

        for (let i = 0; i < allDistrictEntries.length; i += CHUNK) {
          const chunk = allDistrictEntries.slice(i, i + CHUNK);
          await Promise.all(chunk.map(async dist => {
            try {
              const offRes  = await fetch(`/api/providers?districtId=${dist.key}`);
              const offData = await offRes.json();
              if (offData.data) {
                offData.data.forEach(provider => {
                  if (!searchIndex.find(x => x.type === 'office' && x.key === provider.id.toString())) {
                    searchIndex.push({
                      type      : 'office',
                      key       : provider.id.toString(),
                      name      : provider.name,
                      parentKey : dist.key,
                      parentName: dist.name,
                    });
                  }
                });
              }
            } catch (e) { 
              console.error('Office preload error for district', dist.key, e); 
            }
          }));
          districtsDone += chunk.length;
          const currentOffices = searchIndex.filter(x => x.type === 'office').length;
          searchPlacesInput.placeholder = `Search... (${currentOffices} offices loaded, ${districtsDone}/${allDistrictEntries.length} districts)`;
        }

        const officeCount = searchIndex.filter(x => x.type === 'office').length;
        searchPlacesInput.placeholder = `Search Province, District or Office… (${officeCount} offices ready)`;
      }
    } catch (e) {
      searchPlacesInput.placeholder = 'Failed to load search index';
      showToast('Preloading failed: ' + e.message, 'danger');
    }
  }

  // ── Autocomplete Search ───────────────────────────────────────────────────
  searchPlacesInput.addEventListener('input', () => {
    const query = searchPlacesInput.value.trim().toLowerCase();
    if (!query) {
      searchSuggestions.innerHTML = '';
      searchSuggestions.classList.add('hidden');
      return;
    }
    const matches = searchIndex.filter(item => item.name.toLowerCase().includes(query)).slice(0, 15);
    searchSuggestions.innerHTML = '';
    searchSuggestions.classList.remove('hidden');

    if (matches.length === 0) {
      searchSuggestions.innerHTML = '<div class="suggestions-empty">No matching places found</div>';
      return;
    }
    matches.forEach(match => {
      const div = document.createElement('div');
      div.className = 'suggestion-item';
      const parentLabel = match.parentName
        ? `<span style="font-size:0.75rem;color:var(--text-muted);margin-left:0.5rem;">(${match.parentName})</span>`
        : '';
      div.innerHTML = `
        <div>
          <span class="suggestion-label">${match.name}</span>
          ${parentLabel}
        </div>
        <span class="suggestion-type ${match.type}">${match.type}</span>`;
      div.addEventListener('click', () => {
        addMonitoredItem(match);
        searchPlacesInput.value = '';
        searchSuggestions.innerHTML = '';
        searchSuggestions.classList.add('hidden');
      });
      searchSuggestions.appendChild(div);
    });
  });

  document.addEventListener('click', e => {
    if (!searchSuggestions.contains(e.target) && e.target !== searchPlacesInput)
      searchSuggestions.classList.add('hidden');
  });

  // ── Monitored Items List ──────────────────────────────────────────────────
  async function addMonitoredItem(item) {
    if (activeMonitoredItems.find(x => x.type === item.type && x.key === item.key)) {
      showToast('Already in monitoring list', 'warning');
      return;
    }
    activeMonitoredItems.push(item);
    renderMonitoredTags();
    showToast(`Added ${item.name}`, 'success');
    await resolveMonitoredPlaces();
  }

  function renderMonitoredTags() {
    monitoredTags.innerHTML = '';
    if (activeMonitoredItems.length === 0) {
      monitoredTags.innerHTML = '<span class="no-tags-msg">No places selected yet. Search above to add.</span>';
      return;
    }
    activeMonitoredItems.forEach(item => {
      const tag = document.createElement('div');
      tag.className = 'monitored-tag';
      tag.innerHTML = `
        <span class="monitored-tag-type">${item.type}</span>
        <span>${item.name}</span>
        <button data-key="${item.key}" data-type="${item.type}">✕</button>`;
      tag.querySelector('button').addEventListener('click', async e => {
        const k = e.target.dataset.key;
        const t = e.target.dataset.type;
        activeMonitoredItems = activeMonitoredItems.filter(x => !(x.key === k && x.type === t));
        renderMonitoredTags();
        await resolveMonitoredPlaces();
      });
      monitoredTags.appendChild(tag);
    });
  }

  async function resolveMonitoredPlaces() {
    if (activeMonitoredItems.length === 0) {
      // Stop & remove all server jobs
      for (const id of Object.keys(officeStates)) {
        await fetch(`/api/job/${id}`, { method: 'DELETE' });
      }
      resolvedOffices = [];
      officeStates    = {};
      renderTable();
      return;
    }

    resultsCount.textContent = 'Resolving offices...';
    try {
      const tempResolved = [];

      for (const item of activeMonitoredItems) {
        if (item.type === 'office') {
          tempResolved.push({ id: item.key, name: item.name, districtName: item.parentName || 'Unknown' });
        } else if (item.type === 'district') {
          const res  = await fetch(`/api/providers?districtId=${item.key}`);
          const data = await res.json();
          if (data.data) {
            data.data.forEach(provider => {
              tempResolved.push({ id: provider.id.toString(), name: provider.name, districtName: item.name });
              if (!searchIndex.find(x => x.type === 'office' && x.key === provider.id.toString())) {
                searchIndex.push({ type: 'office', key: provider.id.toString(), name: provider.name, parentKey: item.key, parentName: item.name });
              }
            });
          }
        } else if (item.type === 'province') {
          const distRes  = await fetch(`/api/districts?provinceId=${item.key}`);
          const distData = await distRes.json();
          if (distData.items) {
            await Promise.all(distData.items.map(async dist => {
              try {
                const provRes  = await fetch(`/api/providers?districtId=${dist.key}`);
                const provData = await provRes.json();
                if (provData.data) {
                  provData.data.forEach(provider => {
                    tempResolved.push({ id: provider.id.toString(), name: provider.name, districtName: dist.values.en });
                    if (!searchIndex.find(x => x.type === 'office' && x.key === provider.id.toString())) {
                      searchIndex.push({ type: 'office', key: provider.id.toString(), name: provider.name, parentKey: dist.key, parentName: dist.values.en });
                    }
                  });
                }
              } catch (e) { console.error(e); }
            }));
          }
        }
      }

      const uniqueMap = {};
      tempResolved.forEach(o => uniqueMap[o.id] = o);
      const newResolved = Object.values(uniqueMap);

      // Stop & delete server jobs for offices that are no longer in the list
      const newIds = new Set(newResolved.map(o => o.id));
      for (const id of Object.keys(officeStates)) {
        if (!newIds.has(id)) {
          await fetch(`/api/job/${id}`, { method: 'DELETE' });
          delete officeStates[id];
        }
      }

      // Ensure officeStates entries exist for all resolved offices (server state takes priority)
      newResolved.forEach(o => {
        if (!officeStates[o.id]) {
          officeStates[o.id] = { status: 'idle', slots: [], secondsLeft: 0, isRunning: false, lastError: null };
        }
      });

      resolvedOffices = newResolved;
      renderTable();

    } catch (e) {
      showToast('Failed to resolve locations: ' + e.message, 'danger');
    }
  }

  // ── Table Rendering ───────────────────────────────────────────────────────
  function renderTable() {
    resultsTbody.innerHTML = '';

    if (resolvedOffices.length === 0) {
      resultsTbody.innerHTML = `
        <tr>
          <td colspan="5" class="table-empty-state">
            Search and add places above to begin.
          </td>
        </tr>`;
      resultsCount.textContent = '0 offices added';
      return;
    }

    resultsCount.textContent = `${resolvedOffices.length} office${resolvedOffices.length !== 1 ? 's' : ''} added`;

    resolvedOffices.forEach(office => {
      const state = officeStates[office.id] || { status: 'idle', slots: [], isRunning: false };
      const tr    = document.createElement('tr');
      tr.dataset.officeId = office.id;

      let statusHTML = '';
      if (state.status === 'idle') {
        statusHTML = `<span class="status-badge-pill">Ready</span>`;
      } else if (state.status === 'searching') {
        statusHTML = `<span class="status-badge-pill" style="background:var(--warning-bg);color:var(--warning);font-weight:600;">Scanning (${state.secondsLeft}s)</span>`;
      } else if (state.status === 'slots-found') {
        statusHTML = `<span class="status-badge-pill" style="background:var(--success-bg);color:var(--success);font-weight:700;">FOUND!</span>`;
      } else if (state.status === 'no-slots') {
        statusHTML = `<span class="status-badge-pill" style="background:var(--danger-bg);color:var(--danger);">No Slots</span>`;
      } else if (state.status === 'error') {
        statusHTML = `<span class="status-badge-pill" style="background:var(--danger-bg);color:var(--danger);" title="${state.lastError || ''}">Error</span>`;
      }

      let slotsHTML = '<span style="color:var(--text-muted);font-style:italic;">—</span>';
      if (state.slots && state.slots.length > 0) {
        slotsHTML = `<div class="slots-grid">`;
        state.slots.forEach(item => {
          const dateObj   = new Date(item.date + 'T00:00:00');
          const dateLabel = dateObj.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
          item.slots.forEach(slot => {
            const timeStr = slot.startTime.substring(0, 5);
            slotsHTML += `
              <button class="slot-btn" data-date="${item.date}" data-time="${slot.startTime} - ${slot.endTime}">
                ${dateLabel} ${timeStr}
              </button>`;
          });
        });
        slotsHTML += `</div>`;
      } else if (state.status === 'no-slots') {
        slotsHTML = `<span style="color:var(--text-muted);font-size:0.8rem;">All dates booked</span>`;
      }

      const actionBtnHTML = state.isRunning
        ? `<button class="btn btn-secondary btn-action-stop" style="padding:0.35rem 0.75rem;font-size:0.8rem;">⏹ Stop</button>`
        : `<button class="btn btn-primary btn-action-start" style="padding:0.35rem 0.75rem;font-size:0.8rem;">▶ Search</button>`;

      tr.innerHTML = `
        <td class="table-office-name">🏢 ${office.name}</td>
        <td class="table-district-name">${office.districtName}</td>
        <td>${statusHTML}</td>
        <td>${slotsHTML}</td>
        <td>${actionBtnHTML}</td>`;

      tr.querySelectorAll('.slot-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          const dateObj      = new Date(btn.dataset.date + 'T00:00:00');
          const fullDateStr  = dateObj.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
          openModal(office.name, fullDateStr, btn.dataset.time);
        });
      });

      const startBtn = tr.querySelector('.btn-action-start');
      const stopBtn  = tr.querySelector('.btn-action-stop');

      if (startBtn) {
        startBtn.addEventListener('click', () => startOfficeSearch(office.id, office.name, office.districtName));
      }
      if (stopBtn) {
        stopBtn.addEventListener('click', () => stopOfficeSearch(office.id));
      }

      resultsTbody.appendChild(tr);
    });
  }

  // ── Start / Stop (now delegates to server) ────────────────────────────────
  async function startOfficeSearch(officeId, officeName, districtName) {
    const secs = Math.max(2, parseInt(timerInput.value) || 10);
    try {
      await fetch('/api/job/start', {
        method : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body   : JSON.stringify({
          officeId,
          officeName,
          districtName,
          intervalSecs: secs,
          recipients  : emailRecipients,
        }),
      });
      // UI update will come from SSE
    } catch (e) {
      showToast('Failed to start job: ' + e.message, 'danger');
    }
  }

  async function stopOfficeSearch(officeId) {
    try {
      await fetch('/api/job/stop', {
        method : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body   : JSON.stringify({ officeId }),
      });
      // UI update will come from SSE
    } catch (e) {
      showToast('Failed to stop job: ' + e.message, 'danger');
    }
  }

  // ── Email Tags ────────────────────────────────────────────────────────────
  function renderEmailTags() {
    emailTagsEl.innerHTML = '';
    emailRecipients.forEach(email => {
      const tag = document.createElement('div');
      tag.className = 'email-tag';
      tag.innerHTML = `<span>${email}</span><button data-email="${email}">✕</button>`;
      tag.querySelector('button').addEventListener('click', e => {
        emailRecipients = emailRecipients.filter(x => x !== e.target.dataset.email);
        renderEmailTags();
      });
      emailTagsEl.appendChild(tag);
    });
  }

  btnAddEmail.addEventListener('click', addEmail);
  emailInput.addEventListener('keydown', e => { if (e.key === 'Enter') addEmail(); });

  function addEmail() {
    const val = emailInput.value.trim().toLowerCase();
    if (!val || !val.includes('@')) { showToast('Enter a valid email address.', 'danger'); return; }
    if (emailRecipients.includes(val)) { showToast('Already added.'); return; }
    emailRecipients.push(val);
    emailInput.value = '';
    renderEmailTags();
    showToast(`Added ${val}`, 'success');
  }

  renderEmailTags();

  // ── Modals ────────────────────────────────────────────────────────────────
  function openModal(office, date, timeRange) {
    summaryOffice.textContent = office;
    summaryDate.textContent   = date;
    summaryTime.textContent   = timeRange;
    modalConfirm.classList.remove('hidden');
  }

  function closeModal() { modalConfirm.classList.add('hidden'); }
  btnCloseModal.addEventListener('click', closeModal);
  btnModalClose.addEventListener('click', closeModal);
  modalConfirm.addEventListener('click', e => { if (e.target === modalConfirm) closeModal(); });

  // Live Prompt Modal — "Continue Live Updates"
  btnLiveContinue.addEventListener('click', async () => {
    modalLivePrompt.classList.add('hidden');
    if (promptTriggerOfficeId) {
      try {
        await fetch('/api/job/bypass-prompt', {
          method : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body   : JSON.stringify({ officeId: promptTriggerOfficeId }),
        });
      } catch (e) {
        showToast('Failed to continue: ' + e.message, 'danger');
      }
      promptTriggerOfficeId = null;
    }
  });

  btnLiveCancel.addEventListener('click', async () => {
    modalLivePrompt.classList.add('hidden');
    if (promptTriggerOfficeId) {
      await stopOfficeSearch(promptTriggerOfficeId);
      promptTriggerOfficeId = null;
    }
  });

  // ── Boot ──────────────────────────────────────────────────────────────────
  checkSession();
});
