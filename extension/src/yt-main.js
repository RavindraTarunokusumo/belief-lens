// Runs in the page's MAIN world on youtube.com. Reads the player response
// (which the isolated content script cannot see) and posts a small, plain
// data object to the content script via window.postMessage.
(function () {
  if (window.__beliefLensYtMain) return;
  window.__beliefLensYtMain = true;

  var TAG_OUT = 'belief-lens:yt-main'; // main -> content
  var TAG_IN = 'belief-lens:yt-content'; // content -> main

  function currentVideoId() {
    try {
      return new URL(location.href).searchParams.get('v') || '';
    } catch (e) {
      return '';
    }
  }

  function candidates() {
    var list = [];
    try {
      var player = document.querySelector('#movie_player');
      if (player && typeof player.getPlayerResponse === 'function') {
        list.push(player.getPlayerResponse());
      }
    } catch (e) {}
    try {
      var flexy = document.querySelector('ytd-watch-flexy');
      if (flexy && flexy.playerData) list.push(flexy.playerData);
    } catch (e) {}
    try {
      // Stale after SPA navigation, so it goes last and is checked against the URL.
      if (window.ytInitialPlayerResponse) list.push(window.ytInitialPlayerResponse);
    } catch (e) {}
    return list;
  }

  function trackName(t) {
    var n = t && t.name;
    if (!n) return '';
    if (typeof n.simpleText === 'string') return n.simpleText;
    if (Array.isArray(n.runs)) {
      return n.runs
        .map(function (r) {
          return r.text || '';
        })
        .join('');
    }
    return '';
  }

  function build() {
    var want = currentVideoId();
    if (!want) return null;
    var list = candidates();
    for (var i = 0; i < list.length; i++) {
      var r = list[i];
      var vd = r && r.videoDetails;
      if (!vd || vd.videoId !== want) continue;
      var tracks = [];
      try {
        var raw =
          r.captions &&
          r.captions.playerCaptionsTracklistRenderer &&
          r.captions.playerCaptionsTracklistRenderer.captionTracks;
        if (Array.isArray(raw)) {
          for (var j = 0; j < raw.length; j++) {
            var t = raw[j];
            if (!t || typeof t.baseUrl !== 'string') continue;
            tracks.push({
              baseUrl: t.baseUrl,
              languageCode: t.languageCode || '',
              kind: t.kind || '',
              name: trackName(t),
            });
          }
        }
      } catch (e) {}
      var mf = r.microformat && r.microformat.playerMicroformatRenderer;
      return {
        videoId: vd.videoId,
        title: vd.title || '',
        author: vd.author || '',
        lengthSeconds: Number(vd.lengthSeconds) || 0,
        publishDate: (mf && (mf.publishDate || mf.uploadDate)) || '',
        captionTracks: tracks,
      };
    }
    return null;
  }

  var lastKey = '';
  function post(force) {
    var data = build();
    var key = data ? data.videoId + ':' + data.captionTracks.length : '';
    if (!force && key === lastKey) return;
    lastKey = key;
    window.postMessage({ source: TAG_OUT, type: 'data', payload: data }, location.origin);
  }

  function postWithRetries() {
    // The player response can lag behind the navigation event.
    [0, 400, 1200, 3000].forEach(function (ms) {
      setTimeout(function () {
        post(false);
      }, ms);
    });
  }

  window.addEventListener('message', function (ev) {
    if (ev.source !== window) return;
    var d = ev.data;
    if (!d || d.source !== TAG_IN || d.type !== 'request') return;
    post(true);
  });
  document.addEventListener('yt-navigate-finish', postWithRetries);
  document.addEventListener('yt-page-data-updated', postWithRetries);

  postWithRetries();
})();
