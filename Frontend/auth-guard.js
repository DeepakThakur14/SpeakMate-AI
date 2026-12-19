/**
 * SpeakMate AI - Client-side Authentication Guard & Session Manager
 * Ensures protected pages (/dashboard.html, /practice.html, /progress.html, /vocabulary.html, /profile.html)
 * are strictly inaccessible to unauthenticated visitors.
 */
(function () {
  'use strict';

  const TOKEN_KEY = 'speakmate_token_v2';

  function resolveApiUrl(ep) {
    if (window.SpeakMateAPI && typeof window.SpeakMateAPI.buildUrl === 'function') {
      return window.SpeakMateAPI.buildUrl(ep);
    }
    const clean = String(ep || '').replace(/^\/+/, '').replace(/^api\//, '');
    const cfgBase = (window.SPEAKMATE_CONFIG && window.SPEAKMATE_CONFIG.API_BASE_URL)
      ? String(window.SPEAKMATE_CONFIG.API_BASE_URL).trim().replace(/\/+$/, '')
      : '';
    if (!cfgBase) return '/api/' + clean;
    return cfgBase.endsWith('/api') ? `${cfgBase}/${clean}` : `${cfgBase}/api/${clean}`;
  }

  function getStoredToken() {
    if (window.SpeakMateAPI && typeof window.SpeakMateAPI.getToken === 'function') {
      return window.SpeakMateAPI.getToken();
    }
    const local = localStorage.getItem(TOKEN_KEY);
    if (local) return local;
    const match = document.cookie.match(/(?:^|;\s*)token=([^;]*)/);
    if (match && match[1]) {
      const cTok = decodeURIComponent(match[1]);
      localStorage.setItem(TOKEN_KEY, cTok);
      return cTok;
    }
    return '';
  }
  const token = getStoredToken();

  // Immediate synchronous redirect if no token is found
  if (!token) {
    const currentPath = window.location.pathname + window.location.search;
    window.location.replace('/login.html?redirect=' + encodeURIComponent(currentPath));
    return;
  }

  // Verify token validity with backend
  fetch(resolveApiUrl('/auth/me'), {
    credentials: 'include',
    headers: {
      'Authorization': 'Bearer ' + token,
      'Content-Type': 'application/json'
    }
  })
  .then(res => {
    if (!res.ok) {
      throw new Error('Session expired or invalid.');
    }
    return res.json();
  })
  .then(data => {
    if (!data.success || !data.user) {
      throw new Error('User not found.');
    }
    window.currentUser = data.user;
    document.dispatchEvent(new CustomEvent('speakmate:user-authenticated', { detail: data.user }));
    setupUserNav(data.user);
  })
  .catch(() => {
    // Session expired or revoked: clear and redirect
    if (window.SpeakMateAPI && typeof window.SpeakMateAPI.clearToken === 'function') {
      window.SpeakMateAPI.clearToken();
    } else {
      localStorage.removeItem(TOKEN_KEY);
      document.cookie = 'token=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax';
    }
    const currentPath = window.location.pathname + window.location.search;
    window.location.replace('/login.html?redirect=' + encodeURIComponent(currentPath) + '&expired=true');
  });

  function setupUserNav(user) {
    const nameEl = document.getElementById('navUserName');
    if (nameEl) {
      nameEl.textContent = user.name ? user.name.split(' ')[0] : 'Learner';
    }
    const avatarEl = document.getElementById('navUserAvatar');
    if (avatarEl && user.name) {
      avatarEl.textContent = user.name.charAt(0).toUpperCase();
    }
  }

  window.speakmateLogout = async function () {
    try {
      if (window.SpeakMateAPI && typeof window.SpeakMateAPI.logout === 'function') {
        await window.SpeakMateAPI.logout();
        return;
      }
      await fetch(resolveApiUrl('/auth/logout'), { method: 'POST', credentials: 'include' });
    } catch (_) {}
    localStorage.removeItem(TOKEN_KEY);
    document.cookie = 'token=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax';
    window.location.replace('/login.html?logged_out=true');
  };
})();
