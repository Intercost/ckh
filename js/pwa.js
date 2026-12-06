/* Registers the CKH App service worker. Loaded deferred from every page;
   failures are ignored so the site works exactly as before without it. */
(function () {
  if (!('serviceWorker' in navigator)) return;
  // pwa.js always lives at /js/pwa.js, so ../sw.js resolves to the site root.
  // currentScript is only valid while this file is evaluating - capture it now,
  // not inside the load listener.
  var swUrl = new URL('../sw.js', document.currentScript.src).href;
  window.addEventListener('load', function () {
    navigator.serviceWorker.register(swUrl).catch(function () {});
  });
})();
