#!/usr/bin/env node
//
// Phone-width layout check for the two modals a visitor has to get through
// (plus the HVSC embed, which carries the same footer under another name):
// the HVSC browser and the Studio. Both used to break on a narrow viewport in
// ways that are invisible on a desktop — a file list squeezed to zero width, a
// modal wider than the screen with the overflow clipped and unreachable — so
// this drives them in a real browser at phone widths and asserts the geometry.
//
// Not part of `npm test`: it needs Playwright, which is not a dependency of
// this repo. Install it ad hoc and run:
//
//     npm i --no-save playwright
//     node scripts/mobile-layout-check.js
//
// Chromium comes from Playwright's own download, or from an existing browser
// pool pointed at by PLAYWRIGHT_BROWSERS_PATH.

const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', 'public');
const SID = path.join(__dirname, '..', 'SID', 'SteelStinsen-DangerDawg.sid');
// The last is what an iPhone has left between the browser's own bars.
const PHONES = [{ w: 360, h: 740 }, { w: 412, h: 883 }, { w: 390, h: 664 }];
const SIDEWAYS = { w: 844, h: 390 };
const DESKTOP = { w: 1280, h: 900 };

const TYPES = {
    '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
    '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml',
    '.png': 'image/png', '.sid': 'application/octet-stream', '.bin': 'application/octet-stream'
};

let failures = 0;
function check(ok, what, detail) {
    console.log((ok ? '  ok   ' : '  FAIL ') + what + (detail ? '  ' + detail : ''));
    if (!ok) failures++;
}

function serve() {
    const server = http.createServer((req, res) => {
        const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '');
        const file = path.join(ROOT, rel || 'index.html');
        if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
            res.writeHead(404); res.end('not found'); return;
        }
        res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
        fs.createReadStream(file).pipe(res);
    });
    return new Promise((resolve) => server.listen(0, () => resolve(server)));
}

// Playwright resolves its bundled Chromium by exact build number; a shared pool
// (PLAYWRIGHT_BROWSERS_PATH) often holds a different one, so fall back to
// whatever chromium build is actually on disk there.
async function launch(chromium) {
    try {
        return await chromium.launch();
    } catch (err) {
        const pool = process.env.PLAYWRIGHT_BROWSERS_PATH;
        if (!pool || !fs.existsSync(pool)) throw err;
        const dir = fs.readdirSync(pool).filter(d => /^chromium-\d+$/.test(d)).sort().pop();
        if (!dir) throw err;
        const exe = path.join(pool, dir, 'chrome-linux', 'chrome');
        console.log('note: falling back to ' + exe);
        return await chromium.launch({ executablePath: exe });
    }
}

// Every descendant of `sel` that sticks out past the viewport horizontally.
// Two kinds of overrun are by design and don't count: content in a
// horizontally scrollable box (the Studio tab rail), which can be scrolled to,
// and the tail of a line truncated with an ellipsis.
function overflowingIn(sel) {
    const byDesign = (el) => {
        for (let p = el.parentElement; p; p = p.parentElement) {
            const cs = getComputedStyle(p);
            if (cs.overflowX === 'auto' || cs.overflowX === 'scroll') return true;
            if (cs.textOverflow === 'ellipsis') return true;
            if (p.matches(sel)) return false;
        }
        return false;
    };
    const bad = [];
    document.querySelectorAll(sel + ', ' + sel + ' *').forEach((el) => {
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return;
        if (r.right <= window.innerWidth + 1 && r.left >= -1) return;
        if (byDesign(el)) return;
        bad.push(el.tagName.toLowerCase() + '.' + String(el.className).slice(0, 40));
    });
    return bad.slice(0, 5);
}

async function openPage(browser, base, size) {
    const ctx = await browser.newContext({
        viewport: { width: size.w, height: size.h },
        deviceScaleFactor: 1,
        isMobile: size !== DESKTOP,
        hasTouch: size !== DESKTOP
    });
    const page = await ctx.newPage();
    page.on('pageerror', e => check(false, 'page error', e.message));
    await page.goto(base + '/index.html', { waitUntil: 'load' });
    await page.waitForTimeout(2500);
    return page;
}

