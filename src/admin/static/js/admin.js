/**
 * Alexi Admin JS
 *
 * Authentication uses HttpOnly cookies (`adminToken`) — JWTs are never stored
 * in localStorage.
 *
 * Injects the `X-CSRFToken` header from the `csrftoken` cookie on HTMX
 * requests, handles `X-Admin-Redirect` after login/logout responses, and
 * manages the color theme (light / dark / auto) via `data-theme` on `<html>`
 * and `localStorage` under `"adminTheme"`.
 */
(function () {
  // -------------------------------------------------------------------------
  // CSRF & redirect helpers
  // -------------------------------------------------------------------------

  function getCookie(name) {
    var prefix = name + "=";
    var parts = document.cookie ? document.cookie.split(";") : [];
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i].trim();
      if (part.indexOf(prefix) === 0) {
        return part.slice(prefix.length);
      }
    }
    return null;
  }

  function isSafeRedirect(url) {
    return (
      typeof url === "string" &&
      url.length > 0 &&
      url.charAt(0) === "/" &&
      url.charAt(1) !== "/" &&
      url.charAt(1) !== "\\"
    );
  }

  // Inject CSRF token header on every HTMX request
  document.body.addEventListener("htmx:configRequest", function (evt) {
    var csrfToken = getCookie("csrftoken");
    if (csrfToken) {
      evt.detail.headers["X-CSRFToken"] = csrfToken;
    }
  });

  // Handle login/logout redirects returned via X-Admin-Redirect
  document.body.addEventListener("htmx:afterRequest", function (evt) {
    var redirect = evt.detail.xhr.getResponseHeader("X-Admin-Redirect");
    if (redirect && isSafeRedirect(redirect)) {
      window.location.href = redirect;
    }
  });

  // -------------------------------------------------------------------------
  // Theme management
  // Supported values: "auto" (follows system), "light", "dark"
  // -------------------------------------------------------------------------

  var THEME_KEY = "adminTheme";
  var THEMES = ["auto", "dark", "light"];
  var THEME_ICONS = { auto: "\u25D0", dark: "\u263E", light: "\u2600" };

  function updateThemeIcon(theme) {
    var btn = document.querySelector(".admin-theme-toggle");
    if (btn) btn.textContent = THEME_ICONS[theme] || THEME_ICONS.auto;
  }

  function applyTheme(theme) {
    if (THEMES.indexOf(theme) === -1) theme = "auto";
    document.documentElement.setAttribute("data-theme", theme);
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch (_e) {}
    updateThemeIcon(theme);
  }

  function toggleTheme() {
    var current = document.documentElement.getAttribute("data-theme") || "auto";
    var idx = THEMES.indexOf(current);
    var next = THEMES[(idx + 1) % THEMES.length];
    applyTheme(next);
  }

  // Restore saved theme immediately (before paint to avoid flash)
  var savedTheme = null;
  try {
    savedTheme = localStorage.getItem(THEME_KEY);
  } catch (_e) {}
  applyTheme(savedTheme || "auto");

  // Expose theme helpers globally
  window.adminTheme = {
    apply: applyTheme,
    toggle: toggleTheme,
    get: function () {
      return document.documentElement.getAttribute("data-theme") || "auto";
    },
  };
})();
