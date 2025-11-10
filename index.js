// Enhanced agent with per-step planning and snapshot caching
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config();
const OpenAI = require('openai');
const { boxFill, pressEnterSubmit, clickByRoleName, waitForUrl } = require('./functions');

// ---- Config ----
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';
const HEADLESS = (process.env.HEADLESS || 'false').toLowerCase() === 'true';
const ENV_FORCE_EXECUTE = (process.env.FORCE_EXECUTE || 'false').toLowerCase() === 'true';

// ---- Arg parsing (flags and goal) ----
const RAW_ARGS = process.argv.slice(2);
const FLAG_SET = new Set(['--force','-f','--reset-executed','--clear-cache']);
const FORCE_FLAG = RAW_ARGS.some(a => a === '--force' || a === '-f');
const RESET_EXECUTED_FLAG = RAW_ARGS.includes('--reset-executed');
const CLEAR_CACHE_FLAG = RAW_ARGS.includes('--clear-cache');
const FORCE_EXECUTE = FORCE_FLAG || ENV_FORCE_EXECUTE;
const USER_GOAL = RAW_ARGS.filter(a => !FLAG_SET.has(a) && !a.startsWith('--headless')).join(' ') || 'Step1: Search ErrorsOverflow on YouTube. Step2: Open first result. Step3: Close browser.';
const USER_URL_OVERRIDE = process.env.USER_URL_OVERRIDE || 'https://www.youtube.com';

// ---- Utilities ----
function extractInteractiveItems(snapshot) {
  const items = [];
  const seen = new Set();
  const allowed = new Set(['textbox','combobox','searchbox','button','link','menuitem']);
  (function walk(node){
    if (!node) return;
    if (node.role && allowed.has(node.role) && node.name) {
      const key = `${node.role}::${node.name}`;
      if (!seen.has(key)) { seen.add(key); items.push({ role: node.role, name: node.name }); }
    }
    if (node.children) for (const c of node.children) walk(c);
  })(snapshot);
  return items;
}

function safeParseJSON(s) {
  try { return JSON.parse(s); } catch {}
  const m = s.match(/```(?:json)?\n([\s\S]*?)```/i);
  if (m) { try { return JSON.parse(m[1]); } catch {} }
  return null;
}

function coerceIth(ith) {
  if (ith === 'first' || ith === 'last') return ith;
  const n = Number(ith);
  return Number.isInteger(n) ? n : 'first';
}

// ---- Cache helpers ----
function getPlanCachePath() { return path.resolve(__dirname, 'plannerCache.json'); }
function computeLegacyPlanKey(goal, pageUrl) {
  let host = '';
  try { host = new URL(pageUrl).hostname; } catch {}
  const basis = `${host}|${goal}`;
  return crypto.createHash('sha256').update(basis).digest('hex');
}
function computeStepPlanKey(stepText, pageUrl) {
  let host = '';
  try { host = new URL(pageUrl).hostname; } catch {}
  const basis = `${host}|STEP|${stepText}`;
  return crypto.createHash('sha256').update(basis).digest('hex');
}
function readEntry(key) {
  const file = getPlanCachePath();
  if (!fs.existsSync(file)) return null;
  try { const db = JSON.parse(fs.readFileSync(file,'utf-8')); return db[key]; } catch { return null; }
}
function writeEntry(key, value) {
  const file = getPlanCachePath();
  let db = {};
  if (fs.existsSync(file)) { try { db = JSON.parse(fs.readFileSync(file,'utf-8')); } catch {} }
  db[key] = value;
  fs.writeFileSync(file, JSON.stringify(db,null,2));
}

// ---- Step parsing ----
function parseGoalIntoSteps(goal) {
  const stepRegex = /(Step\d+\s*:\s*)([^]+?)(?=Step\d+\s*:|$)/gi; // greedy capture until next Step or end
  const cleaned = goal.replace(/\r/g,'');
  const matches = [...cleaned.matchAll(stepRegex)];
  if (matches.length === 0) return [goal];
  return matches.map(m => m[2].trim()).filter(Boolean);
}

// ---- LLM planning for a single step ----
async function planStep({ client, page, stepText, interactiveNodes }) {
  const input = JSON.stringify({ goal: stepText, interactiveNodes });
  const systemPrompt = 'You convert a SINGLE sub-goal into a minimal sequence of function-call steps for a browser agent. Return ONLY valid JSON { "explain": string, "steps": Array<{ "type": "fill"|"click"|"press"|"waitForUrl"|"close_browser", "role"?: string, "name"?: string, "ith"?: "first"|"last"|number, "value"?: string, "key"?: string, "pattern"?: string, "timeout"?: number }>] }. Use role+name values provided. Use Enter for submits. Provide close_browser ONLY if this is the final user step.';
  if (!client) {
    return { explain: 'Fallback step plan', steps: [] };
  }
  try {
    const resp = await client.chat.completions.create({
      model: OPENAI_MODEL,
      response_format: { type: 'json_object' },
      messages: [ { role: 'system', content: systemPrompt }, { role: 'user', content: input } ]
    });
    const text = (resp.choices?.[0]?.message?.content || '').trim();
    const parsed = safeParseJSON(text);
    if (parsed && Array.isArray(parsed.steps)) return parsed;
  } catch (e) { console.warn('Step planning failed:', e.message); }
  return { explain: 'Fallback (empty) step plan', steps: [] };
}

