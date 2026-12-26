/*
 * Birch's cookie banner content script (document start, every frame).
 *
 * This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of
 * the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Order, agreed for Birch:
 *   1. DuckDuckGo autoconsent (its code unchanged, MPL-2.0) opts out of / rejects the consent pop-up.
 *      autoAction is always 'optOut': Birch never accepts cookies for the person.
 *   2. If autoconsent finds nothing (or fails), hide the banner with EasyList Cookie List
 *      element-hiding rules. Birch matches them natively and sends back only the selectors
 *      whose ids/classes exist on the page.
 *      While autoconsent is still working, the same EasyList matches are made see-through
 *      (opacity 0, not display: none, so autoconsent can still find and click them). That stops
 *      the banner and its settings panel flashing on screen while they are rejected. On success
 *      the see-through rules are removed again; on failure they become display: none.
 *   3. In the top frame, if Birch acted and the page was left scroll-locked or greyed out,
 *      restore scrolling.
 *
 * The page only gets a reply when the setting is on, so turning it off takes effect on the next
 * page load. Nothing here logs: autoconsent's logs are all off and this file never calls console.
 */
import AutoConsent from '@duckduckgo/autoconsent';

// Birch injects this object with WebViewCompat.addWebMessageListener (CookieBannerBlocker.CHANNEL_NAME).
// Remove it from window straight away (like Birch's other page channels) so page scripts can't
// detect Birch, probe the setting, or use up this frame's message quota. Our reference keeps working.
const port = window.birchCookieBanners;
try {
    delete window.birchCookieBanners;
} catch (e) {
    // Not configurable: leave it.
}
const isTop = (() => {
    try {
        return window.top === window;
    } catch (e) {
        return false;
    }
})();

if (port && typeof port.postMessage === 'function' && /^https?:$/.test(location.protocol)) {
    start();
}

