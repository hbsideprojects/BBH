// Confirmation page: shows the booking once Stripe has told us it's paid.
(function () {
  var box = document.getElementById('confirmBox');
  var q = new URLSearchParams(location.search);
  var tries = 0;
  function esc(s) { var d = document.createElement('div'); d.textContent = s == null ? '' : s; return d.innerHTML; }
  function pretty(ymd) {
    return new Date(ymd + 'T00:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
  }
  function load() {
    fetch('/api/booking?' + new URLSearchParams({ ref: q.get('ref') || '', session_id: q.get('session_id') || '' }))
      .then(function (r) { return r.json(); })
      .then(function (b) {
        if (b.error) throw new Error();
        // Stripe's confirmation can take a few seconds to reach us
        if (b.status === 'pending' && tries++ < 10) return setTimeout(load, 2000);
        if (b.status !== 'confirmed') {
          box.innerHTML = '<h1 class="script">Almost there</h1><p class="lead">We\'re still waiting for the payment to confirm. You\'ll get an email as soon as it does. Your reference is <strong>' + esc(b.ref) + '</strong>.</p>';
          return;
        }
        box.innerHTML = '<h1 class="script">You\'re booked!</h1>' +
          '<p class="lead">A confirmation email is on its way.</p>' +
          (b.pickup_code ? '<div class="pickup-code"><p>Your pick-up code</p><p class="pickup-code__num">' + esc(b.pickup_code) + '</p>' +
            '<p>To collect, tap your phone on the tag on the box and type this code. To drop off, tap the tag at the shop counter (or in the locker) and type it again. It\'s in your email too.</p></div>' : '') +
          (b.hire_link ? '<p><a class="btn btn--dark" href="' + esc(b.hire_link) + '">Open my hire page</a><br><small>Dates, address and map, packing steps and a race checklist.</small></p>' : '') +
          '<div class="details-list"><p><strong>Reference:</strong> ' + esc(b.ref) + '</p>' +
          '<p><strong>Box:</strong> ' + esc(b.box_name) + ', ' + esc(b.hire_days) + ' days</p>' +
          '<p><strong>Collect:</strong> ' + esc(pretty(b.start_date)) + '</p>' +
          '<p><strong>Return by:</strong> ' + esc(pretty(b.end_date)) + '</p>' +
          '<p><strong>Collection point:</strong> ' + esc([b.location_name, b.address, b.city].filter(Boolean).join(', ')) + '</p></div>' +
          '<p>Questions? <a href="/contact/">Get in touch</a>.</p>';
      })
      .catch(function () {
        box.innerHTML = '<h1 class="script">We couldn\'t find that booking</h1><p class="lead">If you\'ve paid, check your email for your confirmation, or contact <a href="mailto:hello@bikeboxhire.io">hello@bikeboxhire.io</a>.</p>';
      });
  }
  load();
})();
