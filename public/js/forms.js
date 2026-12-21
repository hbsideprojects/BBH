// Sends any <form data-form-type="..."> to our own backend at /api/enquiry.
// The Worker (src/worker.js) saves it and emails hello@bikeboxhire.io.
document.querySelectorAll('form[data-form-type]').forEach(function (form) {
  var status = form.querySelector('.form-status');
  var button = form.querySelector('button[type="submit"]');
  var label = button.textContent;

  form.addEventListener('submit', function (evt) {
    evt.preventDefault();
    if (!form.checkValidity()) {
      status.textContent = 'Please fill in your name, a valid email and a message.';
      status.className = 'form-status error';
      return;
    }
    var data = new FormData(form);
    data.append('form_type', form.dataset.formType);
    button.disabled = true;
    button.textContent = 'Sending…';

    fetch('/api/enquiry', { method: 'POST', body: data, headers: { Accept: 'application/json' } })
      .then(function (res) { if (!res.ok) throw new Error(); return res.json(); })
      .then(function () {
        form.reset();
        status.textContent = "Thanks, that's sent! We aim to reply within 24 hours.";
        status.className = 'form-status ok';
      })
      .catch(function () {
        status.textContent = 'Something went wrong. Please email hello@bikeboxhire.io instead.';
        status.className = 'form-status error';
      })
      .finally(function () {
        button.disabled = false;
        button.textContent = label;
      });
  });
});