// ---- Agent ----
class StepAgent {
  constructor({ browser, page, client }) {
    this.browser = browser; this.page = page; this.client = client;
  }
  async run(goal,urlOverride) {
    await this.page.goto(urlOverride || 'https://www.youtube.com');
    await this.page.waitForLoadState('domcontentloaded');
    const stepsText = parseGoalIntoSteps(goal);
    console.log('Parsed steps:', stepsText);
    if (RESET_EXECUTED_FLAG || CLEAR_CACHE_FLAG) {
      console.log(RESET_EXECUTED_FLAG ? 'Resetting executed flags in cache for these steps…' : 'Clearing cached plans for these steps…');
    }
    let isFinalIndex = stepsText.length - 1;
    for (let i = 0; i < stepsText.length; i++) {
      const stepText = stepsText[i];
      const snapshotObj = await captureAccessibility(this.page);
      const snapshotFile = path.resolve(__dirname, `accessibility_step${i+1}.json`);
      fs.writeFileSync(snapshotFile, JSON.stringify(snapshotObj,null,2));
      const interactiveItems = extractInteractiveItems(snapshotObj.snapshots.full || snapshotObj.snapshots.interesting || {});
      const key = computeStepPlanKey(stepText, this.page.url());
      let entry = readEntry(key);
      // Handle reset/clear flags
      if (RESET_EXECUTED_FLAG && entry) {
        entry.executed = false; writeEntry(key, entry); console.log(`- marked step ${i+1} as not executed`);
      }
      if (CLEAR_CACHE_FLAG && entry) {
        // Remove entry entirely from cache
        try {
          const file = getPlanCachePath();
          const db = JSON.parse(fs.readFileSync(file,'utf-8'));
          delete db[key];
          fs.writeFileSync(file, JSON.stringify(db,null,2));
          entry = null; // ensure replan
          console.log(`- removed cached plan for step ${i+1}`);
        } catch {}
      }
      let plan;
      if (entry && entry.plan && Array.isArray(entry.plan.steps)) {
        plan = entry.plan;
        console.log(`Using cached plan for step ${i+1}`);
      } else {
        const interactiveNodes = snapshotObj.snapshots.full || snapshotObj.snapshots.interesting || {};
        plan = await planStep({ client: this.client, page: this.page, stepText, interactiveNodes });
        writeEntry(key, { plan, stepText, url: this.page.url(), savedAt: new Date().toISOString(), executed: false });
        console.log(`Saved plan for step ${i+1}`);
      }
      // Mark final step: append close_browser if missing and last
      if (i === isFinalIndex && !plan.steps.some(s => s.type === 'close_browser')) {
        plan.steps.push({ type: 'close_browser' });
      }
      // Decide whether to execute
      const shouldExecute = FORCE_EXECUTE || !entry || !entry.executed;
      if (!shouldExecute) {
        console.log(`Skipping execution of step ${i+1} (cached executed)`);
        continue;
      }
      await this.executePlan(plan, i+1);
      // Update executed flag
      const updated = readEntry(key) || {}; updated.executed = true; writeEntry(key, updated);
    }
    // Ensure browser is closed in case execution was skipped due to cache
    try { if (this.browser?.isConnected()) await this.browser.close(); } catch {}
  }
  async executePlan(plan, stepIndex) {
    console.log(`Executing plan for step ${stepIndex}:`, plan.explain);
    for (const step of plan.steps) {
      const t = step.type;
      if (t === 'fill') {
        await boxFill(this.page, step.role || 'textbox', step.name || '', coerceIth(step.ith), step.value || '');
      } else if (t === 'click') {
        await clickByRoleName(this.page, step.role || 'button', step.name || '', coerceIth(step.ith));
      } else if (t === 'press') {
        if ((step.key || '').toLowerCase() === 'enter') await pressEnterSubmit(this.page); else if (step.key) await this.page.keyboard.press(step.key);
      } else if (t === 'waitForUrl') {
        await waitForUrl(this.page, step.pattern, step.timeout || 15000);
      } else if (t === 'close_browser') {
        try { await this.browser.close(); } catch {}
      }
    }
  }
}

// Capture accessibility with both interestingOnly=true and interestingOnly=false, and include frame info
async function captureAccessibility(page) {
  const result = { url: page.url(), title: '', timestamp: new Date().toISOString(), snapshots: { interesting: null, full: null }, frames: [] };
  try { result.title = await page.title(); } catch {}
  try { result.snapshots.interesting = await page.accessibility.snapshot({ interestingOnly: true }); } catch {}
  try { result.snapshots.full = await page.accessibility.snapshot({ interestingOnly: false }); } catch {}
  // Try to fetch full AX tree via CDP (Chromium only)
  try {
    const client = await page.context().newCDPSession(page);
    await client.send('Accessibility.enable');
    result.cdpFullAXTree = await client.send('Accessibility.getFullAXTree');
  } catch {}
  for (const f of page.frames()) {
    if (f === page.mainFrame()) continue;
    const info = { url: f.url(), name: f.name(), sameOrigin: true };
    let root = null;
    try {
      root = await f.$('html');
      if (root) {
        info.snapshot = await page.accessibility.snapshot({ root, interestingOnly: false });
      }
    } catch (e) {
      info.sameOrigin = false; info.error = e.message;
    } finally {
      try { if (root) await root.dispose(); } catch {}
    }
    // CDP AX tree for frame (best-effort)
    try {
      const client = await page.context().newCDPSession(f);
      await client.send('Accessibility.enable');
      info.cdpFullAXTree = await client.send('Accessibility.getFullAXTree');
    } catch {}
    result.frames.push(info);
  }
  return result;
}

// ---- Entrypoint ----
(async () => {
  const browser = await chromium.launch({ headless: HEADLESS });
  const page = await browser.newPage();
  let client = null;
  if (OPENAI_API_KEY) { client = new OpenAI({ apiKey: OPENAI_API_KEY }); } else { console.warn('No OPENAI_API_KEY set; using fallback empty plans.'); }
  const agent = new StepAgent({ browser, page, client });
  await agent.run(USER_GOAL, USER_URL_OVERRIDE);
})();