async function checkHvsc(page, size) {
    await page.evaluate(() => window.uiController.openHVSCBrowser());
    await page.waitForSelector('#fileList .file-item', { timeout: 30000 });
    await page.fill('#hvscSearchBar', 'commando');
    await page.waitForFunction(() => /match/.test(document.getElementById('itemCount').textContent), null, { timeout: 30000 });
    await page.waitForTimeout(300);

    const m = await page.evaluate((of) => {
        const list = document.getElementById('fileList').getBoundingClientRect();
        const rows = document.querySelectorAll('#fileList .file-item');
        const row = rows[0] && rows[0].getBoundingClientRect();
        return {
            rows: rows.length,
            listW: Math.round(list.width),
            rowW: row ? Math.round(row.width) : 0,
            over: new Function('sel', 'return (' + of + ')(sel)')('#hvscModal')
        };
    }, overflowingIn.toString());

    const label = `hvsc @${size.w}`;
    check(m.rows > 0, label + ': search renders results', m.rows + ' rows');
    check(m.listW >= size.w * 0.5, label + ': file list keeps its width', m.listW + 'px of ' + size.w);
    check(m.rowW > 0, label + ': result rows are visible', m.rowW + 'px wide');
    check(m.over.length === 0, label + ': nothing clipped off-screen', m.over.join(', '));

    // iOS zooms in on a focused field under 16px and stays zoomed, which leaves
    // the modal wider and taller than the screen.
    const small = await page.evaluate(() => [...document.querySelectorAll('input, select, textarea')]
        .filter(e => !/^(checkbox|radio|range|file|hidden)$/.test(e.type))
        .filter(e => parseFloat(getComputedStyle(e).fontSize) < 16)
        .map(e => e.id || e.className));
    check(small.length === 0, label + ': no field is small enough to trigger iOS zoom', small.join(', '));
    check(await page.evaluate(() => getComputedStyle(document.body).overflowY === 'hidden'),
        label + ': the page behind does not scroll');

    // Select is the way out of the browser. It appears with a tune to use, at
    // the top: a browser's own bars can cover the bottom of the page.
    const readSelect = () => page.evaluate(() => {
        const btn = document.querySelector('#hvscModal .hvsc-choose-btn');
        const r = btn.getBoundingClientRect();
        const hit = r.width && document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        return { shown: r.width > 0, hit: !!hit && btn.contains(hit), top: Math.round(r.top),
            h: Math.round(r.height), w: Math.round(r.width) };
    });
    const before = await readSelect();
    check(!before.shown, label + ': Select is absent with nothing chosen');

    await page.evaluate(() => document.querySelector('#fileList .file-item').click());
    await page.waitForTimeout(500);
    const after = await readSelect();
    check(after.shown && after.hit, label + ': Select appears once a tune is picked');
    check(after.h >= 44, label + ': Select is thumb-sized', after.w + 'x' + after.h);
    check(after.top < 60, label + ': Select is at the top of the screen', 'top ' + after.top);

    // Flagged by hand for the same reason as the desktop check at the end of
    // this file: a checkout has no HVSC to load the tune from.
    const listing = await page.evaluate(() => {
        document.querySelector('#hvscModal .browser-container').classList.add('has-tune');
        document.getElementById('sidInfoPanel').classList.add('has-info');
        const list = document.getElementById('fileList').getBoundingClientRect();
        const rows = [...document.querySelectorAll('#fileList .file-item')].filter(e => {
            const r = e.getBoundingClientRect();
            return r.top >= list.top - 1 && r.bottom <= list.bottom + 1;
        }).length;
        const head = document.querySelector('#hvscModal .panel-header');
        const body = document.getElementById('sidInfoContent');
        const folded = body.offsetHeight === 0;
        head.click();
        const opened = body.offsetHeight > 0;
        head.click();
        return { rows, folded, opened, h: Math.round(list.height),
            rowH: document.querySelector('#fileList .file-item').offsetHeight };
    });
    check(listing.rows >= 3, label + ': the listing survives the player', listing.rows + ' whole rows of ' + listing.rowH + 'px in ' + listing.h + 'px');
    check((await readSelect()).hit, label + ': Select stays with the player showing');
    check(listing.folded && listing.opened, label + ': SID info unfolds from its heading');

    // Double-tapping a tune takes it, the same as pressing Select.
    await page.evaluate(() => document.querySelector('#fileList .file-item').dispatchEvent(
        new MouseEvent('dblclick', { bubbles: true })));
    await page.waitForTimeout(500);
    const closed = await page.evaluate(
        () => !document.getElementById('hvscModal').classList.contains('visible'));
    check(closed, label + ': double-tapping a tune chooses it');

    await page.evaluate(() => {
        const modal = document.getElementById('hvscModal');
        if (modal.classList.contains('visible')) document.getElementById('hvscModalClose').click();
    });
    await page.waitForTimeout(300);
}

