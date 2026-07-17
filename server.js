require('dotenv').config();
const express    = require('express');
const cors       = require('cors');
const axios      = require('axios');
const path       = require('path');
const nodemailer = require('nodemailer');
const querystring = require('querystring');

const app  = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ─── Session State ────────────────────────────────────────────────────────────
let sessionState = {
  cookieHeader : '',
  token        : '',
  userAgent    : 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36',
};

// ─── Global Job Store (persists across requests) ──────────────────────────────
// officeId → { officeName, districtName, intervalSecs, recipients,
//              status, slots, intervalId, secondsLeft,
//              alreadyNotified, bypassPrompt, lastError }
const searchJobs = new Map();

// ─── SSE Clients ──────────────────────────────────────────────────────────────
const sseClients = new Set();

function broadcastSSE(eventName, data) {
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch { sseClients.delete(res); }
  }
}

function serializeJob(officeId, job) {
  return {
    officeId,
    officeName   : job.officeName,
    districtName : job.districtName,
    status       : job.status,
    slots        : job.slots,
    secondsLeft  : job.secondsLeft,
    isRunning    : !!job.intervalId,
    lastError    : job.lastError,
  };
}

// ─── Nodemailer ───────────────────────────────────────────────────────────────
const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS },
});

// ─── Cookie Helpers ───────────────────────────────────────────────────────────
function mergeCookies(setCookieHeader) {
  if (!setCookieHeader) return;
  const newPairs = (Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader])
    .map(c => c.split(';')[0]);
  const existingPairs = sessionState.cookieHeader
    ? sessionState.cookieHeader.split(/;\s*/).filter(Boolean)
    : [];
  const cookieMap = {};
  [...existingPairs, ...newPairs].forEach(p => {
    const idx = p.indexOf('=');
    if (idx !== -1) cookieMap[p.substring(0, idx).trim()] = p.substring(idx + 1).trim();
  });
  sessionState.cookieHeader = Object.entries(cookieMap).map(([k, v]) => `${k}=${v}`).join('; ');
  if (cookieMap['jwt']) sessionState.token = cookieMap['jwt'];
}

function extractJwt(cookieStr) {
  const match = cookieStr.match(/(?:^|;\s*)jwt=([^;]+)/);
  return match ? match[1].trim() : '';
}

function isWafBlocked(data) {
  if (typeof data === 'string') {
    return data.includes('captcha') || data.includes('Validation request') || data.includes('error code');
  }
  return false;
}

function buildHeaders() {
  const h = {
    'User-Agent'     : sessionState.userAgent,
    'Accept'         : 'application/json, text/plain, */*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Connection'     : 'keep-alive',
    'Referer'        : 'https://online.nepalpassport.gov.np/application/integrated-enrollment',
  };
  if (sessionState.cookieHeader) h['Cookie']        = sessionState.cookieHeader;
  if (sessionState.token)        h['Authorization'] = `Bearer ${sessionState.token}`;
  return h;
}

