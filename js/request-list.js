/**
 * Rentals page: "Add to request" on each piece. The picks are kept for this visit
 * (sessionStorage) and handed to the booking form as contact.html?items=slug,slug,
 * where js/rental-picker.js ticks them. The slugs are the catalog's (items.slug).
 * Without this file the buttons stay hidden and the page works as a plain catalog.
 */
(function () {
  'use strict';
  var KEY = 'ameItems';
  var buttons = Array.prototype.slice.call(document.querySelectorAll('.item-add[data-item]'));
  if (!buttons.length) return;
  var picked = [];
  try { picked = (sessionStorage.getItem(KEY) || '').split(',').filter(Boolean); } catch (e) {}

  function draw() {
    buttons.forEach(function (b) {
      var on = picked.indexOf(b.dataset.item) !== -1;
      b.setAttribute('aria-pressed', String(on));
      b.firstChild.nodeValue = on ? 'Added' : 'Add to request';
    });
    var bar = window.__bookBar;
    if (!bar) return;
    var n = picked.length;
    bar.el.classList.toggle('has-items', n > 0);
    bar.text.textContent = n ? n + (n === 1 ? ' piece' : ' pieces') + ' picked' : '';
    bar.link.textContent = n ? 'Request These' : 'Check Your Date';
    bar.link.setAttribute('href', n ? 'contact.html?items=' + picked.join(',') : 'contact.html?type=rentals');
  }
  buttons.forEach(function (b) {
    b.hidden = false;
    b.addEventListener('click', function () {
      var i = picked.indexOf(b.dataset.item);
      if (i === -1) picked.push(b.dataset.item); else picked.splice(i, 1);
      try { sessionStorage.setItem(KEY, picked.join(',')); } catch (e) {}
      draw();
    });
  });
  draw();
})();
