/* Runs before the first paint (index.html): no picture of the opening map when the map will open somewhere else, or when
   its own tiles are still in the browser's cache. src/bootMap.ts writes down how the map opened (bootMap.test.ts runs this). */
(function () {
  try {
    var last = JSON.parse(localStorage.getItem('throttle-coach.opening-map.v1')) || {};
    var age = Date.now() - last.at;
    var look = (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') + innerWidth;
    var cached = last.look === look && age >= 0 && age < 86400000; // the tiles' max-age
    if (last.located || cached || sessionStorage.getItem('throttle-coach.reload-trip.v1')) document.documentElement.classList.add('no-boot-map');
  } catch (e) {
    /* storage blocked: the picture shows */
  }
})();
