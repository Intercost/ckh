/* Registers the CKH App service worker. Loaded deferred from every page;
   failures are ignored so the site works exactly as before without it. */
(function () {
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', function () {
    // pwa.js always lives at /js/pwa.js, so ../sw.js resolves to the site root.
    var swUrl = new URL('../sw.js', document.currentScript.src).href;
    navigator.serviceWorker.register(swUrl).catch(function () {});
  });
})();
