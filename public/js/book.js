// Booking page: talks to our own booking system (src/booking.js).
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var form = $('bookingForm'), status = $('bookStatus'), payBtn = $('payBtn');
  var options, lastAvailability = null;
  var params = new URLSearchParams(location.search);
  if (params.get('cancelled')) $('cancelNote').hidden = false;

  function pounds(p) { return '£' + (p / 100).toFixed(2); }
  function addDays(ymd, n) {
    var d = new Date(ymd + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }
  function pretty(ymd) {
    return new Date(ymd + 'T00:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  }
  function radio(name, value, label, sub, checked) {
    return '<label class="choice"><input type="radio" name="' + name + '" value="' + value + '"' + (checked ? ' checked' : '') + '>' +
      '<span><strong>' + label + '</strong>' + (sub ? '<small>' + sub + '</small>' : '') + '</span></label>';
  }
  function val(name) { var el = form.querySelector('input[name="' + name + '"]:checked'); return el ? el.value : ''; }
  function setStatus(text, kind) { status.textContent = text || ''; status.className = 'form-status' + (kind ? ' ' + kind : ''); }

  fetch('/api/booking-options').then(function (r) { return r.json(); }).then(function (o) {
    options = o;
    var subs = { 'road-gravel': 'Road and gravel bikes', 'tt-aero': 'TT/aero, MTB and electric bikes' };
    $('typeChoices').innerHTML = o.boxTypes.map(function (t) {
      return radio('type', t.id, t.name, subs[t.id], params.get('box') === t.id);
    }).join('');
    $('hireChoices').innerHTML = o.hires.map(function (h) {
      return radio('days', h.days, h.days + '-day hire', pounds(h.pence), params.get('hire') === String(h.days));
    }).join('');
    $('start').min = o.earliest; $('start').max = o.latest;
  }).catch(function () { setStatus('Booking is unavailable right now. Please email hello@bikeboxhire.io.', 'error'); });

  form.addEventListener('change', function (evt) {
    if (evt.target.name === 'location_id' || evt.target.id === 'terms' || ['name', 'email', 'phone'].indexOf(evt.target.id) > -1) {
      return refreshButton();
    }
    checkAvailability();
  });
  form.addEventListener('input', refreshButton);

  function checkAvailability() {
    var type = val('type'), days = val('days'), start = $('start').value;
    lastAvailability = null;
    $('returnHint').textContent = start && days ? 'Return by ' + pretty(addDays(start, Number(days))) + '.' : '';
    if (!type || !days || !start) return refreshButton();

    var day = new Date(start + 'T00:00:00Z').getUTCDay();
    if (options.pickupDays.indexOf(day) === -1) {
      $('locationChoices').innerHTML = '<p class="hint">Collections are on Tuesdays and Thursdays. Please pick one of those days.</p>';
      return refreshButton();
    }
    $('locationChoices').innerHTML = '<p class="hint">Checking availability…</p>';
    var q = new URLSearchParams({ type: type, days: days, start: start });
    fetch('/api/availability?' + q).then(function (r) { return r.json(); }).then(function (a) {
      if (a.error) { $('locationChoices').innerHTML = '<p class="hint">' + a.error + '</p>'; return refreshButton(); }
      lastAvailability = a;
      var free = {}; a.locations.forEach(function (l) { free[l.location_id] = l.free; });
      var html = options.locations.map(function (l) {
        var n = free[l.id] || 0;
        var sub = (l.kind === 'locker' ? 'Locker, ' : 'Bike shop, ') + l.city + (n ? '' : ' · fully booked');
        return radio('location_id', l.id, l.name, sub, false).replace('<input', n ? '<input' : '<input disabled');
      }).join('');
      $('locationChoices').innerHTML = a.locations.length ? html
        : '<p class="hint">Sorry, no boxes of that type are free for those dates. Try another date or box type.</p>' + html;
      refreshButton();
    });
  }

  function refreshButton() {
    var ok = lastAvailability && val('location_id') && $('name').value.trim() && $('email').validity.valid && $('email').value && $('terms').checked;
    payBtn.disabled = !ok;
    var days = val('days');
    if (lastAvailability && days) {
      var hire = options.hires.filter(function (h) { return String(h.days) === days; })[0];
      $('summary').hidden = false;
      $('summary').innerHTML = 'Collect <strong>' + pretty(lastAvailability.start) + '</strong>, return by <strong>' +
        pretty(lastAvailability.end) + '</strong><br>To pay today: <strong>' + pounds(hire.pence) + '</strong>';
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
      checkAvailability();
    }).catch(function () {
      setStatus('Something went wrong. Please try again, or email hello@bikeboxhire.io.', 'error');
      payBtn.disabled = false;
    });
  });
})();