// The embed (hvsc-embed.html) is what other sites frame. Its footer is
// .status-bar, not the modal's .hvsc-modal-footer, and Select there is the
// only way a host gets a tune out of it.
async function checkEmbed(browser, base, size) {
    const ctx = await browser.newContext({
        viewport: { width: size.w, height: size.h },
        deviceScaleFactor: 1, isMobile: true, hasTouch: true
    });
    const page = await ctx.newPage();
    page.on('pageerror', e => check(false, 'page error', e.message));
    await page.goto(base + '/hvsc-embed.html?mode=file&origin=' + encodeURIComponent(base), { waitUntil: 'load' });
    await page.waitForSelector('#fileList .file-item', { timeout: 30000 });
    await page.waitForTimeout(300);

    const m = await page.evaluate((of) => {
        const r = document.querySelector('.hvsc-choose-btn').getBoundingClientRect();
        return {
            left: Math.round(r.left), right: Math.round(r.right), h: Math.round(r.height),
            over: new Function('sel', 'return (' + of + ')(sel)')('.embed-root')
        };
    }, overflowingIn.toString());

    const label = `embed @${size.w}x${size.h}`;
    check(m.left >= 0 && m.right <= size.w, label + ': Select is on screen', m.left + '..' + m.right + ' of ' + size.w);
    check(m.h >= 44, label + ': Select is thumb-sized', 'h ' + m.h);
    check(m.over.length === 0, label + ': nothing clipped off-screen', m.over.join(', '));
    await ctx.close();
}

async function checkStudio(page, size) {
    await page.setInputFiles('#fileInput', SID);
    // The grid enables as soon as the SID is analysed, but picking a visualizer
    // reads its JSON config through uiController — which is built separately.
    await page.waitForFunction(
        () => window.uiController && window.uiController.visualizerConfig
            && !document.querySelector('.visualizer-grid.disabled'),
        null, { timeout: 60000 });
    await page.waitForTimeout(500);
    check(await page.evaluate(() => window.studioModal.isOpen),
        `studio @${size.w}: opens itself for a new tune`);
    // A visualizer with both an image and text options: derives the most tabs.
    await page.evaluate(() => {
        const card = [...document.querySelectorAll('.visualizer-card')]
            .find(e => /Musical Blobs/i.test(e.textContent));
        if (card) card.click();
    });
    await page.waitForFunction(() => document.querySelectorAll('.studio-tab').length >= 5,
        null, { timeout: 30000 });
    await page.waitForTimeout(500);

    // Loading a SID can raise a message dialog over the Studio (it layers above
    // by design); dismiss it so the hit tests below see the Studio itself.
    const dismissed = await page.evaluate(() => {
        const overlay = document.getElementById('modalOverlay');
        if (!overlay || !overlay.classList.contains('visible')) return null;
        const title = document.getElementById('modalTitle').textContent.trim();
        const btn = overlay.querySelector('.modal-actions button');
        if (btn) btn.click(); else overlay.classList.remove('visible');
        return title || '(untitled)';
    });
    if (dismissed) console.log('  note: dismissed message dialog "' + dismissed + '"');
    await page.waitForTimeout(300);

    const tabs = await page.evaluate(() => [...document.querySelectorAll('.studio-tab')]
        .map(t => t.textContent.trim().replace(/[^\w ]/g, '').trim()));
    check(tabs.length >= 5, `studio @${size.w}: visualizer derives its option tabs`, tabs.join(', '));

    check(await page.evaluate(() => getComputedStyle(document.querySelector('.studio-rail')).display === 'none'),
        `studio @${size.w}: the tab rail stays out of the way`);

    // Rewind to the first panel, then walk forward with the Next
    // button alone — with no rail, that is the only way through.
    while (await page.evaluate(() => {
        const btn = document.querySelector('.studio-nav-btn.prev');
        if (!btn) return false;
        btn.click();
        return true;
    })) await page.waitForTimeout(250);

    const walked = [];
    for (;;) {
        await page.waitForTimeout(400);
        const tab = await page.evaluate(() => {
            const panel = document.querySelector('.studio-panel.active');
            const title = panel && panel.querySelector('.studio-panel-title');
            return (title ? title.textContent : panel && panel.dataset.studioTab || '?').trim();
        });
        walked.push(tab);
        const m = await page.evaluate((of) => {
            const close = document.querySelector('.studio-close').getBoundingClientRect();
            const atClose = document.elementFromPoint(
                Math.round(close.x + close.width / 2), Math.round(close.y + close.height / 2));
            const genBtn = document.getElementById('exportPRGButton');
            const gen = genBtn.getBoundingClientRect();
            const atGen = document.elementFromPoint(gen.x + gen.width / 2, gen.y + gen.height / 2);
            const nav = document.getElementById('studioNavBtns').getBoundingClientRect();
            const panels = document.getElementById('studioPanels').getBoundingClientRect();
            return {
                navClear: nav.bottom <= panels.top + 1 && nav.top >= close.bottom - 1,
                generateClear: gen.height >= 44 && gen.bottom <= panels.top + 1
                    && !!atGen && genBtn.contains(atGen),
                over: new Function('sel', 'return (' + of + ')(sel)')('.studio-modal-content'),
                closeReachable: !!atClose && atClose.classList.contains('studio-close'),
                atClose: atClose ? atClose.tagName.toLowerCase() + '.' + String(atClose.className).slice(0, 40) : 'nothing',
                closeBox: Math.round(close.width) + 'x' + Math.round(close.height),
                closeBig: close.width >= 44 && close.height >= 44,
                closeCorner: window.innerWidth - close.right < 24 && close.top < 24
            };
        }, overflowingIn.toString());
        check(m.over.length === 0, `studio @${size.w} [${tab}]: fits the viewport`, m.over.join(', '));
        check(m.navClear, `studio @${size.w} [${tab}]: Previous/Next sit between header and panel`);
        check(m.generateClear, `studio @${size.w} [${tab}]: Generate is above the panel, off the bottom edge`);
        check(m.closeReachable, `studio @${size.w} [${tab}]: close button not covered`, m.closeReachable ? '' : 'hit ' + m.atClose);
        check(m.closeBig && m.closeCorner, `studio @${size.w} [${tab}]: close button is big and in the corner`, m.closeBox);

        const nav = await page.evaluate(() => {
            const btn = document.querySelector('.studio-nav-btn.next');
            const pos = document.querySelector('.studio-nav-pos');
            const shown = pos && getComputedStyle(pos).display !== 'none';
            const state = { pos: shown ? pos.textContent.trim() : null, more: !!btn };
            if (btn) btn.click();
            return state;
        });
        check(!!nav.pos, `studio @${size.w} [${tab}]: step counter says where you are`, nav.pos || 'no counter');
        if (!nav.more) break;
    }

    check(walked.length === tabs.length,
        `studio @${size.w}: Previous/Next reach every panel`, walked.join(' > '));
}

