// The background half of the action-click bridge for a background that doesn't load the
// compat shim: an MV2 background.scripts list (wrapping its runtime would cost it the
// content scripts' messages), or any background under --no-shim. Loaded before the
// extension's own scripts, it records their toolbar-click listeners; the bridge popup
// (__viaduct-action.html) calls __viaductFireClick on this page to run them with the
// active tab. It touches nothing but the click event's own methods.
(function () {
  "use strict";
  if (typeof self.__viaductFireClick === "function") return;
  var listeners = [];
  // WebKit keeps event wrappers in a weak cache; one that is collected comes back
  // unpatched, so the patched ones are held for the life of the page.
  var events = (self.__viaductClickEvents = []);
  function capture(namespace) {
    var event = namespace && namespace.onClicked;
    if (!event || typeof event.addListener !== "function" || events.indexOf(event) >= 0) return;
    var add = event.addListener;
    var remove = event.removeListener;
    try {
      event.addListener = function (fn) {
        if (typeof fn === "function" && listeners.indexOf(fn) < 0) listeners.push(fn);
        return add.apply(event, arguments);
      };
      event.removeListener = function (fn) {
        var i = listeners.indexOf(fn);
        if (i >= 0) listeners.splice(i, 1);
        return remove.apply(event, arguments);
      };
      events.push(event);
    } catch (e) {}
  }
  [typeof chrome !== "undefined" && chrome, typeof browser !== "undefined" && browser].forEach(function (api) {
    if (!api) return;
    capture(api.action);
    capture(api.browserAction);
    capture(api.pageAction);
  });

  var lastId;
  self.__viaductFireClick = function (id) {
    // The popup asks until this page answers; one click carries one id.
    if (id === lastId) return;
    lastId = id;
    var tabs = (typeof browser !== "undefined" && browser && browser.tabs) || chrome.tabs;
    var fire = function (found) {
      if (!found || !found[0]) return false;
      listeners.slice().forEach(function (fn) {
        try { fn(found[0]); } catch (e) { setTimeout(function () { throw e; }, 0); }
      });
      return true;
    };
    tabs.query({ active: true, lastFocusedWindow: true }).then(function (found) {
      if (!fire(found)) return tabs.query({ active: true, currentWindow: true }).then(fire);
    });
  };
})();
