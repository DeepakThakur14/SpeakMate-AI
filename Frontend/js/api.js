/**
 * SpeakMate AI - Centralized Client API Service
 * Handles base URLs, HTTP requests, credentials, tokens, cookies,
 * error processing, and session lifecycle.
 */
(function(window) {
  'use strict';

  const TOKEN_KEY = 'speakmate_token_v2';

  function resolveOriginUrl() {
    let raw = '';
    if (window.SPEAKMATE_CONFIG && typeof window.SPEAKMATE_CONFIG.API_BASE_URL === 'string') {
      raw = window.SPEAKMATE_CONFIG.API_BASE_URL.trim();
    } else {
      const meta = document.querySelector && document.querySelector('meta[name="speakmate-api-base"]');
      if (meta && meta.content) raw = String(meta.content).trim();
    }
    return raw.replace(/\/+$/, '');
  }

  function resolveBaseUrl() {
    const origin = resolveOriginUrl();
    if (!origin) return '/api';
    return origin.endsWith('/api') ? origin : `${origin}/api`;
  }

  const API_ORIGIN = resolveOriginUrl();
  const API_BASE = resolveBaseUrl();

  if (!API_ORIGIN && typeof window !== 'undefined' && /\.vercel\.app$/i.test(window.location.hostname || '')) {
    console.warn('[SpeakMateAPI] API_BASE_URL is not configured. Set API_BASE_URL in Vercel Environment Variables to your Render backend URL.');
  }

  const SpeakMateAPI = {
    TOKEN_KEY,
    API_BASE,
    API_BASE_URL: API_ORIGIN,

    resolveBaseUrl,

    buildUrl(endpoint) {
      let ep = String(endpoint || '').trim();
      if (/^https?:\/\//i.test(ep)) return ep;
      if (ep.startsWith('/')) ep = ep.slice(1);
      if (ep === 'api') ep = '';
      else if (ep.startsWith('api/')) ep = ep.slice(4);
      const base = resolveBaseUrl();
      return ep ? `${base}/${ep}` : base;
    },

    /**
     * Retrieves authentication token from localStorage or cookie.
     */
    getToken() {
      const local = localStorage.getItem(TOKEN_KEY);
      if (local) return local;

      const match = document.cookie.match(/(?:^|;\s*)token=([^;]*)/);
      if (match && match[1]) {
        const cookieToken = decodeURIComponent(match[1]);
        localStorage.setItem(TOKEN_KEY, cookieToken);
        return cookieToken;
      }
      return '';
    },

    /**
     * Stores authentication token in localStorage and session cookie.
     */
    setToken(token) {
      if (!token) return;
      localStorage.setItem(TOKEN_KEY, token);
      const secure = window.location.protocol === 'https:' ? '; Secure' : '';
      document.cookie = `token=${encodeURIComponent(token)}; path=/; max-age=${7 * 24 * 3600}; SameSite=Lax${secure}`;
    },

    /**
     * Clears authentication token from localStorage and cookies.
     */
    clearToken() {
      localStorage.removeItem(TOKEN_KEY);
      document.cookie = 'token=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax';
      document.cookie = 'speakmate_token=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax';
      document.cookie = 'speakmate_token_v2=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax';
    },

    /**
     * Resolves the user's current IANA timezone.
     */
    getTimezone() {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      } catch (_) {
        return 'UTC';
      }
    },

    /**
     * Core request dispatcher.
     */
    async request(endpoint, options = {}) {
      const url = this.buildUrl(endpoint);
      const token = this.getToken();
      const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;

      const headers = {
        'X-Timezone': this.getTimezone(),
        ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
        ...(options.headers || {})
      };

      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }

      const config = {
        method: options.method || 'GET',
        headers,
        credentials: 'include'
      };

      if (isFormData) {
        config.body = options.body;
      } else if (options.body && typeof options.body === 'object') {
        config.body = JSON.stringify(options.body);
      } else if (options.body) {
        config.body = options.body;
      }

      let response;
      try {
        response = await fetch(url, config);
      } catch (networkErr) {
        throw new Error('Network error: Unable to connect to SpeakMate server. Please check your connection.');
      }

      if (options.responseType === 'blob') {
        if (!response.ok) {
          let errData = {};
          try { errData = await response.json(); } catch (_) {}
          const err = new Error(errData.message || `Request failed with status ${response.status}`);
          err.status = response.status;
          err.code = errData.code || '';
          throw err;
        }
        return response.blob();
      }

      let data = {};
      try {
        data = await response.json();
      } catch (_) {
        data = {};
      }

      if (response.status === 401) {
        this.clearToken();
        const currentPath = window.location.pathname.toLowerCase();
        const isProtected = ['dashboard', 'practice', 'progress', 'vocabulary', 'profile', 'history', 'conversation', 'analysis']
          .some(p => currentPath.includes(p));
        if (isProtected) {
          window.location.replace('/login.html?expired=true&redirect=' + encodeURIComponent(window.location.pathname));
        }
        const authErr = new Error(data.message || 'Authentication required. Please log in.');
        authErr.status = 401;
        throw authErr;
      }

      if (!response.ok) {
        const err = new Error(data.message || `Request failed with status ${response.status}`);
        err.status = response.status;
        err.code = data.code || '';
        throw err;
      }

      return data;
    },

    upload(endpoint, blobOrFormData, fieldName = 'audio', filename = 'speech.webm') {
      const fd = (typeof FormData !== 'undefined' && blobOrFormData instanceof FormData)
        ? blobOrFormData
        : (() => {
            const form = new FormData();
            form.append(fieldName, blobOrFormData, filename);
            return form;
          })();
      return this.request(endpoint, { method: 'POST', body: fd });
    },

    get(endpoint, options = {}) {
      return this.request(endpoint, { ...options, method: 'GET' });
    },

    post(endpoint, body, options = {}) {
      return this.request(endpoint, { ...options, method: 'POST', body });
    },

    put(endpoint, body, options = {}) {
      return this.request(endpoint, { ...options, method: 'PUT', body });
    },

    delete(endpoint, options = {}) {
      return this.request(endpoint, { ...options, method: 'DELETE' });
    },

    // =======================================================================
    // AUTHENTICATION APIs
    // =======================================================================

    async register(userData) {
      const data = await this.post('/auth/register', userData);
      if (data.token) this.setToken(data.token);
      return data;
    },

    async login(credentials) {
      const data = await this.post('/auth/login', credentials);
      if (data.token) this.setToken(data.token);
      return data;
    },

    async logout() {
      try {
        await this.post('/auth/logout', {});
      } catch (_) {}
      this.clearToken();
      window.location.replace('/login.html?logged_out=true');
    },

    async getMe() {
      return this.get('/auth/me');
    },

    async forgotPassword(email) {
      return this.post('/auth/forgot-password', { email });
    },

    async resetPassword(payload) {
      return this.post('/auth/reset-password', payload);
    },

    // =======================================================================
    // HEALTH
    // =======================================================================

    async getHealth() {
      return this.get('/health');
    },

    // =======================================================================
    // AI SPEAKING & CONVERSATION
    // =======================================================================

    async chat(message, history = [], mode = 'free') {
      return this.post('/chat', { message, history, mode });
    },

    async analyze(transcript, options = {}) {
      return this.post('/analyze', { transcript, ...options });
    },

    async speechTts(text) {
      return this.request('/speech/tts', {
        method: 'POST',
        body: { text: String(text || '').slice(0, 1000) },
        responseType: 'blob'
      });
    },

    async speechTranscribe(blob) {
      return this.upload('/speech/transcribe', blob, 'audio', 'speech.webm');
    },

    async analyzePronunciation(blob) {
      return this.upload('/pronunciation/analyze', blob, 'audio', 'speech.webm');
    },

    // =======================================================================
    // PRACTICE SESSIONS
    // =======================================================================

    async savePractice(sessionData) {
      return this.post('/practice', sessionData);
    },

    async getPractice() {
      return this.get('/practice');
    },

    async getPracticeById(id) {
      return this.get(`/practice/${encodeURIComponent(id)}`);
    },

    async deletePractice(id) {
      return this.delete(`/practice/${encodeURIComponent(id)}`);
    },

    async clearPracticeHistory() {
      return this.delete('/practice');
    },

    // =======================================================================
    // PROGRESS & ANALYTICS
    // =======================================================================

    async getProgressDaily(params = {}) {
      const q = new URLSearchParams({ timezone: this.getTimezone(), ...params });
      return this.get(`/progress/daily?${q.toString()}`);
    },

    async getProgressWeekly() {
      return this.get(`/progress/weekly?timezone=${encodeURIComponent(this.getTimezone())}`);
    },

    async getProgressMonthly() {
      return this.get(`/progress/monthly?timezone=${encodeURIComponent(this.getTimezone())}`);
    },

    async getProgressActivity() {
      return this.get(`/progress/activity?timezone=${encodeURIComponent(this.getTimezone())}`);
    },

    async getProgressStreak() {
      return this.get(`/progress/streak?timezone=${encodeURIComponent(this.getTimezone())}`);
    },

    async getProgressComparison() {
      return this.get(`/progress/comparison?timezone=${encodeURIComponent(this.getTimezone())}`);
    },

    async getProgressReport(date = '') {
      let url = `/progress/report?timezone=${encodeURIComponent(this.getTimezone())}`;
      if (date) url += `&date=${encodeURIComponent(date)}`;
      return this.get(url);
    },

    // =======================================================================
    // VOCABULARY BUILDER
    // =======================================================================

    async getVocabulary() {
      return this.get('/vocabulary');
    },

    async addVocabulary(wordData) {
      return this.post('/vocabulary', wordData);
    },

    async updateVocabulary(id, wordData) {
      return this.put(`/vocabulary/${encodeURIComponent(id)}`, wordData);
    },

    async deleteVocabulary(id) {
      return this.delete(`/vocabulary/${encodeURIComponent(id)}`);
    },

    // =======================================================================
    // PROFILE
    // =======================================================================

    async getProfile() {
      return this.get('/profile');
    },

    async updateProfile(profileData) {
      return this.put('/profile', profileData);
    }
  };

  window.SpeakMateAPI = SpeakMateAPI;
  window.api = SpeakMateAPI;

})(typeof window !== 'undefined' ? window : this);
