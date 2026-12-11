# VidProx Browser

A static, multi-tab browser UI that browses the web through your existing proxy at
`https://vidprox.onrender.com`.

No backend, no build step, no framework, no dependencies. Upload the folder to any static host.

```
index.html      markup, inline SVG icon sprite, templates
styles.css      dark theme, tab strip, toolbar, new tab page, error panel
script.js       tab model, per-tab history, proxy URL construction, input parsing
assets/         favicon.svg
```

---

## 1. How the existing proxy works (from the supplied ZIP)

The supplied project is **not** a URL-rewriting proxy with a `/proxy?url=` endpoint. It is a
[Scramjet](https://github.com/MercuryWorkshop/scramjet) service-worker proxy:

- `server.mjs` boots `@mercuryworkshop/proxy-bootstrap` and delegates Scramjet's routes to it.
- The browser registers a service worker at `/sw.js`, which imports `/controller/controller.sw.js`.
- Proxied pages are served from `/~/sj/<session>/<id>/<encoded-url>` and every request from them is
  intercepted by that service worker.
- Network traffic is tunnelled over a WebSocket to `/wisp/` on the same origin, then through the
  libcurl WebAssembly transport to the real site.
- The viewer page (`public/index.html`) calls the global `initBootstrap()`, gets a Scramjet
  controller, creates a frame on an `<iframe>`, and drives it with `frame.go(url)` / `frame.reload()`.
- It accepts `?url=` to deep-link a destination.

**Consequence:** `initBootstrap()` registers `/sw.js` and opens `wss://<page-host>/wisp/` relative to
the **document's own origin**. Its bundles (`/controller/*`, `/scram/*`, `/clients/*`) are also loaded
from that origin. A static page on a different domain therefore cannot call that API: it would look
for `sw.js` and `/wisp/` on its own host, and those do not exist there.

That single fact determines the architecture below. It is not a preference; it is how this proxy is
built.

## 2. How this browser uses the proxy

Each tab embeds the proxy's own viewer page:

```
https://vidprox.onrender.com/?url=<encodeURIComponent(destinationUrl)>
```

The proxy reads `?url=`, calls `frame.go()`, and renders the destination inside its own Scramjet
frame. Because the embedded page runs on the proxy's origin, service-worker registration, the Wisp
tunnel and all rewriting work exactly as they do for the proxy's own landing page.

```
VidProx Browser (static, any domain)
└── iframe  →  vidprox.onrender.com/?url=<destination>
               └── Scramjet frame  →  service worker  →  Wisp  →  destination site
```

So:

- The destination is **never** loaded directly by this UI. Every iframe `src` is on
  `vidprox.onrender.com`; verified in testing.
- Images, CSS, JS, fonts, XHR/fetch and redirects of the destination all go through the proxy,
  because Scramjet rewrites them inside its own frame.
- Reload adds `&_r=<timestamp>` to force a fresh proxied request. The proxy ignores extra params.
- The proxy's own 57px header (its address bar and Go/Reload buttons) is hidden by shifting the
  embedded page up by exactly that height and adding the same height back, so the proxied viewport
  still measures the full content area. See `--proxy-chrome` in `styles.css`.
- No proxy code was modified. No second backend exists.

## 3. Features

**Tabs** — create, close, switch, horizontal scroll on overflow, middle-click to close, favicon or a
generated letter tile, truncated titles, clear active state, new-tab button. Closing the active tab
selects its neighbour; closing the last tab opens a fresh blank tab. Switching tabs never reloads a
site: each tab keeps one live iframe that is only hidden.

**Toolbar** — back, forward, reload, home, and an address bar that accepts full URLs, bare domains
(HTTPS added automatically), and search queries. It shows the current destination and re-syncs when
you go back or forward. Non-`http(s)` schemes such as `javascript:` are rejected with a message
rather than being proxied.

**Per-tab history** — each tab has its own entry stack and index, with forward entries discarded on a
new navigation, correct disabled states, and address-bar sync. Native iframe history is not used; it
cannot represent proxied navigation reliably.

**New tab page** — search field, a visible Brave Search indicator, and four functional shortcuts.
Nothing third-party is loaded by default.

**Feedback** — indeterminate progress bar, loading cover with a cold-start hint after 10 seconds, and
an error panel with a retry action if the proxy has not answered in 75 seconds.

**Keyboard** — `Ctrl/Cmd+T`, `Ctrl/Cmd+W`, `Ctrl/Cmd+L`, `Ctrl/Cmd+Tab`, `Alt+Left/Right`, plus
`Alt+T`, `Alt+W`, `Alt+L` as non-reserved fallbacks (see limitations).

## 4. Hosting

1. Extract the ZIP.
2. Upload `index.html`, `styles.css`, `script.js` and `assets/` to the root of any static host —
   GitHub Pages, Netlify, Cloudflare Pages, S3, nginx, or a folder on an existing site.
3. Serve over **HTTPS** in production. The embedded proxy page needs a secure origin for its service
   worker; `localhost` also counts as secure for local testing.
4. Nothing to configure: no environment variables, no redirects, no CORS headers, no server.

To test locally:

```bash
cd proxy-browser
python3 -m http.server 8000
# open http://localhost:8000
```

## 5. Testing performed

Tested in a real Chromium browser against the live deployment, driven through the actual UI.

| Area | Result |
| --- | --- |
| Proxy URL construction | Pass — iframe `src` is `https://vidprox.onrender.com/?url=<encoded>`, never the destination |
| Full page load through proxy | Pass — `example.com`, `en.wikipedia.org/wiki/Web_browser`, `news.ycombinator.com` rendered with real layout and CSS |
| Multi-tab independence | Pass — two tabs on different sites, each with its own iframe, URL, title and history |
| Tab switching without reload | Pass — inactive tab's iframe `src` and rendered content unchanged after switching away and back |
| Back / forward | Pass — `example.com` → back to `news.ycombinator.com` → forward to `example.com`, with address bar and button states correct |
| Independent histories | Pass — one tab at entry 1/2 while another held 3 entries at index 2 |
| Reload | Pass — fresh request with `&_r=` cache-buster |
| URL normalisation | Pass — `example.com` became `https://example.com/` |
| Search routing | Partial — queries go to `search.brave.com`, see section 6 |
| Rejecting bad schemes | Pass — `javascript:alert(1)` blocked with an inline message, no navigation |
| Closing tabs | Pass — close button, `Alt+W`, closing the last tab creates a new blank one |
| New tab page | Pass — renders, search field navigates the current tab, shortcuts work |
| Tab overflow | Pass — 10 tabs scrolled horizontally (scrollWidth 1927 > clientWidth 1612) |
| Responsive layout | Pass — 390×844 mobile viewport, controls reflow, no duplicated proxy chrome |
| In-page link navigation | Pass — a link inside the proxied Wikipedia page navigated within the frame |
| Loading state | Pass — cover shown during navigation and cleared on load; progress bar driven by tab loading state |
| Error panel | Rendered and inspected; the 75-second timeout itself was not waited out end-to-end |
| Failed-destination behaviour | Observed — a non-existent domain produced a blank proxied frame (see limitations) |

Not tested: DRM video, authenticated sites, downloads, popups, service-worker-heavy sites, and
anything requiring a logged-in session.

## 6. Brave Search

Brave is the only search engine configured; nothing silently switches to Google, Bing or anything
else. Queries go to `https://search.brave.com/search?q=<query>` through the proxy.

What actually happened while testing:

- The first search (`perplexity ai`) hit Brave's proof-of-work check ("Verifying you're not a bot").
  Clicking **Verify** once let it through, and **real Brave results rendered** inside the frame,
  including the knowledge panel and result list.
- Every later query returned Brave's own **500 Internal Error** page, including searches typed into
  Brave's homepage search box rather than the address bar.

That is Brave's bot protection reacting to Render's datacenter egress IP, not a proxy fault and not an
iframe restriction: the same requests reach Brave and Brave answers with an error page. It cannot be
fixed from the front end, and it cannot be fixed by raising a limit on your proxy, because your proxy
has no per-IP rate limit (section 7).

What this means in practice: search works when Brave is willing to serve the IP, and shows Brave's own
error page when it is not. There is no free, key-less API that would make this reliable; Brave's
official Search API requires an API key, which a purely static site cannot hold safely.

## 7. Rate limits and capacity (for a shared school IP)

Checked because a whole school browsing from one public IP makes per-IP limits decisive:

- `server.mjs` contains no rate limiting, connection caps or throttling.
- `@mercuryworkshop/wisp-js` (0.4.1) defaults to `stream_limit_per_host: -1` and
  `stream_limit_total: -1`, i.e. unlimited, and `@mercuryworkshop/proxy-bootstrap` (0.0.5) does not
  override them.
- The only per-IP behaviour in the stack is Wisp refusing private/loopback destinations, which is a
  security boundary, not a quota.

So there is no per-IP rate limit to raise, and the proxy was left untouched. What will actually limit a
large classroom is hardware, not policy: Render's free plan gives 0.1 CPU and 512 MB, and every open
tab holds one live tunnel plus a WebAssembly Scramjet instance in that student's browser. Many
students with many tabs each means many concurrent tunnels on one small instance. The browser keeps
inactive tabs alive by design (that is what preserves their state), so tab count per student directly
drives server load. If it gets tight, the levers are a paid Render instance and asking students to
close tabs they are done with — not a rate-limit setting.

## 8. Limitations

These are properties of cross-origin embedding and of browser-based proxying, not bugs that were
overlooked.

**Because each tab embeds a page on another origin, this UI cannot read inside it:**

- Tab titles and favicons come from the destination hostname, not from the page's own `<title>` or
  icon. Favicons are fetched from DuckDuckGo's icon service by hostname, with a coloured letter tile
  as fallback; the destination itself is never contacted for an icon.
- In-page navigation (clicking a link, a form submit, a JS route change) happens inside the proxied
  frame and does not update this browser's address bar or history. Back/forward replay the addresses
  you navigated to from this UI, reloading them. This was observed directly: clicking a link inside
  the proxied Wikipedia page changed the page without changing the address bar.
- A tab's real document cannot be inspected, so a destination that fails with a blank page (observed
  with a non-existent domain) cannot be turned into a friendly error. The 75-second timeout panel
  covers the case where the proxy itself never answers.
