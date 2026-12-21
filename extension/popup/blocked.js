/* The original link stays in this tab until the user copies it or opens Brave. */
(function () {
  'use strict';
  var site = new URLSearchParams(location.search).get('site');
  if (site) document.getElementById('site-name').textContent = site;
  var original;
  try {
    var value = new URLSearchParams(location.hash.slice(1)).get('url');
    if (!value) return;
    original = new URL(value);
    if (!/^https?:$/.test(original.protocol)) return;
  } catch (_) { return; }
  document.getElementById('site-name').textContent = original.hostname;
  var input = document.getElementById('original-url');
  input.value = original.href;
  document.getElementById('link-controls').hidden = false;
  if (/Mac/i.test(navigator.userAgentData ? navigator.userAgentData.platform : navigator.platform)) {
    document.getElementById('open-brave').href = 'rai-brave://open?url=' + encodeURIComponent(original.href);
    document.getElementById('brave-controls').hidden = false;
  }
  document.getElementById('copy-link').addEventListener('click', async function () {
    var status = document.getElementById('copy-status');
    try {
      await navigator.clipboard.writeText(original.href);
      status.textContent = 'Link copied. Paste it into Brave.';
    } catch (_) {
      input.focus();
      input.select();
      status.textContent = 'Copy the selected link, then paste it into Brave.';
    }
  });
})();