function start() {
    let consent = null;
    let enabled = false;
    let hideEnabled = false;
    let restoreEnabled = false;
    let lifecycle = 'loading';
    let popupSeen = false;
    let fallbackStarted = false;
    let acted = false;
    let restoreScheduled = false;
    let userInteracted = false;
    // Once the person touches the page, a scroll lock or blur is theirs (an opened menu or
    // dialog), so Birch leaves it alone from then on (WV-19). Listened for from the start, so a
    // tap before Birch acts also counts.
    if (isTop) {
        const onInteract = () => { userInteracted = true; };
        for (const type of ['pointerdown', 'keydown', 'touchstart']) {
            try { window.addEventListener(type, onInteract, { capture: true, passive: true, once: true }); } catch (e) { /* ignore */ }
        }
    }
    let optedOut = false;
    const sentIds = new Set();
    const sentClasses = new Set();
    const MAX_TOKENS = 4000;
    // Birch ignores longer messages (CookieBannerBlocker.MAX_MESSAGE_CHARS is 128,000).
    const MAX_MESSAGE_CHARS = 120000;
    // 'mask' while autoconsent works, 'hide' once Birch falls back, 'released' after a success.
    let phase = 'mask';
    let released = false;
    let tokensStarted = false;
    let watchStartedAt = 0;
    // Looks for elements added later; null while not running.
    let stopWatching = null;
    // Every EasyList selector the page has matched so far, in the order received.
    const known = [];
    const maskSheet = makeSheet('{opacity:0!important;pointer-events:none!important}');
    const hideSheet = makeSheet('{display:none!important}');

    function post(obj) {
        send(JSON.stringify(obj));
    }

    function send(text) {
        try {
            port.postMessage(text);
        } catch (e) {
            // The channel is gone (page unloading); nothing to do.
        }
    }

    // Sends the tokens, in halves when the message would be too long for Birch to read.
    function postTokens(first, ids, classes) {
        const text = JSON.stringify({ t: 'hide', first, ids, classes });
        if (text.length > MAX_MESSAGE_CHARS && ids.length + classes.length > 1) {
            const midIds = ids.length >> 1;
            const midClasses = classes.length >> 1;
            postTokens(first, ids.slice(0, midIds), classes.slice(0, midClasses));
            postTokens(false, ids.slice(midIds), classes.slice(midClasses));
            return;
        }
        send(text);
    }

    function onAutoconsentMessage(msg) {
        if (!msg || typeof msg !== 'object') return;
        switch (msg.type) {
            case 'init':
                post({ t: 'init', url: location.href, main: isTop });
                break;
            case 'report':
                if (msg.state && msg.state.lifecycle) {
                    lifecycle = msg.state.lifecycle;
                    if (lifecycle === 'nothingDetected' || lifecycle === 'optOutFailed') startFallback();
                }
                break;
            case 'popupFound':
                popupSeen = true;
                // A pop-up that autoconsent found but could not close within 6 s still gets hidden.
                setTimeout(() => {
                    if (!optedOut && lifecycle !== 'done' && lifecycle !== 'optOutSucceeded') startFallback();
                }, 6000);
                break;
            case 'optOutResult':
                if (msg.result) {
                    // The report that says so may come later, or not at all.
                    optedOut = true;
                    markActed();
                    scheduleRelease();
                } else {
                    startFallback();
                }
                break;
            case 'autoconsentDone':
                markActed();
                scheduleRelease();
                break;
            default:
                break;
        }
        return Promise.resolve();
    }

    port.addEventListener('message', (event) => {
        let msg;
        try {
            msg = JSON.parse(event.data);
        } catch (e) {
            return;
        }
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'initResp' && !enabled) {
            enabled = true;
            const birch = msg.birch || {};
            hideEnabled = birch.hide === true;
            restoreEnabled = birch.restore === true && isTop;
            try {
                consent.receiveMessageCallback({ type: 'initResp', config: msg.config, rules: msg.rules });
            } catch (e) {
                // A rule problem must never break the page; fall back to hiding.
            }
            scheduleFallbackTimer();
            startMask();
        } else if (msg.type === 'hideResp' && enabled) {
            onSelectors(Array.isArray(msg.selectors) ? msg.selectors : []);
        }
    });

    // Sends 'init' straight away; the rules come back in 'initResp'.
    try {
        consent = new AutoConsent(onAutoconsentMessage);
    } catch (e) {
        return;
    }

    function whenReady(fn) {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', fn, { once: true });
        } else {
            fn();
        }
    }

    function scheduleFallbackTimer() {
        whenReady(() => {
            // autoconsent keeps retrying for a while; if it has not found a pop-up 3 s after the
            // document is ready, start hiding.
            setTimeout(() => {
                if (!popupSeen && lifecycle !== 'done' && lifecycle !== 'optOutSucceeded') startFallback();
            }, 3000);
        });
    }

    function markActed() {
        acted = true;
        scheduleRestore();
    }

    // ---- 2. EasyList Cookie List element hiding ----

    // Asks for the page's EasyList matches once the document is ready. Until autoconsent has
    // finished they only make the banner see-through (phase 'mask').
    function startMask() {
        if (!hideEnabled) return;
        requestTokens();
    }

    function requestTokens() {
        if (tokensStarted) return;
        tokensStarted = true;
        whenReady(() => {
            sendTokens(document, true);
            // Not if the pop-up was already closed while the page was still loading.
            if (isTop && phase !== 'released' && !stopWatching) watchNewTokens();
        });
    }

    function startFallback() {
        if (fallbackStarted || !enabled || !hideEnabled) return;
        fallbackStarted = true;
        phase = 'hide';
        // Whatever was see-through becomes display: none, then the see-through rules go.
        if (known.length) applyHide(known);
        removeSheet(maskSheet);
        requestTokens();
        // The watch ended with a success that turned out not to be one.
        if (tokensStarted && released && isTop && !stopWatching) watchNewTokens();
    }

    // autoconsent closed the pop-up: drop the see-through rules after the banner's own closing
    // animation, so nothing it didn't need to hide stays invisible.
    function scheduleRelease() {
        setTimeout(() => {
            if (phase !== 'mask') return;
            phase = 'released';
            released = true;
            removeSheet(maskSheet);
            // Nothing is left to hide: stop following the page's changes.
            if (stopWatching) stopWatching();
        }, 1500);
    }

    function onSelectors(selectors) {
        const fresh = selectors.filter((s) => typeof s === 'string' && s);
        if (!fresh.length) return;
        known.push(...fresh);
        if (phase === 'mask') {
            addRules(maskSheet, fresh);
        } else if (phase === 'hide') {
            applyHide(fresh);
        }
        // 'released': kept in `known` in case a later step still fails.
    }

    function collectTokens(root, ids, classes) {
        const nodes = root.querySelectorAll ? root.querySelectorAll('[id],[class]') : [];
        const limit = Math.min(nodes.length, 20000);
        for (let i = 0; i < limit; i++) {
            const el = nodes[i];
            const id = el.id;
            if (typeof id === 'string' && id && id.length <= 120 && !sentIds.has(id)) ids.add(id);
            const cl = el.classList;
            if (cl) {
                for (let j = 0; j < cl.length; j++) {
                    const c = cl[j];
                    if (c.length <= 120 && !sentClasses.has(c)) classes.add(c);
                }
            }
        }
        if (root.nodeType === 1) {
            const rid = root.id;
            if (typeof rid === 'string' && rid && rid.length <= 120 && !sentIds.has(rid)) ids.add(rid);
            // A form's own field can be called "classList".
            if (root.classList && typeof root.classList.forEach === 'function') root.classList.forEach((c) => c.length <= 120 && !sentClasses.has(c) && classes.add(c));
        }
    }

    function takeNew(ids, classes) {
        const idList = [];
        const classList = [];
        for (const id of ids) {
            if (sentIds.size >= MAX_TOKENS) break;
            sentIds.add(id);
            idList.push(id);
        }
        for (const c of classes) {
            if (sentClasses.size >= MAX_TOKENS) break;
            sentClasses.add(c);
            classList.push(c);
        }
        return { idList, classList };
    }

    function sendTokens(root, first) {
        const ids = new Set();
        const classes = new Set();
        collectTokens(root, ids, classes);
        const { idList, classList } = takeNew(ids, classes);
        if (!first && idList.length === 0 && classList.length === 0) return;
        postTokens(!!first, idList, classList);
    }

    function watchNewTokens() {
        if (typeof MutationObserver !== 'function') return;
        const pending = [];
        const MAX_PENDING = 500;
        let timer = 0;
        let lastSent = 0;
        const flush = () => {
            timer = 0;
            const roots = pending.splice(0, pending.length);
            const ids = new Set();
            const classes = new Set();
            for (const el of roots) {
                if (el.isConnected) collectTokens(el, ids, classes);
            }
            const { idList, classList } = takeNew(ids, classes);
            if (idList.length || classList.length) {
                lastSent = Date.now();
                postTokens(false, idList, classList);
            }
        };
        const observer = new MutationObserver((records) => {
            for (const r of records) {
                for (const n of r.addedNodes) {
                    if (n.nodeType !== 1) continue;
                    // A page that adds thousands of elements: look at all of it once instead.
                    if (pending.length >= MAX_PENDING) pending.splice(0, pending.length, document.documentElement);
                    else if (pending[0] !== document.documentElement) pending.push(n);
                }
            }
            if (timer || !pending.length) return;
            // At most one request per 250 ms for the first 2 s, so a banner added by script is
            // caught before it paints for long, then one per second (fits Birch's 30 requests
            // per frame). The first change after a quiet spell is sent at once.
            const gap = Date.now() - watchStartedAt < 2000 ? 250 : 1000;
            const wait = lastSent + gap - Date.now();
            if (wait <= 0) {
                flush();
            } else {
                timer = setTimeout(flush, wait);
            }
        });
        if (!document.documentElement) return;
        watchStartedAt = Date.now();
        observer.observe(document.documentElement, { childList: true, subtree: true });
        let limit = 0;
        const stop = () => {
            observer.disconnect();
            clearTimeout(timer);
            clearTimeout(limit);
            pending.length = 0;
            if (stopWatching === stop) stopWatching = null;
        };
        stopWatching = stop;
        // Banners appear early; stop watching after 20 s.
        limit = setTimeout(stop, 20000);
    }

    // A stylesheet Birch owns: adopted when possible, a <style> element when the page blocks that.
    function makeSheet(decl) {
        return { decl, sheet: null, styleEl: null, texts: [], removed: false };
    }

    function ensureSheet(sh) {
        if (sh.sheet || sh.styleEl) return;
        try {
            if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in Document.prototype) {
                sh.sheet = new CSSStyleSheet();
                return;
            }
        } catch (e) {
            sh.sheet = null;
        }
        useStyleElement(sh);
    }

    function attachSheet(sh) {
        if (!sh.sheet || sh.removed) return;
        let attached = false;
        try {
            const current = document.adoptedStyleSheets;
            if (current.indexOf(sh.sheet) === -1) document.adoptedStyleSheets = [...current, sh.sheet];
            attached = document.adoptedStyleSheets.indexOf(sh.sheet) !== -1;
        } catch (e) {
            attached = false;
        }
        // Some pages freeze or override adoptedStyleSheets: use a <style> element instead.
        if (!attached) useStyleElement(sh);
    }

    function useStyleElement(sh) {
        sh.sheet = null;
        if (!sh.styleEl) {
            const parent = document.head || document.documentElement;
            if (!parent) return;
            sh.styleEl = document.createElement('style');
            parent.appendChild(sh.styleEl);
        }
        const target = sh.styleEl.sheet;
        if (!target) return;
        for (const text of sh.texts) {
            try {
                target.insertRule(text, target.cssRules.length);
            } catch (e) {
                // Skip.
            }
        }
    }

    function insertRule(sh, text) {
        const target = sh.sheet || (sh.styleEl && sh.styleEl.sheet);
        if (!target) return false;
        try {
            target.insertRule(text, target.cssRules.length);
            sh.texts.push(text);
            return true;
        } catch (e) {
            return false;
        }
    }

    function removeSheet(sh) {
        if (sh.removed) return;
        sh.removed = true;
        try {
            if (sh.sheet) {
                const s = sh.sheet;
                if (typeof s.replaceSync === 'function') s.replaceSync('');
                document.adoptedStyleSheets = document.adoptedStyleSheets.filter((x) => x !== s);
            }
        } catch (e) {
            // The rules are already cleared.
        }
        if (sh.styleEl) sh.styleEl.remove();
        sh.sheet = null;
        sh.styleEl = null;
        sh.texts.length = 0;
    }

    // Adds `selectors` to the sheet and returns the ones the browser accepted.
    function addRules(sh, selectors) {
        const valid = [];
        if (sh.removed || !selectors.length) return valid;
        ensureSheet(sh);
        for (let i = 0; i < selectors.length; i += 20) {
            const chunk = selectors.slice(i, i + 20);
            if (insertRule(sh, chunk.join(',') + sh.decl)) {
                valid.push(...chunk);
            } else {
                // One unsupported selector invalidates the whole list, so retry one by one.
                for (const s of chunk) if (insertRule(sh, s + sh.decl)) valid.push(s);
            }
        }
        attachSheet(sh);
        // Re-attach once later in case the page replaced adoptedStyleSheets.
        setTimeout(() => attachSheet(sh), 2000);
        return valid;
    }

    // Something that takes up room, so hiding it changes what the visitor sees. A match that was hidden
    // all along is no reason to touch the page's scrolling.
    function takesUpRoom(selector) {
        for (const el of document.querySelectorAll(selector)) {
            if (el.getClientRects().length) return true;
        }
        return false;
    }

    function applyHide(selectors) {
        const valid = selectors.filter((s) => typeof s === 'string' && s);
        if (!acted) markIfShown(valid);
        addRules(hideSheet, valid);
    }

    function markIfShown(valid) {
        // One query per 50 selectors instead of one per selector (up to 3,000), so a large
        // list that matches nothing costs a few dozen calls on the page's main thread (WV-19).
        for (let i = 0; i < valid.length && !acted; i += 50) {
            const chunk = valid.slice(i, i + 50);
            let hit = false;
            try {
                hit = takesUpRoom(chunk.join(','));
            } catch (e) {
                for (const s of chunk) {
                    try {
                        if (takesUpRoom(s)) { hit = true; break; }
                    } catch (e2) {
                        // Skip.
                    }
                }
            }
            if (hit) markActed();
        }
    }

    // ---- 3. Restore scrolling (top frame only, only after Birch acted) ----

    function scheduleRestore() {
        if (!restoreEnabled || restoreScheduled) return;
        restoreScheduled = true;
        whenReady(() => {
            setTimeout(restoreScroll, 300);
            setTimeout(restoreScroll, 1200);
        });
    }

    function isLocked(value) {
        return value === 'hidden' || value === 'clip';
    }

    function restoreScroll() {
        if (userInteracted) return;
        const html = document.documentElement;
        const body = document.body;
        if (!html || !body) return;
        const vh = window.innerHeight || html.clientHeight;
        const scroller = document.scrollingElement || html;
        try {
            const bcs = getComputedStyle(body);
            // Only the usual scroll-lock pattern (body pinned with an inline style or shifted up
            // by the scroll offset), not a page whose layout is position: fixed on purpose.
            const pinnedTop = parseInt(bcs.top, 10) || 0;
            const lockedByScript = body.style.position === 'fixed' || pinnedTop < 0;
            if (bcs.position === 'fixed' && lockedByScript && body.scrollHeight > vh + 40) {
                const top = pinnedTop;
                body.style.setProperty('position', 'static', 'important');
                body.style.setProperty('top', 'auto', 'important');
                if (top < 0) window.scrollTo(0, -top);
            }
            for (const el of [html, body]) {
                const cs = getComputedStyle(el);
                if (isLocked(cs.overflowY) && scroller.scrollHeight > vh + 40) {
                    el.style.setProperty('overflow-y', 'auto', 'important');
                }
                if (cs.filter && cs.filter.indexOf('blur') !== -1) el.style.setProperty('filter', 'none', 'important');
                if (cs.pointerEvents === 'none') el.style.setProperty('pointer-events', 'auto', 'important');
            }
            hideBackdrops();
        } catch (e) {
            // Never break the page.
        }
    }

    function alphaOf(color) {
        if (!color || color === 'transparent') return 0;
        const m = color.match(/rgba?\(([^)]+)\)/);
        if (!m) return 1;
        const parts = m[1].split(/[\s,/]+/).filter(Boolean);
        return parts.length >= 4 ? parseFloat(parts[3]) : 1;
    }

    function isBackdrop(el) {
        if (!el || el === document.documentElement || el === document.body) return false;
        for (const a of el.attributes) if (a.name.indexOf('data-birch') === 0) return false;
        const cs = getComputedStyle(el);
        if (cs.position !== 'fixed' || cs.display === 'none' || cs.visibility === 'hidden') return false;
        const r = el.getBoundingClientRect();
        if (r.width < window.innerWidth * 0.9 || r.height < window.innerHeight * 0.9) return false;
        if ((el.innerText || '').trim().length > 0) return false;
        if (el.querySelector('img,video,iframe,canvas,svg,input,button,a,select,textarea,embed,object')) return false;
        const tinted = alphaOf(cs.backgroundColor) > 0 || (cs.backdropFilter && cs.backdropFilter !== 'none');
        return !!tinted;
    }

    function hideBackdrops() {
        if (typeof document.elementsFromPoint !== 'function') return;
        const points = [
            [window.innerWidth / 2, window.innerHeight / 2],
            [window.innerWidth / 2, window.innerHeight * 0.2],
        ];
        let hidden = 0;
        for (const [x, y] of points) {
            const stack = document.elementsFromPoint(x, y);
            for (let i = 0; i < stack.length && i < 6 && hidden < 2; i++) {
                const el = stack[i];
                if (el === document.body || el === document.documentElement) break;
                if (isBackdrop(el)) {
                    el.style.setProperty('display', 'none', 'important');
                    hidden++;
                }
            }
        }
    }
}