// ─── Auto Token ───────────────────────────────────────────────────────────────
async function autoFetchToken() {
  try {
    const resp = await axios.get(
      'https://online.nepalpassport.gov.np/interface-adapter/get-free-access-token',
      {
        headers: {
          'User-Agent': sessionState.userAgent,
          'Accept'    : 'application/json, text/plain, */*',
          'Referer'   : 'https://online.nepalpassport.gov.np/',
          ...(sessionState.cookieHeader ? { 'Cookie': sessionState.cookieHeader } : {}),
        },
        validateStatus: () => true,
      }
    );
    if (resp.headers['set-cookie']) mergeCookies(resp.headers['set-cookie']);
    if (resp.status === 200 && resp.data && resp.data.token) {
      sessionState.token = resp.data.token;
      return { ok: true };
    }
    const body = typeof resp.data === 'string'
      ? resp.data.substring(0, 200)
      : JSON.stringify(resp.data).substring(0, 200);
    return { ok: false, error: `HTTP ${resp.status}: ${body}` };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ─── Email ────────────────────────────────────────────────────────────────────
async function sendAvailabilityEmail(recipients, officeName, availableDates) {
  let slotsListHtml = '';
  if (availableDates && availableDates.length > 0) {
    slotsListHtml = `
    <div style="margin: 20px 0; text-align: left; background: #faf8f5; border: 1px solid #e2dcd5; padding: 15px; border-radius: 8px;">
      <h3 style="margin-top:0; color:#2c2420; font-size:15px; border-bottom:1px solid #e2dcd5; padding-bottom:6px;">Available Dates & Slots:</h3>
      <ul style="padding-left: 20px; margin: 0; color:#4a3f3a; font-size: 14px; line-height: 1.5;">
    `;
    availableDates.forEach(d => {
      const dateLabel = new Date(d.date + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', weekday: 'short' });
      const timeLabels = d.slots.map(s => s.startTime.substring(0, 5)).join(', ');
      slotsListHtml += `<li style="margin-bottom: 6px;"><strong>${dateLabel}</strong>: ${timeLabels}</li>`;
    });
    slotsListHtml += `</ul></div>`;
  }

  const html = `
<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background:#faf8f5;font-family:Arial,sans-serif;">
  <div style="max-width:600px;margin:30px auto;background:#fff;border:1px solid #e0d9d0;border-radius:12px;overflow:hidden;box-shadow:0 4px 10px rgba(0,0,0,0.05);">
    <div style="background:#7c5cbf;padding:28px 30px;text-align:center;">
      <h1 style="color:#fff;margin:0;font-size:22px;font-weight:700;">🛂 Nepal Passport Appointment Open</h1>
    </div>
    <div style="padding:30px;text-align:center;">
      <p style="color:#2c2420;font-size:16px;line-height:1.6;margin:0 0 20px;">
        Good news! New appointment slots have just become available at <strong>${officeName}</strong>.
      </p>
      ${slotsListHtml}
      <div style="margin:25px 0;">
        <a href="https://online.nepalpassport.gov.np/application/integrated-enrollment"
           style="display:inline-block;background:#7c5cbf;color:#fff;text-decoration:none;padding:14px 32px;border-radius:8px;font-weight:600;font-size:16px;">
          Go to Booking Portal
        </a>
      </div>
      <p style="margin-top:20px;font-size:12px;color:#b0a49c;">Sent by Nepal Passport Appointment Finder · Act quickly, slots fill up fast!</p>
    </div>
  </div>
</body>
</html>`;

  await transporter.sendMail({
    from   : `"Passport Appointment Finder" <${process.env.EMAIL_USER}>`,
    to     : recipients.join(', '),
    subject: `🚨 Passport Appointment Available – ${officeName}`,
    html,
  });
}

// ─── Server-side scan logic ───────────────────────────────────────────────────
async function serverScanOffice(officeId) {
  const job = searchJobs.get(officeId);
  if (!job) return;

  const today = new Date();

  function buildDateList(nonWorkingSet) {
    const dates = [];
    const endOfCur = new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();
    for (let d = today.getDate(); d <= endOfCur; d++) {
      const s = new Date(today.getFullYear(), today.getMonth(), d).toISOString().split('T')[0];
      if (!nonWorkingSet.has(s)) dates.push(s);
    }
    const nextM = new Date(today.getFullYear(), today.getMonth() + 1, 1);
    const endOfNext = new Date(nextM.getFullYear(), nextM.getMonth() + 1, 0).getDate();
    for (let d = 1; d <= endOfNext; d++) {
      const s = new Date(nextM.getFullYear(), nextM.getMonth(), d).toISOString().split('T')[0];
      if (!nonWorkingSet.has(s)) dates.push(s);
    }
    return dates;
  }

  try {
    // 1. Non-working days
    const nwResp = await axios.get(
      `https://online.nepalpassport.gov.np/appointment-management-service/external/public/findNonWorkingDays?serviceID=41&providerID=${officeId}&startDate=${today.toISOString().split('T')[0]}`,
      { headers: buildHeaders(), validateStatus: () => true }
    );

    if (isWafBlocked(nwResp.data)) {
      job.status    = 'error';
      job.lastError = 'WAF CAPTCHA block — re-paste cookies in the app.';
      broadcastSSE('job-update', serializeJob(officeId, job));
      return;
    }

    const nonWorking  = new Set(nwResp.data?.data?.localDates || []);
    const datesToScan = buildDateList(nonWorking);
    const available   = [];
    const CHUNK       = 8;

    // 2. Check free slots for each date
    for (let i = 0; i < datesToScan.length; i += CHUNK) {
      const chunk   = datesToScan.slice(i, i + CHUNK);
      const fetches = chunk.map(async date => {
        try {
          const sr = await axios.get(
            `https://online.nepalpassport.gov.np/appointment-management-service/external/public/freeTimeSlots?serviceID=41&providerID=${officeId}&startDate=${date}`,
            { headers: buildHeaders(), timeout: 8000, validateStatus: () => true }
          );
          if (sr.data?.data?.length > 0) return { date, slots: sr.data.data };
        } catch {}
        return null;
      });
      available.push(...(await Promise.all(fetches)).filter(Boolean));
    }
    available.sort((a, b) => new Date(a.date) - new Date(b.date));

    if (available.length > 0) {
      job.slots  = available;
      job.status = 'slots-found';

      // Email alert (once per job start cycle)
      if (!job.alreadyNotified && job.recipients && job.recipients.length > 0) {
        job.alreadyNotified = true;
        sendAvailabilityEmail(job.recipients, job.officeName, available).catch(e =>
          console.error('[email error]', e.message)
        );
      }

      if (!job.bypassPrompt) {
        // Pause the interval — browser will show "Continue?" modal
        clearInterval(job.intervalId);
        job.intervalId = null;
        broadcastSSE('slots-found-prompt', serializeJob(officeId, job));
      } else {
        // Keep running — just push update
        broadcastSSE('slots-found-bypass', serializeJob(officeId, job));
      }
    } else {
      job.status = 'no-slots';
      job.slots  = [];
      job.lastError = null;
      broadcastSSE('job-update', serializeJob(officeId, job));
    }
  } catch (e) {
    job.status    = 'error';
    job.lastError = e.message;
    broadcastSSE('job-update', serializeJob(officeId, job));
  }
}

function startJobInterval(officeId) {
  const job = searchJobs.get(officeId);
  if (!job || job.intervalId) return;

  const secs      = job.intervalSecs || 10;
  job.secondsLeft = secs;
  job.status      = 'searching';
  broadcastSSE('job-update', serializeJob(officeId, job));

  // Run first scan immediately
  serverScanOffice(officeId);

  job.intervalId = setInterval(async () => {
    job.secondsLeft--;
    if (job.secondsLeft <= 0) {
      job.secondsLeft = secs;
      await serverScanOffice(officeId);
    } else {
      broadcastSSE('tick', { officeId, secondsLeft: job.secondsLeft });
    }
  }, 1000);
}

// ─── API: SSE Stream ──────────────────────────────────────────────────────────
app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type',  'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection',    'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // nginx: disable buffering
  res.flushHeaders();

  // Immediately send current state of all jobs to the new client
  searchJobs.forEach((job, officeId) => {
    res.write(`event: job-update\ndata: ${JSON.stringify(serializeJob(officeId, job))}\n\n`);
  });

  // Keep-alive ping every 25 s
  const ping = setInterval(() => {
    try { res.write(': ping\n\n'); } catch { clearInterval(ping); sseClients.delete(res); }
  }, 25000);

  sseClients.add(res);
  req.on('close', () => { sseClients.delete(res); clearInterval(ping); });
});

// ─── API: Get all jobs ────────────────────────────────────────────────────────
app.get('/api/job/all', (_req, res) => {
  const result = {};
  searchJobs.forEach((job, id) => { result[id] = serializeJob(id, job); });
  res.json(result);
});

// ─── API: Start a job ─────────────────────────────────────────────────────────
app.post('/api/job/start', (req, res) => {
  const { officeId, officeName, districtName, intervalSecs, recipients } = req.body;
  if (!officeId || !officeName)
    return res.status(400).json({ error: 'officeId and officeName required' });

  let job = searchJobs.get(officeId);

  if (job && job.intervalId)
    return res.json({ ok: true, message: 'Already running' });

  if (!job) {
    job = {
      officeName,
      districtName      : districtName || '',
      intervalSecs      : Math.max(2, parseInt(intervalSecs) || 10),
      recipients        : recipients || [],
      status            : 'idle',
      slots             : [],
      intervalId        : null,
      secondsLeft       : 0,
      alreadyNotified   : false,
      bypassPrompt      : false,
      lastError         : null,
    };
    searchJobs.set(officeId, job);
  } else {
    // Re-start: update params but keep slot history
    job.officeName      = officeName;
    job.districtName    = districtName    || job.districtName;
    job.intervalSecs    = Math.max(2, parseInt(intervalSecs) || job.intervalSecs);
    job.recipients      = recipients      || job.recipients;
    job.alreadyNotified = false;
    job.bypassPrompt    = false;
    job.lastError       = null;
  }

  startJobInterval(officeId);
  res.json({ ok: true });
});

// ─── API: Stop a job ──────────────────────────────────────────────────────────
app.post('/api/job/stop', (req, res) => {
  const { officeId } = req.body;
  const job = searchJobs.get(officeId);
  if (!job) return res.json({ ok: true });

  clearInterval(job.intervalId);
  job.intervalId   = null;
  job.status       = 'idle';
  job.secondsLeft  = 0;
  job.bypassPrompt = false;

  broadcastSSE('job-update', serializeJob(officeId, job));
  res.json({ ok: true });
});

// ─── API: Remove a job entirely (office removed from table) ──────────────────
app.delete('/api/job/:officeId', (req, res) => {
  const { officeId } = req.params;
  const job = searchJobs.get(officeId);
  if (job) { clearInterval(job.intervalId); searchJobs.delete(officeId); }
  broadcastSSE('job-removed', { officeId });
  res.json({ ok: true });
});

// ─── API: Continue live updates (bypass future prompts) ───────────────────────
app.post('/api/job/bypass-prompt', (req, res) => {
  const { officeId } = req.body;
  const job = searchJobs.get(officeId);
  if (!job) return res.status(404).json({ error: 'Job not found' });

  job.bypassPrompt    = true;
  job.alreadyNotified = false; // allow future email alerts after new slots appear

  if (!job.intervalId) startJobInterval(officeId);

  res.json({ ok: true });
});

// ─── Proxy: CAPTCHA image ─────────────────────────────────────────────────────
app.get('/api/captcha.gif', async (req, res) => {
  try {
    const resp = await axios.get('https://online.nepalpassport.gov.np/captcha.gif', {
      headers: {
        'User-Agent': sessionState.userAgent,
        ...(sessionState.cookieHeader ? { 'Cookie': sessionState.cookieHeader } : {}),
      },
      responseType: 'arraybuffer',
    });
    if (resp.headers['set-cookie']) mergeCookies(resp.headers['set-cookie']);
    res.set('Content-Type', 'image/gif');
    res.send(resp.data);
  } catch (e) {
    res.status(500).send('Failed to fetch captcha');
  }
});

// ─── Proxy: Submit CAPTCHA ────────────────────────────────────────────────────
app.post('/api/solve-captcha', async (req, res) => {
  const { captcha_resp_txt } = req.body;
  if (!captcha_resp_txt) return res.status(400).json({ error: 'captcha_resp_txt is required' });

  try {
    const postData = querystring.stringify({ captcha_resp_txt });
    const resp = await axios.post(
      'https://online.nepalpassport.gov.np/captcha_resp',
      postData,
      {
        headers: {
          'User-Agent'  : sessionState.userAgent,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Origin'      : 'https://online.nepalpassport.gov.np',
          'Referer'     : 'https://online.nepalpassport.gov.np/',
          ...(sessionState.cookieHeader ? { 'Cookie': sessionState.cookieHeader } : {}),
        },
        validateStatus: () => true,
        maxRedirects: 0,
      }
    );
    if (resp.headers['set-cookie']) mergeCookies(resp.headers['set-cookie']);

    const getResp = await axios.get('https://online.nepalpassport.gov.np/', {
      headers: {
        'User-Agent': sessionState.userAgent,
        ...(sessionState.cookieHeader ? { 'Cookie': sessionState.cookieHeader } : {}),
      },
      validateStatus: () => true,
    });
    if (getResp.headers['set-cookie']) mergeCookies(getResp.headers['set-cookie']);

    await autoFetchToken();
    res.json({ ok: true, cookie: sessionState.cookieHeader });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── Session status ───────────────────────────────────────────────────────────
app.get('/api/session-status', (req, res) => {
  res.json({
    hasCookie    : !!sessionState.cookieHeader,
    hasToken     : !!sessionState.token,
    cookiePreview: sessionState.cookieHeader ? sessionState.cookieHeader.substring(0, 40) + '…' : '',
  });
});

// ─── Set cookies ──────────────────────────────────────────────────────────────
app.post('/api/set-cookies', (req, res) => {
  const { cookieHeader } = req.body;
  if (!cookieHeader) return res.status(400).json({ error: 'cookieHeader is required' });
  sessionState.cookieHeader = cookieHeader.trim();
  sessionState.token = extractJwt(cookieHeader);
  res.json({ ok: true, tokenFound: !!sessionState.token });
});

// ─── Refresh token ────────────────────────────────────────────────────────────
app.post('/api/refresh-token', async (req, res) => {
  res.json(await autoFetchToken());
});

// ─── Provinces ────────────────────────────────────────────────────────────────
app.get('/api/provinces', async (req, res) => {
  if (!sessionState.token) await autoFetchToken();
  try {
    const resp = await axios.get(
      'https://online.nepalpassport.gov.np/interface-adapter/public/configuration/dictionary?code=ams_provinces&parent=222',
      { headers: buildHeaders(), validateStatus: () => true }
    );
    if (isWafBlocked(resp.data))
      return res.status(403).json({ wafBlocked: true, error: 'WAF CAPTCHA block' });
    res.json(resp.data);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Districts ────────────────────────────────────────────────────────────────
app.get('/api/districts', async (req, res) => {
  const { provinceId } = req.query;
  if (!provinceId) return res.status(400).json({ error: 'provinceId required' });
  try {
    const resp = await axios.get(
      `https://online.nepalpassport.gov.np/interface-adapter/public/configuration/dictionary?code=ams_districts&parent=${provinceId}`,
      { headers: buildHeaders(), validateStatus: () => true }
    );
    if (isWafBlocked(resp.data)) return res.status(403).json({ wafBlocked: true });
    res.json(resp.data);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Providers / offices ──────────────────────────────────────────────────────
app.get('/api/providers', async (req, res) => {
  const { districtId } = req.query;
  if (!districtId) return res.status(400).json({ error: 'districtId required' });
  try {
    const resp = await axios.get(
      `https://online.nepalpassport.gov.np/appointment-management-service/external/public/availableProviders?serviceID=41&locationID=${districtId}`,
      { headers: buildHeaders(), validateStatus: () => true }
    );
    if (isWafBlocked(resp.data)) return res.status(403).json({ wafBlocked: true });
    res.json(resp.data);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Available slots (kept for compatibility, but server jobs now call directly) ─
app.get('/api/available-slots', async (req, res) => {
  const { providerIds, providerNames } = req.query;
  if (!providerIds) return res.status(400).json({ error: 'providerIds required' });
  const ids   = providerIds.split(',').map(s => s.trim()).filter(Boolean);
  const names = providerNames ? providerNames.split(',').map(s => s.trim()) : ids.map(id => `Office ${id}`);
  const today = new Date();

  function buildDateList(nonWorkingSet) {
    const dates = [];
    const endOfCur = new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();
    for (let d = today.getDate(); d <= endOfCur; d++) {
      const s = new Date(today.getFullYear(), today.getMonth(), d).toISOString().split('T')[0];
      if (!nonWorkingSet.has(s)) dates.push(s);
    }
    const nextM = new Date(today.getFullYear(), today.getMonth() + 1, 1);
    const endOfNext = new Date(nextM.getFullYear(), nextM.getMonth() + 1, 0).getDate();
    for (let d = 1; d <= endOfNext; d++) {
      const s = new Date(nextM.getFullYear(), nextM.getMonth(), d).toISOString().split('T')[0];
      if (!nonWorkingSet.has(s)) dates.push(s);
    }
    return dates;
  }

  try {
    const providerResults = await Promise.all(ids.map(async (pid, idx) => {
      const officeName = names[idx] || `Office ${pid}`;
      try {
        const nwResp = await axios.get(
          `https://online.nepalpassport.gov.np/appointment-management-service/external/public/findNonWorkingDays?serviceID=41&providerID=${pid}&startDate=${today.toISOString().split('T')[0]}`,
          { headers: buildHeaders(), validateStatus: () => true }
        );
        if (isWafBlocked(nwResp.data)) throw new Error('WAF block');
        const nonWorking  = new Set(nwResp.data?.data?.localDates || []);
        const datesToScan = buildDateList(nonWorking);
        const available   = [];
        const CHUNK       = 8;
        for (let i = 0; i < datesToScan.length; i += CHUNK) {
          const chunk   = datesToScan.slice(i, i + CHUNK);
          const fetches = chunk.map(async date => {
            try {
              const sr = await axios.get(
                `https://online.nepalpassport.gov.np/appointment-management-service/external/public/freeTimeSlots?serviceID=41&providerID=${pid}&startDate=${date}`,
                { headers: buildHeaders(), timeout: 6000, validateStatus: () => true }
              );
              if (sr.data?.data?.length > 0) return { date, slots: sr.data.data };
            } catch {}
            return null;
          });
          available.push(...(await Promise.all(fetches)).filter(Boolean));
        }
        available.sort((a, b) => new Date(a.date) - new Date(b.date));
        return { providerId: pid, officeName, availableDates: available, error: null };
      } catch (err) {
        return { providerId: pid, officeName, availableDates: [], error: err.message };
      }
    }));
    res.json({ ok: true, results: providerResults });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Send email (manual trigger) ─────────────────────────────────────────────
app.post('/api/send-email', async (req, res) => {
  const { recipients, officeName } = req.body;
  if (!recipients || !recipients.length || !officeName)
    return res.status(400).json({ error: 'recipients, officeName required' });
  try {
    await sendAvailabilityEmail(recipients, officeName);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Submit Application (proxy test button) ───────────────────────────────────
app.post('/api/submit-application', async (req, res) => {
  try {
    const headers = {
      ...buildHeaders(),
      'Content-Type'      : 'application/json',
      'Origin'            : 'https://online.nepalpassport.gov.np',
      'Sec-Fetch-Site'    : 'same-origin',
      'Sec-Fetch-Mode'    : 'cors',
      'Sec-Fetch-Dest'    : 'empty',
      'Sec-Ch-Ua'         : '"Chromium";v="149", "Not)A;Brand";v="24"',
      'Sec-Ch-Ua-Mobile'  : '?0',
      'Sec-Ch-Ua-Platform': '"macOS"',
      'Priority'          : 'u=1, i',
    };
    const resp = await axios.post(
      'https://online.nepalpassport.gov.np/process-state-controller/public/applications',
      req.body,
      { headers, validateStatus: () => true, maxContentLength: Infinity, maxBodyLength: Infinity }
    );
    if (resp.headers['set-cookie']) mergeCookies(resp.headers['set-cookie']);
    res.status(resp.status).json({
      ok        : resp.status >= 200 && resp.status < 300,
      status    : resp.status,
      statusText: resp.statusText,
      data      : resp.data,
    });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ─── Start ────────────────────────────────────────────────────────────────────
app.listen(PORT, async () => {
  console.log(`✅ Server running at http://localhost:${PORT}`);
  await autoFetchToken();
});
