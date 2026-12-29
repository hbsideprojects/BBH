// Booking page: talks to our own booking system (src/booking.js).
// Steps: box -> hire length -> collection point -> day on the calendar -> details -> Stripe.
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var form = $('bookingForm'), status = $('bookStatus'), payBtn = $('payBtn');
  var options = null, cal = null, monthStart = null;
  var params = new URLSearchParams(location.search);
  if (params.get('cancelled')) $('cancelNote').hidden = false;
  if (params.get('box')) {
    var pre = form.querySelector('input[name="type"][value="' + params.get('box') + '"]');
    if (pre) pre.checked = true;
  }

  function pounds(p) { return '£' + (p / 100).toFixed(p % 100 ? 2 : 0); }
  function addDays(ymd, n) {
    var d = new Date(ymd + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }
  function pretty(ymd) {
    return new Date(ymd + 'T00:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function radio(name, value, label, sub, checked, disabled) {
    return '<label class="choice"><input type="radio" name="' + name + '" value="' + esc(value) + '"' +
      (checked ? ' checked' : '') + (disabled ? ' disabled' : '') + '>' +
      '<span><strong>' + esc(label) + '</strong>' + (sub ? '<small>' + esc(sub) + '</small>' : '') + '</span></label>';
  }
  function val(name) { var el = form.querySelector('input[name="' + name + '"]:checked'); return el ? el.value : ''; }
  function setStatus(text, kind) { status.textContent = text || ''; status.className = 'form-status' + (kind ? ' ' + kind : ''); }
  function hire() {
    var d = val('days');
    return options && options.hires.filter(function (h) { return String(h.days) === d; })[0];
  }

  // ---------- Photo galleries on the box cards ----------
  [].forEach.call(document.querySelectorAll('[data-gallery]'), function (gal) {
    var imgs = gal.querySelectorAll('img'), thumbs = gal.nextElementSibling;
    if (imgs.length < 2) return;
    [].forEach.call(imgs, function (img, i) {
      var t = document.createElement('button');
      t.type = 'button'; t.className = 'thumb' + (i ? '' : ' is-on');
      t.style.backgroundImage = 'url(' + img.getAttribute('src') + ')';
      t.setAttribute('aria-label', 'Photo ' + (i + 1));
      t.addEventListener('click', function (evt) {
        evt.preventDefault();  // don't also pick the box
        [].forEach.call(imgs, function (x, j) { x.hidden = j !== i; });
        [].forEach.call(thumbs.children, function (x, j) { x.classList.toggle('is-on', j === i); });
      });
      thumbs.appendChild(t);
    });
  });

  // ---------- Load options ----------
  fetch('/api/booking-options').then(function (r) { return r.json(); }).then(function (o) {
    options = o;
    $('hireChoices').innerHTML = o.hires.map(function (h) {
      return radio('days', h.days, h.days + '-day hire', pounds(h.pence), params.get('hire') === String(h.days));
    }).join('');
    // Collection points, grouped: bike shops, then self-storage lockers
    var groups = [['shop', 'Partner bike shops'], ['locker', 'Self-storage lockers']];
    var html = groups.map(function (g) {
      var list = o.locations.filter(function (l) { return l.kind === g[0]; });
      if (!list.length) return '';
      return '<p class="group-label">' + g[1] + '</p><div class="choices">' + list.map(function (l) {
        return radio('location_id', l.id, l.name, [l.city, l.address, 'Open ' + l.openDayNames].filter(Boolean).join(' · '), o.locations.length === 1);
      }).join('') + '</div>';
    }).join('');
    $('locationChoices').innerHTML = html || '<p class="hint">Booking opens soon. Email hello@bikeboxhire.io to reserve a box.</p>';
    refresh();
  }).catch(function () { setStatus('Booking is unavailable right now. Please email hello@bikeboxhire.io.', 'error'); });

  form.addEventListener('change', function (evt) {
    if (['type', 'days', 'location_id'].indexOf(evt.target.name) > -1) {
      $('start').value = '';
      loadCalendar(null);
    }
    refresh();
  });
  form.addEventListener('input', refresh);

  // ---------- Calendar ----------
  function loadCalendar(from) {
    var type = val('type'), days = val('days'), loc = val('location_id');
    if (!options || !type || !days || !loc) {
      $('calendar').hidden = true;
      $('dayRule').textContent = 'Choose a box, hire length and collection point to see which days are free.';
      return;
    }
    $('dayRule').textContent = 'Checking availability…';
    var q = new URLSearchParams({ type: type, days: days, location_id: loc });
    if (from) q.set('from', from);
    fetch('/api/calendar?' + q).then(function (r) { return r.json(); }).then(function (c) {
      if (c.error) { $('dayRule').textContent = c.error; return; }
      cal = c;
      if (!monthStart || !from) monthStart = c.from.slice(0, 8) + '01';
      var free = Object.keys(c.dates).filter(function (d) { return c.dates[d] > 0; });
      $('dayRule').textContent = 'Collect and return on ' + c.openDayNames + '. ' +
        (free.length ? 'Pick a green day.' : 'No free days in these months. Try the next months, another collection point or the other hire length.');
      $('calendar').hidden = false;
      drawCalendar();
    });
  }

  function monthGrid(first) {
    var d = new Date(first + 'T00:00:00Z');
    var title = d.toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    var lead = (d.getUTCDay() + 6) % 7;               // Monday first
    var cells = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(function (n) { return '<span class="cal__dow">' + n + '</span>'; });
    for (var i = 0; i < lead; i++) cells.push('<span></span>');
    var start = $('start').value, end = start ? cal.returns[start] : '';
    for (var day = first; day.slice(0, 7) === first.slice(0, 7); day = addDays(day, 1)) {
      var n = cal.dates[day], cls = 'cal__day';
      if (start && day >= start && day <= end) cls += day === start || day === end ? ' is-end' : ' is-in';
      var label = Number(day.slice(8));
      if (n > 0) {
        cells.push('<button type="button" class="' + cls + ' is-free" data-day="' + day + '" aria-label="Collect ' + pretty(day) + '">' + label + '</button>');
      } else {
        cells.push('<span class="' + cls + '" aria-hidden="true">' + label + '</span>');
      }
    }
    return '<div class="cal__month"><p class="cal__title">' + title + '</p><div class="cal__grid">' + cells.join('') + '</div></div>';
  }
  function nextMonth(first) { var d = new Date(first + 'T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() + 1); return d.toISOString().slice(0, 10); }
  function prevMonth(first) { var d = new Date(first + 'T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() - 1); return d.toISOString().slice(0, 10); }

  function drawCalendar() {
    $('calMonths').innerHTML = monthGrid(monthStart) + monthGrid(nextMonth(monthStart));
    $('calPrev').disabled = monthStart <= cal.earliest.slice(0, 8) + '01';
    $('calNext').disabled = nextMonth(nextMonth(monthStart)) > cal.latest;
  }
  $('calMonths').addEventListener('click', function (evt) {
    var b = evt.target.closest('[data-day]');
    if (!b) return;
    $('start').value = b.getAttribute('data-day');
    drawCalendar(); refresh();
  });
  $('calNext').addEventListener('click', function () {
    monthStart = nextMonth(monthStart);
    // Fetch more days if the second month goes past what we have
    if (nextMonth(nextMonth(monthStart)) > addDays(cal.to, 1)) loadCalendar(monthStart); else drawCalendar();
  });
  $('calPrev').addEventListener('click', function () {
    monthStart = prevMonth(monthStart);
    if (monthStart < cal.from.slice(0, 8) + '01') loadCalendar(monthStart < cal.earliest ? null : monthStart); else drawCalendar();
  });

  // ---------- Summary and pay button ----------
  function refresh() {
    var h = hire(), start = $('start').value;
    var end = start && cal && cal.returns[start], due = start && h ? addDays(start, h.days) : '';
    var ok = h && start && val('type') && val('location_id') && $('name').value.trim() && $('email').value && $('email').validity.valid && $('terms').checked;
    payBtn.disabled = !ok;
    if (h && start && end) {
      var locEl = form.querySelector('input[name="location_id"]:checked');
      var where = locEl ? locEl.parentNode.querySelector('strong').textContent : '';
      $('summary').hidden = false;
      $('summary').innerHTML = 'Collect <strong>' + pretty(start) + '</strong>, return by <strong>' + pretty(end) +
        '</strong>' + (where ? ' at ' + esc(where) : '') +
        (end !== due ? '<br><small>' + pretty(due) + ' is a closed day there, so you get the extra time free.</small>' : '') +
        '<br>' + h.days + '-day hire. To pay today: <strong>' + pounds(h.pence) + '</strong>';
    } else {
      $('summary').hidden = true;
    }
  }

  form.addEventListener('submit', function (evt) {
    evt.preventDefault();
    if (payBtn.disabled) return;
    payBtn.disabled = true;
    setStatus('Reserving your box…');
    fetch('/api/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: val('type'), days: Number(val('days')), start: $('start').value,
        location_id: Number(val('location_id')), name: $('name').value, email: $('email').value,
        phone: $('phone').value, terms: $('terms').checked
      })
    }).then(function (r) { return r.json(); }).then(function (res) {
      if (res.url) { location.href = res.url; return; }
      setStatus(res.error || 'Something went wrong. Please try again.', 'error');
      payBtn.disabled = false;
      $('start').value = ''; loadCalendar(null); refresh();
    }).catch(function () {
      setStatus('Something went wrong. Please try again, or email hello@bikeboxhire.io.', 'error');
      payBtn.disabled = false;
    });
  });
})();