- `window.open` and target=_blank links from a proxied site open in the real browser, outside this UI.

**Keyboard:** Chrome reserves `Ctrl+T`, `Ctrl+W` and `Ctrl+L`. Verified: pressing `Ctrl+T` opened
Chrome's own new tab and this page never saw the key. Those handlers remain for contexts that do
deliver the key (webviews, some kiosk setups), and `Alt+T` / `Alt+W` / `Alt+L` provide the same
actions where a page is allowed to handle keys.

**The proxy itself** (documented in its own README, and confirmed here) cannot make every site work:
sites that check client IP or run aggressive bot detection, DRM video, service-worker-hostile apps,
sites that pin their origin, and some login flows will fail or degrade. Render's free tier also spins
down after 15 minutes idle, so the first request can take up to a minute; the loading cover warns
about this after 10 seconds.

**Memory:** each open tab keeps a live proxied page. Many heavy tabs will use significant memory in
the student's browser.

## 9. Notes

- Licensed components belong to their authors: Scramjet, wisp-js and proxy-bootstrap are AGPL-3.0-only.
  This front end does not bundle them; it embeds your deployed instance.
- The browser sends no analytics and stores nothing except in-memory tab state.
- `window.vidproxBrowser` exposes a small read-only snapshot of tab state, used by the automated test
  pass; it cannot do anything the UI cannot.
