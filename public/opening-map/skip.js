/* Runs before the first paint (index.html): no picture of the opening map when the map will open somewhere else, or when
   its own tiles are still in the browser's cache. src/bootMap.ts writes down how the map opened (bootMap.test.ts runs this).
   That note outlives the cache: after a hard refresh or a cleared cache nothing is there to show quickly, so the picture is
   needed as on a first visit. This file tells: it was downloaded just now, not cached. (Cached for a week by its address:
   raise the ?v= in index.html with every change.) */
(function () {
  try {
    if (sessionStorage.getItem('throttle-coach.last-screen.v1')) document.documentElement.classList.add('last-screen'); // see last-screen.js
    if (sessionStorage.getItem('throttle-coach.reload-trip.v1')) return skip();
    var me = document.currentScript && performance.getEntriesByName(document.currentScript.src)[0];
    if (me && me.transferSize > me.encodedBodySize) return; // (a mere "not changed" answer is smaller than the file)
    var last = JSON.parse(localStorage.getItem('throttle-coach.opening-map.v1')) || {};
    var age = Date.now() - last.at;
    var look = (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') + innerWidth;
    var cached = last.look === look && age >= 0 && age < 86400000; // the tiles' max-age
    if (last.located || cached) skip();
  } catch (e) {
    /* storage blocked: the picture shows */
  }
  function skip() {
    document.documentElement.classList.add('no-boot-map');
  }
})();
