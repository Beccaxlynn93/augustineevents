/**
 * Listening section on the music page. Nothing downloads until a clip is tapped.
 * Safari and iPhone browsers will not stream from Workers static assets (no byte
 * ranges, see js/tablescapes.js), so there the clip is fetched whole and played
 * from memory. Without this file the videos show their posters only.
 */
(function () {
  'use strict';
  var ua = navigator.userAgent;
  var webkitOnly = /AppleWebKit/.test(ua) && !/Chrome|Chromium|Edg|Android/.test(ua);
  var clips = Array.prototype.slice.call(document.querySelectorAll('.clip'));
  clips.forEach(function (clip) {
    var video = clip.querySelector('video'), btn = clip.querySelector('.clip-play');
    btn.hidden = false;
    var begin = function () {
      clip.classList.remove('is-loading');
      video.controls = true;
      btn.hidden = true;
      var p = video.play();
      // If the browser wants a second tap, the player's own controls are there for it.
      if (p && p.catch) p.catch(function () {});
      video.focus({ preventScroll: true });
    };
    btn.addEventListener('click', function () {
      if (clip.classList.contains('is-loading')) return;
      var src = video.getAttribute('data-src');
      if (!webkitOnly) { video.src = src; begin(); return; }
      clip.classList.add('is-loading');
      fetch(src).then(function (r) { return r.blob(); })
        .then(function (b) { video.src = URL.createObjectURL(b); begin(); })
        .catch(function () { clip.classList.remove('is-loading'); });
    });
    // One at a time.
    video.addEventListener('play', function () {
      clips.forEach(function (c) { var v = c.querySelector('video'); if (v !== video) v.pause(); });
    });
  });
})();