(async () => {
    let chromium;
    try {
        ({ chromium } = require('playwright'));
    } catch (e) {
        console.error('playwright is not installed. Run: npm i --no-save playwright');
        process.exit(1);
    }

    const server = await serve();
    const base = 'http://127.0.0.1:' + server.address().port;
    const browser = await launch(chromium);

    for (const size of PHONES) {
        const page = await openPage(browser, base, size);
        await checkHvsc(page, size);
        await checkStudio(page, size);
        await page.context().close();
        await checkEmbed(browser, base, size);
        await checkEmbed(browser, base, { w: size.h, h: size.w });
    }

    const sideways = await openPage(browser, base, SIDEWAYS);
    await checkHvsc(sideways, SIDEWAYS);
    await checkStudio(sideways, SIDEWAYS);
    await sideways.context().close();

    // Desktop keeps the side-by-side browser layout the narrow rules replace.
    const page = await openPage(browser, base, DESKTOP);
    await page.evaluate(() => window.uiController.openHVSCBrowser());
    await page.waitForSelector('#fileList .file-item', { timeout: 30000 });

    // With nothing chosen the panel holds a placeholder and no more, so it
    // stands aside and the listing takes the width.
    const empty = await page.evaluate(() => {
        const info = document.getElementById('sidInfoPanel');
        return {
            hidden: getComputedStyle(info).display === 'none',
            listW: Math.round(document.querySelector('#hvscModal .file-panel').getBoundingClientRect().width)
        };
    });
    check(empty.hidden, 'hvsc @1280: an empty info panel does not hold the width',
        'list ' + empty.listW + 'px');

    // Filled, it comes back beside the list rather than under it. The flag is
    // set here rather than by choosing a tune: populating the panel for real
    // needs the .sid itself, and a checkout without the HVSC archive extracted
    // would fail on the download instead of on the layout this is about.
    await page.evaluate(() => document.getElementById('sidInfoPanel').classList.add('has-info'));
    await page.waitForTimeout(200);
    const wide = await page.evaluate(() => {
        const panel = document.querySelector('#hvscModal .file-panel').getBoundingClientRect();
        const info = document.getElementById('sidInfoPanel').getBoundingClientRect();
        return {
            sideBySide: Math.abs(panel.y - info.y) < 2 && info.width > 300,
            listW: Math.round(panel.width),
            infoW: Math.round(info.width)
        };
    });
    check(wide.sideBySide, 'hvsc @1280: a filled info panel sits beside the list',
        'list ' + wide.listW + 'px, info ' + wide.infoW + 'px');
    await page.context().close();

    await browser.close();
    server.close();

    console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
    process.exit(failures ? 1 : 0);
})();
