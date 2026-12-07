/**
 * End-to-end smoke test.
 *
 *   node test/smoke.js
 *
 * Launches headless Chrome with the extension loaded, stubs the Anthropic
 * endpoint inside the service worker, and drives a real selection -> answer ->
 * highlight -> follow-up flow. No API key and no network calls involved.
 *
 * Set SHOTS=<dir> to also save screenshots of the UI (light and dark) there.
 */
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const os = require('os');
const fs = require('fs');

const EXT = path.resolve(__dirname, '..');
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-study-'));
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = 9333;
const SITE_PORT = 8765;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
async function shot(client, name) {
  if (!SHOTS) return;
  for (const scheme of ['light', 'dark']) {
    await client.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
    await sleep(250);
    const { data } = await client.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(SHOTS, `${name}-${scheme}.png`), Buffer.from(data, 'base64'));
  }
  await client.send('Emulation.setEmulatedMedia', { features: [] });
}
const check = (name, pass, detail) => { results.push({ name, pass, detail }); console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  \u2014 ' + detail : ''}`); };

const site = http.createServer((req, res) => {
  const wantsPdf = req.url.startsWith('/fixture.pdf');
  res.writeHead(200, {
    'content-type': wantsPdf ? 'application/pdf' : 'text/html; charset=utf-8'
  });
  res.end(fs.readFileSync(path.join(__dirname, wantsPdf ? 'fixture.pdf' : 'fixture.html')));
}).listen(SITE_PORT);
class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.events = [];
    ws.addEventListener('message', (e) => {
      const msg = JSON.parse(e.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { res, rej } = this.pending.get(msg.id); this.pending.delete(msg.id);
        msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result);
      } else this.events.push(msg);
    });
  }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
    return new CDP(ws);
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
  }
  async eval(expression, awaitPromise = true) {
    const out = await this.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
    if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description || 'eval threw');
    return out.result.value;
  }
  consoleErrors() {
    return this.events
      .filter((e) => e.method === 'Runtime.consoleAPICalled' && e.params.type === 'error')
      .map((e) => e.params.args.map((a) => a.value || a.description).join(' '))
      .concat(this.events.filter((e) => e.method === 'Runtime.exceptionThrown')
        .map((e) => e.params.exceptionDetails.exception?.description || e.params.exceptionDetails.text));
  }
}

async function targets() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
  return res.json();
}

