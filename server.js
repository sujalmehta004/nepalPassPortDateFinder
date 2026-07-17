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

// ─── Available slots ──────────────────────────────────────────────────────────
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
  const { recipients, officeName, availableDates } = req.body;
  if (!recipients || !recipients.length || !officeName)
    return res.status(400).json({ error: 'recipients, officeName required' });
  try {
    await sendAvailabilityEmail(recipients, officeName, availableDates);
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
