/* Runs before the first paint (index.html): no picture of the opening map when the map will open somewhere else, or when
   its own tiles are still in the browser's cache. src/bootMap.ts writes down how the map opened (bootMap.test.ts runs this).
   That note outlives the cache: after a hard refresh or a cleared cache nothing is there to show quickly, so the picture is
   needed as on a first visit. This file tells: it was downloaded just now, not cached. (Cached for a week by its address:
   raise the ?v= in index.html with every change.) */
(function () {
  try {
    var last = sessionStorage.getItem('throttle-coach.last-screen.v1');
    var s = last && JSON.parse(last);
    // Not for another version of the app: its styles would stay, over this one's. (The build puts this behind that script.)
    var app = document.querySelector('script[type=module][src]');
    if (s && !(app && app.getAttribute('src') !== s.app) && Date.now() - s.at < 3600000) {
      document.documentElement.classList.add('last-screen'); // see last-screen.js
      // Nothing is painted before last-screen.js has run and the styles are there: the browser keeps the old page up.
      add('expect', '#last-screen-ready');
      s.css.forEach(function (href) {
        if (!document.querySelector('link[rel=stylesheet][href="' + href + '"]')) add('stylesheet', href);
      });
    }
    if (sessionStorage.getItem('throttle-coach.reload-trip.v1')) return skip();
    // Where the user had moved the map (src/features/map/keptView.ts): it opens there.
    var view = JSON.parse(sessionStorage.getItem('throttle-coach.map-view.v1'));
    var ago = view ? Date.now() - view.at : -1;
    if (ago >= 0 && ago < 3600000) return skip();
    var me = document.currentScript && performance.getEntriesByName(document.currentScript.src)[0];
    if (me && me.transferSize > me.encodedBodySize) return; // (a mere "not changed" answer is smaller than the file)
    var opened = JSON.parse(localStorage.getItem('throttle-coach.opening-map.v1')) || {};
    var age = Date.now() - opened.at;
    var look = (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') + innerWidth;
    var cached = opened.look === look && age >= 0 && age < 86400000; // the tiles' max-age
    if (opened.located || cached) skip();
  } catch (e) {
    /* storage blocked: the picture shows */
  }
  function add(rel, href) {
    var link = document.createElement('link');
    link.rel = rel;
    if (rel === 'stylesheet') link.crossOrigin = ''; // as the app asks for it, so that finds it loaded
    link.setAttribute('blocking', 'render');
    link.setAttribute('href', href);
    document.head.appendChild(link);
  }
  function skip() {
    document.documentElement.classList.add('no-boot-map');
  }
})();
