/* AdTest LAB ad tag. Renders a placeholder creative and reports a SYNTHETIC impression to the
   AdTest collector. It contains no third-party ad code and generates no monetizable events. */
(function () {
  var q = new URLSearchParams(location.search);
  var run = q.get('adtest_run'), key = q.get('adtest_k'), collector = q.get('adtest_collector');
  var session = Math.random().toString(36).slice(2);
  function send(type, placement) {
    if (!run || !collector) return;
    fetch(collector, { method: 'POST', headers: { 'content-type': 'application/json' }, keepalive: true,
      body: JSON.stringify({ run: run, k: key, type: type, placement: placement, session: session, webdriver: !!navigator.webdriver }) })
      .catch(function () {});
  }
  document.querySelectorAll('[data-ad-slot]').forEach(function (el) {
    var id = el.getAttribute('data-ad-slot');
    el.innerHTML = '<div class="lab-creative">LAB AD · ' + id + ' · synthetic</div>';
    el.setAttribute('data-rendered', '1');
    var io = new IntersectionObserver(function (es) { es.forEach(function (e) {
      if (e.isIntersecting && !el.dataset.imp) { el.dataset.imp = '1'; send('impression', id); } }); }, { threshold: 0.5 });
    io.observe(el);
  });
})();
