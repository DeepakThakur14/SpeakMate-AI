// Re-export or forward to js/api.js for direct access
(function() {
  if (typeof window !== 'undefined' && !window.SpeakMateAPI) {
    const s = document.createElement('script');
    s.src = '/js/api.js';
    document.head.appendChild(s);
  }
})();
