/* VidProx Browser — static multi-tab browser front-end.
 *
 * Architecture note (see README): the existing proxy at vidprox.onrender.com is a
 * Scramjet service-worker proxy. Its client API (`initBootstrap`) must run on the
 * proxy's own origin, so a static site on another domain cannot drive it directly.
 * Instead every tab embeds the proxy's own viewer page with the `?url=` parameter,
 * which the proxy reads on load. All destination traffic therefore still flows
 * through the existing proxy; the destination is never loaded directly.
 */

(function () {
  "use strict";

  var PROXY_ORIGIN = "https://vidprox.onrender.com/";
  var SEARCH_URL = "https://search.brave.com/search?q=";
  var COLD_START_HINT_MS = 10000;
  var ERROR_AFTER_MS = 75000;
  var FAVICON_SERVICE = "https://icons.duckduckgo.com/ip3/";

  var tabsEl = document.getElementById("tabs");
  var contentEl = document.getElementById("content");
  var tabTemplate = document.getElementById("tabTemplate");
  var viewTemplate = document.getElementById("viewTemplate");

  var addressInput = document.getElementById("addressInput");
  var omnibox = document.getElementById("omnibox");
  var omniIcon = document.getElementById("omniIcon");
  var backBtn = document.getElementById("backBtn");
  var forwardBtn = document.getElementById("forwardBtn");
  var reloadBtn = document.getElementById("reloadBtn");
  var homeBtn = document.getElementById("homeBtn");
  var newTabBtn = document.getElementById("newTabBtn");
  var progressEl = document.getElementById("progress");
  var toastEl = document.getElementById("toast");

  var tabs = [];
  var activeId = null;
  var tabSeq = 0;

  /* ---------------- helpers ---------------- */

  function uid() {
    tabSeq += 1;
    return "t" + tabSeq;
  }

  function proxyUrl(destination, bustCache) {
    var url = PROXY_ORIGIN + "?url=" + encodeURIComponent(destination);
    if (bustCache) url += "&_r=" + Date.now();
    return url;
  }

  function hostOf(url) {
    try {
      return new URL(url).hostname.replace(/^www\./, "");
    } catch (e) {
      return "";
    }
  }

  function prettyUrl(url) {
    if (!url) return "";
    return url;
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function toast(message) {
    toastEl.textContent = message;
    toastEl.classList.add("on");
    clearTimeout(toastEl._t);
    toastEl._t = setTimeout(function () {
      toastEl.classList.remove("on");
    }, 2600);
  }

  var searchWords = new Set([
    "search", "google", "bing", "duckduckgo", "brave", "how", "what", "why",
    "who", "when", "where", "is", "are", "the", "a", "an", "best", "news",
    "weather", "near", "me", "vs", "and", "or", "to", "in", "of", "for"
  ]);

  /* Turn whatever the user typed into a page to load. */
  function resolveInput(raw) {
    var value = String(raw == null ? "" : raw).trim();
    if (!value) return null;

    // Explicit scheme: only http(s) is navigable. Never treat other schemes as a
    // search (that would let `javascript:` style input reach the proxy).
    var schemeMatch = /^([a-z][a-z0-9+.\-]*):/i.exec(value);
    if (schemeMatch) {
      var scheme = schemeMatch[1].toLowerCase();
      if (scheme !== "http" && scheme !== "https") return { error: "Only http and https addresses are supported." };
      try {
        var explicit = new URL(value);
        if (!explicit.hostname) return { error: "That address is missing a host." };
        return { kind: "page", url: explicit.href };
      } catch (e) {
        return { error: "That does not look like a valid address." };
      }
    }

    var hasSpace = /\s/.test(value);
    var looksLikeHost =
      !hasSpace &&
      (/^[^\s/]+\.[a-z]{2,}(?::\d+)?(\/|$|\?|#)/i.test(value) ||
        /^localhost(?::\d+)?(\/|$)/i.test(value) ||
        /^\d{1,3}(\.\d{1,3}){3}(?::\d+)?(\/|$)/.test(value));

    if (looksLikeHost) {
      try {
        var asUrl = new URL("https://" + value);
        if (asUrl.hostname) return { kind: "page", url: asUrl.href };
      } catch (e) {
        /* fall through to search */
      }
    }

    return { kind: "search", url: SEARCH_URL + encodeURIComponent(value) };
  }

  function titleFor(entry) {
    if (!entry || entry.kind === "newtab") return "New Tab";
    var host = hostOf(entry.url);
    try {
      var parsed = new URL(entry.url);
      if (host === "search.brave.com" && parsed.searchParams.get("q")) {
        return parsed.searchParams.get("q");
      }
    } catch (e) {}
    return host || entry.url;
  }

  function hueFor(text) {
    var h = 0;
    for (var i = 0; i < text.length; i += 1) h = (h * 31 + text.charCodeAt(i)) % 360;
    return h;
  }

  /* ---------------- tab model ---------------- */

  function createTab(options) {
    options = options || {};
    var id = uid();
    var tabNode = tabTemplate.content.firstElementChild.cloneNode(true);
    var viewNode = viewTemplate.content.firstElementChild.cloneNode(true);

    var tab = {
      id: id,
      el: tabNode,
      view: viewNode,
      titleEl: tabNode.querySelector(".tab-title"),
      faviconEl: tabNode.querySelector(".tab-favicon"),
      faviconImg: tabNode.querySelector(".tab-favicon img"),
      letterEl: tabNode.querySelector(".tab-favicon .letter"),
      closeEl: tabNode.querySelector(".tab-close"),
      pageEl: viewNode.querySelector(".page"),
      coverEl: viewNode.querySelector(".loadcover"),
      loadMsg: viewNode.querySelector(".loadmsg"),
      loadSub: viewNode.querySelector(".loadsub"),
      loadErr: viewNode.querySelector(".loaderr"),
      ntpEl: viewNode.querySelector(".ntp"),
      ntpInput: viewNode.querySelector(".ntp-input"),
      ntpForm: viewNode.querySelector(".ntp-form"),
      iframe: null,
      entries: [{ kind: "newtab" }],
      index: 0,
      loading: false,
      hintTimer: null,
      errorTimer: null
    };

    tabNode.dataset.id = id;
    viewNode.dataset.id = id;
    tabNode.setAttribute("aria-selected", "false");

    tabNode.addEventListener("click", function () { activateTab(id); });
    tabNode.addEventListener("auxclick", function (event) {
      if (event.button === 1) {
        event.preventDefault();
        closeTab(id);
      }
    });
    tab.closeEl.addEventListener("click", function (event) {
      event.stopPropagation();
      closeTab(id);
    });

    tab.ntpForm.addEventListener("submit", function (event) {
      event.preventDefault();
      navigate(tab, tab.ntpInput.value);
    });

    tab.ntpEl.querySelectorAll(".shortcuts button").forEach(function (button) {
      button.addEventListener("click", function () {
        navigate(tab, button.dataset.url);
      });
    });

    tab.coverEl.addEventListener("click", function (event) {
      var action = event.target.closest("[data-action]");
      if (!action) return;
      if (action.dataset.action === "retry") {
        var entry = tab.entries[tab.index];
        if (entry && entry.kind === "page") loadPage(tab, entry.url, true);
      } else if (action.dataset.action === "home") {
        goNewTab(tab);
      }
    });

    tabsEl.appendChild(tabNode);
    contentEl.appendChild(viewNode);
    tabs.push(tab);
    updateTabChrome(tab);
    showNewTab(tab);

    if (options.activate !== false) activateTab(id);
    if (options.url) navigate(tab, options.url);
    return tab;
  }

  function tabById(id) {
    for (var i = 0; i < tabs.length; i += 1) if (tabs[i].id === id) return tabs[i];
    return null;
  }

  function activeTab() {
    return tabById(activeId);
  }

  function activateTab(id) {
    var tab = tabById(id);
    if (!tab) return;
    activeId = id;
    tabs.forEach(function (t) {
      var on = t.id === id;
      t.el.classList.toggle("active", on);
      t.el.setAttribute("aria-selected", on ? "true" : "false");
      t.view.classList.toggle("active", on);
    });
    tab.el.scrollIntoView({ block: "nearest", inline: "nearest" });
    syncChrome();
  }

  function closeTab(id) {
    var index = -1;
    for (var i = 0; i < tabs.length; i += 1) if (tabs[i].id === id) index = i;
    if (index === -1) return;
    var tab = tabs[index];

    clearTimeout(tab.hintTimer);
    clearTimeout(tab.errorTimer);
    if (tab.iframe) tab.iframe.src = "about:blank";
    tab.el.remove();
    tab.view.remove();
    tabs.splice(index, 1);

    if (!tabs.length) {
      createTab();
      return;
    }
    if (activeId === id) {
      var next = tabs[Math.min(index, tabs.length - 1)];
      activateTab(next.id);
    }
  }

  /* ---------------- navigation ---------------- */

  function currentEntry(tab) {
    return tab.entries[tab.index];
  }

  function pushEntry(tab, entry) {
    var current = currentEntry(tab);
    if (current && current.kind === "page" && entry.kind === "page" && current.url === entry.url) {
      loadPage(tab, entry.url, true);
      return;
    }
    if (current && current.kind === "newtab" && entry.kind === "newtab") return;

    tab.entries = tab.entries.slice(0, tab.index + 1);
    tab.entries.push(entry);
    tab.index = tab.entries.length - 1;
    restoreCurrent(tab, false);
  }

  function restoreCurrent(tab, bustCache) {
    var entry = currentEntry(tab);
    if (!entry || entry.kind === "newtab") {
      showNewTab(tab);
    } else {
      loadPage(tab, entry.url, bustCache);
    }
    syncChrome();
  }

  function navigate(tab, raw) {
    var resolved = resolveInput(raw);
    if (!resolved) {
      toast("Enter an address or search term.");
      return;
    }
    if (resolved.error) {
      toast(resolved.error);
      return;
    }
    pushEntry(tab, { kind: "page", url: resolved.url });
    updateTabChrome(tab);
  }

  function goNewTab(tab) {
    var current = currentEntry(tab);
    if (current && current.kind === "newtab") {
      showNewTab(tab);
      syncChrome();
      return;
    }
    tab.entries = tab.entries.slice(0, tab.index + 1);
    tab.entries.push({ kind: "newtab" });
    tab.index = tab.entries.length - 1;
    showNewTab(tab);
    updateTabChrome(tab);
    syncChrome();
  }

  function goBack(tab) {
    if (tab.index <= 0) return;
    tab.index -= 1;
    restoreCurrent(tab, false);
    updateTabChrome(tab);
  }

  function goForward(tab) {
    if (tab.index >= tab.entries.length - 1) return;
    tab.index += 1;
    restoreCurrent(tab, false);
    updateTabChrome(tab);
  }

  function reload(tab) {
    var entry = currentEntry(tab);
    if (!entry || entry.kind !== "page") return;
    loadPage(tab, entry.url, true);
  }

  /* ---------------- rendering a page ---------------- */

  function ensureIframe(tab) {
    if (tab.iframe) return tab.iframe;
    var frame = document.createElement("iframe");
    frame.setAttribute("title", "Proxied website");
    frame.setAttribute(
      "allow",
      "fullscreen; autoplay; clipboard-read; clipboard-write; encrypted-media; picture-in-picture; web-share"
    );
    frame.setAttribute("allowfullscreen", "");
    frame.setAttribute("referrerpolicy", "no-referrer-when-downgrade");
    frame.addEventListener("load", function () {
      if (!tab.loading) return;
      finishLoading(tab);
    });
    tab.pageEl.insertBefore(frame, tab.pageEl.firstChild);
    tab.iframe = frame;
    return frame;
  }

  function loadPage(tab, url, bustCache) {
    var frame = ensureIframe(tab);
    tab.pageEl.classList.add("on");
    tab.ntpEl.classList.remove("on");
    tab.coverEl.classList.add("on");
    tab.coverEl.classList.remove("error");
    tab.loadMsg.textContent = "Connecting to proxy…";
    tab.loadSub.textContent = "Requests are routed through vidprox.onrender.com.";
    tab.loading = true;

    clearTimeout(tab.hintTimer);
    clearTimeout(tab.errorTimer);
    tab.hintTimer = setTimeout(function () {
      if (!tab.loading) return;
      tab.loadSub.textContent = "Still connecting — the free-tier proxy can take up to a minute to wake.";
    }, COLD_START_HINT_MS);
    tab.errorTimer = setTimeout(function () {
      if (!tab.loading) return;
      showLoadError(tab, url);
    }, ERROR_AFTER_MS);

    frame.src = proxyUrl(url, bustCache);
    updateTabChrome(tab);
    syncChrome();
  }

  function finishLoading(tab) {
    tab.loading = false;
    clearTimeout(tab.hintTimer);
    clearTimeout(tab.errorTimer);
    tab.coverEl.classList.remove("on", "error");
    syncChrome();
  }

  function showLoadError(tab, url) {
    tab.loading = false;
    clearTimeout(tab.hintTimer);
    clearTimeout(tab.errorTimer);
    tab.coverEl.classList.add("on", "error");
    tab.loadErr.innerHTML =
      '<div class="err-icon"><svg><use href="#i-alert" /></svg></div>' +
      "<h2>This page did not load</h2>" +
      '<p>The proxy did not respond in time. The free Render instance may be starting up, ' +
      "the site may be unreachable, or it may not work through a proxy at all.</p>" +
      '<span class="errurl">' + escapeHtml(url) + "</span>" +
      '<button type="button" data-action="retry">Try again</button>';
    syncChrome();
  }

  function showNewTab(tab) {
    tab.pageEl.classList.remove("on");
    tab.ntpEl.classList.add("on");
    tab.coverEl.classList.remove("on", "error");
    tab.loading = false;
    clearTimeout(tab.hintTimer);
    clearTimeout(tab.errorTimer);
    tab.ntpInput.value = "";
  }

  /* ---------------- tab chrome (title / favicon) ---------------- */

  function updateTabChrome(tab) {
    var entry = currentEntry(tab);
    var title = titleFor(entry);
    tab.titleEl.textContent = title;
    tab.el.title = title;

    tab.letterEl.classList.remove("hidden");
    tab.faviconImg.classList.remove("ok");
    tab.faviconEl.classList.toggle("blank", !entry || entry.kind === "newtab");

    if (!entry || entry.kind === "newtab") {
      tab.faviconImg.removeAttribute("src");
      tab.letterEl.textContent = "";
      return;
    }

    var host = hostOf(entry.url);
    var letter = (host.replace(/^www\./, "")[0] || "?").toUpperCase();
    tab.letterEl.textContent = letter;
    tab.letterEl.style.background = "hsl(" + hueFor(host) + " 46% 40%)";

    var img = tab.faviconImg;
    img.onload = function () {
      img.classList.add("ok");
      tab.letterEl.classList.add("hidden");
    };
    img.onerror = function () {
      img.classList.remove("ok");
      tab.letterEl.classList.remove("hidden");
    };
    img.src = FAVICON_SERVICE + host + ".ico";
  }

  /* ---------------- global chrome sync ---------------- */

  function syncChrome() {
    var tab = activeTab();
    if (!tab) return;
    var entry = currentEntry(tab);
    var isPage = !!entry && entry.kind === "page";

    backBtn.disabled = tab.index <= 0;
    forwardBtn.disabled = tab.index >= tab.entries.length - 1;

    if (document.activeElement !== addressInput) {
      addressInput.value = isPage ? prettyUrl(entry.url) : "";
    }
    addressInput.placeholder = "Search with Brave or enter an address";
    omniIcon.innerHTML = '<svg><use href="#' + (isPage ? "i-globe" : "i-search") + '" /></svg>';

    progressEl.classList.toggle("on", !!tab.loading);
  }

  /* ---------------- events ---------------- */

  omnibox.addEventListener("submit", function (event) {
    event.preventDefault();
    var tab = activeTab();
    if (!tab) return;
    navigate(tab, addressInput.value);
    addressInput.blur();
    syncChrome();
  });

  addressInput.addEventListener("focus", function () {
    addressInput.select();
  });

  addressInput.addEventListener("keydown", function (event) {
    if (event.key === "Escape") {
      syncChrome();
      addressInput.blur();
    }
  });

  backBtn.addEventListener("click", function () {
    var tab = activeTab();
    if (tab) goBack(tab);
  });
  forwardBtn.addEventListener("click", function () {
    var tab = activeTab();
    if (tab) goForward(tab);
  });
  reloadBtn.addEventListener("click", function () {
    var tab = activeTab();
    if (tab) reload(tab);
  });
  homeBtn.addEventListener("click", function () {
    var tab = activeTab();
    if (tab) goNewTab(tab);
  });
  newTabBtn.addEventListener("click", function () {
    createTab();
    addressInput.focus();
    addressInput.select();
  });

  tabsEl.addEventListener("wheel", function (event) {
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      tabsEl.scrollLeft += event.deltaY;
      event.preventDefault();
    }
  }, { passive: false });

  tabsEl.addEventListener("dblclick", function (event) {
    if (event.target === tabsEl) {
      createTab();
      addressInput.focus();
    }
  });

  document.addEventListener("keydown", function (event) {
    var mod = event.ctrlKey || event.metaKey;
    var key = event.key.toLowerCase();

    if (mod && key === "t") {
      event.preventDefault();
      createTab();
      addressInput.focus();
      addressInput.select();
      return;
    }
    if (mod && key === "w") {
      event.preventDefault();
      var tab = activeTab();
      if (tab) closeTab(tab.id);
      return;
    }
    if (mod && key === "l") {
      event.preventDefault();
      addressInput.focus();
      addressInput.select();
      return;
    }
    if (mod && key === "tab" && tabs.length > 1) {
      event.preventDefault();
      var idx = tabs.findIndex(function (t) { return t.id === activeId; });
      var delta = event.shiftKey ? -1 : 1;
      var next = tabs[(idx + delta + tabs.length) % tabs.length];
      activateTab(next.id);
      return;
    }
    // Non-reserved fallbacks: Chrome keeps Ctrl+T/W/L for itself, so these give
    // the same actions where a page is allowed to handle keys.
    if (event.altKey && !event.ctrlKey && !event.metaKey && key === "t") {
      event.preventDefault();
      createTab();
      addressInput.focus();
      addressInput.select();
      return;
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey && key === "w") {
      event.preventDefault();
      var altTab = activeTab();
      if (altTab) closeTab(altTab.id);
      return;
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey && key === "l") {
      event.preventDefault();
      addressInput.focus();
      addressInput.select();
      return;
    }
    if (event.altKey && event.key === "ArrowLeft") {
      event.preventDefault();
      var t1 = activeTab();
      if (t1) goBack(t1);
      return;
    }
    if (event.altKey && event.key === "ArrowRight") {
      event.preventDefault();
      var t2 = activeTab();
      if (t2) goForward(t2);
    }
  });

  /* ---------------- boot ---------------- */

  createTab();

  /* Small read-only-ish hook used by the automated test pass. */
  window.vidproxBrowser = {
    tabs: function () {
      return tabs.map(function (t) {
        var entry = currentEntry(t);
        return {
          id: t.id,
          active: t.id === activeId,
          title: titleFor(entry),
          url: entry && entry.kind === "page" ? entry.url : null,
          kind: entry ? entry.kind : null,
          historyLength: t.entries.length,
          historyIndex: t.index,
          loading: t.loading,
          iframeSrc: t.iframe ? t.iframe.src : null,
          iframes: t.view.querySelectorAll("iframe").length
        };
      });
    },
    activeId: function () { return activeId; },
    open: function (url) { navigate(activeTab(), url); },
    proxyUrl: proxyUrl
  };
})();
