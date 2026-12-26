// Opt-in cross-repository integration. The local service and browser workers are
// real. The planner, capability author and reviewer are local scripts.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const backend = resolve(process.env.WEBGPT_BACKEND_DIR || join(import.meta.dirname, '../../webgpt-backend'));
const require = createRequire(join(backend, 'package.json'));
const { startService } = require('./server.js');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

// Keep real report data out of the checkout. The optional fixture is an
// existing UTF-8 export. A scripted planner writes it in an isolated profile.
const fixture = process.env.WEBGPT_TEST_DOWNLOAD_FILE;
const reportName = fixture ? basename(fixture) : 'sample report.xml';
const report = fixture ? await readFile(fixture) : Buffer.from('<report>résumé &amp; ' + 'x'.repeat(68000) + '</report>');
assert.ok(report.equals(Buffer.from(report.toString('utf8'))), 'Expected a UTF-8 report');

const feedback = 'Make the decision name the object being saved.';
const evidence = 'Save draft is the button label.';
const draftTool = {
  action: 'start', kind: 'tool', name: 'save_draft', description: 'Save a draft after checking its title',
  goal: 'Teach a title change that pauses before saving.', evidence: 'Draft title field, Save draft button and result text.',
  effect: 'write', pathPrefix: '/draft',
  inputSchema: { type: 'object', properties: { title: { type: 'string', maxLength: 80 } }, required: ['title'], additionalProperties: false },
  outputSchema: { type: 'object', properties: { saved: { type: 'boolean' } }, required: ['saved'], additionalProperties: false },
  checkpoints: [{ id: 'review', checks: [{ kind: 'value', selector: '#draft', inputPath: 'title' }] }],
  checks: [{ kind: 'text', selector: '#result', inputPath: 'title' }],
};
const skill = {
  action: 'start', kind: 'skill', name: 'manage-drafts', description: 'Review and save draft titles',
  goal: 'Teach the draft review workflow.', evidence: 'Check the title before deciding to save.',
  pathPrefix: '/draft', tools: [{ name: draftTool.name, version: 1 }],
};
const toolSource = `export async function run({page, input}) {
  if (!input.$resume) {
    await page.getByLabel("Draft title").fill(input.title);
    return {checkpoint:{id:"review", prompt:"Save this draft?", choices:["Save", "Cancel"]}};
  }
  if (input.$resume.answer !== "Save") throw new Error("Cancelled before saving.");
  await page.getByRole("button", {name:"Save draft"}).click();
  return {saved:true};
}`;
const skillSource = `---
name: manage-drafts
description: Review and save draft titles
---
Use [save_draft](references/save_draft/v1/manifest.json) with the requested title.
Inspect the title at the checkpoint. Ask before saving and check the saved result.`;

// Separate service homes let both directions publish the same version without
// inheriting a previously approved skill, browser profile or planner session.
for (const clientLabel of ['Claude', 'Codex']) await scenario(clientLabel);

