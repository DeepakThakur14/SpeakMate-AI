document.addEventListener('DOMContentLoaded', () => {
  'use strict';

  const $ = id => document.getElementById(id);
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  const recognition = SpeechRecognition ? new SpeechRecognition() : null;
  const browserSttSupported = !!recognition;
  const browserTtsSupported = ('speechSynthesis' in window) && typeof SpeechSynthesisUtterance !== 'undefined';
  const isVoiceSecureContext = () => {
    if (typeof window === 'undefined') return false;
    if (window.isSecureContext) return true;
    const h = String(window.location?.hostname || '').toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1';
  };

  const TOKEN_KEY = 'speakmate_token_v2';
  const getToken = () => (window.SpeakMateAPI && typeof window.SpeakMateAPI.getToken === 'function' && window.SpeakMateAPI.getToken())
    || localStorage.getItem(TOKEN_KEY)
    || token
    || '';
  let token = (window.SpeakMateAPI && typeof window.SpeakMateAPI.getToken === 'function' && window.SpeakMateAPI.getToken())
    || localStorage.getItem(TOKEN_KEY)
    || '';
  let user = null;
  let authMode = 'login';
  let active = false;
  let listening = false;
  let processing = false;
  let micBlocked = false;

  // Real-time session timing (supports planned duration or unlimited)
  let sessionSeconds = 0;
  let timer = null;
  let startedAt = 0;
  let pausedAt = 0;
  let pausedTotalMs = 0;
  let paused = false;
  let history = [];
  let transcript = [];
  let responses = 0;
  let selectedMode = 'free';
  let plannedDurationMinutes = 10; // 0 = unlimited
  let speakingSecondsAccum = 0;
  let lastSpeechTick = 0;
  let confidenceSamples = [];
  // Server-side audio capture (for STT + pronunciation)
  let mediaRecorder = null;
  let audioChunks = [];
  let mediaStream = null;
  let lastRecordedBlob = null;
  // Voice provider config (browser-first reliable fallback)
  // Modes: 'auto' | 'browser' | 'server'
  let sttMode = localStorage.getItem('speakmate_stt_mode') || 'auto';
  let ttsMode = localStorage.getItem('speakmate_tts_mode') || 'auto';
  let serverSttAvailable = true; // flipped false on quota/config failure
  let serverTtsAvailable = true; // flipped false on quota/config failure
  let activeSttProvider = 'none'; // browser | server | none
  let activeTtsProvider = 'none'; // browser | server | none
  let aiProviderName = 'unknown';

  // Real-time continuous speech detection state
  let accumulatedTranscript = '';
  let lastInterimTranscript = '';
  let silenceTimer = null;
  const SILENCE_THRESHOLD_MS = 1600; // 1.6s natural pause allows thinking without premature cut-off
  let isSpeaking = false;
  let isAiSpeaking = false;
  let recognitionStarting = false;
  let recognitionActive = false;
  let recognitionStopping = false;
  let recognitionStopGuardTimer = null;
  let recognitionEndWaiters = [];
  let recognitionNetworkFailures = 0;
  let restartRecognitionAfterEnd = false;
  let voicePopulatingInput = false;
  let lastSentText = '';
  let lastSentAt = 0;
  let lastPendingMessage = '';

  // Analytics state
  const userTimezone = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch (_) {
      return 'UTC';
    }
  })();

  let progressChart = null;
  let activeRange = '7d';
  let activeMetric = 'all';
  let currentDailyData = null;
  let currentReportDate = '';

  const resolveFallbackApiUrl = (ep) => {
    if (window.SpeakMateAPI && typeof window.SpeakMateAPI.buildUrl === 'function') {
      return window.SpeakMateAPI.buildUrl(ep);
    }
    const clean = String(ep || '').replace(/^\/+/, '').replace(/^api\//, '');
    const cfgBase = (window.SPEAKMATE_CONFIG && window.SPEAKMATE_CONFIG.API_BASE_URL)
      ? String(window.SPEAKMATE_CONFIG.API_BASE_URL).trim().replace(/\/+$/, '')
      : '';
    if (!cfgBase) return '/api/' + clean;
    return cfgBase.endsWith('/api') ? `${cfgBase}/${clean}` : `${cfgBase}/api/${clean}`;
  };

  const api = async (url, options = {}) => {
    // Normalize endpoint to avoid double /api/api when callers pass '/api/...'
    let endpoint = String(url || '');
    if (!endpoint.startsWith('http')) {
      if (endpoint.startsWith('/')) endpoint = endpoint.slice(1);
      if (endpoint.startsWith('api/')) endpoint = endpoint.slice(4);
      endpoint = '/api/' + endpoint;
    }
    if (window.SpeakMateAPI && typeof window.SpeakMateAPI.request === 'function') {
      return window.SpeakMateAPI.request(endpoint, options);
    }
    const headers = {
      'Content-Type': 'application/json',
      'X-Timezone': userTimezone,
      ...(options.headers || {})
    };
    const t = localStorage.getItem(TOKEN_KEY) || token;
    if (t) headers.Authorization = `Bearer ${t}`;

    const response = await fetch(resolveFallbackApiUrl(endpoint), { ...options, headers, credentials: 'include' });
    const data = await response.json().catch(() => ({}));
    if (response.status === 401) {
      token = '';
      localStorage.removeItem(TOKEN_KEY);
      window.location.replace('/login.html?expired=true');
      throw new Error(data.message || 'Session expired. Please log in.');
    }
    if (!response.ok) throw new Error(data.message || `Request failed (${response.status})`);
    return data;
  };

  const clearRetryBanner = () => {
    const banner = $('retryBanner');
    if (banner) {
      banner.hidden = true;
      const errSpan = $('retryErrorMessage');
      if (errSpan) errSpan.textContent = '';
    }
  };

  const setStatus = (message, error = false) => {
    const el = $('statusMessage');
    if (el) {
      el.textContent = message;
      el.classList.toggle('error', !!error);
      el.style.color = error ? '#c0392b' : '';
    }
    if (!error) clearRetryBanner();
  };

  const showLiveTranscript = (text) => {
    const clean = String(text || '').trim();
    if (!clean) return;
    const input = $('textInput');
    if (input && (voicePopulatingInput || !input.value.trim())) {
      input.value = clean;
      voicePopulatingInput = true;
    }
    setStatus(`Listening... "${clean.slice(0, 120)}${clean.length > 120 ? '...' : ''}"`, false);
  };

  const formatDuration = seconds => {
    const s = Math.max(0, Math.floor(seconds || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const remS = s % 60;
    if (h > 0) {
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(remS).padStart(2, '0')}`;
    }
    return `${String(m).padStart(2, '0')}:${String(remS).padStart(2, '0')}`;
  };

  const renderTimer = (secs = 0) => {
    const text = formatDuration(secs);
    const display = $('timerDisplay') || document.querySelector('.timer span');
    if (display) display.textContent = text;
    const container = $('sessionTimerDisplay');
    if (container) container.classList.toggle('is-active', active);
  };

  function addMessage(role, text) {
    const item = document.createElement('div');
    const roleClass = role === 'You' ? 'user-message' : (role === 'System' ? 'system-message' : 'coach-message');
    item.className = `message ${roleClass}`;
    const label = document.createElement('strong');
    label.textContent = role;
    const p = document.createElement('p');
    p.textContent = text;
    item.append(label, p);
    const box = $('conversation');
    if (box) {
      box.append(item);
      box.scrollTop = box.scrollHeight;
    }
  }

  let currentAudio = null;

  function updateVoiceProviderStatus(note = '') {
    const el = $('voiceProviderStatus');
    const stt = !isVoiceSecureContext()
      ? 'HTTPS required for mic'
      : activeSttProvider === 'browser' ? 'Browser STT'
      : activeSttProvider === 'server' ? 'Server STT'
      : (browserSttSupported ? 'Browser STT ready' : (serverSttAvailable ? 'Server STT ready' : 'Text mode (STT unsupported)'));
    const tts = activeTtsProvider === 'browser' ? 'Browser TTS'
      : activeTtsProvider === 'server' ? 'Server TTS'
      : (browserTtsSupported ? 'Browser TTS ready' : (serverTtsAvailable ? 'Server TTS' : 'No TTS'));
    const ai = aiProviderName && aiProviderName !== 'unknown' ? ` | AI: ${aiProviderName}` : '';
    if (el) el.textContent = `Voice: ${stt} + ${tts}${ai}${note ? ' · ' + note : ''}`;
  }

  function detectVoiceSupport() {
    // Default to browser-first for reliability (works even when OpenAI quota exhausted)
    if (!['auto','browser','server'].includes(sttMode)) sttMode = 'auto';
    if (!['auto','browser','server'].includes(ttsMode)) ttsMode = 'auto';
    if (!isVoiceSecureContext()) {
      activeSttProvider = 'none';
    } else if (sttMode === 'auto') {
      activeSttProvider = browserSttSupported ? 'browser' : (serverSttAvailable ? 'server' : 'none');
    } else if (sttMode === 'browser') {
      activeSttProvider = browserSttSupported ? 'browser' : 'none';
    } else {
      activeSttProvider = 'server';
    }
    if (ttsMode === 'auto') activeTtsProvider = browserTtsSupported ? 'browser' : 'server';
    else if (ttsMode === 'browser') activeTtsProvider = browserTtsSupported ? 'browser' : 'none';
    else activeTtsProvider = 'server';
    updateVoiceProviderStatus();
  }

  async function refreshAiStatus() {
    try {
      const data = await api('/api/ai/status', { method: 'GET' });
      if (data?.ai) {
        aiProviderName = data.ai.provider || aiProviderName;
        // If server explicitly has no STT/TTS configured, mark unavailable (browser will be used)
        if (data.ai.supportsServerStt === false) serverSttAvailable = false;
        if (data.ai.supportsServerTts === false) serverTtsAvailable = false;
        // In auto mode, keep browser-first for reliability
        if (!isVoiceSecureContext()) activeSttProvider = 'none';
        else if (sttMode === 'auto') activeSttProvider = browserSttSupported ? 'browser' : (serverSttAvailable ? 'server' : 'none');
        if (ttsMode === 'auto') activeTtsProvider = browserTtsSupported ? 'browser' : (serverTtsAvailable ? 'server' : 'none');
        if (data.ai.configured === false) {
          const warnMsg = data.ai.keyValidationWarning || `AI provider (${aiProviderName}) is not configured cleanly.`;
          updateVoiceProviderStatus('AI setup required');
          if (!active) setStatus(warnMsg, true);
          return;
        }
        updateVoiceProviderStatus();
      }
    } catch (_) { /* non-critical */ }
  }

  function resolveRecognitionEndWaiters() {
    if (!recognitionEndWaiters.length) return;
    const waiters = recognitionEndWaiters.splice(0, recognitionEndWaiters.length);
    waiters.forEach(fn => { try { fn(); } catch (_) {} });
  }

  function waitForRecognitionEnd(timeoutMs = 450) {
    if (!recognitionActive && !recognitionStarting && !listening) {
      return Promise.resolve();
    }
    return new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(t);
        resolve();
      };
      const t = setTimeout(finish, timeoutMs);
      recognitionEndWaiters.push(finish);
    });
  }

  function stopRecognitionSafely(mode = 'abort') {
    clearTimeout(recognitionStopGuardTimer);
    if (!recognition || (!listening && !recognitionActive && !recognitionStarting)) {
      recognitionStopping = false;
      resolveRecognitionEndWaiters();
      return;
    }
    recognitionStopping = true;
    restartRecognitionAfterEnd = false;
    try {
      if (mode === 'stop') recognition.stop();
      else recognition.abort();
    } catch (_) {
      recognitionStopping = false;
      recognitionStarting = false;
      recognitionActive = false;
      listening = false;
      resolveRecognitionEndWaiters();
      return;
    }
    recognitionStopGuardTimer = setTimeout(() => {
      recognitionStopGuardTimer = null;
      const shouldRestart = restartRecognitionAfterEnd;
      recognitionStopping = false;
      recognitionStarting = false;
      recognitionActive = false;
      listening = false;
      isSpeaking = false;
      restartRecognitionAfterEnd = false;
      resolveRecognitionEndWaiters();
      controls();
      if (shouldRestart && active && !processing && !isAiSpeaking && !paused && !micBlocked) {
        startListening();
      }
    }, 600);
  }

  function stopCurrentAudio() {
    if (currentAudio) { try { currentAudio.pause(); currentAudio.src=''; } catch(_){} currentAudio = null; }
    if ('speechSynthesis' in window) { try { speechSynthesis.cancel(); } catch(_){} }
  }

  function speakWithBrowser(text) {
    return new Promise(resolve => {
      if (!active) { resolve(); return; }
      if (!browserTtsSupported) {
        setStatus('Voice output is unavailable in this browser. Text response is shown above.', false);
        if (active && !processing && !paused && !micBlocked) startListening();
        resolve();
        return;
      }
      try { speechSynthesis.cancel(); } catch (_) {}
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'en-US';
      u.rate = 0.95;
      activeTtsProvider = 'browser';
      updateVoiceProviderStatus();

      let settled = false;
      let started = false;
      let startWatchdog = null;
      let finishWatchdog = null;

      const finish = (statusNote = '') => {
        if (settled) return;
        settled = true;
        clearTimeout(startWatchdog);
        clearTimeout(finishWatchdog);
        isAiSpeaking = false;
        controls();
        if (active && !processing && !paused) {
          if (statusNote) {
            setStatus(statusNote);
          } else if (browserSttSupported && !micBlocked) {
            setStatus('Your turn — speak naturally in English or type your reply.');
          } else {
            setStatus('Your turn — type your message below.');
          }
          if (!micBlocked && (browserSttSupported || serverSttAvailable)) {
            setTimeout(() => {
              if (active && !processing && !paused && !isAiSpeaking && !listening && !micBlocked) {
                startListening();
              }
            }, 220);
          }
        }
        resolve();
      };

      u.onstart = () => {
        started = true;
        clearTimeout(startWatchdog);
        isAiSpeaking = true;
        stopRecognitionSafely('abort');
        controls();
        setStatus('SpeakMate AI is speaking (browser voice)...');
        finishWatchdog = setTimeout(() => finish(), Math.max(12000, text.length * 180));
      };
      u.onend = () => finish();
      u.onerror = () => finish('Browser voice playback unavailable. You can read the reply and continue.');

      // If browser blocks TTS autoplay or has no audio output device, release lock quickly instead of freezing mic
      startWatchdog = setTimeout(() => {
        if (!started) {
          try { speechSynthesis.cancel(); } catch (_) {}
          finish();
        }
      }, 2200);

      try {
        speechSynthesis.speak(u);
      } catch (_) {
        finish();
      }
    });
  }

  async function speakWithServerTts(text) {
    let blob;
    if (window.SpeakMateAPI && typeof window.SpeakMateAPI.speechTts === 'function') {
      blob = await window.SpeakMateAPI.speechTts(text);
    } else {
      const t = getToken();
      const res = await fetch(resolveFallbackApiUrl('/api/speech/tts'), {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: `Bearer ${t}` } : {}) },
        body: JSON.stringify({ text: String(text || '').slice(0, 1000) })
      });
      if (!res.ok) {
        let msg = 'TTS failed';
        let code = '';
        try { const err = await res.json(); msg = err.message || msg; code = err.code || ''; } catch(_){}
        const err = new Error(msg);
        err.code = code; err.status = res.status;
        throw err;
      }
      blob = await res.blob();
    }
    const url = URL.createObjectURL(blob);
    return new Promise((resolve, reject) => {
      if (!active) { URL.revokeObjectURL(url); resolve(); return; }
      stopCurrentAudio();
      const audio = new Audio(url);
      currentAudio = audio;
      activeTtsProvider = 'server';
      updateVoiceProviderStatus();
      audio.onplay = async () => {
        isAiSpeaking = true;
        stopRecognitionSafely('abort');
        try { await stopAudioCapture(); } catch(_){}
        controls();
        setStatus('SpeakMate AI is speaking (server voice)...');
      };
      const cleanup = async () => { isAiSpeaking = false; if (currentAudio === audio) currentAudio = null; URL.revokeObjectURL(url); controls(); if (active && !processing && !paused) { try { await startAudioCapture(); } catch(_){} setStatus('Your turn - speak naturally, AI is listening...'); startListening(); } resolve(); };
      audio.onended = cleanup;
      audio.onerror = async () => { isAiSpeaking = false; if (currentAudio === audio) currentAudio = null; URL.revokeObjectURL(url); controls(); reject(new Error('Server audio playback failed')); };
      audio.play().catch((e) => { isAiSpeaking = false; if (currentAudio === audio) currentAudio = null; URL.revokeObjectURL(url); controls(); reject(e); });
    });
  }

  async function speak(text) {
    if (!active) return;
    const canServer = !!getToken() && serverTtsAvailable;
    const canBrowser = browserTtsSupported;
    const preferBrowser = ttsMode === 'browser' || (ttsMode === 'auto' && canBrowser);
    const preferServer = ttsMode === 'server';

    const tryServer = async () => {
      await speakWithServerTts(text);
    };
    const tryBrowser = async () => {
      await speakWithBrowser(text);
    };

    if (preferServer) {
      if (canServer) {
        try { await tryServer(); return; } catch (e) {
          console.warn('Server TTS unavailable, falling back to browser voice:', e.message);
          serverTtsAvailable = (e.status !== 503 && e.code !== 'tts_quota_exhausted' && e.code !== 'tts_unavailable') ? serverTtsAvailable : false;
          updateVoiceProviderStatus(serverTtsAvailable ? '' : 'server TTS unavailable, using browser');
        }
      }
      if (canBrowser) { await tryBrowser(); return; }
      setStatus('No voice output available. Text response is shown in chat.', true);
      if (active && !processing && !paused) startListening();
      return;
    }

    // Browser-first (default / auto)
    if (preferBrowser) {
      await tryBrowser();
      return;
    }

    // Auto fallback when browser not supported: try server then show text
    if (canServer) {
      try { await tryServer(); return; } catch (e) {
        console.warn('Server TTS unavailable and browser TTS unsupported:', e.message);
        serverTtsAvailable = false;
        updateVoiceProviderStatus('no voice output available');
      }
    }
    setStatus('No voice output available. Text response is shown in chat.', true);
    if (active && !processing && !paused) startListening();
  }

  function modeLabel(mode){
    const map={daily:'Daily Conversation',interview:'Interview Practice',college:'College Discussion',job:'Job Interview',travel:'Travel English',gk:'General Knowledge Discussion',free:'Free Conversation'};
    return map[mode] || 'Free Conversation';
  }

  function updateIndicators(){
    const u=$('userSpeakingIndicator');
    const a=$('aiSpeakingIndicator');
    if(u){ u.textContent = `User: ${isSpeaking ? 'speaking' : (listening ? 'listening' : 'idle')}`; u.className = 'indicator-dot ' + (isSpeaking ? 'on-user' : (listening ? 'on-listen' : '')); }
    if(a){ a.textContent = `AI: ${isAiSpeaking ? 'speaking' : (paused ? 'paused' : 'idle')}`; a.className = 'indicator-dot ' + (isAiSpeaking ? 'on-ai' : ''); }
  }

  function controls() {
    const startBtn = $('startButton');
    if (startBtn) {
      startBtn.textContent = active ? 'End Practice' : 'Start Practice';
      startBtn.classList.toggle('end-btn', active);
    }
    const pauseBtn = $('pauseButton');
    if (pauseBtn){ pauseBtn.disabled = !active; pauseBtn.textContent = paused ? 'Resume' : 'Pause'; }
    const stopBtn = $('stopButton');
    if (stopBtn){ stopBtn.disabled = !active; }

    if ($('micButton')) $('micButton').disabled = !active || processing || paused;
    if ($('sendButton')) $('sendButton').disabled = !active || processing || paused;
    if ($('textInput')) $('textInput').disabled = !active || processing || paused;
    const modeSel = $('conversationMode'); if (modeSel) modeSel.disabled = active;
    const durSel = $('sessionDuration'); if (durSel) durSel.disabled = active;

    const micText = $('micText');
    if (micText) {
      if (!active) micText.textContent = 'Start a practice session first';
      else if (paused) micText.textContent = 'Session paused - click Resume to continue';
      else if (processing) micText.textContent = 'AI Coach thinking...';
      else if (isAiSpeaking) micText.textContent = 'AI Coach speaking...';
      else if (!isVoiceSecureContext()) micText.textContent = 'Voice requires HTTPS (type below)';
      else if (micBlocked) micText.textContent = 'Microphone unavailable - allow mic & tap to retry';
      else if (getSttProvider() === 'none') micText.textContent = 'Voice STT unsupported in this browser - type below';
      else if (isSpeaking) micText.textContent = 'Listening to your voice... tap to send';
      else if (listening) micText.textContent = 'Listening... speak naturally (tap mic to send)';
      else micText.textContent = 'Tap to Speak';
    }

    const micBtn = $('micButton');
    if (micBtn) {
      micBtn.classList.toggle('is-listening', listening && !isSpeaking);
      micBtn.classList.toggle('is-speaking', isSpeaking);
    }
    updateIndicators();
  }

  function formatHumanDate(dateStr, includeWeekday = false) {
    if (!dateStr) return '';
    try {
      const [y, m, d] = dateStr.split('-').map(Number);
      const date = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
      return date.toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        weekday: includeWeekday ? 'short' : undefined,
        timeZone: 'UTC'
      });
    } catch (_) {
      return dateStr;
    }
  }

  function renderOrUpdateChart(data, metric) {
    if (!window.Chart) {
      console.warn('Chart.js is not loaded.');
      return;
    }

    const canvas = $('progressChart');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');

    const daily = data && Array.isArray(data.daily) ? data.daily : [];
    const hasAnyPractice = daily.some(d => d.hasPractice);

    const emptyState = $('chartEmptyState');
    if (emptyState) {
      emptyState.hidden = hasAnyPractice;
    }

    if (data && data.summary) {
      if ($('filterTotalDays')) $('filterTotalDays').textContent = data.summary.totalDays;
      if ($('filterPracticeDays')) $('filterPracticeDays').textContent = data.summary.daysWithPractice;
      if ($('filterTotalDuration')) $('filterTotalDuration').textContent = `${data.summary.totalSpeakingMinutes}m`;
      if ($('filterAvgScore')) $('filterAvgScore').textContent = data.summary.averageOverallScore != null ? `${data.summary.averageOverallScore}/100` : '—';
    }

    const labels = daily.map(d => formatHumanDate(d.date, daily.length <= 14));
    let datasets = [];
    let scalesConfig = {};

    if (metric === 'all') {
      datasets = [
        {
          label: 'Overall Score',
          data: daily.map(d => d.overallScore),
          borderColor: '#635bff',
          backgroundColor: 'rgba(99, 91, 255, 0.1)',
          borderWidth: 3,
          pointRadius: 4,
          pointHoverRadius: 6,
          pointBackgroundColor: '#635bff',
          tension: 0.25,
          spanGaps: false,
          yAxisID: 'y'
        },
        {
          label: 'Grammar',
          data: daily.map(d => d.grammarScore),
          borderColor: '#10b981',
          backgroundColor: 'transparent',
          borderWidth: 2,
          borderDash: [4, 4],
          pointRadius: 3,
          pointBackgroundColor: '#10b981',
          tension: 0.2,
          spanGaps: false,
          yAxisID: 'y'
        },
        {
          label: 'Vocabulary',
          data: daily.map(d => d.vocabularyScore),
          borderColor: '#f59e0b',
          backgroundColor: 'transparent',
          borderWidth: 2,
          borderDash: [4, 4],
          pointRadius: 3,
          pointBackgroundColor: '#f59e0b',
          tension: 0.2,
          spanGaps: false,
          yAxisID: 'y'
        },
        {
          label: 'Fluency',
          data: daily.map(d => d.fluencyScore),
          borderColor: '#0ea5e9',
          backgroundColor: 'transparent',
          borderWidth: 2,
          borderDash: [4, 4],
          pointRadius: 3,
          pointBackgroundColor: '#0ea5e9',
          tension: 0.2,
          spanGaps: false,
          yAxisID: 'y'
        },
        {
          label: 'Communication',
          data: daily.map(d => d.communicationScore),
          borderColor: '#8b5cf6',
          backgroundColor: 'transparent',
          borderWidth: 2,
          borderDash: [4, 4],
          pointRadius: 3,
          pointBackgroundColor: '#8b5cf6',
          tension: 0.2,
          spanGaps: false,
          yAxisID: 'y'
        },
        {
          type: 'bar',
          label: 'Duration (min)',
          data: daily.map(d => d.durationMinutes),
          backgroundColor: 'rgba(99, 91, 255, 0.2)',
          borderColor: 'rgba(99, 91, 255, 0.4)',
          borderWidth: 1,
          borderRadius: 4,
          yAxisID: 'y1'
        }
      ];

      scalesConfig = {
        y: {
          type: 'linear',
          display: true,
          position: 'left',
          min: 0,
          max: 100,
          title: { display: true, text: 'Score (0–100)', color: '#64748b', font: { size: 11, weight: 'bold' } },
          grid: { color: '#f1f5f9' },
          ticks: { color: '#64748b' }
        },
        y1: {
          type: 'linear',
          display: true,
          position: 'right',
          min: 0,
          title: { display: true, text: 'Duration (min)', color: '#64748b', font: { size: 11, weight: 'bold' } },
          grid: { drawOnChartArea: false },
          ticks: { color: '#64748b' }
        },
        x: {
          grid: { color: '#f8fafc' },
          ticks: { color: '#64748b', maxRotation: 45 }
        }
      };
    } else if (metric === 'overall') {
      datasets = [{
        label: 'Daily Overall Performance',
        data: daily.map(d => d.overallScore),
        borderColor: '#635bff',
        backgroundColor: 'rgba(99, 91, 255, 0.12)',
        fill: true,
        borderWidth: 3,
        pointRadius: 5,
        pointBackgroundColor: '#635bff',
        tension: 0.25,
        spanGaps: false
      }];
      scalesConfig = {
        y: { min: 0, max: 100, title: { display: true, text: 'Overall Score (0-100)' }, grid: { color: '#f1f5f9' } },
        x: { grid: { color: '#f8fafc' } }
      };
    } else if (metric === 'grammar') {
      datasets = [{
        label: 'Grammar Score',
        data: daily.map(d => d.grammarScore),
        borderColor: '#10b981',
        backgroundColor: 'rgba(16, 185, 129, 0.12)',
        fill: true,
        borderWidth: 3,
        pointRadius: 5,
        pointBackgroundColor: '#10b981',
        tension: 0.25,
        spanGaps: false
      }];
      scalesConfig = {
        y: { min: 0, max: 100, title: { display: true, text: 'Grammar Score (0-100)' }, grid: { color: '#f1f5f9' } },
        x: { grid: { color: '#f8fafc' } }
      };
    } else if (metric === 'vocabulary') {
      datasets = [{
        label: 'Vocabulary Score',
        data: daily.map(d => d.vocabularyScore),
        borderColor: '#f59e0b',
        backgroundColor: 'rgba(245, 158, 11, 0.12)',
        fill: true,
        borderWidth: 3,
        pointRadius: 5,
        pointBackgroundColor: '#f59e0b',
        tension: 0.25,
        spanGaps: false
      }];
      scalesConfig = {
        y: { min: 0, max: 100, title: { display: true, text: 'Vocabulary Score (0-100)' }, grid: { color: '#f1f5f9' } },
        x: { grid: { color: '#f8fafc' } }
      };
    } else if (metric === 'fluency') {
      datasets = [{
        label: 'Fluency Score',
        data: daily.map(d => d.fluencyScore),
        borderColor: '#0ea5e9',
        backgroundColor: 'rgba(14, 165, 233, 0.12)',
        fill: true,
        borderWidth: 3,
        pointRadius: 5,
        pointBackgroundColor: '#0ea5e9',
        tension: 0.25,
        spanGaps: false
      }];
      scalesConfig = {
        y: { min: 0, max: 100, title: { display: true, text: 'Fluency Score (0-100)' }, grid: { color: '#f1f5f9' } },
        x: { grid: { color: '#f8fafc' } }
      };
    } else if (metric === 'duration') {
      datasets = [{
        type: 'bar',
        label: 'Speaking Duration (minutes)',
        data: daily.map(d => d.durationMinutes),
        backgroundColor: '#635bff',
        borderRadius: 6
      }];
      scalesConfig = {
        y: { min: 0, title: { display: true, text: 'Duration (minutes)' }, grid: { color: '#f1f5f9' } },
        x: { grid: { color: '#f8fafc' } }
      };
    }

    if (progressChart) {
      progressChart.destroy();
    }

    progressChart = new Chart(ctx, {
      type: metric === 'duration' ? 'bar' : 'line',
      data: { labels, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: {
            display: true,
            position: 'top',
            labels: { boxWidth: 12, font: { size: 11, weight: '500' } }
          },
          tooltip: {
            backgroundColor: '#1e293b',
            titleFont: { size: 13, weight: 'bold' },
            padding: 10,
            cornerRadius: 8,
            callbacks: {
              title: items => {
                if (!items.length) return '';
                const idx = items[0].dataIndex;
                const item = daily[idx];
                return item ? `${item.date} (${formatHumanDate(item.date, true)})` : items[0].label;
              },
              afterBody: items => {
                if (!items.length) return '';
                const idx = items[0].dataIndex;
                const item = daily[idx];
                if (!item || !item.hasPractice) return ['Practice: None recorded'];
                return [
                  `Sessions: ${item.completedSessions} completed (${item.totalSessions} total)`,
                  `Practice time: ${item.durationMinutes} min (${item.durationSeconds}s)`
                ];
              }
            }
          }
        },
        scales: scalesConfig
      }
    });
  }

  async function fetchDailyProgress(isCustom = false) {
    const activeTok = getToken();
    if (!activeTok) {
      renderOrUpdateChart({ daily: [], summary: { totalDays: 0, daysWithPractice: 0, totalSpeakingMinutes: 0 } }, activeMetric);
      return;
    }

    try {
      let url = `/api/progress/daily?timezone=${encodeURIComponent(userTimezone)}`;
      if (isCustom) {
        const start = $('filterStartDate')?.value;
        const end = $('filterEndDate')?.value;
        if (!start || !end) {
          setStatus('Please select both start and end dates.', true);
          return;
        }
        url += `&range=custom&startDate=${start}&endDate=${end}`;
      } else {
        url += `&range=${encodeURIComponent(activeRange)}`;
      }

      const data = await api(url);
      currentDailyData = data;
      renderOrUpdateChart(data, activeMetric);
    } catch (e) {
      console.error('Error fetching daily progress:', e);
      setStatus(`Could not load daily progress: ${e.message}`, true);
    }
  }

  async function fetchComparison() {
    if (!getToken()) return;
    try {
      const data = await api(`/api/progress/comparison?timezone=${encodeURIComponent(userTimezone)}`);

      const setComp = (scoreId, countId, obj, label) => {
        const sEl = $(scoreId);
        const cEl = $(countId);
        if (sEl) sEl.textContent = obj && obj.score != null ? `${obj.score}/100` : '—';
        if (cEl) cEl.textContent = obj ? `${obj.sessionCount} session${obj.sessionCount === 1 ? '' : 's'}` : label;
      };

      setComp('compTodayScore', 'compTodaySessions', data.today, '0 sessions');
      setComp('compYesterdayScore', 'compYesterdaySessions', data.yesterday, '0 sessions');
      setComp('compWeeklyScore', 'compWeeklySessions', data.weeklyAverage, 'Last 7 days');
      setComp('compPrevWeekScore', 'compPrevWeekSessions', data.previousWeekAverage, 'Prior 7 days');
      setComp('compMonthlyScore', 'compMonthlySessions', data.monthlyAverage, 'Last 30 days');

      const badge = $('improvementBadge');
      if (badge) {
        badge.className = 'improvement-badge';
        if (!data.sufficientData || data.improvementPercentage == null) {
          badge.textContent = 'Not enough data to calculate improvement yet.';
          badge.classList.add('neutral');
        } else if (data.improvementPercentage > 0) {
          badge.textContent = `+${data.improvementPercentage}% improvement`;
          badge.classList.add('positive');
        } else if (data.improvementPercentage < 0) {
          badge.textContent = `${data.improvementPercentage}% change`;
          badge.classList.add('negative');
        } else {
          badge.textContent = 'Steady performance maintained';
          badge.classList.add('neutral');
        }
      }

      if ($('comparisonMessage') && data.message) {
        $('comparisonMessage').textContent = data.message;
      }
    } catch (e) {
      console.error('Error loading comparison:', e);
    }
  }

  async function fetchStreak() {
    if (!getToken()) return;
    try {
      const data = await api(`/api/progress/streak?timezone=${encodeURIComponent(userTimezone)}`);

      if ($('currentStreak')) {
        $('currentStreak').textContent = `${data.currentStreak} day${data.currentStreak === 1 ? '' : 's'}`;
      }
      if ($('longestStreak')) {
        $('longestStreak').textContent = `${data.longestStreak} day${data.longestStreak === 1 ? '' : 's'}`;
      }
      if ($('streakBadge')) {
        $('streakBadge').textContent = data.practicedToday
          ? 'Streak maintained today! 🔥'
          : 'Practice today to maintain streak!';
      }
      if ($('totalPracticeDays')) {
        $('totalPracticeDays').textContent = `${data.totalPracticeDays} active day${data.totalPracticeDays === 1 ? '' : 's'}`;
      }
    } catch (e) {
      console.error('Error loading streak:', e);
    }
  }

  async function fetchActivityTracker() {
    if (!getToken()) return;
    try {
      const data = await api(`/api/progress/activity?timezone=${encodeURIComponent(userTimezone)}`);
      const grid = $('activityGrid');
      const tooltip = $('activityTooltip');
      if (!grid) return;

      grid.replaceChildren();

      if ($('calendarSummaryDays')) {
        $('calendarSummaryDays').textContent = `${data.summary.totalDaysPracticed} days practiced`;
      }

      const days = data.days || [];
      days.forEach(d => {
        const cell = document.createElement('div');
        cell.className = `cal-cell level-${d.intensity}`;
        cell.dataset.date = d.date;
        cell.dataset.minutes = d.practiceMinutes;
        cell.dataset.sessions = d.completedSessions;

        cell.addEventListener('mouseenter', () => {
          if (!tooltip) return;
          const dtStr = formatHumanDate(d.date, true);
          tooltip.innerHTML = `<strong>${dtStr}</strong><br>${d.practiceMinutes > 0 ? `${d.practiceMinutes} min practiced (${d.completedSessions} completed sessions)` : 'No practice recorded'}`;
          tooltip.hidden = false;
          const rect = cell.getBoundingClientRect();
          tooltip.style.left = `${Math.min(window.innerWidth - 180, Math.max(10, rect.left - 60))}px`;
          tooltip.style.top = `${rect.top - 46}px`;
        });

        cell.addEventListener('mouseleave', () => {
          if (tooltip) tooltip.hidden = true;
        });

        grid.append(cell);
      });
    } catch (e) {
      console.error('Error loading activity tracker:', e);
    }
  }

  async function fetchDailyReport(dateStr = '') {
    if (!getToken()) return;
    try {
      let url = `/api/progress/report?timezone=${encodeURIComponent(userTimezone)}`;
      if (dateStr) url += `&date=${encodeURIComponent(dateStr)}`;

      const data = await api(url);

      currentReportDate = data.reportDate;
      const datePicker = $('reportDatePicker');
      if (datePicker && !datePicker.value) {
        datePicker.value = data.reportDate;
      }

      if ($('repSpeakingTime')) $('repSpeakingTime').textContent = data.totalSpeakingTime || '0m 0s';
      if ($('repCompletedSessions')) $('repCompletedSessions').textContent = `${data.completedSessions} session${data.completedSessions === 1 ? '' : 's'}`;
      if ($('repOverallScore')) $('repOverallScore').textContent = data.overallPerformanceScore != null ? `${data.overallPerformanceScore}/100` : '—';
      if ($('repRating')) $('repRating').textContent = data.performanceRating || 'No sessions';

      if ($('repGrammarScore')) $('repGrammarScore').textContent = data.averageGrammarScore != null ? `${data.averageGrammarScore}/100` : '—';
      if ($('repVocabScore')) $('repVocabScore').textContent = data.averageVocabularyScore != null ? `${data.averageVocabularyScore}/100` : '—';
      if ($('repFluencyScore')) $('repFluencyScore').textContent = data.averageFluencyScore != null ? `${data.averageFluencyScore}/100` : '—';
      if ($('repCommScore')) $('repCommScore').textContent = data.averageCommunicationScore != null ? `${data.averageCommunicationScore}/100` : '—';

      if ($('repRecommendedTopic')) {
        $('repRecommendedTopic').textContent = data.recommendedPracticeTopic || 'Daily conversational practice';
      }

      const mistakesBox = $('repMistakesList');
      if (mistakesBox) {
        mistakesBox.replaceChildren();
        if (data.mostCommonGrammarMistakes && data.mostCommonGrammarMistakes.length > 0) {
          data.mostCommonGrammarMistakes.forEach(m => {
            const card = document.createElement('div');
            card.className = 'rep-mistake-card';
            const orig = document.createElement('div');
            orig.className = 'rep-mistake-orig';
            orig.textContent = `Saying: "${m.original}"`;
            const corr = document.createElement('div');
            corr.className = 'rep-mistake-corr';
            corr.textContent = `Better: "${m.correction}"`;
            const exp = document.createElement('div');
            exp.className = 'rep-mistake-exp';
            exp.textContent = m.explanation;
            card.append(orig, corr, exp);
            mistakesBox.append(card);
          });
        } else {
          mistakesBox.innerHTML = '<p class="empty-note">No grammar mistakes recorded for this date.</p>';
        }
      }

      const vocabBox = $('repVocabList');
      if (vocabBox) {
        vocabBox.replaceChildren();
        if (data.newVocabularyLearned && data.newVocabularyLearned.length > 0) {
          data.newVocabularyLearned.forEach(v => {
            const card = document.createElement('div');
            card.className = 'rep-vocab-card';
            const w = document.createElement('div');
            w.className = 'rep-vocab-word';
            w.textContent = v.word;
            const desc = document.createElement('div');
            desc.className = 'rep-vocab-desc';
            desc.textContent = v.meaning || v.context || 'Practiced in conversation';
            card.append(w, desc);
            vocabBox.append(card);
          });
        } else {
          vocabBox.innerHTML = '<p class="empty-note">No new vocabulary recorded for this date.</p>';
        }
      }

      const impBox = $('repImprovementsList');
      if (impBox) {
        impBox.replaceChildren();
        if (data.areasNeedingImprovement && data.areasNeedingImprovement.length > 0) {
          data.areasNeedingImprovement.forEach(imp => {
            const item = document.createElement('div');
            item.className = 'rep-improve-item';
            item.textContent = imp;
            impBox.append(item);
          });
        } else {
          impBox.innerHTML = '<p class="empty-note">No practice feedback available for this date.</p>';
        }
      }
    } catch (e) {
      console.error('Error loading daily report:', e);
    }
  }

  async function logout() {
    if (window.speakmateLogout) {
      await window.speakmateLogout();
      return;
    }
    token = '';
    user = null;
    localStorage.removeItem(TOKEN_KEY);
    window.location.replace('/login.html?logged_out=true');
  }

  async function loadRecentSessions() {
    let sessions = [];
    if (getToken()) {
      try {
        const d = await api('/api/sessions');
        sessions = d.sessions || [];
      } catch (e) {
        if (e.status === 401 || e.message.toLowerCase().includes('session') || e.message.toLowerCase().includes('log in')) {
          await logout();
          return;
        }
      }
    }

    const totalSeconds = sessions.reduce((n, s) => n + (Number(s.durationSeconds) || ((Number(s.minutes) || 0) * 60)), 0);
    const totalMinutes = Math.round((totalSeconds / 60) * 10) / 10;
    const completedCount = sessions.filter(s => s.completed).length;

    if ($('totalMinutes')) $('totalMinutes').textContent = totalMinutes;
    if ($('totalSessionsSub')) $('totalSessionsSub').textContent = `${completedCount} completed sessions`;

    const completedScores = sessions.filter(s => s.completed && s.overallScore != null).map(s => s.overallScore);
    if ($('averageScoreBadge')) {
      if (completedScores.length > 0) {
        const avg = Math.round((completedScores.reduce((a, b) => a + b, 0) / completedScores.length) * 10) / 10;
        $('averageScoreBadge').textContent = `${avg}/100`;
      } else {
        $('averageScoreBadge').textContent = '—';
      }
    }

    const box = $('progressHistory');
    if (!box) return;
    box.replaceChildren();

    if (!sessions.length) {
      const p = document.createElement('p');
      p.className = 'empty-history';
      p.textContent = 'Your completed sessions will appear here.';
      box.append(p);
      return;
    }

    sessions.slice(0, 10).forEach(s => {
      const row = document.createElement('div');
      row.className = 'history-row';
      const date = document.createElement('span');
      date.textContent = new Date(s.startTime || s.createdAt || s.date).toLocaleString(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short'
      });

      const detail = document.createElement('strong');
      const durMins = s.durationSeconds ? Math.round((s.durationSeconds / 60) * 10) / 10 : s.minutes || 0;
      const scoreText = s.overallScore != null ? ` · Overall: ${s.overallScore}/100 (G:${s.grammarScore ?? '—'} V:${s.vocabularyScore ?? '—'} F:${s.fluencyScore ?? '—'})` : '';
      detail.textContent = `${durMins} min · ${s.responses || 0} responses · ${s.completed ? 'Completed' : 'Ended early'}${scoreText}`;

      row.append(date, detail);
      box.append(row);
    });
  }

  async function refreshAllAnalytics() {
    const hasAnalyticsView = !!document.querySelector('section.progress-section');
    if (!hasAnalyticsView || !getToken()) return;
    await Promise.all([
      fetchDailyProgress(),
      fetchComparison(),
      fetchStreak(),
      fetchActivityTracker(),
      fetchDailyReport(currentReportDate),
      loadRecentSessions()
    ]);
  }

  // =========================================================================
  // PRACTICE SESSION EXECUTION & REAL-TIME EVALUATION
  // =========================================================================

  function mapMicAccessError(err) {
    const name = String(err?.name || err?.code || '');
    if (name === 'insecure-context') {
      return 'Voice recording requires an HTTPS URL (or localhost). You can continue typing below.';
    }
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
      return 'Microphone permission denied. Allow mic access in your browser address bar, then tap the microphone button.';
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return 'No microphone detected. Connect a microphone and tap the mic button, or type your message below.';
    }
    if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
      return 'Microphone is in use by another app or tab. Close other audio apps and try again.';
    }
    return err?.message || 'Microphone access unavailable. You can type your message below.';
  }

  async function requestMicPermission(keepStream = false) {
    if (!isVoiceSecureContext()) {
      micBlocked = true;
      const err = new Error('Voice recording requires HTTPS (or localhost).');
      err.code = 'insecure-context';
      throw err;
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      if (browserSttSupported && !keepStream) {
        micBlocked = false;
        return null;
      }
      const err = new Error('Microphone access is not supported in this browser. Use Chrome or Edge, or type below.');
      err.code = 'unsupported';
      throw err;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      });
      micBlocked = false;
      if (keepStream) {
        mediaStream = stream;
        return stream;
      }
      // Release hardware stream immediately so browser SpeechRecognition has exclusive unblocked mic access
      stream.getTracks().forEach(t => { try { t.stop(); } catch (_) {} });
      return null;
    } catch (err) {
      micBlocked = true;
      const mapped = new Error(mapMicAccessError(err));
      mapped.name = err?.name || mapped.name;
      throw mapped;
    }
  }

  async function ensureMicStream() {
    if (mediaStream && mediaStream.active) return mediaStream;
    return await requestMicPermission(true);
  }

  async function startAudioCapture() {
    try {
      const stream = await ensureMicStream();
      audioChunks = [];
      lastRecordedBlob = null;
      const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus'
        : (MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : '');
      mediaRecorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      mediaRecorder.ondataavailable = (ev) => { if (ev.data && ev.data.size > 0) audioChunks.push(ev.data); };
      mediaRecorder.start(250); // collect chunks
      return true;
    } catch (e) {
      console.warn('Audio capture unavailable:', e.message);
      return false;
    }
  }

  function stopAudioCapture() {
    return new Promise((resolve) => {
      if (!mediaRecorder || mediaRecorder.state === 'inactive') { resolve(null); return; }
      mediaRecorder.onstop = () => {
        try {
          const type = mediaRecorder.mimeType || 'audio/webm';
          lastRecordedBlob = audioChunks.length ? new Blob(audioChunks, { type }) : null;
        } catch (_) { lastRecordedBlob = null; }
        resolve(lastRecordedBlob);
      };
      try { mediaRecorder.stop(); } catch (_) { resolve(null); }
    });
  }

  function stopStreamTracks() {
    if (mediaStream) {
      try {
        mediaStream.getTracks().forEach(t => { try { t.stop(); } catch (_) {} });
      } catch (_) {}
      mediaStream = null;
    }
  }

  async function transcribeAudioBlob(blob) {
    if (!blob || !blob.size) return null;
    if (window.SpeakMateAPI && typeof window.SpeakMateAPI.speechTranscribe === 'function') {
      return window.SpeakMateAPI.speechTranscribe(blob);
    }
    const t = getToken();
    const fd = new FormData();
    fd.append('audio', blob, 'speech.webm');
    const res = await fetch(resolveFallbackApiUrl('/api/speech/transcribe'), {
      method: 'POST',
      credentials: 'include',
      headers: t ? { Authorization: `Bearer ${t}` } : {},
      body: fd
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      const err = new Error(data.message || 'Transcription failed');
      err.status = res.status; err.code = data.code || '';
      throw err;
    }
    return data; // {transcript, avgConfidence, durationSeconds}
  }

  async function analyzePronunciationBlob(blob) {
    if (!blob || !blob.size) return null;
    if (window.SpeakMateAPI && typeof window.SpeakMateAPI.analyzePronunciation === 'function') {
      return window.SpeakMateAPI.analyzePronunciation(blob);
    }
    const t = getToken();
    const fd = new FormData();
    fd.append('audio', blob, 'speech.webm');
    const res = await fetch(resolveFallbackApiUrl('/api/pronunciation/analyze'), {
      method: 'POST',
      credentials: 'include',
      headers: t ? { Authorization: `Bearer ${t}` } : {},
      body: fd
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      const err = new Error(data.message || 'Pronunciation analysis failed');
      err.status = res.status; err.code = data.code || '';
      throw err;
    }
    return data;
  }

  function markServerSttUnavailable(err) {
    const quota = err && (err.status === 503 || err.code === 'stt_quota_exhausted' || err.code === 'stt_unavailable' || /quota|credit|insufficient/i.test(String(err.message||'')));
    if (quota) serverSttAvailable = false;
    if (sttMode === 'auto') {
      activeSttProvider = browserSttSupported ? 'browser' : (serverSttAvailable ? 'server' : 'none');
    }
    updateVoiceProviderStatus(quota ? 'server STT unavailable' : '');
    return quota;
  }

  function getSttProvider() {
    if (!isVoiceSecureContext()) return 'none';
    if (sttMode === 'browser') return browserSttSupported ? 'browser' : 'none';
    if (sttMode === 'server') return serverSttAvailable ? 'server' : (browserSttSupported ? 'browser' : 'none');
    // auto: prefer browser for reliability/quota-free operation
    if (browserSttSupported) return 'browser';
    if (serverSttAvailable) return 'server';
    return 'none';
  }

  async function evaluatePracticeTranscript() {
    const text = transcript.join('\n').trim();
    const avgConfidence = confidenceSamples.length ? (confidenceSamples.reduce((a,b)=>a+b,0)/confidenceSamples.length) : null;
    const payload = {
      transcript: text,
      durationSeconds: sessionSeconds,
      speakingSeconds: Math.max(1, Math.round(speakingSecondsAccum || sessionSeconds)),
      avgConfidence,
      mode: selectedMode
    };
    if (!text || text.length < 10) {
      return {
        overallScore: 0, grammarScore: 0, vocabularyScore: 0, fluencyScore: 0, communicationScore: 0,
        pronunciationScore: (window.__lastPronunciation && typeof window.__lastPronunciation.pronunciationScore === 'number') ? window.__lastPronunciation.pronunciationScore : null,
        pronunciationNote: (window.__lastPronunciation && window.__lastPronunciation.feedback) ? window.__lastPronunciation.feedback : 'Pronunciation not measured (no speech captured).',
        speakingSpeedWpm: 0, sentenceFormationScore: 0,
        mistakes: [], vocabularyLearned: [], strengths: [], improvements: ['Speak a few sentences so we can analyze your English.'],
        summary: 'No speech was detected in this session.', recommendedTopic: 'Basic sentence building and daily routines'
      };
    }
    try {
      const data = await api('/api/analyze', { method: 'POST', body: JSON.stringify(payload) }, true);
      const analysis = data.analysis || {};
      // Merge last audio pronunciation result if analyzer didn't get audio confidence
      if ((analysis.pronunciationScore == null) && window.__lastPronunciation && typeof window.__lastPronunciation.pronunciationScore === 'number') {
        analysis.pronunciationScore = window.__lastPronunciation.pronunciationScore;
        analysis.pronunciationNote = window.__lastPronunciation.feedback || analysis.pronunciationNote;
        if (typeof window.__lastPronunciation.speakingSpeedWpm === 'number' && !analysis.speakingSpeedWpm) {
          analysis.speakingSpeedWpm = window.__lastPronunciation.speakingSpeedWpm;
        }
        // recompute overall to include pronunciation
        const g=Number(analysis.grammarScore)||0, v=Number(analysis.vocabularyScore)||0, f=Number(analysis.fluencyScore)||0, c=Number(analysis.communicationScore)||0, s=Number(analysis.sentenceFormationScore)||0, p=Number(analysis.pronunciationScore)||0;
        analysis.overallScore = Math.round((g*0.2)+(v*0.15)+(f*0.15)+(c*0.15)+(s*0.15)+(p*0.2));
      }
      // If browser STT was used (no server audio confidence), be explicit that pronunciation wasn't audio-scored
      if (analysis.pronunciationScore == null) {
        analysis.pronunciationNote = analysis.pronunciationNote || (browserSttSupported ? 'Pronunciation audio-score unavailable in browser-only STT mode. Text/grammar/fluency were analyzed from your transcript.' : 'Pronunciation not measured (no audio confidence signal).');
      }
      return analysis;
    } catch (e) {
      console.warn('Analysis error:', e);
      const fallbackWpm = Math.round((text.split(/\s+/).filter(Boolean).length / Math.max(1, sessionSeconds)) * 60);
      return {
        overallScore: 0, grammarScore: 0, vocabularyScore: 0, fluencyScore: 0, communicationScore: 0,
        pronunciationScore: (window.__lastPronunciation && window.__lastPronunciation.pronunciationScore) ?? null,
        pronunciationNote: (window.__lastPronunciation && window.__lastPronunciation.feedback) || 'Analysis unavailable due to an error.',
        speakingSpeedWpm: fallbackWpm,
        sentenceFormationScore: 0,
        mistakes: [], vocabularyLearned: [], strengths: [], improvements: ['Could not analyze this session. Please try again.'],
        summary: 'Practice completed, but analysis could not be generated.', recommendedTopic: 'Daily English conversation practice'
      };
    }
  }
  function buildSessionPayload(analysis, auto = false) {
    const elapsed = sessionSeconds || Math.max(1, Math.floor((Date.now() - startedAt - pausedTotalMs) / 1000));
    const sessionId = (typeof crypto !== 'undefined' && crypto.randomUUID)
      ? crypto.randomUUID()
      : 'sm_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    const hasSpeech = Array.isArray(transcript) && transcript.join('').trim().length > 0;
    const completed = hasSpeech;

    const payload = {
      sessionId,
      startTime: new Date(startedAt || Date.now()).toISOString(),
      endTime: new Date().toISOString(),
      durationSeconds: Math.max(1, elapsed),
      completed,
      autoEnded: !!auto,
      responses,
      transcript: [...transcript],
      mode: selectedMode,
      plannedDurationMinutes: plannedDurationMinutes > 0 ? plannedDurationMinutes : null
    };

    if (completed && analysis) {
      payload.overallScore = analysis.overallScore;
      payload.grammarScore = analysis.grammarScore;
      payload.vocabularyScore = analysis.vocabularyScore;
      payload.fluencyScore = analysis.fluencyScore;
      payload.communicationScore = analysis.communicationScore;
      payload.pronunciationScore = analysis.pronunciationScore ?? null;
      payload.sentenceFormationScore = analysis.sentenceFormationScore ?? null;
      payload.speakingSpeedWpm = analysis.speakingSpeedWpm ?? null;
      payload.mistakes = Array.isArray(analysis.mistakes) ? analysis.mistakes : [];
      payload.vocabularyLearned = Array.isArray(analysis.vocabularyLearned) ? analysis.vocabularyLearned : [];
      payload.feedback = analysis.summary || '';
    }
    return payload;
  }

  function showSessionSummaryModal(analysis, session, saved) {
    let backdrop = $('sessionSummaryModal');
    if (!backdrop) {
      backdrop = document.createElement('div');
      backdrop.id = 'sessionSummaryModal';
      backdrop.className = 'modal-backdrop';
      backdrop.hidden = true;
      backdrop.addEventListener('click', e => {
        if (e.target === backdrop) backdrop.hidden = true;
      });
      document.body.appendChild(backdrop);
    }

    const modal = document.createElement('div');
    modal.className = 'session-summary-modal';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'modal-close';
    closeBtn.setAttribute('aria-label', 'Close summary');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => { backdrop.hidden = true; });

    const tag = document.createElement('p');
    tag.className = 'tagline';
    tag.textContent = saved ? 'SESSION SAVED TO MONGODB' : 'SESSION SUMMARY';

    const title = document.createElement('h2');
    title.textContent = session && session.completed ? 'Practice Performance Report' : 'Session Ended';

    const sub = document.createElement('p');
    sub.style.color = '#64748b';
    sub.style.fontSize = '14px';
    sub.style.marginTop = '4px';
    sub.textContent = `${modeLabel(session?.mode || selectedMode)} · Duration: ${formatDuration(session?.durationSeconds || 0)}`;

    const metricsGrid = document.createElement('div');
    metricsGrid.className = 'summary-metrics-grid';

    const metricItems = [
      ['Overall', analysis?.overallScore != null ? `${analysis.overallScore}/100` : '—'],
      ['Grammar', analysis?.grammarScore != null ? `${analysis.grammarScore}/100` : '—'],
      ['Vocabulary', analysis?.vocabularyScore != null ? `${analysis.vocabularyScore}/100` : '—'],
      ['Fluency', analysis?.fluencyScore != null ? `${analysis.fluencyScore}/100` : '—'],
      ['Communication', analysis?.communicationScore != null ? `${analysis.communicationScore}/100` : '—'],
      ['Sentences', analysis?.sentenceFormationScore != null ? `${analysis.sentenceFormationScore}/100` : '—'],
      ['Speed', analysis?.speakingSpeedWpm != null ? `${analysis.speakingSpeedWpm} WPM` : '—'],
      ['Pronunciation', analysis?.pronunciationScore != null ? `${analysis.pronunciationScore}/100` : 'Not measured']
    ];

    metricItems.forEach(([label, val]) => {
      const pill = document.createElement('div');
      pill.className = 'summary-metric-pill';
      const s = document.createElement('span');
      s.textContent = label;
      const st = document.createElement('strong');
      st.textContent = val;
      if (val === 'Not measured') st.style.fontSize = '13px';
      pill.append(s, st);
      metricsGrid.appendChild(pill);
    });

    modal.append(closeBtn, tag, title, sub, metricsGrid);

    if (analysis?.summary) {
      const sumBlock = document.createElement('div');
      sumBlock.className = 'summary-block';
      const h = document.createElement('h4');
      h.textContent = 'Coach Summary';
      const p = document.createElement('p');
      p.textContent = analysis.summary + (analysis.pronunciationScore == null && analysis.pronunciationNote ? ` (${analysis.pronunciationNote})` : '');
      sumBlock.append(h, p);
      modal.appendChild(sumBlock);
    }

    const mistakes = Array.isArray(analysis?.mistakes) ? analysis.mistakes : [];
    const mistakeBlock = document.createElement('div');
    mistakeBlock.className = 'summary-block';
    const mh = document.createElement('h4');
    mh.textContent = 'Grammar Mistakes & Corrections';
    mistakeBlock.appendChild(mh);
    if (mistakes.length) {
      const ul = document.createElement('ul');
      mistakes.forEach(m => {
        const li = document.createElement('li');
        li.textContent = `"${m.original || ''}" → "${m.correction || ''}"${m.explanation ? ` — ${m.explanation}` : ''}`;
        ul.appendChild(li);
      });
      mistakeBlock.appendChild(ul);
    } else {
      const mp = document.createElement('p');
      mp.textContent = 'No major grammatical mistakes detected in this session.';
      mistakeBlock.appendChild(mp);
    }
    modal.appendChild(mistakeBlock);

    const vocab = Array.isArray(analysis?.vocabularyLearned) ? analysis.vocabularyLearned : [];
    if (vocab.length) {
      const vBlock = document.createElement('div');
      vBlock.className = 'summary-block';
      const vh = document.createElement('h4');
      vh.textContent = 'Vocabulary Highlighted';
      const vul = document.createElement('ul');
      vocab.forEach(v => {
        const li = document.createElement('li');
        li.textContent = `${v.word || v}${v.meaning ? ` — ${v.meaning}` : ''}`;
        vul.appendChild(li);
      });
      vBlock.append(vh, vul);
      modal.appendChild(vBlock);
    }

    const imps = Array.isArray(analysis?.improvements) ? analysis.improvements : [];
    if (imps.length || analysis?.recommendedTopic) {
      const iBlock = document.createElement('div');
      iBlock.className = 'summary-block';
      const ih = document.createElement('h4');
      ih.textContent = 'Next Steps & Recommended Topic';
      const ul = document.createElement('ul');
      imps.forEach(imp => {
        const li = document.createElement('li');
        li.textContent = imp;
        ul.appendChild(li);
      });
      if (analysis?.recommendedTopic) {
        const li = document.createElement('li');
        li.textContent = `Recommended next topic: ${analysis.recommendedTopic}`;
        ul.appendChild(li);
      }
      iBlock.append(ih, ul);
      modal.appendChild(iBlock);
    }

    const actions = document.createElement('div');
    actions.className = 'summary-actions';
    const progressLink = document.createElement('a');
    progressLink.href = '/progress.html';
    progressLink.className = 'hero-btn-primary';
    progressLink.style.padding = '10px 20px';
    progressLink.style.fontSize = '14px';
    progressLink.textContent = 'View Progress Dashboard';

    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = 'secondary-action-btn';
    okBtn.style.padding = '10px 20px';
    okBtn.textContent = 'Done';
    okBtn.addEventListener('click', () => { backdrop.hidden = true; });

    actions.append(progressLink, okBtn);
    modal.appendChild(actions);

    backdrop.replaceChildren(modal);
    backdrop.hidden = false;
  }

  async function saveSession(sessionOrCompleted, analysis = null, elapsedSeconds = null) {
    let payload;
    if (sessionOrCompleted && typeof sessionOrCompleted === 'object') {
      payload = sessionOrCompleted;
    } else {
      const durationSeconds = elapsedSeconds || Math.max(1, Math.floor((Date.now() - startedAt - pausedTotalMs) / 1000));
      const sessionId = (typeof crypto !== 'undefined' && crypto.randomUUID)
        ? crypto.randomUUID()
        : 'sm_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
      payload = {
        sessionId,
        startTime: new Date(startedAt).toISOString(),
        endTime: new Date().toISOString(),
        durationSeconds,
        completed: Boolean(sessionOrCompleted),
        responses,
        transcript,
        mode: selectedMode,
        plannedDurationMinutes: plannedDurationMinutes > 0 ? plannedDurationMinutes : null
      };
      if (payload.completed && analysis) {
        payload.overallScore = analysis.overallScore;
        payload.grammarScore = analysis.grammarScore;
        payload.vocabularyScore = analysis.vocabularyScore;
        payload.fluencyScore = analysis.fluencyScore;
        payload.communicationScore = analysis.communicationScore;
        payload.pronunciationScore = analysis.pronunciationScore;
        payload.sentenceFormationScore = analysis.sentenceFormationScore;
        payload.speakingSpeedWpm = analysis.speakingSpeedWpm;
        payload.mistakes = analysis.mistakes;
        payload.vocabularyLearned = analysis.vocabularyLearned;
        payload.feedback = analysis.summary;
      }
    }

    let savedSession = null;
    if (getToken()) {
      try {
        const res = await api('/api/practice', { method: 'POST', body: JSON.stringify(payload) });
        savedSession = res.session || payload;
      } catch (e) {
        setStatus(`Session could not sync: ${e.message}`, true);
        return null;
      }
    }

    await refreshAllAnalytics();
    return savedSession;
  }

  async function endPractice(auto = false) {
    if (!active) return;
    active = false; paused = false;
    clearInterval(timer); timer = null;
    clearTimeout(silenceTimer); silenceTimer = null;
    clearTimeout(recognitionStopGuardTimer); recognitionStopGuardTimer = null;
    restartRecognitionAfterEnd = false;
    recognitionStarting = false;
    recognitionActive = false;
    recognitionStopping = false;
    recognitionNetworkFailures = 0;
    if (recognition) { try { recognition.abort(); } catch (_) { } }
    resolveRecognitionEndWaiters();
    listening = false; isSpeaking = false; isAiSpeaking = false; processing = false;
    stopCurrentAudio();
    try { await stopAudioCapture(); } catch (_) {}
    stopStreamTracks();

    // Flush any remaining captured voice text before finishing
    const trailingSpeech = (accumulatedTranscript + ' ' + lastInterimTranscript).trim();
    accumulatedTranscript = '';
    lastInterimTranscript = '';
    if (voicePopulatingInput && $('textInput')) {
      $('textInput').value = '';
    }
    voicePopulatingInput = false;
    if (trailingSpeech && trailingSpeech !== lastSentText) {
      transcript.push(trailingSpeech);
    }

    sessionSeconds = Math.max(1, Math.floor((Date.now() - startedAt - pausedTotalMs) / 1000));
    renderTimer(sessionSeconds);
    controls();
    if ($('sessionMetaText')) {
      $('sessionMetaText').textContent = `Completed ${formatDuration(sessionSeconds)} session`;
    }

    const text = transcript.join('\n').trim();
    if (!text) {
      clearRetryBanner();
      setStatus('No speech or messages were recorded, so this session was not saved as speaking practice.', true);
      showSessionSummaryModal({
        overallScore: 0, grammarScore: 0, vocabularyScore: 0, fluencyScore: 0, communicationScore: 0,
        pronunciationScore: null, pronunciationNote: 'Pronunciation not measured (no speech detected).',
        speakingSpeedWpm: 0, sentenceFormationScore: 0, mistakes: [], vocabularyLearned: [],
        strengths: [], improvements: ['Speak into your microphone or type messages so we can evaluate your English.'],
        summary: 'No speech was detected in this session.', recommendedTopic: 'Microphone check and short self-introduction'
      }, {
        sessionId: 'local_' + Date.now(), startTime: new Date(startedAt).toISOString(), endTime: new Date().toISOString(),
        durationSeconds: sessionSeconds, speakingSeconds: 0, completed: false, mode: selectedMode,
        plannedDurationMinutes, responses: 0, transcript: [], overallScore: 0, grammarScore: 0, vocabularyScore: 0,
        fluencyScore: 0, communicationScore: 0, pronunciationScore: null, pronunciationNote: 'Pronunciation not measured (no speech detected).',
        sentenceFormationScore: 0, speakingSpeedWpm: 0, mistakes: [], vocabularyLearned: [], feedback: 'No speech detected. Session not saved as speaking practice.', confidenceAvg: null
      }, null);
      renderTimer(0);
      return;
    }

    setStatus('Evaluating your speaking practice session...');

    const analysis = await evaluatePracticeTranscript();
    const session = buildSessionPayload(analysis, auto);
    if (!session.transcript || !session.transcript.length) session.completed = false;
    const saved = await saveSession(session);

    showSessionSummaryModal(analysis, session, saved);

    if (session.transcript.length) {
      const shortFeedback = `Your session is complete. Overall score ${session.overallScore} out of 100. ${analysis.pronunciationScore == null ? 'Pronunciation was not measured in this session.' : `Pronunciation score ${analysis.pronunciationScore}.`} Great effort.`;
      try { await speak(shortFeedback); } catch (_) {}
    }

    const completedOk = !!saved && !!(session.transcript && session.transcript.length);
    setStatus(completedOk ? 'Practice saved. Your dashboard and progress graphs are updated.' : (saved ? 'Session saved, but no speech was detected.' : 'Practice ended, but the session could not be saved to the server.'), !completedOk && !saved);
    renderTimer(0);
    listening = false; isSpeaking = false; processing = false; paused = false;
    controls();
  }

  async function startPractice() {
    if (!getToken()) {
      window.location.replace('/login.html?redirect=' + encodeURIComponent(window.location.pathname));
      return;
    }
    if (active) return;

    selectedMode = ($('conversationMode')?.value || 'free');
    const durRaw = parseInt($('sessionDuration')?.value || '10', 10);
    plannedDurationMinutes = Number.isFinite(durRaw) && durRaw >= 0 ? durRaw : 10;

    active = true;
    paused = false;
    pausedAt = 0;
    pausedTotalMs = 0;
    sessionSeconds = 0;
    responses = 0;
    history = [];
    transcript = [];
    confidenceSamples = [];
    window.__lastPronunciation = null;
    speakingSecondsAccum = 0;
    lastSpeechTick = 0;
    accumulatedTranscript = '';
    lastInterimTranscript = '';
    voicePopulatingInput = false;
    recognitionStarting = false;
    recognitionActive = false;
    recognitionStopping = false;
    restartRecognitionAfterEnd = false;
    lastSentText = '';
    lastSentAt = 0;
    lastPendingMessage = '';
    micBlocked = false;
    startedAt = Date.now();
    renderTimer(0);
    clearRetryBanner();
    if ($('speechLiveWave')) $('speechLiveWave').hidden = true;
    if ($('textInput')) $('textInput').value = '';
    if ($('conversation')) $('conversation').replaceChildren();
    clearInterval(timer);
    clearTimeout(silenceTimer);

    const startTimeStr = new Date(startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if ($('sessionMetaText')) $('sessionMetaText').textContent = `Started at ${startTimeStr}`;

    detectVoiceSupport();
    refreshAiStatus(); // async, non-blocking
    controls();

    // Proactively request browser microphone permission inside the Start Practice click gesture
    let micPermissionNote = '';
    const provider = getSttProvider();
    if (!isVoiceSecureContext()) {
      micBlocked = true;
      micPermissionNote = 'Voice recording requires HTTPS (or localhost). You can type your answers below.';
    } else if (provider === 'none') {
      micPermissionNote = 'Speech recognition requires Chrome or Edge (unsupported in this browser). You can type your answers below.';
    } else {
      try {
        await requestMicPermission(provider === 'server');
      } catch (permErr) {
        micPermissionNote = permErr.message;
        controls();
      }
    }
    const modePrompts = {
      daily: 'How was your day today? Tell me what you did.',
      interview: 'Let us practice an interview. Can you introduce yourself professionally?',
      college: 'Let us discuss college life. What are you studying and how is it going?',
      job: 'Welcome to this mock job interview. Tell me about yourself and the role you want.',
      travel: 'Imagine you are traveling. Where would you like to go, and what would you do there?',
      gk: 'Let us discuss a general topic. What is one recent news topic or idea you find interesting?',
      free: 'Hi, I am your speaking coach. What would you like to talk about today?'
    };
    const h3 = document.querySelector('.ai-area h3'); if (h3) h3.textContent = modePrompts[selectedMode] || modePrompts.free;
    const p = document.querySelector('.ai-message'); if (p) p.textContent = 'Take your time. Speak naturally. I will listen and respond.';

    const greeting = `Hello! Welcome to SpeakMate. ${modePrompts[selectedMode] || modePrompts.free}`;
    history.push({ role: 'assistant', content: greeting });
    addMessage('SpeakMate AI', greeting);
    if (micPermissionNote) {
      addMessage('System', micPermissionNote);
      updateVoiceProviderStatus('text mode');
      setStatus(micPermissionNote, true);
    } else {
      updateVoiceProviderStatus('session active');
      setStatus(`Practice started (${modeLabel(selectedMode)}). Speak or type your message below.`);
    }

    // Speak greeting; speakWithBrowser / speak automatically activates listening cleanly once finished
    speak(greeting).catch(e => {
      console.warn('Greeting voice failed:', e.message);
      if (active && !paused && !processing && !micBlocked) startListening();
    });

    timer = setInterval(() => {
      if (!active || paused) return;
      sessionSeconds = Math.floor((Date.now() - startedAt - pausedTotalMs) / 1000);
      renderTimer(sessionSeconds);
      if (plannedDurationMinutes > 0 && sessionSeconds >= plannedDurationMinutes * 60) {
        setStatus('Planned time reached. Ending session and generating your report...');
        endPractice(true);
      }
    }, 1000);
  }

  function togglePause() {
    if (!active) return;
    if (!paused) {
      paused = true; pausedAt = Date.now();
      clearTimeout(silenceTimer);
      stopRecognitionSafely('abort');
      listening = false; isSpeaking = false;
      stopCurrentAudio();
      isAiSpeaking = false;
      setStatus('Session paused. Click Resume to continue.');
    } else {
      pausedTotalMs += Date.now() - pausedAt;
      paused = false; pausedAt = 0;
      setStatus('Session resumed. Speak naturally.');
      if (!processing && !micBlocked) startListening();
    }
    controls();
  }

  async function sendToCoach(raw, recordedBlob = null, sttMeta = null, opts = {}) {
    const isRetry = !!(opts && opts.isRetry);
    const message = String(raw || '').trim();
    if (!active) { setStatus('Start a practice session before sending a message.', true); return; }
    if (!message || processing || paused) return;

    processing = true;
    lastSentText = message;
    lastSentAt = Date.now();
    lastPendingMessage = message;
    clearTimeout(silenceTimer);
    silenceTimer = null;
    clearRetryBanner();
    accumulatedTranscript = '';
    lastInterimTranscript = '';
    if (voicePopulatingInput && $('textInput')) {
      $('textInput').value = '';
    }
    voicePopulatingInput = false;
    restartRecognitionAfterEnd = false;

    // Stop active AI TTS and recognition so user turn processes cleanly
    stopCurrentAudio();
    isAiSpeaking = false;

    let blob = recordedBlob;
    if (!blob && mediaRecorder && mediaRecorder.state !== 'inactive') {
      try { blob = await stopAudioCapture(); } catch (_) {}
    }
    stopRecognitionSafely('abort');
    listening = false; isSpeaking = false; controls();

    if (!isRetry) {
      addMessage('You', message);
      transcript.push(message);
      history.push({ role: 'user', content: message });
      responses++;
    }
    setStatus('AI Coach is thinking...');

    if (sttMeta && typeof sttMeta.avgConfidence === 'number') {
      confidenceSamples.push(sttMeta.avgConfidence);
      if (confidenceSamples.length > 200) confidenceSamples.shift();
    }

    const activeTok = getToken();
    if (blob && activeTok && serverSttAvailable) {
      analyzePronunciationBlob(blob).then((r) => {
        if (r && typeof r.avgConfidence === 'number' && !(sttMeta && typeof sttMeta.avgConfidence === 'number')) {
          confidenceSamples.push(r.avgConfidence);
          if (confidenceSamples.length > 200) confidenceSamples.shift();
        }
        if (r && typeof r.pronunciationScore === 'number') {
          window.__lastPronunciation = r;
        }
      }).catch((e) => {
        markServerSttUnavailable(e);
      });
    }

    let replyText = '';
    try {
      const historyBeforeTurn = history.slice(0, -1);
      const data = await api('/api/chat', {
        method: 'POST',
        body: JSON.stringify({ message, history: historyBeforeTurn, mode: selectedMode })
      });

      replyText = String(data?.reply || '').trim();
      if (!replyText) throw new Error(data?.message || 'AI returned an empty response.');

      if (data?.provider) { aiProviderName = data.provider; updateVoiceProviderStatus(); }
      history.push({ role: 'assistant', content: replyText });
      addMessage('SpeakMate AI', replyText);
      lastPendingMessage = '';
      lastSentText = '';
      clearRetryBanner();

      const h3 = document.querySelector('.ai-area h3');
      if (h3) h3.textContent = 'Keep the conversation going';
      const p = document.querySelector('.ai-message');
      if (p) p.textContent = 'Listen to the feedback, then continue speaking naturally.';

      // Release turn processing lock before TTS playback so speak() can re-activate listening on finish
      processing = false;
      controls();

      try {
        await speak(replyText);
      } catch (ttsErr) {
        console.warn('TTS failed after successful chat reply:', ttsErr);
        setStatus('AI replied (text shown). Voice playback unavailable - you can continue speaking or typing.');
      }

      if (data?.fallback && !window.__fallbackNoticeShown) {
        window.__fallbackNoticeShown = true;
        addMessage('System', 'Note: backend is using rule-based fallback (AI_PROVIDER=fallback), not an LLM.');
      }
      if (active && !paused && getSttProvider() === 'server') {
        startAudioCapture().catch(() => {});
      }
    } catch (e) {
      console.error('Chat error:', e);
      if (replyText) {
        setStatus(`AI replied, but a follow-up step failed: ${e.message}`, true);
      } else {
        addMessage('System', `Could not reach AI: ${e.message}`);
        setStatus(`AI reply failed: ${e.message}. Your message is saved - click Retry.`, true);
        const banner = $('retryBanner');
        if (banner) {
          banner.hidden = false;
          const errSpan = $('retryErrorMessage');
          if (errSpan) errSpan.textContent = `Message not sent (${e.message}). Your message is saved - you can retry.`;
        }
        lastSentText = '';
      }
    } finally {
      processing = false;
      controls();
      if (active && !paused && !isAiSpeaking && !listening && !micBlocked && !recognitionActive && !recognitionStarting && isVoiceSecureContext() && getSttProvider() !== 'none') {
        setTimeout(() => {
          if (active && !processing && !paused && !isAiSpeaking && !listening && !micBlocked && !recognitionActive && !recognitionStarting) {
            startListening();
          }
        }, 250);
      }
    }
  }
  async function startListening() {
    if (!active || paused || processing || isAiSpeaking) return;

    if (!isVoiceSecureContext()) {
      micBlocked = true;
      updateVoiceProviderStatus('HTTPS required');
      setStatus('Voice recording requires an HTTPS URL (or localhost). Please type your message below.', true);
      controls();
      return;
    }

    const provider = getSttProvider();
    activeSttProvider = provider;
    updateVoiceProviderStatus();

    if (provider === 'browser' && recognition) {
      if (recognitionStopping) {
        restartRecognitionAfterEnd = true;
        return;
      }
      if (recognitionStarting || recognitionActive || listening) {
        restartRecognitionAfterEnd = false;
        return;
      }
      if (micBlocked) {
        try {
          await requestMicPermission(false);
        } catch (permErr) {
          setStatus(permErr.message, true);
          controls();
          return;
        }
      }
      micBlocked = false;
      recognitionStarting = true;
      restartRecognitionAfterEnd = false;
      setStatus('Listening (browser speech recognition)... speak naturally.');
      try {
        recognition.start();
      } catch (err) {
        recognitionStarting = false;
        if (err && err.name === 'InvalidStateError') {
          restartRecognitionAfterEnd = true;
          setTimeout(() => {
            if (restartRecognitionAfterEnd && active && !processing && !isAiSpeaking && !paused && !micBlocked && !recognitionActive && !listening) {
              restartRecognitionAfterEnd = false;
              startListening();
            }
          }, 300);
        } else {
          console.warn('recognition.start warning:', err?.message || err);
          setStatus('Could not start speech recognition. Tap the microphone button to retry or type below.', true);
        }
      }
      return;
    }

    // Server STT/manual recording mode (used when browser STT unsupported or explicitly selected)
    if (provider === 'server') {
      if (listening) return;
      try {
        await requestMicPermission(true);
      } catch (permErr) {
        setStatus(permErr.message, true);
        controls();
        return;
      }
      const capOk = await startAudioCapture();
      if (!capOk) {
        setStatus('Audio recorder could not start in this browser. Please type your message below.', true);
        controls();
        return;
      }
      listening = true; controls();
      setStatus(serverSttAvailable
        ? 'Recording audio — tap microphone to stop and send.'
        : 'Server transcription unavailable. Type your message, or use Chrome/Edge with speech recognition.', !serverSttAvailable);
      return;
    }

    listening = false; controls();
    setStatus('Speech recognition is not supported in this browser (use Chrome or Edge). Please type your message below.', true);
  }

  // Manual stop: stop recording, use browser transcript if present; else try server STT
  async function stopListeningAndSend() {
    if (!active || paused || processing) return;
    clearTimeout(silenceTimer);
    silenceTimer = null;
    restartRecognitionAfterEnd = false;

    const initialCaptured = (accumulatedTranscript + ' ' + lastInterimTranscript).trim();
    const initialTyped = (voicePopulatingInput && $('textInput')) ? $('textInput').value.trim() : '';

    let blob = null;
    try { blob = await stopAudioCapture(); } catch (_) {}
    const wasUsingRecognition = !!(recognition && (listening || recognitionActive || recognitionStarting));
    if (wasUsingRecognition) {
      const waitPromise = !initialCaptured ? waitForRecognitionEnd(450) : Promise.resolve();
      stopRecognitionSafely('stop');
      if (!initialCaptured) {
        await waitPromise;
      }
    }
    listening = false; isSpeaking = false; controls();

    const capturedVoiceText = (accumulatedTranscript + ' ' + lastInterimTranscript).trim();
    const typedVoiceText = (voicePopulatingInput && $('textInput')) ? $('textInput').value.trim() : '';
    const localText = capturedVoiceText || initialCaptured || typedVoiceText || initialTyped;

    accumulatedTranscript = '';
    lastInterimTranscript = '';
    if (voicePopulatingInput && $('textInput')) {
      $('textInput').value = '';
    }
    voicePopulatingInput = false;
    $('speechLiveWave')?.setAttribute('hidden', 'true');

    if (localText) {
      await sendToCoach(localText, blob);
      return;
    }

    // No browser transcript captured. Try server transcription only if available/selected.
    const provider = getSttProvider();
    if (blob && provider === 'server' && serverSttAvailable) {
      try {
        setStatus('Transcribing your speech on server...');
        activeSttProvider = 'server'; updateVoiceProviderStatus();
        const data = await transcribeAudioBlob(blob);
        if (data && typeof data.avgConfidence === 'number') {
          confidenceSamples.push(data.avgConfidence);
          if (confidenceSamples.length > 200) confidenceSamples.shift();
        }
        const text = (data && data.transcript ? data.transcript : '').trim();
        if (text) {
          await sendToCoach(text, blob, data);
          return;
        }
        setStatus('No speech detected in the recording. Please try again.', true);
      } catch (e) {
        const quota = markServerSttUnavailable(e);
        if (quota && browserSttSupported) {
          setStatus('Server transcription unavailable (OpenAI quota). Switched to browser speech recognition for next turn.', true);
        } else {
          setStatus(`Transcription error: ${e.message}. You can type your message instead.`, true);
        }
      }
    } else if (blob && !localText) {
      if (browserSttSupported) {
        setStatus('No speech text captured. Tap the microphone to speak again or type below.', true);
      } else {
        setStatus('No speech transcript available. Please type your message.', true);
      }
    } else {
      setStatus('Microphone paused. Tap the microphone button to speak again or type below.');
    }
  }

  if (recognition) {
    recognition.lang = 'en-US';
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      clearTimeout(recognitionStopGuardTimer);
      recognitionStopGuardTimer = null;
      recognitionStarting = false;
      recognitionActive = true;
      recognitionStopping = false;
      recognitionNetworkFailures = 0;
      listening = true;
      controls();
      setStatus('Listening… speak naturally in English.');
    };

    recognition.onresult = e => {
      if (!active || processing || isAiSpeaking || paused) return;
      recognitionNetworkFailures = 0;

      let currentInterim = '';
      for (let i = e.resultIndex; i < e.results.length; ++i) {
        const alt = e.results[i][0];
        const transcriptChunk = alt.transcript;
        if (typeof alt.confidence === 'number' && isFinite(alt.confidence)) {
          confidenceSamples.push(alt.confidence);
          if (confidenceSamples.length > 200) confidenceSamples.shift();
        }
        if (e.results[i].isFinal) {
          accumulatedTranscript += ' ' + transcriptChunk;
        } else {
          currentInterim += transcriptChunk;
        }
      }
      lastInterimTranscript = currentInterim.trim();

      const liveText = (accumulatedTranscript + ' ' + lastInterimTranscript).trim();
      if (liveText) {
        isSpeaking = true;
        const now = Date.now();
        if (lastSpeechTick) speakingSecondsAccum += Math.min(2, (now - lastSpeechTick) / 1000);
        lastSpeechTick = now;
        controls();
        const wave = $('speechLiveWave');
        if (wave) wave.hidden = false;
        const txt = $('interimTranscriptText');
        if (txt) txt.textContent = liveText;
        showLiveTranscript(liveText);

        clearTimeout(silenceTimer);
        silenceTimer = setTimeout(() => {
          silenceTimer = null;
          const completeMessage = (accumulatedTranscript + ' ' + lastInterimTranscript).trim();
          const isDuplicateRapidFire = completeMessage === lastSentText && (Date.now() - lastSentAt) < 4000;
          if (completeMessage && !isDuplicateRapidFire) {
            accumulatedTranscript = '';
            lastInterimTranscript = '';
            if (voicePopulatingInput && $('textInput')) {
              $('textInput').value = '';
            }
            voicePopulatingInput = false;
            isSpeaking = false;
            lastSpeechTick = 0;
            if (wave) wave.hidden = true;
            controls();
            sendToCoach(completeMessage);
          }
        }, SILENCE_THRESHOLD_MS);
      }
    };

    recognition.onerror = e => {
      recognitionStarting = false;
      const code = e && e.error ? e.error : 'unknown';
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        micBlocked = true;
        recognitionActive = false;
        listening = false;
        controls();
        setStatus('Microphone permission denied. Allow mic access in browser settings, then tap the microphone button or type below.', true);
        if (!window.__micPermissionWarned) {
          window.__micPermissionWarned = true;
          addMessage('System', 'Microphone permission denied. You can still type messages; allow mic access to use voice input.');
        }
      } else if (code === 'audio-capture') {
        micBlocked = true;
        recognitionActive = false;
        listening = false;
        controls();
        setStatus('No microphone detected. Please connect a microphone or type your message below.', true);
        if (!window.__micMissingWarned) {
          window.__micMissingWarned = true;
          addMessage('System', 'No microphone was detected. You can still type your messages below.');
        }
      } else if (code === 'language-not-supported') {
        micBlocked = true;
        setStatus('Speech recognition language is not supported in this browser. Please type your message below.', true);
      } else if (code === 'network') {
        recognitionNetworkFailures += 1;
        if (recognitionNetworkFailures >= 2) {
          micBlocked = true;
          if (serverSttAvailable && sttMode === 'auto') {
            sttMode = 'server';
            setStatus('Browser speech recognition service unavailable here. Switching to manual audio recording — tap the mic to record, or type below.', true);
          } else {
            setStatus('Speech recognition network unavailable in this browser. Tap mic to retry or type your message below.', true);
          }
        } else {
          setStatus('Speech recognition network hiccup. Retrying once or type your message below.', true);
        }
      } else if (code === 'no-speech') {
        if (active && !processing && !isAiSpeaking) setStatus('No speech detected yet. Speak clearly into your microphone or type below.');
      } else if (code !== 'aborted') {
        console.warn('Speech recognition status:', code);
        setStatus(`Speech recognition issue: ${code}. You can keep speaking or type your message.`, true);
      }
    };

    recognition.onend = async () => {
      clearTimeout(recognitionStopGuardTimer);
      recognitionStopGuardTimer = null;
      const wasManualStop = recognitionStopping;
      recognitionStarting = false;
      recognitionActive = false;
      recognitionStopping = false;
      listening = false;
      isSpeaking = false;
      resolveRecognitionEndWaiters();
      controls();

      const pending = (accumulatedTranscript + ' ' + lastInterimTranscript).trim();
      if (active && !processing && !isAiSpeaking && !paused && pending && !silenceTimer && !wasManualStop) {
        accumulatedTranscript = '';
        lastInterimTranscript = '';
        if (voicePopulatingInput && $('textInput')) {
          $('textInput').value = '';
        }
        voicePopulatingInput = false;
        if ($('speechLiveWave')) $('speechLiveWave').hidden = true;
        await sendToCoach(pending);
        return;
      }

      const shouldAutoRestart = !wasManualStop || restartRecognitionAfterEnd;
      restartRecognitionAfterEnd = false;
      if (active && !processing && !isAiSpeaking && !paused && !micBlocked && shouldAutoRestart) {
        setTimeout(() => {
          if (active && !processing && !isAiSpeaking && !listening && !recognitionActive && !recognitionStarting && !paused && !micBlocked) {
            startListening();
          }
        }, 200);
      }
    };
  }

  // =========================================================================
  // AUTH HELPERS
  // =========================================================================

  function openAuth() { window.location.href = '/login.html'; }
  function setAuthMode() {}

  // =========================================================================
  // EVENT LISTENERS
  // =========================================================================

  $('startButton')?.addEventListener('click', () => { if (active) endPractice(); else startPractice(); });
  $('pauseButton')?.addEventListener('click', () => togglePause());
  $('stopButton')?.addEventListener('click', () => { if (active) endPractice(); });

  $('micButton')?.addEventListener('click', async () => {
    if (!active || processing || paused) return;
    if (isAiSpeaking) {
      stopCurrentAudio();
      isAiSpeaking = false;
      controls();
    }
    if (listening || recognitionActive || recognitionStarting) {
      await stopListeningAndSend();
      return;
    }
    try {
      if (micBlocked) {
        recognitionNetworkFailures = 0;
        await requestMicPermission(getSttProvider() === 'server');
      }
    } catch (permErr) {
      setStatus(permErr.message, true);
      controls();
      return;
    }
    await startListening();
  });

  $('textInput')?.addEventListener('input', () => {
    if (voicePopulatingInput) {
      voicePopulatingInput = false;
    }
    if (silenceTimer) {
      clearTimeout(silenceTimer);
      silenceTimer = null;
    }
  });

  $('sendButton')?.addEventListener('click', () => {
    const v = $('textInput').value.trim();
    clearTimeout(silenceTimer);
    silenceTimer = null;
    accumulatedTranscript = '';
    lastInterimTranscript = '';
    voicePopulatingInput = false;
    if (v) { $('textInput').value = ''; sendToCoach(v); }
  });

  $('textInput')?.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      $('sendButton').click();
    }
  });

  $('retryButton')?.addEventListener('click', () => {
    if (lastPendingMessage) sendToCoach(lastPendingMessage, null, null, { isRetry: true });
  });

  $('clearProgressButton')?.addEventListener('click', async () => {
    if (!confirm('Delete all saved practice history? This action cannot be undone.')) return;
    try {
      await api('/api/practice', { method: 'DELETE' });
      await refreshAllAnalytics();
      setStatus('All practice records cleared.');
    } catch (e) {
      setStatus(`Could not clear history: ${e.message}`, true);
    }
  });

  // Analytics filters
  document.querySelectorAll('[data-range]').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-range]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      activeRange = btn.dataset.range;
      if (activeRange === 'custom') {
        $('customDateRangeBox').hidden = false;
      } else {
        $('customDateRangeBox').hidden = true;
        fetchDailyProgress(false);
      }
    });
  });

  $('applyCustomDateBtn')?.addEventListener('click', () => {
    fetchDailyProgress(true);
  });

  $('cancelCustomDateBtn')?.addEventListener('click', () => {
    $('customDateRangeBox').hidden = true;
    const btn7d = document.querySelector('.filter-btn[data-range="7d"]');
    if (btn7d) btn7d.click();
  });

  document.querySelectorAll('.metric-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.metric-tab').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      activeMetric = btn.dataset.metric;
      if (currentDailyData) renderOrUpdateChart(currentDailyData, activeMetric);
    });
  });

  $('reportDatePicker')?.addEventListener('change', e => {
    if (e.target.value) fetchDailyReport(e.target.value);
  });
  $('todayReportBtn')?.addEventListener('click', () => {
    if ($('reportDatePicker')) $('reportDatePicker').value = '';
    fetchDailyReport('');
  });

  // Profile buttons (may exist on dashboard/profile pages)
  $('profileButton')?.addEventListener('click', () => { window.location.href = '/profile.html'; });

  // Initial startup
  renderTimer(0);
  controls();
  if ($('voiceProviderStatus')) {
    detectVoiceSupport();
  }
  (async () => {
    try {
      const t = getToken();
      if (t) {
        token = t;
        const me = await api('/auth/me');
        if (me && me.user) {
          user = me.user;
          if ($('navUserName')) $('navUserName').textContent = user.name ? user.name.split(' ')[0] : 'Learner';
          if ($('navUserAvatar') && user.name) $('navUserAvatar').textContent = user.name.charAt(0).toUpperCase();
        }
        if ($('voiceProviderStatus')) {
          refreshAiStatus();
        }
        await refreshAllAnalytics();
      }
    } catch (err) {
      console.warn('Startup initialization warning:', err.message);
    }
  })();
});