(async () => {
  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--enable-unsafe-extension-debugging',
    `--user-data-dir=${PROFILE}`, `--remote-debugging-port=${PORT}`,
    'about:blank'
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  const chromeLog = [];
  chrome.stderr.on('data', (d) => chromeLog.push(String(d)));
  // A harness error must not leave a headless browser holding the debugging port for the next run.
  process.on('exit', () => { try { chrome.kill(); } catch { /* already gone */ } });

  let ready = false;
  for (let i = 0; i < 40 && !ready; i++) {
    try { await fetch(`http://127.0.0.1:${PORT}/json/version`); ready = true; } catch { await sleep(250); }
  }
  check('devtools endpoint up', ready);
  if (!ready) { console.log(chromeLog.join('')); chrome.kill(); site.close(); process.exit(1); }

  // --- load the extension (the --load-extension flag is ignored under remote debugging)
  const version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
  const browser = await CDP.connect(version.webSocketDebuggerUrl);
  const loaded = await browser.send('Extensions.loadUnpacked', { path: EXT });
  check('extension loads unpacked', Boolean(loaded.id), loaded.id);

  // --- service worker
  let swTarget = null;
  for (let i = 0; i < 60 && !swTarget; i++) {
    swTarget = (await targets()).find((t) => t.type === 'service_worker' && t.url.includes('service-worker.js'));
    if (!swTarget) await sleep(100);
  }
  check('extension service worker registered', Boolean(swTarget), swTarget ? swTarget.url.split('/')[2] : chromeLog.join('').slice(-400));
  if (!swTarget) { chrome.kill(); site.close(); process.exit(1); }

  const sw = await CDP.connect(swTarget.webSocketDebuggerUrl);
  await sw.send('Runtime.enable');
  // The worker's target can show up before its extension APIs are bound.
  for (let i = 0; i < 50 && !(await sw.eval('Boolean(globalThis.chrome?.storage)')); i++) await sleep(100);
  // Keep the worker warm so the fetch stub below survives the whole run.
  const heartbeat = setInterval(() => sw.eval('1').catch(() => {}), 4000);

  // Deliberately the pre-provider settings shape, so this run also covers migration.
  await sw.eval(`chrome.storage.local.set({ settings: { apiKey: 'sk-ant-fake-for-test', model: 'claude-opus-5', effort: 'medium', maxTokens: 1200, level: 'student', contextChars: 800, autoHighlight: true, bubbleEnabled: true, useFallbacks: true, showReasoning: false, workspaceId: 'wrkspc_01TEST' } })`);

  await sw.eval(`
    globalThis.__req = null;
    globalThis.__realFetch = globalThis.fetch;
    globalThis.__isApiCall = (u) => String(u).includes('/v1/messages') || String(u).includes('/chat/completions');
    globalThis.fetch = async (url, opts) => {
      if (!globalThis.__isApiCall(url)) return globalThis.__realFetch(url, opts);
      globalThis.__req = { url, headers: opts.headers, body: JSON.parse(opts.body) };
      const events = [
        { type: 'message_start', message: { id: 'msg_x', model: JSON.parse(opts.body).model, usage: { input_tokens: 412, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '**Photosynthesis** converts light into ' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'chemical energy.\\n\\n- Light reactions run in the thylakoid.\\n- The Calvin cycle fixes CO2.' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 64 } },
        { type: 'message_stop' }
      ];
      const enc = new TextEncoder();
      const stream = new ReadableStream({ start(c) {
        for (const e of events) c.enqueue(enc.encode('event: ' + e.type + String.fromCharCode(10) + 'data: ' + JSON.stringify(e) + String.fromCharCode(10, 10)));
        c.close();
      } });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    'stubbed';
  `);

  // --- page
  const created = await fetch(`http://127.0.0.1:${PORT}/json/new?http://localhost:${SITE_PORT}/`, { method: 'PUT' }).then((r) => r.json());
  const page = await CDP.connect(created.webSocketDebuggerUrl);
  await page.send('Runtime.enable');
  await page.send('Page.enable');
  await sleep(1500);

  await page.eval(`
    (() => {
      const node = document.getElementById('p1').firstChild;
      const range = document.createRange();
      range.setStart(node, 88); range.setEnd(node, 210);
      const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return sel.toString();
    })()
  `);
  await sleep(300);

  const mounted = await page.eval(`Boolean(document.getElementById('claude-study-buddy-root') && document.getElementById('claude-study-buddy-root').shadowRoot)`);
  check('content script mounts its shadow-root UI', mounted === true);

  const bubbleOn = await page.eval(`document.getElementById('claude-study-buddy-root').shadowRoot.querySelector('.bubble').classList.contains('bubble--on')`);
  check('selection bubble appears', bubbleOn === true);

  await page.eval(`document.getElementById('claude-study-buddy-root').shadowRoot.querySelector('.bubble .primary').click(); 'clicked'`);

  let answer = '';
  for (let i = 0; i < 40 && !answer.includes('Calvin'); i++) {
    await sleep(200);
    answer = await page.eval(`(document.getElementById('claude-study-buddy-root').shadowRoot.querySelector('.thread .body') || {}).textContent || ''`);
  }
  check('streamed answer rendered in panel', answer.includes('Photosynthesis converts light') && answer.includes('Calvin'), JSON.stringify(answer.slice(0, 70)));

  const markdown = await page.eval(`(() => {
    const body = document.getElementById('claude-study-buddy-root').shadowRoot.querySelector('.thread .body');
    return { strong: body.querySelectorAll('strong').length, li: body.querySelectorAll('li').length, html: body.innerHTML.includes('<strong>') };
  })()`);
  check('markdown rendered as DOM', markdown.strong === 1 && markdown.li === 2, JSON.stringify(markdown));

  const meta = await page.eval(`document.getElementById('claude-study-buddy-root').shadowRoot.querySelector('.thread .meta').textContent`);
  await shot(page, 'panel');
  check('usage + cost shown', /412 in \/ 64 out/.test(meta) && /\$0\./.test(meta), JSON.stringify(meta));

  // Answers file themselves in the study notes; the button under one takes it back out.
  const noteButton = `[...document.getElementById('claude-study-buddy-root').shadowRoot.querySelectorAll('.thread .meta button')].pop()`;
  const savedNotes = async () => JSON.parse(await sw.eval(`chrome.storage.local.get('notes').then((s) => JSON.stringify((s.notes || []).map((n) => n.answer.slice(0, 18))))`));
  let autoSaved = [];
  for (let i = 0; i < 20 && !autoSaved.length; i++) { await sleep(100); autoSaved = await savedNotes(); }
  const autoLabel = await page.eval(`${noteButton}.textContent`);
  check('answers are saved to notes automatically', autoSaved.length === 1 && autoSaved[0] === '**Photosynthesis**' && autoLabel === 'Saved ✓', JSON.stringify({ autoSaved, autoLabel }));
  await page.eval(`${noteButton}.click(); 'unsave'`);
  await sleep(300);
  const unsaved = await savedNotes();
  const unsavedLabel = await page.eval(`${noteButton}.textContent`);
  check('"Saved ✓" takes the answer back out of the notes', unsaved.length === 0 && unsavedLabel === 'Save note', JSON.stringify({ unsaved, unsavedLabel }));

  // Theme setting overrides the system scheme in both directions, live.
  const setTheme = (theme) => sw.eval(`chrome.storage.local.get('settings').then(({ settings }) => chrome.storage.local.set({ settings: { ...settings, theme: '${theme}' } }))`);
  const hostTheme = () => page.eval(`document.getElementById('claude-study-buddy-root').dataset.theme`);
  const seen = [];
  for (const [system, theme] of [['light', 'dark'], ['dark', 'light'], ['dark', 'auto'], ['light', 'auto']]) {
    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: system }] });
    await setTheme(theme);
    await sleep(250);
    seen.push(`${system}+${theme}=${await hostTheme()}`);
  }
  await page.send('Emulation.setEmulatedMedia', { features: [] });
  check('theme setting drives the panel', seen.join(',') === 'light+dark=dark,dark+light=light,dark+auto=dark,light+auto=light', seen.join(','));

  const req = await sw.eval(`JSON.stringify(globalThis.__req && { url: globalThis.__req.url, beta: globalThis.__req.headers['anthropic-beta'], version: globalThis.__req.headers['anthropic-version'], browserHdr: globalThis.__req.headers['anthropic-dangerous-direct-browser-access'], workspace: globalThis.__req.headers['anthropic-workspace-id'], key: globalThis.__req.headers['x-api-key'], model: globalThis.__req.body.model, stream: globalThis.__req.body.stream, effort: globalThis.__req.body.output_config && globalThis.__req.body.output_config.effort, fallbacks: globalThis.__req.body.fallbacks, thinking: globalThis.__req.body.thinking || null, maxTokens: globalThis.__req.body.max_tokens, system: globalThis.__req.body.system[0].text.slice(0, 40), user: globalThis.__req.body.messages[0].content })`);
  const parsed = JSON.parse(req || 'null');
  check('request shape correct', parsed && parsed.url === 'https://api.anthropic.com/v1/messages' && parsed.model === 'claude-opus-5' && parsed.stream === true && parsed.effort === 'medium' && parsed.fallbacks === 'default' && parsed.beta === 'server-side-fallback-2026-07-01' && parsed.version === '2023-06-01' && parsed.browserHdr === 'true' && parsed.thinking === null && parsed.maxTokens === 1200 && parsed.workspace === 'wrkspc_01TEST',
    parsed ? JSON.stringify({ model: parsed.model, effort: parsed.effort, fallbacks: parsed.fallbacks, beta: parsed.beta, thinking: parsed.thinking, max: parsed.maxTokens, workspace: parsed.workspace }) : 'no request captured');
  check('legacy flat settings migrate to the provider shape',
    parsed && parsed.key === 'sk-ant-fake-for-test' && parsed.model === 'claude-opus-5',
    parsed ? `key=${parsed.key ? 'kept' : 'lost'} model=${parsed.model}` : '');
  check('prompt carries passage, context and task', parsed && /Passage the reader highlighted/.test(parsed.user) && /thylakoid membrane/.test(parsed.user) && /Surrounding context/.test(parsed.user) && /Task: Explain what this passage means/.test(parsed.user),
    parsed ? JSON.stringify(parsed.user.slice(0, 90)) : '');

  const hl = await page.eval(`(() => { const m = document.querySelectorAll('mark.claude-study-highlight'); return { count: m.length, text: m.length ? m[0].textContent.slice(0, 30) : '' }; })()`);
  check('passage highlighted in the page', hl.count >= 1, JSON.stringify(hl));

  const stored = await sw.eval(`chrome.storage.local.get('highlights').then(s => JSON.stringify(s.highlights))`);
  check('highlight persisted to storage', stored && stored.includes('thylakoid'), String(stored).slice(0, 120));

  // follow-up question keeps the thread
  await page.eval(`(() => {
    const shadow = document.getElementById('claude-study-buddy-root').shadowRoot;
    const input = shadow.querySelector('.composer textarea');
    input.value = 'What is NADPH doing here?';
    shadow.querySelector('.send').click();
    return 'sent';
  })()`);
  await sleep(1200);
  const followUp = await sw.eval(`JSON.stringify(globalThis.__req.body.messages.map(m => m.role + ':' + m.content.slice(0, 24)))`);
  check('follow-up sends full thread', JSON.parse(followUp).length === 3 && JSON.parse(followUp)[2].startsWith('user:What is NADPH'), followUp);

  // a second action on the same passage continues the thread
  await page.eval(`document.getElementById('claude-study-buddy-root').shadowRoot.querySelectorAll('.chip')[1].click(); 'simpler'`);
  await sleep(1200);
  const midThread = await sw.eval(`JSON.stringify(globalThis.__req.body.messages.map(m => m.role + ':' + m.content.slice(0, 26)))`);
  const midParsed = JSON.parse(midThread);
  check('second action continues the thread', midParsed.length === 5 && /^user:Re-explain this in the s/.test(midParsed[4]), midThread.slice(-70));
  const midError = await page.eval(`(document.getElementById('claude-study-buddy-root').shadowRoot.querySelector('.error') || {}).textContent || ''`);
  check('second action produced no error', midError === '', JSON.stringify(midError));

  // an identity-linked key without a workspace gets an actionable message
  await sw.eval(`
    globalThis.__realStub = globalThis.fetch;
    globalThis.fetch = async (url, opts) => !globalThis.__isApiCall(url)
      ? globalThis.__realFetch(url, opts)
      : new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'anthropic-workspace-id is required when authenticating with an identity-linked API key; send the id of the workspace this request acts in.' } }), { status: 400, headers: { 'content-type': 'application/json' } });
    'stubbed-400'`);
  await page.eval(`document.getElementById('claude-study-buddy-root').shadowRoot.querySelectorAll('.chip')[2].click(); 'keypoints'`);
  await sleep(1000);
  const wsError = await page.eval(`(document.getElementById('claude-study-buddy-root').shadowRoot.querySelector('.error') || {}).textContent || ''`);
  check('workspace-required error is actionable', /workspace ID \(wrkspc/.test(wsError) && /Settings → Workspaces/.test(wsError) && /Open settings/.test(wsError), JSON.stringify(wsError.slice(0, 90)));
  await sw.eval(`globalThis.fetch = globalThis.__realStub; 'restored'`);

  // switching provider retargets the endpoint and drops Anthropic-only fields
  await sw.eval(`chrome.storage.local.set({ settings: { provider: 'zai', keys: { zai: 'zai-test-key' }, models: { zai: 'glm-5.3-flash' }, effort: 'medium', maxTokens: 1200, level: 'student', contextChars: 800, autoHighlight: false, autoSaveNotes: false, bubbleEnabled: true, useFallbacks: true, workspaceId: 'wrkspc_01TEST' } })`);
  await sleep(300);
  const notesBeforeGlm = (await savedNotes()).length;
  await page.eval(`document.getElementById('claude-study-buddy-root').shadowRoot.querySelectorAll('.chip')[3].click(); 'example'`);
  await sleep(1200);
  const glm = JSON.parse(await sw.eval(`JSON.stringify({
    url: globalThis.__req.url,
    model: globalThis.__req.body.model,
    bearer: globalThis.__req.headers.authorization,
    key: globalThis.__req.headers['x-api-key'],
    effort: globalThis.__req.body.output_config || null,
    fallbacks: globalThis.__req.body.fallbacks || null,
    beta: globalThis.__req.headers['anthropic-beta'] || null,
    workspace: globalThis.__req.headers['anthropic-workspace-id'] || null,
    stream: globalThis.__req.body.stream
  })`));
  check('GLM provider targets the Z.ai Anthropic endpoint',
    glm.url === 'https://api.z.ai/api/anthropic/v1/messages' && glm.model === 'glm-5.3-flash' &&
    glm.bearer === 'Bearer zai-test-key' && glm.key === 'zai-test-key' && glm.stream === true,
    JSON.stringify({ url: glm.url, model: glm.model, bearer: Boolean(glm.bearer) }));
  check('Anthropic-only fields are not sent to GLM',
    glm.effort === null && glm.fallbacks === null && glm.beta === null && glm.workspace === null,
    JSON.stringify({ effort: glm.effort, fallbacks: glm.fallbacks, beta: glm.beta, workspace: glm.workspace }));
  const glmMeta = await page.eval(`[...document.getElementById('claude-study-buddy-root').shadowRoot.querySelectorAll('.thread .meta')].pop().textContent`);
  check('GLM cost readout uses GLM prices', /glm-5\.3-flash/.test(glmMeta) && /\$0\.00004/.test(glmMeta), JSON.stringify(glmMeta.slice(0, 60)));
  const notesAfterGlm = (await savedNotes()).length;
  const manualLabel = await page.eval(`${noteButton}.textContent`);
  check('turning auto-save off leaves notes to "Save note"', notesAfterGlm === notesBeforeGlm && manualLabel === 'Save note', JSON.stringify({ notesBeforeGlm, notesAfterGlm, manualLabel }));

  // OpenRouter: the OpenAI Chat Completions wire
  await sw.eval(`chrome.storage.local.set({ settings: { provider: 'openrouter', keys: { openrouter: 'sk-or-test' }, models: { openrouter: 'z-ai/glm-5.3-flash' }, prices: { 'z-ai/glm-5.3-flash': [0.075, 0.25] }, maxTokens: 1200, level: 'student', contextChars: 800, autoHighlight: false, bubbleEnabled: true, effort: 'medium', useFallbacks: true, workspaceId: 'wrkspc_01TEST' } })`);
  await sw.eval(`
    globalThis.__anthropicStub = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (!globalThis.__isApiCall(url)) return globalThis.__realFetch(url, opts);
      globalThis.__req = { url, headers: opts.headers, body: JSON.parse(opts.body) };
      const events = [
        { model: 'z-ai/glm-5.3-flash', choices: [{ delta: { role: 'assistant', content: 'Via OpenRouter: ' }, finish_reason: null }] },
        { model: 'z-ai/glm-5.3-flash', choices: [{ delta: { content: '**ATP** powers the Calvin cycle.' }, finish_reason: 'stop' }] },
        { model: 'z-ai/glm-5.3-flash', choices: [], usage: { prompt_tokens: 900, completion_tokens: 150 } }
      ];
      const enc = new TextEncoder();
      return new Response(new ReadableStream({ start(c) {
        for (const e of events) c.enqueue(enc.encode('data: ' + JSON.stringify(e) + String.fromCharCode(10, 10)));
        c.enqueue(enc.encode('data: [DONE]' + String.fromCharCode(10, 10)));
        c.close();
      } }), { status: 200 });
    }; 'openai-stub'`);
  await sleep(300);
  await page.eval(`document.getElementById('claude-study-buddy-root').shadowRoot.querySelectorAll('.chip')[4].click(); 'terms'`);
  await sleep(1500);
  const or = JSON.parse(await sw.eval(`JSON.stringify({
    url: globalThis.__req.url,
    model: globalThis.__req.body.model,
    firstRole: globalThis.__req.body.messages[0].role,
    turns: globalThis.__req.body.messages.length,
    hasSystemField: 'system' in globalThis.__req.body,
    usageOpt: globalThis.__req.body.stream_options && globalThis.__req.body.stream_options.include_usage,
    bearer: globalThis.__req.headers.authorization,
    anthropicHeaders: Object.keys(globalThis.__req.headers).filter(h => h.startsWith('anthropic')).length
  })`));
  check('OpenRouter uses the OpenAI wire',
    or.url === 'https://openrouter.ai/api/v1/chat/completions' && or.model === 'z-ai/glm-5.3-flash' &&
    or.firstRole === 'system' && or.hasSystemField === false && or.usageOpt === true &&
    or.bearer === 'Bearer sk-or-test' && or.anthropicHeaders === 0,
    JSON.stringify(or));
  const orBody = await page.eval(`[...document.getElementById('claude-study-buddy-root').shadowRoot.querySelectorAll('.thread .body')].pop().textContent`);
  const orMeta = await page.eval(`[...document.getElementById('claude-study-buddy-root').shadowRoot.querySelectorAll('.thread .meta')].pop().textContent`);
  check('OpenAI-wire stream renders and prices',
    /Via OpenRouter: ATP powers the Calvin cycle\./.test(orBody) && /900 in \/ 150 out/.test(orMeta) && /\$0\.000/.test(orMeta),
    JSON.stringify(orBody.slice(0, 45) + ' | ' + orMeta.slice(0, 55)));
  await sw.eval(`globalThis.fetch = globalThis.__anthropicStub; 'restored'`);

  // back to Anthropic for the remaining checks
  await sw.eval(`chrome.storage.local.set({ settings: { provider: 'anthropic', keys: { anthropic: 'sk-ant-fake-for-test' }, models: { anthropic: 'claude-opus-5' }, effort: 'medium', maxTokens: 1200, level: 'student', contextChars: 800, autoHighlight: true, bubbleEnabled: true, useFallbacks: true } })`);
  await sleep(300);

  // reload restores highlights
  await page.send('Page.navigate', { url: `http://localhost:${SITE_PORT}/` });
  await sleep(2000);
  const restored = await page.eval(`document.querySelectorAll('mark.claude-study-highlight').length`);
  check('highlights restored after reload', restored >= 1, `marks=${restored}`);

  // clicking a highlight brings back the conversation it had, and the thread carries on from there
  const conversation = `(() => {
    const shadow = document.getElementById('claude-study-buddy-root').shadowRoot;
    return {
      asked: [...shadow.querySelectorAll('.turn--user')].map((t) => t.textContent),
      answers: [...shadow.querySelectorAll('.turn .body')].map((b) => b.textContent.slice(0, 30)),
      meta: (shadow.querySelector('.turn .meta') || {}).textContent || '',
      notes: [...shadow.querySelectorAll('.turn .meta button:last-of-type')].map((b) => b.textContent)
    };
  })()`;
  await page.eval(`document.querySelector('mark.claude-study-highlight').click(); 'reopen'`);
  await sleep(500);
  const reopened = await page.eval(conversation);
  check('clicking a highlight brings its conversation back',
    reopened.asked.join('|') === 'Explain|What is NADPH doing here?|Simpler|Example|Define terms' &&
    reopened.answers.length === 5 && reopened.answers[0].startsWith('Photosynthesis converts light') && /412 in \/ 64 out/.test(reopened.meta),
    JSON.stringify(reopened).slice(0, 160));
  // Define terms came in while auto-save was off; the others' text is still in the notes.
  check('reopened answers show whether they are in the notes',
    reopened.notes.join('|') === 'Saved ✓|Saved ✓|Saved ✓|Saved ✓|Save note', JSON.stringify(reopened.notes));
  await page.eval(`(() => {
    const shadow = document.getElementById('claude-study-buddy-root').shadowRoot;
    shadow.querySelector('.composer textarea').value = 'And where does the ATP come from?';
    shadow.querySelector('.send').click();
    return 'sent';
  })()`);
  await sleep(1200);
  const resumed = JSON.parse(await sw.eval(`JSON.stringify(globalThis.__req.body.messages.map(m => m.role + ':' + m.content.slice(0, 26)))`));
  check('a reopened conversation continues with its history',
    resumed.length === 11 && resumed[0].startsWith('user:Page: Photosynthesis') && resumed[10].startsWith('user:And where does the ATP'),
    `${resumed.length} messages, last ${JSON.stringify(resumed[resumed.length - 1])}`);
  const hlId = await page.eval(`document.querySelector('mark.claude-study-highlight').dataset.hlId`);
  const chatKey = JSON.stringify('chat:' + hlId);
  const keptTurns = await sw.eval(`chrome.storage.local.get(${chatKey}).then((s) => (s[${chatKey}] || []).length)`);
  await page.eval(`document.querySelector('mark.claude-study-highlight').dispatchEvent(new MouseEvent('click', { bubbles: true, altKey: true })); 'remove'`);
  await sleep(300);
  const leftTurns = await sw.eval(`chrome.storage.local.get(${chatKey}).then((s) => (s[${chatKey}] || []).length)`);
  check('removing a highlight drops its conversation', keptTurns === 6 && leftTurns === 0, `stored ${keptTurns}, after Alt-click ${leftTurns}`);

  // --- the pen: a plain highlight, no question asked
  const inShadow = (selector) => `document.getElementById('claude-study-buddy-root').shadowRoot.querySelector('${selector}')`;
  const pageHighlights = `chrome.storage.local.get('highlights').then((s) => s.highlights['http://localhost:${SITE_PORT}/'] || [])`;
  const selectP2 = `(() => {
    const node = document.getElementById('p2').firstChild;
    const range = document.createRange();
    range.setStart(node, 4); range.setEnd(node, 67);
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    return sel.toString();
  })()`;
  await page.eval(selectP2);
  await sleep(300);
  const penBubble = await page.eval(`(() => {
    const bubble = ${inShadow('.bubble')};
    return { on: bubble.classList.contains('bubble--on'), mark: bubble.classList.contains('bubble--mark'), pen: getComputedStyle(bubble.querySelector('.pen')).display, remove: getComputedStyle(bubble.querySelector('.remove')).display };
  })()`);
  check('the bubble offers the pen on a fresh selection', penBubble.on && !penBubble.mark && penBubble.pen !== 'none' && penBubble.remove === 'none', JSON.stringify(penBubble));
  await shot(page, 'bubble');
  const turnsBefore = await page.eval(`document.getElementById('claude-study-buddy-root').shadowRoot.querySelectorAll('.turn').length`);
  await page.eval(`${inShadow('.bubble .pen')}.click(); 'pen'`);
  await sleep(400);
  const penned = await page.eval(`(() => {
    const shadow = document.getElementById('claude-study-buddy-root').shadowRoot;
    const marks = [...document.querySelectorAll('mark.claude-study-highlight--plain')];
    return {
      marks: marks.length, text: marks.map((m) => m.textContent).join('').slice(0, 20),
      bubble: shadow.querySelector('.bubble').classList.contains('bubble--on'),
      panel: shadow.querySelector('.panel').classList.contains('panel--on'),
      turns: shadow.querySelectorAll('.turn').length,
      collapsed: getSelection().isCollapsed
    };
  })()`);
  check('the pen marks the passage in the plain colour and gets out of the way',
    penned.marks >= 1 && penned.text.startsWith('Calvin cycle') && !penned.bubble && penned.collapsed, JSON.stringify(penned));
  check('the pen leaves the open conversation alone', penned.panel && penned.turns === turnsBefore, `turns ${turnsBefore} -> ${penned.turns}, panel ${penned.panel}`);
  await shot(page, 'pen');
  const plainStored = JSON.parse(await sw.eval(`${pageHighlights}.then((list) => JSON.stringify(list.map((h) => [h.kind || 'asked', h.text.slice(0, 12)])))`));
  check('a plain highlight is stored as such', plainStored.some(([kind, text]) => kind === 'plain' && text === 'Calvin cycle'), JSON.stringify(plainStored));
  const plainId = await page.eval(`document.querySelector('mark.claude-study-highlight--plain').dataset.hlId`);
  const plainChat = await sw.eval(`chrome.storage.local.get('chat:${plainId}').then((s) => Object.keys(s).length)`);
  check('a plain highlight has no conversation', plainChat === 0, `keys=${plainChat}`);

  await page.send('Page.navigate', { url: `http://localhost:${SITE_PORT}/` });
  await sleep(2000);
  const plainBack = await page.eval(`(() => { const m = document.querySelector('mark.claude-study-highlight--plain'); return m ? m.textContent.slice(0, 12) : ''; })()`);
  check('plain highlights come back after a reload, still plain', plainBack === 'Calvin cycle', JSON.stringify(plainBack));

  // Clicking a plain highlight brings the bubble back, not the panel; Remove takes it out.
  await page.eval(`document.querySelector('mark.claude-study-highlight--plain').click(); 'click'`);
  await sleep(300);
  const overMark = await page.eval(`(() => {
    const shadow = document.getElementById('claude-study-buddy-root').shadowRoot;
    const bubble = shadow.querySelector('.bubble');
    return { on: bubble.classList.contains('bubble--on'), mark: bubble.classList.contains('bubble--mark'), remove: getComputedStyle(bubble.querySelector('.remove')).display, panel: shadow.querySelector('.panel').classList.contains('panel--on') };
  })()`);
  check('clicking a plain highlight offers the bubble with Remove, not the panel', overMark.on && overMark.mark && overMark.remove !== 'none' && !overMark.panel, JSON.stringify(overMark));
  await page.eval(`${inShadow('.bubble .remove')}.click(); 'remove'`);
  await sleep(400);
  const afterRemove = {
    marks: await page.eval(`document.querySelectorAll('mark.claude-study-highlight--plain').length`),
    stored: await sw.eval(`${pageHighlights}.then((list) => list.filter((h) => h.kind === 'plain').length)`)
  };
  check('Remove drops a plain highlight from the page and from storage', afterRemove.marks === 0 && afterRemove.stored === 0, JSON.stringify(afterRemove));

  // The menu item and the shortcut reach the same pen through the worker.
  await page.eval(selectP2);
  await sleep(200);
  await sw.eval(`chrome.tabs.query({ url: 'http://localhost:${SITE_PORT}/*' }).then(([tab]) => chrome.tabs.sendMessage(tab.id, { type: 'run-action', action: 'highlight' }))`);
  await sleep(400);
  const viaWorker = await page.eval(`(() => { const m = document.querySelector('mark.claude-study-highlight--plain'); return m ? m.textContent.slice(0, 12) : ''; })()`);
  check('the Highlight menu item and shortcut make a plain highlight', viaWorker === 'Calvin cycle', JSON.stringify(viaWorker));

  // Asking about a plain highlight adopts it: still one mark, now a conversation highlight.
  const marksBefore = await page.eval(`document.querySelectorAll('mark.claude-study-highlight').length`);
  await page.eval(`getSelection().removeAllRanges(); document.querySelector('mark.claude-study-highlight--plain').click(); 'click'`);
  await sleep(300);
  await page.eval(`${inShadow('.bubble .primary')}.click(); 'explain'`);
  await sleep(1400);
  const promoted = await page.eval(`(() => {
    const shadow = document.getElementById('claude-study-buddy-root').shadowRoot;
    return {
      marks: document.querySelectorAll('mark.claude-study-highlight').length,
      plain: document.querySelectorAll('mark.claude-study-highlight--plain').length,
      panel: shadow.querySelector('.panel').classList.contains('panel--on'),
      asked: [...shadow.querySelectorAll('.turn--user')].map((t) => t.textContent).join('|'),
      quote: shadow.querySelector('.quote p').textContent.slice(0, 12)
    };
  })()`);
  const promotedReq = await sw.eval(`globalThis.__req.body.messages[0].content`);
  const promotedStored = JSON.parse(await sw.eval(`${pageHighlights}.then((list) => JSON.stringify(list.map((h) => h.kind || 'asked')))`));
  check('asking about a plain highlight reuses it as a conversation highlight',
    promoted.marks === marksBefore && promoted.plain === 0 && promoted.panel && promoted.asked === 'Explain' && promoted.quote === 'Calvin cycle' && /Calvin cycle then fixes/.test(promotedReq) && !promotedStored.includes('plain'),
    JSON.stringify({ ...promoted, before: marksBefore, stored: promotedStored }));
  const promotedId = await page.eval(`document.querySelector('mark.claude-study-highlight').dataset.hlId`);
  let promotedChat = 0;
  for (let i = 0; i < 20 && !promotedChat; i++) {
    await sleep(100);
    promotedChat = await sw.eval(`chrome.storage.local.get('chat:${promotedId}').then((s) => (s['chat:${promotedId}'] || []).length)`);
  }
  check('the conversation attaches to the promoted highlight', promotedChat === 1, `exchanges=${promotedChat}`);
  await page.eval(`document.querySelector('mark.claude-study-highlight').dispatchEvent(new MouseEvent('click', { bubbles: true, altKey: true })); 'remove'`);
  await sleep(300);
  const promotedLeft = await page.eval(`document.querySelectorAll('mark.claude-study-highlight').length + ':' + document.getElementById('p2').childNodes.length`);
  check('Alt-click removes a promoted highlight and leaves the paragraph whole', promotedLeft === '0:1', promotedLeft);

  // ⌘Z takes back the highlights made on this visit, newest first, conversation and all.
  const undoModifier = (await page.eval(`/Mac|iPhone|iPad/.test(navigator.platform)`)) ? 4 : 2; // Meta : Ctrl
  const pressUndo = async () => {
    for (const type of ['rawKeyDown', 'keyUp']) {
      await page.send('Input.dispatchKeyEvent', { type, modifiers: undoModifier, key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90 });
    }
    await sleep(300);
  };
  await page.eval(`(() => {
    const node = document.getElementById('p1').firstChild;
    const range = document.createRange(); range.setStart(node, 0); range.setEnd(node, 29);
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  })()`);
  await sleep(300);
  await page.eval(`${inShadow('.bubble .primary')}.click(); 'explain'`);
  await sleep(1400);
  await page.eval(selectP2);
  await sleep(300);
  await page.eval(`${inShadow('.bubble .pen')}.click(); 'pen'`);
  await sleep(400);
  const undoState = async () => ({
    asked: await page.eval(`[...document.querySelectorAll('mark.claude-study-highlight:not(.claude-study-highlight--plain)')].map((m) => m.textContent).join('')`),
    plain: await page.eval(`[...document.querySelectorAll('mark.claude-study-highlight--plain')].map((m) => m.textContent).join('').slice(0, 12)`),
    stored: JSON.parse(await sw.eval(`${pageHighlights}.then((list) => JSON.stringify(list.map((h) => h.kind || 'asked')))`))
  });
  const askedId = await page.eval(`document.querySelector('#p1 mark.claude-study-highlight').dataset.hlId`);
  const askedChat = () => sw.eval(`chrome.storage.local.get('chat:${askedId}').then((s) => (s['chat:${askedId}'] || []).length)`);
  const twoMade = await undoState();
  check('two highlights to undo: one asked about, one with the pen',
    twoMade.asked === 'Photosynthesis is the process' && twoMade.plain === 'Calvin cycle' && twoMade.stored.join() === 'asked,plain' && (await askedChat()) === 1,
    JSON.stringify(twoMade));
  await page.eval(`${inShadow('.composer textarea')}.focus(); 'typing'`);
  await pressUndo();
  const whileTyping = await undoState();
  check('⌘Z in the question box is left to the text', whileTyping.asked && whileTyping.plain && whileTyping.stored.length === 2, JSON.stringify(whileTyping));
  await page.eval(`${inShadow('.composer textarea')}.blur(); 'blurred'`);
  // The page's own listeners only hear the ⌘Zs the extension had nothing to do with.
  await page.eval(`window.__undoKeys = []; window.addEventListener('keydown', (e) => { if (e.code === 'KeyZ') window.__undoKeys.push(e.defaultPrevented); }); 'listening'`);

  await pressUndo();
  const firstUndo = await undoState();
  check('⌘Z takes back the newest highlight first', firstUndo.plain === '' && firstUndo.asked === 'Photosynthesis is the process' && firstUndo.stored.join() === 'asked', JSON.stringify(firstUndo));
  await pressUndo();
  const secondUndo = await undoState();
  const p1p2 = await page.eval(`document.getElementById('p1').childNodes.length + ':' + document.getElementById('p2').childNodes.length`);
  check('⌘Z again takes back the one before, conversation and all',
    secondUndo.asked === '' && secondUndo.stored.length === 0 && (await askedChat()) === 0 && p1p2 === '1:1',
    JSON.stringify({ ...secondUndo, paragraphs: p1p2 }));
  await pressUndo();
  const pageHeard = await page.eval(`JSON.stringify(window.__undoKeys)`);
  check('⌘Z reaches the page only once there is nothing left to undo', pageHeard === '[false]', pageHeard);

  // long selection exposes the quote expander
  await page.eval(`(() => {
    const range = document.createRange();
    range.selectNodeContents(document.getElementById('p1'));
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  })()`);
  await sleep(400);
  await page.eval(`[...document.getElementById('claude-study-buddy-root').shadowRoot.querySelectorAll('.bubble button')].find((b) => b.textContent === 'Ask…').click(); 'panel'`);
  await sleep(300);
  const quoteState = await page.eval(`(() => {
    const s = document.getElementById('claude-study-buddy-root').shadowRoot;
    const toggle = s.querySelector('.quote button');
    const before = toggle.style.display !== 'none';
    toggle.click();
    return before + ':' + s.querySelector('.quote').classList.contains('open') + ':' + toggle.textContent;
  })()`);
  check('long quote gets an expander', quoteState === 'true:true:Show less', quoteState);

  // a typed question with no action at all
  await page.eval(`(() => {
    const node = document.getElementById('p2').firstChild;
    const range = document.createRange(); range.setStart(node, 0); range.setEnd(node, 96);
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  })()`);
  await sleep(400);
  await page.eval(`[...document.getElementById('claude-study-buddy-root').shadowRoot.querySelectorAll('.bubble button')].find((b) => b.textContent === 'Ask…').click(); 'ask'`);
  await sleep(200);
  const focused = await page.eval(`(() => { const s = document.getElementById('claude-study-buddy-root').shadowRoot;
    return s.activeElement === s.querySelector('.composer textarea'); })()`);
  check('"Ask…" opens the panel with the question box focused', focused === true);
  await page.eval(`(() => { const s = document.getElementById('claude-study-buddy-root').shadowRoot;
    s.querySelector('.composer textarea').value = 'Why does the cycle need ATP and NADPH specifically?';
    s.querySelector('.send').click(); })()`);
  await sleep(1200);
  const custom = await sw.eval(`JSON.stringify({ n: globalThis.__req.body.messages.length, text: globalThis.__req.body.messages[0].content })`);
  const customParsed = JSON.parse(custom);
  check('custom question is asked against the passage',
    customParsed.n === 1 && /Passage the reader highlighted/.test(customParsed.text) && /Task: Why does the cycle need ATP and NADPH specifically\?/.test(customParsed.text),
    JSON.stringify(customParsed.text.slice(-80)));
  const customTurn = await page.eval(`document.getElementById('claude-study-buddy-root').shadowRoot.querySelector('.turn--user').textContent`);
  check('custom question shows in the thread', customTurn === 'Why does the cycle need ATP and NADPH specifically?', JSON.stringify(customTurn));

  // --- PDFs: Chrome's plugin has no text DOM, so the viewer renders them instead
  const pdfUrl = `http://localhost:${SITE_PORT}/fixture.pdf`;
  await fetch(`http://127.0.0.1:${PORT}/json/new?${pdfUrl}`, { method: 'PUT' }).then((r) => r.json());
  let viewerTarget = null;
  for (let i = 0; i < 60 && !viewerTarget; i++) {
    await sleep(200);
    viewerTarget = (await targets()).find((t) => t.url.includes(`${loaded.id}/viewer/viewer.html`));
  }
  check('a PDF URL redirects into the study viewer', Boolean(viewerTarget),
    viewerTarget ? '…' + decodeURIComponent(viewerTarget.url).slice(-34) : 'no viewer tab appeared');

  if (viewerTarget) {
    const pdf = await CDP.connect(viewerTarget.webSocketDebuggerUrl);
    await pdf.send('Runtime.enable');
    await pdf.send('Page.enable');

    let spans = 0;
    for (let i = 0; i < 60 && spans === 0; i++) {
      await sleep(250);
      spans = await pdf.eval(`document.querySelectorAll('.textLayer span').length`).catch(() => 0);
    }
    check('pdf.js renders a real text layer', spans > 5, `${spans} spans`);

    const canvasSize = await pdf.eval(`(() => { const c = document.querySelector('.page canvas'); return c ? c.width + 'x' + c.height : 'none'; })()`);
    check('the page is drawn to canvas', /^[1-9]\d+x[1-9]\d+$/.test(canvasSize), canvasSize);

    const pinned = await pdf.eval(`(async () => {
      scrollTo(0, document.documentElement.scrollHeight);
      await new Promise((r) => setTimeout(r, 200));
      const out = { scrollY: Math.round(scrollY), barTop: Math.round(document.querySelector('.bar').getBoundingClientRect().top) };
      scrollTo(0, 0);
      return out;
    })()`);
    check('the viewer bar stays pinned while scrolling', pinned.scrollY > 0 && pinned.barTop === 0, JSON.stringify(pinned));

    const links = await pdf.eval(`(() => {
      const anchors = [...document.querySelectorAll('.page[data-page="1"] .linkLayer a')];
      const web = anchors.find((a) => a.target === '_blank');
      const r = web && web.getBoundingClientRect();
      const onTop = r ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === web : false;
      return { count: anchors.length, href: web ? web.href : null, onTop };
    })()`);
    check('PDF web links are clickable', links.count === 2 && links.href === 'https://example.org/photosynthesis' && links.onTop, JSON.stringify(links));

    const jumped = await pdf.eval(`(async () => {
      const internal = [...document.querySelectorAll('.page[data-page="1"] .linkLayer a')].find((a) => !a.target);
      const before = scrollY;
      internal.click();
      for (let i = 0; i < 30 && scrollY === before; i++) await new Promise((r) => setTimeout(r, 100));
      await new Promise((r) => setTimeout(r, 700));
      const page2 = document.querySelector('.page[data-page="2"]').getBoundingClientRect().top;
      scrollTo(0, 0);
      return { moved: scrollY !== before || page2 < innerHeight, page2Top: Math.round(page2) };
    })()`);
    check('PDF internal links jump to their page', jumped.page2Top < 200, JSON.stringify(jumped));
    await sleep(300);

    const picked = await pdf.eval(`(() => {
      const spans = [...document.querySelectorAll('.textLayer span')].filter((s) => s.textContent.trim());
      const target = spans.find((s) => /chlorophyll/i.test(s.textContent));
      if (!target) return '';
      const range = document.createRange();
      range.selectNodeContents(target);
      const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return target.textContent;
    })()`);
    await sleep(400);
    const pdfBubble = await pdf.eval(`document.getElementById('claude-study-buddy-root').shadowRoot.querySelector('.bubble').classList.contains('bubble--on')`);
    check('selecting PDF text raises the bubble', pdfBubble === true && /chlorophyll/i.test(picked), JSON.stringify(picked.slice(0, 40)));

    await pdf.eval(`document.getElementById('claude-study-buddy-root').shadowRoot.querySelector('.bubble .primary').click(); 'ask'`);
    await sleep(1400);
    const pdfReq = JSON.parse(await sw.eval(`JSON.stringify({ text: globalThis.__req.body.messages[0].content, url: globalThis.__req.body.messages[0].content.match(/URL: (.*)/)[1] })`));
    check('the PDF passage reaches the model with the document URL',
      /chlorophyll absorbs photons/i.test(pdfReq.text) && pdfReq.url === pdfUrl,
      JSON.stringify(pdfReq.url));

    const marks = await pdf.eval(`document.querySelectorAll('.textLayer mark.claude-study-highlight').length`);
    check('the PDF passage is highlighted', marks >= 1, `marks=${marks}`);
    await shot(pdf, 'pdf');

    const fullText = await pdf.eval(`(window.__claudeStudyPageText && window.__claudeStudyPageText()) || ''`);
    check('whole-document text covers unrendered pages', /Rubisco/.test(fullText) && /Photosynthesis/.test(fullText), `${fullText.length} chars`);

    await pdf.send('Page.navigate', { url: viewerTarget.url });
    let restoredMarks = 0;
    for (let i = 0; i < 40 && restoredMarks === 0; i++) {
      await sleep(300);
      restoredMarks = await pdf.eval(`document.querySelectorAll('.textLayer mark.claude-study-highlight').length`).catch(() => 0);
    }
    check('PDF highlights survive a reload', restoredMarks >= 1, `marks=${restoredMarks}`);

    await pdf.eval(`document.querySelector('.textLayer mark.claude-study-highlight').click(); 'reopen'`);
    await sleep(500);
    const pdfChat = await pdf.eval(conversation);
    check('reopening a PDF highlight shows its conversation',
      pdfChat.asked.join('|') === 'Explain' && pdfChat.answers.length === 1 && pdfChat.answers[0].startsWith('Photosynthesis converts light'),
      JSON.stringify(pdfChat).slice(0, 120));

    const stored = await sw.eval(`chrome.storage.local.get('highlights').then(s => Object.keys(s.highlights).join(','))`);
    check('PDF highlights are keyed by the document, not the viewer', stored.includes('/fixture.pdf'), stored);

    // The pen works in the viewer too, and its marks survive a reload.
    const pdfPenned = await pdf.eval(`(() => {
      const spans = [...document.querySelectorAll('.page[data-page="1"] .textLayer span')]
        .filter((s) => s.textContent.trim().length > 12 && !s.querySelector('mark') && !s.closest('mark') && !/chlorophyll/i.test(s.textContent));
      const target = spans[0];
      if (!target) return '';
      const range = document.createRange();
      range.selectNodeContents(target);
      const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return target.textContent;
    })()`);
    await sleep(400);
    await pdf.eval(`document.getElementById('claude-study-buddy-root').shadowRoot.querySelector('.bubble .pen').click(); 'pen'`);
    await sleep(400);
    const pdfPlain = await pdf.eval(`[...document.querySelectorAll('.textLayer mark.claude-study-highlight--plain')].map((m) => m.textContent).join('')`);
    check('the pen highlights PDF text', pdfPenned.trim().length > 12 && pdfPlain.trim() === pdfPenned.trim(), JSON.stringify({ picked: pdfPenned.slice(0, 40), marked: pdfPlain.slice(0, 40) }));
    const pdfColours = await pdf.eval(`(() => {
      const paint = (sel) => { const m = document.querySelector(sel); return m ? getComputedStyle(m).backgroundColor : ''; };
      return { asked: paint('.textLayer mark.claude-study-highlight:not(.claude-study-highlight--plain)'), plain: paint('.textLayer mark.claude-study-highlight--plain') };
    })()`);
    check('PDF plain highlights are orange, asked ones the marker colour',
      /^rgba\(212, 255, 58,/.test(pdfColours.asked) && /^rgba\(255, 159, 67,/.test(pdfColours.plain), JSON.stringify(pdfColours));
    await pdf.send('Page.navigate', { url: viewerTarget.url });
    let pdfPlainBack = 0;
    for (let i = 0; i < 40 && pdfPlainBack === 0; i++) {
      await sleep(300);
      pdfPlainBack = await pdf.eval(`document.querySelectorAll('.textLayer mark.claude-study-highlight--plain').length`).catch(() => 0);
    }
    check('plain PDF highlights survive a reload', pdfPlainBack >= 1, `marks=${pdfPlainBack}`);
  }

  // a /pdf/ URL that isn't a PDF must not hijack the tab
  const notPdf = `http://localhost:${SITE_PORT}/pdf/not-really`;
  const decoy = await fetch(`http://127.0.0.1:${PORT}/json/new?${notPdf}`, { method: 'PUT' }).then((r) => r.json());
  await sleep(2500);
  const decoyUrl = ((await targets()).find((t) => t.id === decoy.id) || {}).url || '';
  check('a non-PDF /pdf/ URL is left alone', decoyUrl.startsWith(notPdf), decoyUrl.slice(0, 60));
  await fetch(`http://127.0.0.1:${PORT}/json/close/${decoy.id}`);

  // Back from the viewer returns to the page the PDF was opened from, not the PDF again
  const linking = `http://localhost:${SITE_PORT}/`;
  const backTab = await fetch(`http://127.0.0.1:${PORT}/json/new?${linking}`, { method: 'PUT' }).then((r) => r.json());
  const backPage = await CDP.connect(backTab.webSocketDebuggerUrl);
  await backPage.send('Page.enable');
  await sleep(800);
  // A real click: Chrome's Back skips pages that navigated away without a user gesture.
  const followLink = () => backPage.send('Runtime.evaluate', {
    expression: `location.href = ${JSON.stringify(pdfUrl)}`, userGesture: true
  });
  await followLink();
  const tabUrl = async () => ((await targets()).find((t) => t.id === backTab.id) || {}).url || '';
  let inViewer = false;
  for (let i = 0; i < 60 && !inViewer; i++) {
    await sleep(200);
    inViewer = (await tabUrl()).includes(`${loaded.id}/viewer/viewer.html`);
  }
  const trail = await backPage.send('Page.getNavigationHistory');
  await backPage.send('Page.navigateToHistoryEntry', { entryId: trail.entries[trail.currentIndex - 1].id });
  await sleep(2500);
  const landed = await tabUrl();
  check('Back from the viewer returns to the linking page', inViewer && landed === linking,
    JSON.stringify({ inViewer, landed: landed.slice(0, 60) }));
  await followLink();
  let inViewerAgain = false;
  for (let i = 0; i < 60 && !inViewerAgain; i++) {
    await sleep(200);
    inViewerAgain = (await tabUrl()).includes(`${loaded.id}/viewer/viewer.html`);
  }
  check('following the PDF link again opens the viewer again', inViewerAgain, (await tabUrl()).slice(0, 60));
  backPage.ws.close();
  await fetch(`http://127.0.0.1:${PORT}/json/close/${backTab.id}`);

  // error path: no key
  await sw.eval(`chrome.storage.local.set({ settings: { provider: 'anthropic', keys: { anthropic: '' }, models: { anthropic: 'claude-opus-5' }, effort: 'medium', bubbleEnabled: true, autoHighlight: false } })`);
  await sleep(300);
  await page.eval(`(() => {
    const range = document.createRange();
    range.selectNodeContents(document.getElementById('p2'));
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    return 'selected';
  })()`);
  await sleep(400);
  await page.eval(`document.getElementById('claude-study-buddy-root').shadowRoot.querySelector('.bubble .primary').click(); 'clicked'`);
  await sleep(1000);
  const errText = await page.eval(`(document.getElementById('claude-study-buddy-root').shadowRoot.querySelector('.error') || {}).textContent || ''`);
  check('missing key surfaces a fixable error', errText.includes('No API key') && errText.includes('Open settings'), JSON.stringify(errText));

  // --- Obsidian librarian: a fake Local REST API plugin on a real port, no CORS headers
  const extId = loaded.id;
  const vaultFiles = new Map([['Biology/Photosynthesis.md', '# Photosynthesis\n']]);
  const vaultCalls = [];
  const vaultServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = decodeURIComponent(url.pathname.replace(/^\/vault\/?/, ''));
      vaultCalls.push(`${req.method} ${decodeURIComponent(url.pathname)}`);
      const send = (status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (url.pathname === '/') return send(200, { status: 'OK', authenticated: req.headers.authorization === 'Bearer obs-key', versions: { obsidian: '1.9.0' } });
      if (req.headers.authorization !== 'Bearer obs-key') return send(401, { message: 'Unauthorized' });
      if (url.pathname.endsWith('/')) {
        const entries = new Set([...vaultFiles.keys()].filter((f) => f.startsWith(path)).map((f) => f.slice(path.length).split('/')[0] + (f.slice(path.length).includes('/') ? '/' : '')));
        return entries.size || !path ? send(200, { files: [...entries] }) : send(404, { message: 'Not found' });
      }
      if (req.method === 'GET') {
        if (!vaultFiles.has(path)) return send(404, { message: 'Not found' });
        res.writeHead(200, { 'content-type': 'text/markdown' });
        return res.end(vaultFiles.get(path));
      }
      if (req.method === 'PUT') vaultFiles.set(path, body);
      if (req.method === 'DELETE') vaultFiles.delete(path);
      res.writeHead(204);
      res.end();
    });
  }).listen(27199);

  await sw.eval(`
    globalThis.__libSeen = [];
    globalThis.__preLibrarian = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      const body = globalThis.__isApiCall(url) ? JSON.parse(opts.body) : null;
      if (!body || !body.tools) return globalThis.__preLibrarian(url, opts);
      globalThis.__libSeen.push(body);
      const script = [
        [['list_folder', { path: 'Study Buddy' }]],
        [['create_note', { path: 'Study Buddy/Biology/Light reactions.md', content: '# Light reactions\\n\\nMake ATP. See [[Photosynthesis]].\\n' }],
         ['append_to_note', { path: 'Biology/Photosynthesis.md', content: 'pwned' }]],
        [['suggest_next', { topics: [{ name: 'Calvin cycle', why: 'where the ATP goes' }] }]]
      ];
      const calls = script[(body.messages.length - 1) / 2] || [];
      const content = calls.length
        ? calls.map((c, i) => ({ type: 'tool_use', id: 'tu_' + body.messages.length + '_' + i, name: c[0], input: c[1] }))
        : [{ type: 'text', text: 'Filed under Study Buddy/Biology/Light reactions.md.' }];
      // Streamed like the real API, with tool arguments split across deltas.
      const events = [{ type: 'message_start', message: { model: body.model, usage: { input_tokens: 300, output_tokens: 0 } } }];
      content.forEach((block, index) => {
        if (block.type === 'text') {
          events.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } });
        } else {
          const json = JSON.stringify(block.input);
          events.push(
            { type: 'content_block_start', index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } },
            { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json.slice(0, 10) } },
            { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json.slice(10) } }
          );
        }
        events.push({ type: 'content_block_stop', index });
      });
      events.push({ type: 'message_delta', delta: { stop_reason: calls.length ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 40 } });
      const enc = new TextEncoder();
      const gap = String.fromCharCode(10, 10);
      const stream = new ReadableStream({ start(c) { for (const e of events) c.enqueue(enc.encode('data: ' + JSON.stringify(e) + gap)); c.close(); } });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    chrome.storage.local.set({ settings: { provider: 'anthropic', keys: { anthropic: 'sk-ant-fake-for-test' }, models: { anthropic: 'claude-opus-5' }, effort: 'medium', bubbleEnabled: true, autoHighlight: false, vaultUrl: 'http://127.0.0.1:27199', vaultKey: 'obs-key', vaultAutoFile: true, vaultModel: 'claude-sonnet-5' } })
      .then(() => chrome.storage.local.set({ notes: [{ id: 'lib1', url: 'http://localhost:8765/', title: 'Photosynthesis', selection: 'light-dependent reactions', question: 'Explain', answer: '**Light** reactions make ATP.', createdAt: Date.now() }] }))
      .then(() => 'filing');
  `);
  let filing = {};
  for (let i = 0; i < 50 && !['filed', 'failed'].includes(filing.status); i++) {
    await sleep(200);
    filing = JSON.parse(await sw.eval(`chrome.storage.local.get('vault').then((s) => JSON.stringify((s.vault || {}).lib1 || {}))`));
  }
  const libReq = JSON.parse(await sw.eval(`JSON.stringify(globalThis.__libSeen.map((b) => ({ model: b.model, effort: b.output_config && b.output_config.effort, thinking: b.thinking || null, stream: Boolean(b.stream), tools: b.tools.length })))`));
  check('a saved answer is filed into the vault', filing.status === 'filed' && vaultFiles.has('Study Buddy/Biology/Light reactions.md'),
    JSON.stringify({ status: filing.status, error: filing.error, files: [...vaultFiles.keys()] }));
  check('the librarian cannot touch notes outside its folder', vaultFiles.get('Biology/Photosynthesis.md') === '# Photosynthesis\n', vaultCalls.filter((c) => !c.startsWith('GET')).join(', '));
  check('the librarian uses its own model, quietly', libReq.length === 4 && libReq.every((r) => r.model === 'claude-sonnet-5' && r.effort === 'low' && !r.thinking && r.stream && r.tools === 7), JSON.stringify(libReq[0]));

  {
    const target = await fetch(`http://127.0.0.1:${PORT}/json/new?chrome-extension://${extId}/notes/notes.html`, { method: 'PUT' }).then((r) => r.json());
    const client = await CDP.connect(target.webSocketDebuggerUrl);
    await client.send('Runtime.enable');
    await sleep(900);
    const shown = await client.eval(`document.querySelector('.vault') ? document.querySelector('.vault').textContent : ''`);
    check('the notes page shows where a note was filed', shown === 'In vault: Study Buddy/Biology/Light reactions.md', JSON.stringify(shown));
    const next = await client.eval(`[...document.querySelectorAll('.next li')].map((li) => li.textContent).join(' | ')`);
    check('the notes page shows what to study next', next === 'Calvin cycle — where the ATP goes', JSON.stringify(next));
    await client.eval(`[...document.querySelectorAll('.card__foot button')].find((b) => b.textContent === 'Undo').click(); 'clicked'`);
    await sleep(900);
    const after = await client.eval(`document.querySelector('.vault') ? document.querySelector('.vault').textContent : ''`);
    const errs = client.consoleErrors();
    check('undo takes the filing back out of the vault', !vaultFiles.has('Study Buddy/Biology/Light reactions.md') && after === 'Taken back out of the vault' && !errs.length,
      JSON.stringify({ after, files: [...vaultFiles.keys()], errs }));
    await fetch(`http://127.0.0.1:${PORT}/json/close/${target.id}`);
  }
  // End to end from a real question: the panel shows the filing under the answer.
  await page.eval(`(() => {
    const range = document.createRange();
    range.selectNodeContents(document.getElementById('p1'));
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    return 'selected';
  })()`);
  await sleep(400);
  await page.eval(`document.getElementById('claude-study-buddy-root').shadowRoot.querySelector('.bubble .primary').click(); 'clicked'`);
  const lastLine = `(() => { const lines = document.getElementById('claude-study-buddy-root').shadowRoot.querySelectorAll('.vault'); return lines.length ? lines[lines.length - 1].textContent : ''; })()`;
  let panelLine = '';
  for (let i = 0; i < 50 && !panelLine.startsWith('Obsidian · filed'); i++) {
    await sleep(200);
    panelLine = await page.eval(lastLine);
  }
  check('the panel shows the librarian filing an answer',
    panelLine.startsWith('Obsidian · filed in Light reactions') && panelLine.includes('Undo') && panelLine.includes('study next: Calvin cycle'), JSON.stringify(panelLine));
  await page.eval(`[...document.getElementById('claude-study-buddy-root').shadowRoot.querySelectorAll('.vault button')].pop().click(); 'undo'`);
  for (let i = 0; i < 25 && !panelLine.startsWith('Obsidian · taken back out'); i++) {
    await sleep(200);
    panelLine = await page.eval(lastLine);
  }
  check('undo from the panel works', panelLine.startsWith('Obsidian · taken back out') && !vaultFiles.has('Study Buddy/Biology/Light reactions.md'), JSON.stringify(panelLine));

  await sw.eval(`globalThis.fetch = globalThis.__preLibrarian; chrome.storage.local.set({ settings: { provider: 'anthropic', keys: { anthropic: '' }, models: { anthropic: 'claude-opus-5' }, effort: 'medium', bubbleEnabled: true, autoHighlight: false } }).then(() => 'reset')`);
  vaultServer.close();

  // --- extension pages
  for (const [name, path, probe, expect] of [
    ['options page', 'options/options.html', `document.getElementById('provider').options.length + ':' + document.getElementById('model').options.length + ':' + document.getElementById('effort').options.length + ':' + /questions per \\$1/.test(document.getElementById('priceHint').textContent)`, '4:3:5:true'],
    ['notes page', 'notes/notes.html', `document.querySelectorAll('.card').length + ':' + (document.querySelector('.answer strong') ? 'md' : 'nomd')`, '1:md'],
    ['popup', 'popup/popup.html', `document.querySelectorAll('button').length > 4 ? 'ok' : 'thin'`, 'ok'],
    ['pinned dark theme', 'notes/notes.html', `document.documentElement.dataset.theme + ':' + getComputedStyle(document.body).backgroundColor`, 'dark:rgb(13, 13, 21)']
  ]) {
    if (name === 'pinned dark theme') await setTheme('dark');
    if (name === 'notes page') {
      await sw.eval(`chrome.storage.local.set({ notes: [{ id: 'n1', url: 'http://localhost:8765/', title: 'Photosynthesis', selection: 'light-dependent reactions', question: 'Explain', answer: '**Light** reactions make ATP.', createdAt: Date.now() }] })`);
    }
    const target = await fetch(`http://127.0.0.1:${PORT}/json/new?chrome-extension://${extId}/${path}`, { method: 'PUT' }).then((r) => r.json());
    const client = await CDP.connect(target.webSocketDebuggerUrl);
    await client.send('Runtime.enable');
    await sleep(900);
    let value = 'threw';
    try { value = String(await client.eval(probe)); } catch (err) { value = 'threw: ' + err.message.slice(0, 80); }
    if (name !== 'pinned dark theme') await shot(client, path.split('/')[0]);
    const errs = client.consoleErrors();
    check(`${name} renders`, value === expect && errs.length === 0, `got ${value}, expected ${expect}${errs.length ? ' | errors: ' + errs.join(' | ').slice(0, 200) : ''}`);
    await fetch(`http://127.0.0.1:${PORT}/json/close/${target.id}`);
  }

  const pageErrors = page.consoleErrors().filter((e) => !/favicon/i.test(e));
  const swErrors = sw.consoleErrors();
  check('no console errors in page', pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300));
  check('no console errors in worker', swErrors.length === 0, swErrors.join(' | ').slice(0, 300));

  console.log('\n' + results.filter((r) => r.pass).length + '/' + results.length + ' checks passed');
  clearInterval(heartbeat);
  chrome.kill();
  site.close();
  await sleep(400);
  try { fs.rmSync(PROFILE, { recursive: true, force: true, maxRetries: 3 }); } catch { /* profile cleanup is best-effort */ }
  process.exit(results.every((r) => r.pass) ? 0 : 1);
})().catch((err) => { console.error('HARNESS ERROR', err); process.exit(2); });