async function scenario(clientLabel) {
  const panelTeaches = clientLabel === 'Codex';
  const pages = {};
  const diagnosticIds = {};
  const root = await mkdtemp(join(tmpdir(), 'webgpt-local-'));
  const extension = join(root, 'extension');
  const home = join(root, 'service');
  const site = createServer((req, res) => {
    const title = new URL(req.url, 'http://localhost').searchParams.get('tab');
    if (!['Alpha', 'Bravo', 'Charlie'].includes(title)) return res.writeHead(404).end();
    res.setHeader('Content-Type', 'text/html');
    res.end(`<title>${title}</title><h1>Fixture ${title}</h1>
      <label>Draft title<input id="draft"></label>
      <button onclick="document.querySelector('#result').textContent = document.querySelector('#draft').value">Save draft</button>
      <p id="result">Unsaved</p>`);
  });
  const client = new Client({name: 'webgpt-extension-test', version: '2.0.0'});
  let service;
  let context;
  let plannerStarts = 0;
  const authored = [];
  const reviewed = [];
  const libraryOptions = {
    run: async ({ manifest, host }) => {
      authored.push(manifest.name);
      if (manifest.kind === 'skill') return host.saveDraft({ source: skillSource });
      const answer = await host.requestInput('What is the exact save button label? See https://example.test/private-diagnostics-path?draft=hidden');
      assert.equal(answer.answer, evidence);
      const revision = await host.saveDraft({ source: toolSource.replace('Save this draft?', 'Continue?') });
      assert.equal(revision.reason, feedback);
      return host.saveDraft({ source: toolSource });
    },
    review: async ({ digest }) => {
      reviewed.push(digest);
      return { allowed: true, reviewId: 'fixture-' + digest };
    },
  };
  const checkpoint = ({ attemptId, checkpointId }) => ({ attemptId, checkpointId });

  // Both planners call the same service tools. The page handle is used solely
  // for independent observations of the CDP actions and never to perform them.
  async function teach(spec, request, page, title) {
    const invoke = async (name, args) => JSON.parse(await request(name, args));
    const mint = args => invoke('mint_capability', args);
    let candidate = await mint(spec);
    if (spec.kind === 'tool') {
      const question = candidate;
      assert.equal(question.status, 'needs_evidence');
      assert.match(await request('browser_snapshot'), /Save draft/);
      const initial = await mint({ action: 'answer', ...checkpoint(question), answer: evidence });
      assert.equal(initial.status, 'verify_candidate');
      candidate = await mint({ action: 'revise', ...checkpoint(initial), feedback });
      assert.equal(candidate.attemptId, question.attemptId);
    }
    assert.equal(candidate.status, 'verify_candidate', JSON.stringify(candidate).slice(0, 600));
    let verified = await invoke('verify_capability', {
      ...checkpoint(candidate), ...(spec.kind === 'tool' && { input: { title } }),
    });
    if (spec.kind === 'tool') {
      assert.equal(verified.status, 'checkpoint', JSON.stringify(verified).slice(0, 600));
      assert.equal(await page.getByLabel('Draft title').inputValue(), title);
      assert.equal(await page.locator('#result').innerText(), 'Unsaved');
      verified = await invoke('resume_site_tool', { continuationId: verified.continuationId, answer: 'Save' });
      assert.equal(await page.locator('#result').innerText(), title);
      assert.deepEqual(verified.verification.steps.map(step => step.changed), [true, true]);
    }
    assert.equal(verified.status, 'candidate_passed');
    assert.equal(verified.verification.digest, candidate.candidate.digest);
    const published = await mint({ action: 'accept', ...checkpoint(verified) });
    assert.equal(published.status, 'accepted');
    assert.equal(published.artifact.digest, candidate.candidate.digest);
    return published;
  }

  async function diagnostics(request, role, teaching) {
    const events = [];
    let beforeSeq;
    for (let i = 0; i < 5; i++) {
      const report = JSON.parse(await request('webgpt_session', { diagnostics: 'mint', beforeSeq }));
      const scope = report.diagnostics;
      assert.equal(scope.runId, report.sessionId);
      assert.equal(scope.scope, 'current session');
      assert.equal(scope.incompleteDiagnostics, false);
      diagnosticIds[role] ??= scope.runId;
      assert.equal(scope.runId, diagnosticIds[role]);
      assert.ok(scope.events.length <= 40 && scope.events.every(e => /^(mint|capability)\./.test(e.type)));
      assert.doesNotMatch(JSON.stringify(scope), /private-diagnostics-path|External example|Panel example|continuationId|ws:\/\//);
      events.unshift(...scope.events);
      if (!scope.earlierEventsOmitted || !scope.events.length) break;
      beforeSeq = scope.events[0].seq;
    }
    if (teaching) {
      const question = events.find(e => e.type === 'mint.evidence_requested');
      assert.equal(question.from, 'pomerado');
      assert.equal(question.to, 'planner');
      assert.match(question.question, /exact save button label/);
      const answer = events.find(e => e.type === 'mint.evidence_answered');
      assert.equal(answer.from, 'planner');
      assert.equal(answer.to, 'pomerado');
      assert.equal(answer.answer, evidence);
      assert.equal(answer.attemptId, question.attemptId);
      assert.equal(events.find(e => e.type === 'mint.revise').feedback, feedback);
      assert.deepEqual(events.filter(e => e.type === 'mint.accepted').map(e => e.name), [draftTool.name, skill.name]);
    } else {
      assert.ok(!events.some(e => e.type.startsWith('mint.')), 'A consumer cannot read another session’s teaching exchange');
      assert.ok(events.some(e => e.type === 'capability.skill_loaded' && e.name === skill.name));
      assert.ok(events.some(e => e.type === 'capability.completed' && e.name === draftTool.name));
    }
  }

  async function publish(request, page, title) {
    const tool = await teach(draftTool, request, page, title);
    const published = await teach(skill, request, page, title);
    assert.deepEqual(published.verification.dependencies, [tool.artifact.digest]);
    assert.notEqual(reviewed[0], tool.artifact.digest);
    assert.deepEqual(reviewed.slice(1), [tool.artifact.digest, published.artifact.digest]);
    await diagnostics(request, panelTeaches ? 'internal' : 'external', true);
  }

  async function reuse(request, title, decide) {
    const invoke = async (name, args) => JSON.parse(await request(name, args));
    const { capabilities } = await invoke('search_capabilities', { kind: 'skill' });
    const match = capabilities.find(item => item.name === skill.name);
    assert.ok(match, 'The other planner should discover the new publication');
    const loaded = await invoke('load_skill', { name: match.name, version: match.version });
    assert.equal(loaded.skill, skillSource);
    const [{ name, version }] = loaded.tools;
    assert.deepEqual({ name, version }, skill.tools[0]);
    const pause = await invoke('run_site_tool', { name, version, input: { title } });
    assert.equal(pause.status, 'checkpoint');
    assert.ok((await request('browser_snapshot')).includes(title));
    const saved = await invoke('resume_site_tool', {
      continuationId: pause.continuationId, answer: await decide(pause),
    });
    assert.equal(saved.status, 'completed');
    assert.equal(saved.verification.digest, loaded.manifest.tools[0].digest);
    assert.deepEqual(saved.verification.steps.map(step => step.changed), [true, true]);
    await diagnostics(request, panelTeaches ? 'external' : 'internal', false);
  }

  async function launch({ handleTool, requestUserInput }) {
    plannerStarts++;
    return {
      async turn({ text, signal }) {
        const request = async (name, args = {}) => {
          const reply = await handleTool(name, args, { signal });
          assert.equal(reply.success, true, JSON.stringify(reply).slice(0, 500));
          return reply.contentItems.map(item => item.text).join('\n');
        };
        assert.match(await request('browser_snapshot'), /Fixture Bravo/);
        if (text === 'Export the report') {
          await request('browser_evaluate', {
            function: '() => ' + JSON.stringify(report.toString('utf8')), format: 'string', filename: reportName,
          });
          return 'Saved [the report](./' + reportName + ')';
        }
        if (text === 'Teach the draft skill') {
          await publish(request, pages.Bravo, 'Panel example');
          return 'Published the draft skill from Bravo';
        }
        if (text === 'Use the published draft skill') {
          await reuse(request, 'Panel example', async pause => {
            const decision = await requestUserInput({
              questions: [{id: pause.id, question: pause.prompt, options: pause.choices.map(label => ({ label }))}], signal,
            });
            return decision.answers[pause.id].answers[0];
          });
          return 'Draft saved in Bravo';
        }
        if (text === 'Pause') {
          await requestUserInput({ questions: [{id: 'q', question: 'Stop this turn?'}], signal });
          throw new Error('Expected Stop to cancel the question');
        }
        const answer = await requestUserInput({ questions: [{id: 'q', question: 'Use this tab?'}], signal });
        return 'Read Bravo. Answer was ' + answer.answers.q.answers[0];
      },
      async close() {},
    };
  }

  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content.map(item => item.text).join('\n');
    assert.ok(!result.isError, name + ' failed. ' + content.slice(0, 500));
    return content;
  }
  async function until(check, description) {
    for (let n = 0; n < 120; n++) {
      const result = await check();
      if (result) return result;
      await sleep(100);
    }
    throw new Error('Timed out waiting for ' + description);
  }
  async function approve(name, exclude) {
    const picker = await until(() => context.pages().find(page => page.url().endsWith('/connect.html')), 'tab picker');
    await picker.getByRole('checkbox', { name }).waitFor();
    if (exclude) assert.equal(await picker.getByRole('checkbox', { name: exclude }).count(), 0);
    for (const box of await picker.getByRole('checkbox').all()) await box.uncheck();
    await picker.getByRole('checkbox', { name }).check();
    await picker.getByRole('button', { name: 'Share tabs' }).click();
    await until(() => picker.isClosed(), 'picker close');
  }

  async function runIds(panel, connected) {
    // Stub only the test page's clipboard so the real OS clipboard stays untouched.
    await panel.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async text => { window.copiedId = text; } },
    }));
    await panel.getByRole('button', { name: 'Sessions (2)' }).click();
    async function copy(clientName) {
      const id = await panel.getByLabel('Run ID for ' + clientName, { exact: true }).innerText();
      assert.match(id, /^[0-9a-f-]{36}$/);
      await panel.getByRole('button', { name: 'Copy run ID for ' + clientName }).click();
      assert.equal(await panel.evaluate(() => window.copiedId), id);
      return id;
    }
    const external = await copy(clientLabel);
    const internal = await copy('WebGPT');
    assert.equal(external, JSON.parse(connected).sessionId);
    assert.notEqual(external, internal);
    await panel.keyboard.press('Escape');
    await panel.getByRole('dialog').waitFor({ state: 'hidden' });
    return { external, internal };
  }

  async function verifyRun(runId, planner, otherId) {
    const path = join(home, 'runs', runId);
    const log = await readFile(join(path, 'events.jsonl'), 'utf8');
    const timeline = (await readFile(join(path, 'timeline.md'), 'utf8')).replaceAll('\\_', '_');
    const events = log.trim().split('\n').map(line => JSON.parse(line));
    const external = planner === 'external';
    const client = external ? clientLabel : 'WebGPT';
    const teaching = external !== panelTeaches;
    assert.ok(timeline.includes(runId));
    assert.ok(!timeline.includes(otherId) && !log.includes(otherId));
    assert.doesNotMatch(log + timeline, /private-diagnostics-path|External example|Panel example|\?tab=|ws:\/\/|Fixture (Alpha|Bravo|Charlie)/);
    for (const [index, event] of events.entries()) {
      assert.equal(event.seq, index + 1);
      assert.ok(Number.isFinite(Date.parse(event.time)));
      assert.equal(event.runId, runId);
      assert.equal(event.client, client);
      assert.equal(event.host, 'chrome');
      assert.equal(event.planner, planner);
    }
    function seen(type, name) {
      const event = events.find(row => row.type === type && (!name || row.name === name));
      assert.ok(event, planner + ' missing ' + type + ' ' + (name ?? ''));
      assert.ok(timeline.includes(type), 'Missing timeline event ' + type);
      if (name) assert.ok(timeline.includes(name), 'Missing timeline tool ' + name);
      return event;
    }
    const tools = ['browser_snapshot', 'resume_site_tool',
      ...(external ? ['browser_tabs', 'browser_js'] : []),
      ...(teaching ? ['mint_capability', 'verify_capability'] : ['search_capabilities', 'load_skill', 'run_site_tool']),
    ];
    for (const name of tools) {
      const started = seen('tool.started', name);
      assert.ok(started.callId);
      assert.equal(seen('tool.completed', name).callId, started.callId);
    }
    for (const name of ['picker_opened', 'picker_approved', 'group_created', 'tab_attached'])
      seen('extension.' + name);
    if (external) {
      assert.equal(seen('extension.tab_added').tabCount, 2);
      assert.equal(seen('extension.tab_removed').tabCount, 1);
      seen('extension.tab_detached');
    } else {
      seen('extension.stop');
      seen('extension.disconnect');
    }
    if (teaching) {
      assert.ok(!events.some(row => row.type === 'tool.started' && row.name === 'mint_capability'
        && ['status', 'wait'].includes(row.action)), 'Short teaching calls should return their next decision directly');
      seen('mint.evidence_requested');
      assert.equal(seen('mint.evidence_answered').answer, evidence);
      const revision = seen('mint.revise', draftTool.name);
      assert.equal(revision.feedback, feedback);
      assert.ok(timeline.includes(feedback));
      const exchange = await readFile(join(path, 'mint', revision.attemptId, 'conversation.jsonl'), 'utf8');
      assert.ok(exchange.includes(feedback) && exchange.includes(evidence));
      for (const { name } of [draftTool, skill]) {
        const accepted = seen('mint.accepted', name);
        const document = 'mint/' + accepted.attemptId + '/conversation.md';
        assert.ok(timeline.includes(document));
        const conversation = await readFile(join(path, document), 'utf8');
        assert.match(conversation, /mint.accepted/);
        assert.ok(conversation.includes(name));
        assert.doesNotMatch(conversation, /private-diagnostics-path|External example|Panel example/);
        if (name === draftTool.name) {
          assert.ok(conversation.includes(evidence) && conversation.includes(feedback));
          const actor = external ? clientLabel : 'Codex';
          assert.ok(conversation.includes(actor + ' → Pomerado') && conversation.includes('Pomerado → ' + actor));
        }
      }
      assert.ok(!events.some(row => row.type === 'capability.skill_loaded'));
    } else {
      seen('capability.skill_loaded', skill.name);
      seen('capability.checkpoint', draftTool.name);
      seen('capability.resumed', draftTool.name);
      assert.ok(!events.some(row => row.type.startsWith('mint.')));
    }
    seen('run.finished');
  }

  async function exportSyntheticRuns(destination, ids, secrets) {
    // Never copy the service home or its credential files, even in a test.
    const files = [];
    for (const id of Object.values(ids)) {
      const run = join(home, 'runs', id);
      for (const entry of await readdir(run, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile() || !/\.(jsonl?|md)$/.test(entry.name)) continue;
        const path = join(entry.parentPath, entry.name);
        const data = await readFile(path, 'utf8');
        assert.ok(!secrets.some(secret => data.includes(secret)), 'Refusing to export an unredacted credential');
        assert.doesNotMatch(data, /private-diagnostics-path|External example|Panel example|\?tab=|ws:\/\/|Fixture (Alpha|Bravo|Charlie)/);
        files.push({ file: join(destination, 'runs', id, path.slice(run.length + 1)), data });
      }
    }
    if (!panelTeaches) await mkdir(destination, { mode: 0o700 });
    for (const { file, data } of files) {
      await mkdir(dirname(file), { mode: 0o700, recursive: true });
      await writeFile(file, data, { flag: 'wx', mode: 0o600 });
    }
    console.log('Exported synthetic runs for ' + clientLabel, ids);
  }

  try {
    service = await startService({ home, port: 0, launch, libraryOptions, cdpURL: undefined, grants: new Set() });
    site.listen(0, '127.0.0.1');
    await once(site, 'listening');
    const http = 'http://127.0.0.1:' + site.address().port;
    await cp(process.env.WEBGPT_TEST_EXTENSION_DIR || join(import.meta.dirname, '../apps/extension-host/dist-extension'), extension, { recursive: true });
    await writeFile(join(extension, 'slot.js'), `export const SLOT = "dev"; export const PORT = ${service.port}; export const WS_ORIGIN = "ws://127.0.0.1:" + PORT;\n`);
    context = await chromium.launchPersistentContext(join(root, 'profile'), {
      channel: 'chromium', headless: true, executablePath: process.env.WEBGPT_TEST_CHROMIUM_EXECUTABLE,
      args: ['--disable-background-networking', '--disable-extensions-except=' + extension, '--load-extension=' + extension],
    });
    context.setDefaultTimeout(15000);
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    const panel = await context.newPage();
    await panel.goto(worker.url().replace('/background.js', '/sidepanel.html'));
    const pairingCode = (await readFile(join(home, 'pairing-code'), 'utf8')).trim();
    await panel.getByLabel('Pairing code').fill(pairingCode);
    await panel.getByRole('button', { name: 'Pair profile' }).click();
    await panel.getByLabel('Message Codex').waitFor();
    for (const title of ['Alpha', 'Bravo', 'Charlie']) {
      pages[title] = await context.newPage();
      await pages[title].goto(http + '/draft?tab=' + title);
    }

    const transport = new StdioClientTransport({
      command: process.execPath, args: [join(backend, 'bin/webgpt.mjs')],
      env: { WEBGPT_HOME: home, WEBGPT_PORT: String(service.port), WEBGPT_CLIENT: clientLabel },
    });
    await client.connect(transport);
    assert.ok((await client.listTools()).tools.some(tool => tool.name === 'browser_snapshot'));
    const [connected] = await Promise.all([call('webgpt_connect', { host: 'chrome' }), approve('Alpha')]);
    assert.match(connected, /connected/);
    assert.match(await call('browser_snapshot'), /Fixture Alpha/);
    assert.doesNotMatch(await call('browser_tabs', { action: 'list' }), /Bravo|Charlie/);
    assert.match(await call('browser_js', { code: 'console.log(await page.title())', description: 'Read the approved tab title' }), /Alpha/);
    assert.equal(plannerStarts, 0);
    const charlie = await worker.evaluate(async () => {
      const tabs = await chrome.tabs.query({});
      const id = tabs.find(tab => tab.title === 'Charlie').id;
      const groupId = tabs.find(tab => tab.title === 'Alpha').groupId;
      await chrome.tabs.group({ tabIds: [id], groupId });
      return id;
    });
    await until(async () => (await call('browser_tabs', { action: 'list' })).includes('Charlie'), 'drag into group');
    await worker.evaluate(id => chrome.tabs.ungroup(id), charlie);
    await until(() => worker.evaluate(async id => {
      return !(await chrome.action.getBadgeText({ tabId: id }));
    }, charlie), 'released debugger');
    await until(async () => !(await call('browser_tabs', { action: 'list' })).includes('Charlie'), 'drag out of group');
    console.log('Real stdio MCP → service → Chrome browser tools and drag-in/out passed');

    const chat = async text => {
      await panel.getByLabel('Message Codex').fill(text);
      await panel.getByRole('button', { name: 'Send' }).click();
    };
    await chat('Pause');
    await approve('Bravo', 'Alpha');
    await panel.getByText('Stop this turn?').waitFor();
    await panel.getByRole('button', { name: 'Stop' }).click();
    await panel.getByText('Stopped.', { exact: false }).waitFor();
    await chat('Read this tab');
    await panel.getByLabel('Answer Codex').fill('Yes');
    await panel.getByRole('button', { name: 'Send' }).click();
    await panel.getByText('Read Bravo. Answer was Yes').waitFor();
    await chat('Export the report');
    await panel.getByText('Saved the report', { exact: true }).waitFor();
    const [download] = await Promise.all([
      panel.waitForEvent('download'),
      panel.getByRole('button', { name: 'Download ' + reportName, exact: true }).click(),
    ]);
    assert.equal(download.suggestedFilename(), reportName);
    const copy = await readFile(await download.path());
    assert.ok(copy.equals(report), 'Download must exactly match the input bytes');
    console.log('Verified panel download', copy.length, 'bytes, SHA-256', createHash('sha256').update(copy).digest('hex'));
    assert.equal(plannerStarts, 1);
    if (panelTeaches) {
      await chat('Teach the draft skill');
      await panel.getByText('Published the draft skill from Bravo').waitFor();
      assert.equal(await pages.Alpha.getByLabel('Draft title').inputValue(), '');
      await reuse(call, 'External example', async pause => {
        assert.equal(pause.prompt, 'Save this draft?');
        assert.ok(pause.choices.includes('Save'));
        assert.equal(await pages.Alpha.getByLabel('Draft title').inputValue(), 'External example');
        assert.equal(await pages.Alpha.locator('#result').innerText(), 'Unsaved');
        return 'Save';
      });
    } else {
      await publish(call, pages.Alpha, 'External example');
      assert.equal(await pages.Bravo.getByLabel('Draft title').inputValue(), '');
      await chat('Use the published draft skill');
      await panel.getByText('Save this draft? (Save, Cancel)').waitFor();
      assert.equal(await pages.Bravo.getByLabel('Draft title').inputValue(), 'Panel example');
      assert.equal(await pages.Bravo.locator('#result').innerText(), 'Unsaved');
      await panel.getByLabel('Answer Codex').fill('Save');
      await panel.getByRole('button', { name: 'Send' }).click();
      await panel.getByText('Draft saved in Bravo').waitFor();
    }
    assert.equal(await pages.Bravo.locator('#result').innerText(), 'Panel example');
    assert.equal(await pages.Alpha.locator('#result').innerText(), 'External example');
    assert.equal(await pages.Charlie.getByLabel('Draft title').inputValue(), '');
    assert.equal(await pages.Charlie.locator('#result').innerText(), 'Unsaved');
    assert.equal(plannerStarts, 1);
    assert.deepEqual(authored, [draftTool.name, skill.name]);
    assert.equal(reviewed.length, 3);
    console.log((panelTeaches ? 'Panel teaching → Codex MCP reuse' : 'Claude MCP teaching → panel reuse') +
      ', real checkpoint, isolated effects and owner-scoped mint diagnostics passed');
    assert.match(await call('browser_snapshot'), /Fixture Alpha/);
    assert.doesNotMatch(await call('browser_tabs', { action: 'list' }), /Bravo|Charlie/);
    const ids = await runIds(panel, connected);
    assert.deepEqual(ids, diagnosticIds);
    await call('webgpt_disconnect');
    await panel.getByRole('button', { name: 'Sessions (1)' }).click();
    await panel.getByRole('button', { name: 'Disconnect' }).click();
    await panel.getByRole('button', { name: 'Sessions (0)' }).waitFor();
    assert.equal(context.pages().filter(page => page.url().startsWith(http)).length, 3);
    console.log('Real service, scripted internal planner, isolation, question, Stop, resume and disconnect passed');
    await verifyRun(ids.external, 'external', ids.internal);
    await verifyRun(ids.internal, 'internal', ids.external);
    console.log('Run ID copy, separate event logs, timelines and draft feedback exchange passed');
    if (process.env.WEBGPT_TEST_RUNS_DIR) {
      const { token, profile } = await worker.evaluate(() => chrome.storage.local.get(['token', 'profile']));
      const serviceToken = (await readFile(join(home, 'token'), 'utf8')).trim();
      await exportSyntheticRuns(process.env.WEBGPT_TEST_RUNS_DIR, ids, [pairingCode, token, profile, serviceToken]);
    }
  } catch (error) {
    if (context) {
      for (const page of context.pages().filter(page => page.url().startsWith('chrome-extension:')))
        console.error(page.url(), (await page.locator('body').innerText({timeout: 1000}).catch(() => '')).slice(0, 500));
    }
    throw error;
  } finally {
    await client.close().catch(() => {});
    await context?.close();
    await service?.close();
    site.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
