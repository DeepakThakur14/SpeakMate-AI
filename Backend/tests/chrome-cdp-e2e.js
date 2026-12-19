'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const USER_DATA_DIR = 'C:\\Users\\deepu\\.gemini\\antigravity\\brain\\a17b4b7b-7f62-43de-9dcc-d3968d7acc35\\scratch\\chrome-e2e';
const CDP_PORT = 9231;

function assert(cond, msg) {
  if (!cond) throw new Error(`BROWSER ASSERTION FAILED: ${msg}`);
  console.log('  ✓', msg);
}

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.id = 0;
    this.pending = new Map();
    this.consoleErrors = [];
    this.pageErrors = [];
    this.failedRequests = [];
    this.httpErrors = [];
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const txt = (msg.params.args || []).map(a => a.value ?? a.description ?? '').join(' ');
        this.consoleErrors.push(txt);
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const ex = msg.params?.exceptionDetails;
        this.pageErrors.push(ex?.exception?.description || ex?.text || 'Uncaught exception');
      }
      if (msg.method === 'Network.loadingFailed') {
        if (!msg.params?.canceled) {
          this.failedRequests.push(`${msg.params?.requestId}: ${msg.params?.errorText}`);
        }
      }
      if (msg.method === 'Network.responseReceived') {
        const st = msg.params?.response?.status;
        const url = msg.params?.response?.url || '';
        if (st >= 400 && !url.includes('favicon.ico')) {
          this.httpErrors.push(`${st} ${url}`);
        }
      }
    });
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('Network.enable');
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS eval error');
    }
    return res.result?.value;
  }

  async waitFor(fnExpr, timeoutMs = 45000, pollMs = 300) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const val = await this.eval(`Boolean((${fnExpr})())`);
        if (val) return true;
      } catch (_) {}
      await new Promise(r => setTimeout(r, pollMs));
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${fnExpr}`);
  }

  async navigate(url) {
    await this.send('Page.navigate', { url });
    await this.waitFor(`() => document.readyState === 'complete'`, 15000, 150);
    await new Promise(r => setTimeout(r, 400));
  }

  close() {
    try { this.ws?.close(); } catch (_) {}
  }
}

async function main() {
  console.log('=================================================================');
  console.log('CHROME BROWSER (CDP) LIVE FULL-STACK E2E VERIFICATION');
  console.log('=================================================================\n');

  fs.rmSync(USER_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(USER_DATA_DIR, { recursive: true });

  const chrome = spawn(CHROME_PATH, [
    '--headless=new',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${USER_DATA_DIR}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--window-size=1280,900',
    'about:blank'
  ], { stdio: 'ignore' });

  let cdp = null;
  try {
    let target = null;
    for (let i = 0; i < 40; i++) {
      try {
        const list = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then(r => r.json());
        target = list.find(t => t.type === 'page');
        if (target?.webSocketDebuggerUrl) break;
      } catch (_) {}
      await new Promise(r => setTimeout(r, 250));
    }
    if (!target) throw new Error('Could not connect to headless Chrome CDP');

    cdp = new CDPClient(target.webSocketDebuggerUrl);
    await cdp.connect();
    console.log('Connected to Chrome DevTools Protocol on port', CDP_PORT);

    const uniqueEmail = `chrome.e2e.${Date.now()}@example.com`;
    const pw = 'ChromeTest123!';

    // TEST 1: Public landing page + Protected route guard
    console.log('\n--- CHROME TEST 1: Public Landing & Route Guard ---');
    await cdp.navigate('http://localhost:3000/');
    const landingState = await cdp.eval(`(() => ({
      title: document.title,
      hasHero: document.body.innerText.includes('Speak English') && document.body.innerText.includes('Become Confident'),
      hasMicBtn: !!document.getElementById('micButton'),
      hasStartBtn: !!document.getElementById('startButton')
    }))()`);
    assert(landingState.hasHero, 'Landing page displays "Speak English. Become Confident."');
    assert(!landingState.hasMicBtn && !landingState.hasStartBtn, 'Landing page has NO mic or practice start button');

    await cdp.navigate('http://localhost:3000/practice.html');
    await cdp.waitFor(`() => location.pathname.includes('login.html')`, 8000);
    assert((await cdp.eval('location.pathname')).includes('login.html'), 'Direct /practice.html while logged out redirects to /login.html');

    // TEST 2: Registration via Signup UI -> Dashboard
    console.log('\n--- CHROME TEST 2: Signup UI -> Dashboard ---');
    await cdp.navigate('http://localhost:3000/signup.html');
    await cdp.eval(`(() => {
      document.getElementById('signupName').value = 'Chrome Live User';
      document.getElementById('signupEmail').value = ${JSON.stringify(uniqueEmail)};
      document.getElementById('signupPassword').value = ${JSON.stringify(pw)};
      document.getElementById('signupConfirmPassword').value = ${JSON.stringify(pw)};
      document.getElementById('signupSubmitBtn').click();
    })()`);
    await cdp.waitFor(`() => location.pathname.includes('dashboard.html')`, 15000);
    await new Promise(r => setTimeout(r, 800));
    const dashState = await cdp.eval(`(() => {
      const rb = document.getElementById('retryBanner');
      const cs = rb ? getComputedStyle(rb).display : 'missing';
      return {
        path: location.pathname,
        navName: document.getElementById('navUserName')?.textContent,
        retryHidden: rb ? (rb.hidden && cs === 'none') : false,
        retryDisplay: cs
      };
    })()`);
    assert(dashState.path.includes('dashboard.html'), 'Signup redirected to /dashboard.html');
    assert(dashState.retryHidden, `Dashboard #retryBanner is hidden on load (display=${dashState.retryDisplay})`);
    assert(dashState.navName === 'Chrome', `Nav displays user name (${dashState.navName})`);

    // TEST 3: Navigate to Practice page, inspect UI, Voice support & Start Practice
    console.log('\n--- CHROME TEST 3: Practice Page Load & Start Practice ---');
    await cdp.eval(`document.querySelector('a[href="/practice.html"]').click()`);
    await cdp.waitFor(`() => location.pathname.includes('practice.html') && document.readyState === 'complete'`, 10000);
    await new Promise(r => setTimeout(r, 800));

    const practiceInit = await cdp.eval(`(() => {
      const rb = document.getElementById('retryBanner');
      const cs = rb ? getComputedStyle(rb).display : 'missing';
      const sw = document.getElementById('speechLiveWave');
      return {
        retryHidden: rb ? (rb.hidden && cs === 'none') : false,
        waveHidden: sw ? (sw.hidden && getComputedStyle(sw).display === 'none') : false,
        voiceStatus: document.getElementById('voiceProviderStatus')?.textContent,
        statusText: document.getElementById('statusMessage')?.textContent?.trim(),
        hasSpeechRec: !!(window.SpeechRecognition || window.webkitSpeechRecognition),
        hasSpeechSynth: 'speechSynthesis' in window,
        voicesCount: ('speechSynthesis' in window) ? window.speechSynthesis.getVoices().length : 0
      };
    })()`);
    assert(practiceInit.retryHidden, 'Practice page #retryBanner is hidden initially (bug fixed!)');
    assert(practiceInit.waveHidden, 'Practice page #speechLiveWave is hidden initially');
    console.log('  Initial #voiceProviderStatus:', practiceInit.voiceStatus);
    console.log('  Browser APIs -> SpeechRecognition:', practiceInit.hasSpeechRec, '| speechSynthesis:', practiceInit.hasSpeechSynth, '| voices:', practiceInit.voicesCount);

    // Select Daily mode + Start Practice
    await cdp.eval(`(() => {
      document.getElementById('conversationMode').value = 'daily';
      document.getElementById('sessionDuration').value = '5';
      document.getElementById('startButton').click();
    })()`);

    await cdp.waitFor(`() => document.getElementById('textInput') && !document.getElementById('textInput').disabled`, 10000);
    await new Promise(r => setTimeout(r, 3200));
    const afterStart = await cdp.eval(`(() => ({
      startBtnText: document.getElementById('startButton')?.textContent,
      timer: document.getElementById('timerDisplay')?.textContent,
      sendDisabled: document.getElementById('sendButton')?.disabled,
      textDisabled: document.getElementById('textInput')?.disabled,
      statusText: document.getElementById('statusMessage')?.textContent?.trim(),
      voiceStatus: document.getElementById('voiceProviderStatus')?.textContent,
      convCount: document.querySelectorAll('#conversation .message').length
    }))()`);
    assert(afterStart.startBtnText === 'End Practice', 'Start Practice toggled to End Practice');
    assert(!afterStart.sendDisabled && !afterStart.textDisabled, 'Send button and textInput enabled');
    assert(afterStart.timer !== '00:00', `Timer counting live (${afterStart.timer})`);
    console.log('  After start -> timer:', afterStart.timer, '| status:', afterStart.statusText);

    // TEST 4: Multi-turn Conversation + Grammar Errors + Context Recall in Chrome UI
    console.log('\n--- CHROME TEST 4: Live Multi-Turn Ollama Messages & Grammar Errors ---');
    const uiTurns = [
      'Hello! My name is Aarav, I live in Pune, and I want to practice speaking English confidently.',
      "Yesterday I go to college and meeted my professor. I am agree that he don't like late peoples.",
      'Can you remember my name and city from earlier in our conversation?'
    ];

    for (let i = 0; i < uiTurns.length; i++) {
      const msgText = uiTurns[i];
      const beforeCount = await cdp.eval(`document.querySelectorAll('#conversation .coach-message').length`);
      const beforeSysCount = await cdp.eval(`document.querySelectorAll('#conversation .system-message').length`);
      const t0 = Date.now();
      await cdp.eval(`(() => {
        const ti = document.getElementById('textInput');
        ti.value = ${JSON.stringify(msgText)};
        document.getElementById('sendButton').click();
      })()`);

      await cdp.waitFor(`() => document.querySelectorAll('#conversation .coach-message').length > ${beforeCount} && !document.getElementById('sendButton').disabled`, 60000, 300);
      const elapsed = Date.now() - t0;
      const turnInfo = await cdp.eval(`(() => {
        const coaches = [...document.querySelectorAll('#conversation .coach-message p')];
        const systems = [...document.querySelectorAll('#conversation .system-message p')].map(p => p.textContent);
        const rb = document.getElementById('retryBanner');
        return {
          reply: coaches[coaches.length - 1]?.textContent || '',
          retryVisible: rb ? (!rb.hidden || getComputedStyle(rb).display !== 'none') : false,
          systems,
          voiceStatus: document.getElementById('voiceProviderStatus')?.textContent
        };
      })()`);
      assert(!turnInfo.retryVisible, `Turn ${i + 1} did NOT trigger #retryBanner`);
      assert(turnInfo.systems.length === beforeSysCount, `Turn ${i + 1} produced zero new System error messages (existing notices: ${turnInfo.systems.join('; ')})`);
      assert(turnInfo.reply.length > 10, `Turn ${i + 1} displayed real AI response in ${elapsed}ms`);
      console.log(`  UI Turn ${i + 1} (${elapsed}ms) [${turnInfo.voiceStatus}]:`);
      console.log(`    AI: ${turnInfo.reply.replace(/\s+/g, ' ')}`);
      if (i === 2) {
        const rLower = turnInfo.reply.toLowerCase();
        assert(rLower.includes('aarav') && rLower.includes('pune'), 'UI Turn 3 remembered Aarav and Pune in Chrome!');
      }
    }

    // TEST 4B: Intentional Retry Banner & Recovery Verification
    console.log('\n--- CHROME TEST 4B: Retry Banner & Message Preservation Recovery ---');
    const beforeRetryCoach = await cdp.eval(`document.querySelectorAll('#conversation .coach-message').length`);
    await cdp.eval(`(() => {
      window.__origFetch = window.fetch;
      let intercepted = false;
      window.fetch = function(url, opts) {
        if (!intercepted && String(url).includes('/api/chat')) {
          intercepted = true;
          return Promise.resolve(new Response(JSON.stringify({ success: false, message: 'Simulated temporary network glitch' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' }
          }));
        }
        return window.__origFetch.apply(this, arguments);
      };
      const ti = document.getElementById('textInput');
      ti.value = 'Please help me practice asking polite questions in English.';
      document.getElementById('sendButton').click();
    })()`);
    await cdp.waitFor(`() => { const rb = document.getElementById('retryBanner'); return rb && !rb.hidden && getComputedStyle(rb).display !== 'none'; }`, 10000);
    const retryBannerText = await cdp.eval(`document.getElementById('retryErrorMessage')?.textContent`);
    assert(retryBannerText.includes('Simulated temporary network glitch'), `Retry banner surfaced actual error (${retryBannerText})`);
    await cdp.eval(`(() => { if (window.__origFetch) window.fetch = window.__origFetch; document.getElementById('retryButton').click(); })()`);
    await cdp.waitFor(`() => document.querySelectorAll('#conversation .coach-message').length > ${beforeRetryCoach} && !document.getElementById('sendButton').disabled`, 60000, 300);
    const retryHiddenAfter = await cdp.eval(`(() => { const rb = document.getElementById('retryBanner'); return rb && rb.hidden && getComputedStyle(rb).display === 'none'; })()`);
    assert(retryHiddenAfter, 'Clicking #retryButton succeeded and hid #retryBanner');

    // TEST 5: Complete Session, Report Modal, 5-Min Persistence & Yesterday-vs-Today Comparison in Chrome
    console.log('\n--- CHROME TEST 5: Complete Session, Summary Modal & Refresh Persistence ---');
    const preEndTimer = await cdp.eval(`document.getElementById('timerDisplay')?.textContent`);
    console.log('  Timer at End Practice click:', preEndTimer);
    await cdp.eval(`document.getElementById('startButton').click()`);

    await cdp.waitFor(`() => { const m = document.getElementById('sessionSummaryModal'); return m && !m.hidden && getComputedStyle(m).display !== 'none'; }`, 45000, 300);
    const modalSummary = await cdp.eval(`document.getElementById('sessionSummaryModal').innerText`);
    console.log('  Session Summary Modal Content:\n' + modalSummary.split('\n').map(l => '    ' + l).join('\n'));
    const modalUpper = modalSummary.toUpperCase();
    assert(modalUpper.includes('OVERALL') && modalUpper.includes('GRAMMAR') && modalUpper.includes('WPM'), 'Summary modal displays real scores & WPM');
    assert(modalUpper.includes('NOT MEASURED'), 'Summary modal honestly marks Pronunciation as Not measured without real audio');
    assert(!modalUpper.includes('USEFUL TIP') && !modalUpper.includes('EXCELLENT OVERALL FEEDBACK'), 'Summary modal contains real feedback without prompt placeholders');

    // Seed a real 5-minute Yesterday session via authenticated POST /api/practice & verify Today-vs-Yesterday Comparison in UI
    console.log('\n--- CHROME TEST 5B: Yesterday vs Today & 5-Minute Session Comparison in Dashboard UI ---');
    const yRes = await cdp.eval(`(async () => {
      const tok = localStorage.getItem('speakmate_token_v2');
      const now = Date.now();
      const yStart = new Date(now - 24 * 60 * 60 * 1000);
      const yEnd = new Date(yStart.getTime() + 300000);
      const r1 = await fetch('/api/practice', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + tok },
        body: JSON.stringify({
          sessionId: 'chrome_yesterday_5m_' + now,
          startTime: yStart.toISOString(),
          endTime: yEnd.toISOString(),
          durationSeconds: 300,
          completed: true,
          mode: 'daily',
          overallScore: 60,
          grammarScore: 55,
          vocabularyScore: 62,
          fluencyScore: 60,
          communicationScore: 63,
          sentenceFormationScore: 60,
          responses: 5,
          transcript: ['Yesterday I go to market and buyed some fruits.']
        })
      });
      return r1.status;
    })()`);
    assert(yRes === 201, 'Saved real 5-minute (300s) Yesterday session into MongoDB');

    await cdp.navigate('http://localhost:3000/progress.html');
    await cdp.waitFor(`() => document.querySelectorAll('#progressHistory .history-row').length >= 2`, 15000);
    // Reload to verify persistence
    await cdp.send('Page.reload');
    await cdp.waitFor(`() => document.readyState === 'complete' && document.querySelectorAll('#progressHistory .history-row').length >= 2`, 15000);
    await new Promise(r => setTimeout(r, 900));

    const progressState = await cdp.eval(`(() => ({
      streak: document.getElementById('currentStreak')?.textContent,
      minutes: document.getElementById('totalMinutes')?.textContent,
      avgScore: document.getElementById('averageScoreBadge')?.textContent,
      compToday: document.getElementById('compTodayScore')?.textContent,
      compYesterday: document.getElementById('compYesterdayScore')?.textContent,
      impBadge: document.getElementById('improvementBadge')?.textContent,
      compMsg: document.getElementById('comparisonMessage')?.textContent,
      historyRows: [...document.querySelectorAll('#progressHistory .history-row')].map(r => r.innerText.replace(/\\s+/g, ' ')),
      chartHasInstance: !!(window.Chart && Chart.getChart && Chart.getChart('progressChart'))
    }))()`);
    console.log('  After browser reload /progress.html:', JSON.stringify(progressState));
    assert(progressState.historyRows.length >= 2, 'Both Yesterday & Today sessions persist in /progress.html after browser reload');
    assert(progressState.chartHasInstance, 'Chart.js progress graph rendered cleanly from DB');
    assert(progressState.compYesterday === '60/100' && progressState.compToday.endsWith('/100'), `Today (${progressState.compToday}) vs Yesterday (${progressState.compYesterday}) comparison displayed in UI`);
    assert(progressState.impBadge.includes('%'), `Improvement badge shows real calculated percentage (${progressState.impBadge})`);
    assert(progressState.streak === '2 days', `Streak updated to 2 days (${progressState.streak})`);
    assert(Number(progressState.minutes) >= 5.2, `Total minutes reflects >= 5.2 min (${progressState.minutes})`);

    // Visit /history.html as well
    await cdp.navigate('http://localhost:3000/history.html');
    await cdp.waitFor(`() => document.querySelectorAll('#historyList .history-item').length >= 2`, 10000);
    assert((await cdp.eval(`document.querySelectorAll('#historyList .history-item').length`)) >= 2, '/history.html renders real saved session items');

    // Profile & Vocabulary check
    await cdp.navigate('http://localhost:3000/profile.html');
    await cdp.waitFor(`() => (document.getElementById('profileDisplayName')?.textContent || '').includes('Chrome Live User')`, 10000);
    const profState = await cdp.eval(`(() => ({
      name: document.getElementById('profileDisplayName')?.textContent,
      email: document.getElementById('profileDisplayEmail')?.textContent,
      completed: document.getElementById('profCompletedSessions')?.textContent,
      totalTime: document.getElementById('profTotalTime')?.textContent,
      avg: document.getElementById('profAvgScore')?.textContent
    }))()`);
    console.log('  Profile page state:', JSON.stringify(profState));
    assert(profState.email === uniqueEmail && profState.completed === '2', 'Profile reflects accurate user and 2 completed sessions');

    await cdp.navigate('http://localhost:3000/vocabulary.html');
    await new Promise(r => setTimeout(r, 800));
    const vocabTotal = await cdp.eval(`document.getElementById('vocabTotalCount')?.textContent`);
    console.log('  Vocabulary bank total words:', vocabTotal);

    // TEST 6: Logout -> Blocked Dashboard -> Re-login -> User History Intact
    console.log('\n--- CHROME TEST 6: Logout, Guard Block & Re-Login ---');
    await cdp.eval(`document.querySelector('.logout-nav-btn').click()`);
    await cdp.waitFor(`() => location.pathname.includes('login.html')`, 10000);
    assert((await cdp.eval('location.search')).includes('logged_out=true'), 'Logout redirected to /login.html?logged_out=true');

    await cdp.navigate('http://localhost:3000/dashboard.html');
    await cdp.waitFor(`() => location.pathname.includes('login.html')`, 8000);
    assert((await cdp.eval('location.pathname')).includes('login.html'), 'Accessing /dashboard.html after logout redirects back to /login.html');

    await cdp.eval(`(() => {
      document.getElementById('loginEmail').value = ${JSON.stringify(uniqueEmail)};
      document.getElementById('loginPassword').value = ${JSON.stringify(pw)};
      document.getElementById('loginSubmitBtn').click();
    })()`);
    await cdp.waitFor(`() => location.pathname.includes('dashboard.html') && document.querySelectorAll('#progressHistory .history-row').length > 0`, 15000);
    const reLoginHistory = await cdp.eval(`document.querySelectorAll('#progressHistory .history-row').length`);
    assert(reLoginHistory >= 1, 'Re-login restores user-specific history on dashboard');

    console.log('\n--- CHROME DEVTOOLS CONSOLE & NETWORK SUMMARY ---');
    const unexpectedConsoleErrors = cdp.consoleErrors.filter(e => !e.includes('Simulated temporary network glitch'));
    console.log('  Expected simulated errors (Test 4B):', cdp.consoleErrors.length - unexpectedConsoleErrors.length);
    console.log('  Unexpected console errors:', unexpectedConsoleErrors.length ? unexpectedConsoleErrors : 'NONE');
    console.log('  Uncaught page exceptions:', cdp.pageErrors.length ? cdp.pageErrors : 'NONE');
    console.log('  Failed network loads:', cdp.failedRequests.length ? cdp.failedRequests : 'NONE');
    console.log('  HTTP >= 400 responses:', cdp.httpErrors.length ? cdp.httpErrors : 'NONE');

    assert(unexpectedConsoleErrors.length === 0, 'Zero unexpected Chrome console errors');
    assert(cdp.pageErrors.length === 0, 'Zero uncaught Chrome page exceptions');
    assert(cdp.httpErrors.length === 0, 'Zero HTTP >= 400 errors during full browser session');

    console.log('\n✅ ALL CHROME BROWSER (CDP) UI E2E TESTS PASSED!');
  } finally {
    if (cdp) cdp.close();
    try { chrome.kill(); } catch (_) {}
    await new Promise(r => setTimeout(r, 500));
    try { fs.rmSync(USER_DATA_DIR, { recursive: true, force: true }); } catch (_) {}
  }
}

main().catch(err => {
  console.error('❌ Chrome E2E Failed:', err);
  process.exit(1);
});
