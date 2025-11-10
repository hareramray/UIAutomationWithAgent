
async function pressEnterSubmit(page) {
    await page.keyboard.press('Enter');
    try {
        await page.waitForURL(/search|results|watch|youtube\.com\/.+/i, { timeout: 15000 });
    } catch {}
}
exports.pressEnterSubmit = pressEnterSubmit;

async function boxFill(page, role = 'combobox', name = 'Search', ith = 'first', value = 'ErrorsOverflow') {
    // Prefer robust locator logic over relying solely on snapshot
    let locator = page.getByRole(role, { name });

    // Apply ith selection
    if (ith === 'first') locator = locator.first();
    else if (ith === 'last') locator = locator.last();
    else if (Number.isInteger(ith)) locator = locator.nth(ith);
    else locator = locator.first();

    try {
        await locator.waitFor({ state: 'visible', timeout: 10000 });
        // If the role element wraps an <input>, target the actual input
        const inner = locator.locator('input, [contenteditable="true"]');
        if (await inner.count() > 0) {
            locator = inner.first();
        }

        // Focus, clear, and type slowly to trigger site scripts reliably
        await locator.click({ timeout: 5000 });
        // Ensure it's empty then type
        try { await locator.fill(''); } catch { }
        await locator.type(value, { delay: 30 });

        // Verify value stuck; retry once if needed
        let current = '';
        try { current = await locator.inputValue(); } catch { }
        if (current !== value) {
            await locator.press(process.platform === 'win32' ? 'Control+A' : 'Meta+A');
            await locator.type(value, { delay: 30 });
        }
        console.log('Search text set.');
    } catch (e) {
        console.log('Failed to fill search box:', e.message);
    }
}
exports.boxFill = boxFill;

async function waitForNetworkIdle(page) {
    await page.waitForLoadState('networkidle');
}
exports.waitForNetworkIdle = waitForNetworkIdle;

async function clickByRoleName(page, role = 'button', name = 'Search', ith = 'first') {
    let locator = page.getByRole(role, { name });
    if (ith === 'first') locator = locator.first();
    else if (ith === 'last') locator = locator.last();
    else if (Number.isInteger(ith)) locator = locator.nth(ith);
    else locator = locator.first();
    await locator.waitFor({ state: 'visible' });
    await locator.click();
}
exports.clickByRoleName = clickByRoleName;

// Backwards compatibility alias
async function browswer_click(snapshot, page, role = 'button', name = 'Search', ith = 'first') {
    return clickByRoleName(page, role, name, ith);
}
exports.browswer_click = browswer_click;

// New: click by CSS selector (useful for complex pages like YouTube results)
async function clickSelector(page, selector, nth = 'first', options = {}) {
    let loc = page.locator(selector);
    if (nth === 'first') loc = loc.first();
    else if (nth === 'last') loc = loc.last();
    else if (Number.isInteger(nth)) loc = loc.nth(nth);
    await loc.waitFor({ state: 'visible', timeout: options.timeout ?? 15000 });
    await loc.click({ timeout: options.timeout ?? 15000 });
}
exports.clickSelector = clickSelector;

// New: wait for URL to match substring or regex
async function waitForUrl(page, pattern, timeout = 20000) {
    if (!pattern) return;
    let matcher;
    if (pattern instanceof RegExp) matcher = pattern;
    else if (typeof pattern === 'string') {
        // Escape if it looks like a plain substring; allow /.../ as regex-like input
        if (pattern.startsWith('/') && pattern.endsWith('/')) {
            const body = pattern.slice(1, -1);
            matcher = new RegExp(body, 'i');
        } else {
            matcher = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        }
    }
    try {
        await page.waitForURL(matcher, { timeout });
    } catch {}
}
exports.waitForUrl = waitForUrl;

// New: wait for load state with fallback
async function waitLoadState(page, state = 'domcontentloaded', timeout = 20000) {
    try {
        await page.waitForLoadState(state, { timeout });
    } catch {}
}
exports.waitLoadState = waitLoadState;
