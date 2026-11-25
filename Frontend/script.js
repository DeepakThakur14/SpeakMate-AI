document.addEventListener('DOMContentLoaded', () => {
  'use strict';

  // Relative URL works both on localhost and after deployment.
  const API_URL = '';
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  const recognition = SpeechRecognition ? new SpeechRecognition() : null;
  const startButton = document.getElementById('startButton');
  const micButton = document.getElementById('micButton');
  const micText = document.getElementById('micText');
  const timerElement = document.querySelector('.timer span');
  const aiPrompt = document.querySelector('.ai-area h3');
  const aiMessage = document.querySelector('.ai-message');
  const conversation = document.getElementById('conversation');
  const statusBox = document.getElementById('statusMessage');
  const textInput = document.getElementById('textInput');
  const sendButton = document.getElementById('sendButton');

  let active = false;
  let listening = false;
  let processing = false;
  let remaining = 300;
  let timer = null;
  let history = [];
  let lastTranscript = '';
  let sessionStartedAt = null;
  let sessionResponses = 0;
  const PROGRESS_KEY = 'speakmate_progress_v1';
  const PROFILE_KEY = 'speakmate_profile_v1';

  function readProgress() {
    try { return JSON.parse(localStorage.getItem(PROGRESS_KEY)) || []; } catch (_) { return []; }
  }
  function saveSession(completed) {
    if (!sessionStartedAt) return;
    const elapsed = Math.max(1, Math.round((Date.now() - sessionStartedAt) / 60000));
    const sessions = readProgress();
    sessions.unshift({ date: new Date().toISOString(), minutes: completed ? 5 : Math.min(5, elapsed), responses: sessionResponses, completed });
    localStorage.setItem(PROGRESS_KEY, JSON.stringify(sessions.slice(0, 100)));
    sessionStartedAt = null;
    renderProgress();
  }
  function renderProgress() {
    const sessions = readProgress();
    const totalResponses = sessions.reduce((sum, item) => sum + (Number(item.responses) || 0), 0);
    const totalMinutes = sessions.reduce((sum, item) => sum + (Number(item.minutes) || 0), 0);
    const days = new Set(sessions.map(item => new Date(item.date).toLocaleDateString()));
    document.getElementById('totalSessions').textContent = sessions.length;
    document.getElementById('totalMinutes').textContent = totalMinutes;
    document.getElementById('totalResponses').textContent = totalResponses;
    document.getElementById('practiceDays').textContent = days.size;
    const historyBox = document.getElementById('progressHistory');
    historyBox.replaceChildren();
    if (!sessions.length) {
      const empty = document.createElement('p'); empty.className = 'empty-history'; empty.textContent = 'Your completed sessions will appear here.'; historyBox.appendChild(empty); return;
    }
    sessions.slice(0, 8).forEach(item => {
      const row = document.createElement('div'); row.className = 'history-row';
      const date = document.createElement('span'); date.textContent = new Date(item.date).toLocaleString();
      const detail = document.createElement('strong'); detail.textContent = `${item.minutes} min · ${item.responses} responses · ${item.completed ? 'Completed' : 'Ended early'}`;
      row.append(date, detail); historyBox.appendChild(row);
    });
  }
  function loadProfile() {
    let profile = {}; try { profile = JSON.parse(localStorage.getItem(PROFILE_KEY)) || {}; } catch (_) {}
    document.getElementById('profileName').value = profile.name || '';
    document.getElementById('profileEmail').value = profile.email || '';
  }

  function status(message, isError = false) {
    statusBox.textContent = message;
    statusBox.classList.toggle('error', isError);
  }

  function renderTime() {
    const mins = Math.floor(remaining / 60);
    const secs = remaining % 60;
    timerElement.textContent = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }

  function addMessage(role, message) {
    const item = document.createElement('div');
    item.className = `message ${role === 'You' ? 'user-message' : 'coach-message'}`;
    const label = document.createElement('strong');
    label.textContent = role;
    const content = document.createElement('p');
    content.textContent = message;
    item.append(label, content);
    conversation.appendChild(item);
    conversation.scrollTop = conversation.scrollHeight;
  }

  function speak(message) {
    if (!('speechSynthesis' in window) || !message) {
      status('Voice playback is unavailable. You can still read and type your replies.', true);
      return Promise.resolve();
    }
    window.speechSynthesis.cancel();
    return new Promise(resolve => {
      const utterance = new SpeechSynthesisUtterance(message);
      utterance.lang = 'en-US';
      utterance.rate = 0.92;
      utterance.pitch = 1;
      utterance.onstart = () => status('SpeakMate AI is speaking…');
      utterance.onend = () => {
        if (active) status('Your turn — tap the microphone or type your answer.');
        resolve();
      };
      utterance.onerror = () => {
        status('Could not play audio. Check your device volume or use text mode.', true);
        resolve();
      };
      window.speechSynthesis.speak(utterance);
    });
  }

  function setControls() {
    startButton.textContent = active ? 'End Practice' : 'Start 5-Minute Practice';
    micButton.disabled = !active || processing || listening;
    sendButton.disabled = !active || processing;
    textInput.disabled = !active || processing;
    micText.textContent = listening ? 'Listening…' : (active ? 'Tap to Speak' : 'Start a practice session first');
    micButton.classList.toggle('is-listening', listening);
  }

  function stopRecognition() {
    if (recognition && listening) {
      try { recognition.abort(); } catch (_) { /* already stopped */ }
    }
    listening = false;
  }

  function endPractice(completed = false) {
    if (!active) return;
    active = false;
    clearInterval(timer);
    timer = null;
    stopRecognition();
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    if (completed) remaining = 0;
    saveSession(completed);
    renderTime();
    setControls();
    const message = completed
      ? 'Great work! Your five-minute practice is complete. Keep practising every day.'
      : 'Practice ended. Well done for taking time to improve your English!';
    addMessage('SpeakMate AI', message);
    status(completed ? 'Your practice session is complete.' : 'Practice ended.');
    if (completed) speak(message);
  }

  function startPractice() {
    if (active) return;
    active = true;
    processing = false;
    remaining = 300;
    history = [];
    sessionResponses = 0;
    sessionStartedAt = Date.now();
    conversation.replaceChildren();
    renderTime();
    setControls();
    const greeting = 'Hello! Welcome to SpeakMate AI. Tell me about yourself.';
    aiPrompt.textContent = 'Tell me about yourself.';
    aiMessage.textContent = 'Take your time. Speak naturally and confidently.';
    addMessage('SpeakMate AI', greeting);
    status('Practice started. You can speak or type your answer.');
    speak(greeting);
    timer = setInterval(() => {
      if (!active) return;
      remaining -= 1;
      renderTime();
      if (remaining <= 0) endPractice(true);
    }, 1000);
  }

  async function sendToCoach(rawText) {
    const message = rawText.trim();
    if (!active || !message || processing) return;
    processing = true;
    stopRecognition();
    addMessage('You', message);
    history.push({ role: 'user', content: message });
    sessionResponses += 1;
    status('Thinking…');
    setControls();

    try {
      const response = await fetch(`${API_URL}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message, history: history.slice(0, -1).slice(-12) })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || `Server error (${response.status})`);
      if (!data.reply || typeof data.reply !== 'string') throw new Error('The AI returned an empty response.');
      history.push({ role: 'assistant', content: data.reply });
      addMessage('SpeakMate AI', data.reply);
      aiPrompt.textContent = 'Keep the conversation going';
      aiMessage.textContent = 'Listen to the feedback, then answer the next question.';
      await speak(data.reply);
    } catch (error) {
      console.error('SpeakMate request failed:', error);
      const explanation = error.message.includes('Failed to fetch')
        ? 'Cannot reach the server. Start the backend and open this app at http://localhost:3000.'
        : error.message;
      addMessage('System', explanation);
      status(explanation, true);
      // Keep the user's message in the transcript; do not pretend a real AI reply was generated.
    } finally {
      processing = false;
      setControls();
    }
  }

  function startListening() {
    if (!active || processing || listening) return;
    if (!recognition) {
      status('Speech recognition is not supported here. Please use Chrome or Edge, or type your answer below.', true);
      return;
    }
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    try {
      lastTranscript = '';
      recognition.start();
    } catch (error) {
      console.error(error);
      status('Microphone could not start. Wait a moment and try again.', true);
    }
  }

  if (recognition) {
    recognition.lang = 'en-US';
    recognition.continuous = false;
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;
    recognition.onstart = () => {
      listening = true;
      setControls();
      status('Listening… speak clearly in English.');
    };
    recognition.onresult = event => {
      const result = event.results[event.resultIndex];
      const transcript = result && result[0] ? result[0].transcript.trim() : '';
      if (transcript && transcript !== lastTranscript) {
        lastTranscript = transcript;
        textInput.value = '';
        sendToCoach(transcript);
      }
    };
    recognition.onerror = event => {
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        status('Microphone permission was blocked. Allow microphone access in your browser settings.', true);
      } else if (event.error === 'no-speech') {
        status('No speech detected. Tap the microphone and try again.', true);
      } else if (event.error === 'network') {
        status('Speech recognition network error. Check your internet connection or type your answer.', true);
      } else if (event.error !== 'aborted') {
        status(`Speech recognition error: ${event.error}`, true);
      }
    };
    recognition.onend = () => {
      listening = false;
      setControls();
    };
  }

  startButton.addEventListener('click', () => active ? endPractice(false) : startPractice());
  micButton.addEventListener('click', startListening);
  sendButton.addEventListener('click', () => {
    const value = textInput.value;
    if (value.trim()) {
      textInput.value = '';
      sendToCoach(value);
    }
  });
  textInput.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      sendButton.click();
    }
  });

  document.getElementById('profileButton').addEventListener('click', () => {
    loadProfile(); document.getElementById('profileModal').hidden = false;
    document.getElementById('profileName').focus();
  });
  document.getElementById('closeProfileButton').addEventListener('click', () => { document.getElementById('profileModal').hidden = true; });
  document.getElementById('profileModal').addEventListener('click', event => {
    if (event.target.id === 'profileModal') event.currentTarget.hidden = true;
  });
  document.getElementById('saveProfileButton').addEventListener('click', () => {
    const name = document.getElementById('profileName').value.trim();
    const email = document.getElementById('profileEmail').value.trim();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      document.getElementById('profileStatus').textContent = 'Please enter a valid email address.'; return;
    }
    localStorage.setItem(PROFILE_KEY, JSON.stringify({ name, email }));
    document.getElementById('profileStatus').textContent = 'Profile saved on this device.';
    document.getElementById('profileButton').textContent = name ? name.split(' ')[0] : 'Profile';
  });
  document.getElementById('clearProgressButton').addEventListener('click', () => {
    if (confirm('Delete all saved practice history?')) { localStorage.removeItem(PROGRESS_KEY); renderProgress(); }
  });
  const savedProfile = (() => { try { return JSON.parse(localStorage.getItem(PROFILE_KEY)) || {}; } catch (_) { return {}; } })();
  if (savedProfile.name) document.getElementById('profileButton').textContent = savedProfile.name.split(' ')[0];
  renderProgress();
  renderTime();
  setControls();
});
