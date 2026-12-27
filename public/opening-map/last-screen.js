/* Runs first in the page (index.html), when skip.js found the screen the page was left with: puts that back, to look at,
   until the app under it shows the same (src/lastScreen.ts, which also saved it). Until it is ready the page stays hidden,
   so the browser keeps the old page up. Whatever goes wrong here, the ordinary start follows. (Cached for a week by its
   address: raise the ?v= in index.html with every change.) */
(function () {
  var page = document.documentElement;
  if (!page.classList.contains('last-screen')) return;
  var box;
  var painted;
  // main.tsx starts the app after this: its work would hold up the paint.
  window.lastScreenPainted = new Promise(function (resolve) {
    painted = resolve;
  });
  // Chromium (which alone has userAgentData) keeps the old page up for half a second at most: after that the window is
  // blank. Firefox and Safari drop it at once, so there the picture can't wait for anything.
  var WAIT_MS = navigator.userAgentData ? 350 : 0;
  function look() {
    return [innerWidth, innerHeight, matchMedia('(prefers-color-scheme: dark)').matches].join();
  }
  var was = look();
  function resized() {
    if (look() !== was) end(); // (some windows say "resize" on every load)
  }
  function end() {
    painted();
    page.classList.remove('last-screen', 'last-screen-on');
    if (box) box.remove();
    // Styles that still don't answer would keep the browser from painting anything: the app asks for them itself.
    var late = document.querySelectorAll('link[rel=stylesheet][blocking=render]');
    for (var i = 0; i < late.length; i++) if (!late[i].sheet) late[i].remove();
    removeEventListener('pointerdown', end, true);
    removeEventListener('wheel', end, true);
    removeEventListener('keydown', end, true);
    removeEventListener('resize', resized);
  }
  try {
    var s = JSON.parse(sessionStorage.getItem('throttle-coach.last-screen.v1'));
    var app = document.querySelector('script[type=module][src]').getAttribute('src');
    var age = Date.now() - s.at;
    // Another version of the app has other styles; another window or theme another layout.
    if (s.app !== app || !(age >= 0 && age < 3600000) || s.look !== look()) return end();
    box = document.createElement('div');
    box.id = 'last-screen';
    box.inert = true;
    box.setAttribute('aria-hidden', 'true');
    box.innerHTML = s.html;
    each('[data-style]', function (el) {
      el.style.cssText = el.getAttribute('data-style'); // (the page's CSP refuses style attributes in HTML)
    });
    var waiting = 1;
    var ready = function () {
      if (--waiting === 0) show();
    };
    s.css.forEach(function (href) {
      var link = document.querySelector('link[rel=stylesheet][href="' + href + '"]'); // (skip.js asked for it)
      if (!link) return end();
      if (link.sheet) return;
      waiting++;
      link.addEventListener('load', ready);
      link.addEventListener('error', function () {
        link.remove(); // or the app would take it for loaded
        end();
      });
    });
    var styled = false;
    var show = function () {
      if (styled) return;
      styled = true;
      if (!WAIT_MS) return appear();
      // The map's tiles come from the browser's cache: a moment for them, so they don't pop in.
      var tiles = document.fonts
        ? s.fonts.map(function (font) {
            return document.fonts.load(font).catch(function () {});
          })
        : [];
      each('img', function (img) {
        if (!img.complete) tiles.push(img.decode().catch(function () {}));
      });
      Promise.race([Promise.all(tiles), new Promise(function (r) { setTimeout(r, WAIT_MS); })]).then(appear);
    };
    var appear = function () {
      if (!page.classList.contains('last-screen')) return; // over already
      page.classList.add('last-screen-on');
      each('[data-scroll]', function (el) {
        var at = el.getAttribute('data-scroll').split(',');
        el.scrollTop = +at[0];
        el.scrollLeft = +at[1];
      });
      requestAnimationFrame(function () {
        setTimeout(painted);
      });
      setTimeout(painted, 100); // (no frames in a hidden tab)
    };
    document.body.appendChild(box);
    // Styles that don't come soon are not in the cache: no use waiting for them.
    setTimeout(function () {
      if (!styled) end();
    }, 800);
    // Never in the way: it goes as soon as the user does something, or if the app doesn't take over.
    addEventListener('pointerdown', end, true);
    addEventListener('wheel', end, true);
    addEventListener('keydown', end, true);
    addEventListener('resize', resized);
    setTimeout(end, 8000);
    ready();
  } catch (e) {
    end();
  }
  function each(selector, fn) {
    var all = box.querySelectorAll(selector);
    for (var i = 0; i < all.length; i++) fn(all[i]);
  }
})();
