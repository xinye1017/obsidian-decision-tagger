import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

const built = await build({ stdin: { contents: `export * from './src/modelClient'; export * from './src/keyPool'; export * from './src/keyProbe'; export * from './src/frontmatter'; export * from './src/tags'; export * from './src/batchTagModal'; export * from './src/tagIndex'; export * from './src/i18n'; export * from './src/batchEngine'; export {default as PluginClass} from './src/main';`, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', external: ['obsidian'], write: false });
const element = () => ({ text: '', setText(value) { this.text = value; }, empty() {}, title: '', disabled: false, addClass() {}, removeClass() {}, toggleClass() {}, removeAttribute() {} });
function load(request = async () => ({ status: 200, json: {} }), timers = {}) {
 const module = { exports: {} };
 const notices = [];
 const obsidian = { requestUrl: request, Modal: class { constructor(app) { this.app = app; } }, Plugin: class {}, PluginSettingTab: class {}, Notice: class { constructor(message) { notices.push(message); } }, TFile: class {}, TFolder: class {}, getAllTags: cache => cache.tags || [] };
 const win = { setTimeout, clearTimeout, setInterval, clearInterval, requestAnimationFrame: (fn) => setTimeout(fn, 0), ...timers };
 win.window = win;
 vm.runInNewContext(built.outputFiles[0].text, { window: win, module, exports: module.exports, require: () => obsidian, URL, AbortController, setTimeout, clearTimeout, setInterval, clearInterval, console, ...timers });
 module.exports.notices = notices;
 return module.exports;
}
/** The bundle runs in its own vm realm, so compare plain copies. */
const plain = value => JSON.parse(JSON.stringify(value));
const tag = (name = 'AI') => ({ name, enabled: true, instructions: 'Classify', matchCriteria: 'AI research', otherCriteria: 'Other topics' });
const decision = (overrides = {}) => ({ tagName: 'AI', isMatch: true, probability: .9, reason: 'Relevant', ...overrides });
const answer = (overrides = {}) => ({ answers: { q_AI: { type: 'choice', choice: 'match', confidence: .9, probabilities: { match: .9, other: .1 }, ...overrides } } });
const profile = { id: 'local', name: 'Local', endpoint: 'http://localhost:1234', model: 'test-model' };
/** A client bound to `keys`, which is where credentials live now. */
const client = (api, source = profile, keys = ['test-key']) => new api.ModelClient(source, keys instanceof api.KeyPool ? keys : new api.KeyPool(keys));

test('legacy credentials and endpoint migrate without replacing custom profiles', () => {
 const api = load();
 const migrated = api.migrateModels({ apiKey: 'test-key', endpoint: 'https://example.test/custom' });
 assert.deepEqual([...migrated.apiKeys.typesafe], ['test-key']); assert.equal(migrated.models[0].endpoint, 'https://example.test/custom');
 const pooled = api.migrateModels({ apiKeys: { openrouter: ['a', 'b', 'a'] }, provider: 'openrouter' });
 assert.deepEqual([...pooled.apiKeys.openrouter], ['a', 'b']);
 const custom = api.migrateModels({ models: [{ ...profile, protocol: 'openai' }], activeModelId: 'missing' });
 assert.equal(custom.activeModelId, 'local'); assert.notEqual(custom.models[0], profile);
 assert.deepEqual(Object.keys(custom.models[0]).sort(), ['endpoint', 'id', 'model', 'name']);
 assert.deepEqual([...api.migrateModels({ models: [{ id: 'openrouter', apiKey: 'legacy-or' }], activeModelId: 'openrouter' }).apiKeys.openrouter], ['legacy-or']);
});
test('base URLs resolve to the decisions endpoint while full decision endpoints are kept', () => {
 const { resolveEndpoint, validateProfile } = load();
 assert.equal(resolveEndpoint(profile), 'http://localhost:1234/api/alpha/decisions');
 assert.equal(resolveEndpoint({ ...profile, endpoint: 'http://localhost:1234/' }), 'http://localhost:1234/api/alpha/decisions');
 assert.equal(resolveEndpoint({ ...profile, endpoint: 'https://openrouter.ai/api' }), 'https://openrouter.ai/api/alpha/decisions');
 assert.equal(resolveEndpoint({ ...profile, endpoint: 'https://openrouter.ai/api/v1' }), 'https://openrouter.ai/api/v1/alpha/decisions');
 assert.equal(resolveEndpoint({ ...profile, endpoint: 'https://api.typesafe.ai/v1/systemone' }), 'https://api.typesafe.ai/v1/systemone');
 assert.equal(resolveEndpoint({ ...profile, endpoint: 'https://example.test/api/alpha/decisions/?version=1' }), 'https://example.test/api/alpha/decisions?version=1');
 assert.throws(() => validateProfile({ ...profile, endpoint: 'ftp://example.test' }), e => e.code === 'config');
 assert.throws(() => validateProfile({ ...profile, endpoint: 'https://user:pass@example.test/v1' }), e => e.code === 'config');
});
test('choice answers map to match probabilities and respect both match flag and threshold', () => {
 const api = load();
 const result = api.parseResults(answer(), [tag()])[0];
 assert.equal(result.probability, .9); assert.equal(result.isMatch, true); assert.equal(result.description, 'AI research');
 assert.equal(api.isEligible(result, .7), true);
 const negative = api.parseResults({ answers: { q_AI: { choice: 'other', confidence: .9 } } }, [tag()])[0];
 assert.ok(negative.probability < .11); assert.equal(negative.isMatch, false); assert.equal(api.isEligible(negative, .1), false);
 assert.equal(api.parseResults({ answers: { q_AI: { choice: 'match', confidence: .7 } } }, [tag()])[0].probability, .7);
});
test('malformed, incomplete and out-of-range decision answers fail closed', () => {
 const { parseResults } = load();
 for (const data of [{}, { answers: {} }, answer({ choice: 'maybe' }), answer({ probabilities: { match: 90 } }), answer({ choice: 'other', confidence: '0.9' }), answer({ choice: 'match', confidence: 2 })]) {
  assert.throws(() => parseResults(data, [tag()]), e => e.code === 'response');
 }
 assert.equal(parseResults(answer(), [tag()]).length, 1);
});
test('detection reports the served decision model and omits an unset model ID', async () => {
 let request;
 const api = load(async value => { request = value; return { status: 200, json: { model: 'span-01-lite', answers: { q_detect: { type: 'choice', choice: 'other', confidence: .8 } }, usage: { input_tokens: 42 } } }; });
 const detected = await client(api, { ...profile, model: '' }).detect();
 assert.equal(detected.model, 'span-01-lite'); assert.equal(detected.inputTokens, 42); assert.ok(detected.probability < .21);
 const payload = JSON.parse(request.body);
 assert.equal('model' in payload, false);
 assert.equal(payload.questions.q_detect.type, 'choice'); assert.equal(payload.questions.q_detect.criteria.match, 'Software testing');
 assert.equal(request.url, 'http://localhost:1234/api/alpha/decisions');
 assert.equal(request.headers.Authorization, 'Bearer test-key');
 assert.equal(api.servedModel({ model: '' }, 'fallback'), 'fallback');
 const failing = load(async () => ({ status: 200, json: { answers: {} } }));
 await assert.rejects(client(failing, { ...profile, model: '' }).detect(), e => e.code === 'response');
});
test('decision requests use the snapshot model and optional authentication', async () => {
 let request;
 const api = load(async value => { request = value; return { status: 200, json: answer() }; });
 const source = { ...profile }; const bound = client(api, source); source.model = 'changed';
 await bound.evaluateNote({ title: 'Synthetic' }, [tag()]);
 const payload = JSON.parse(request.body);
 assert.equal(payload.model, 'test-model'); assert.equal(payload.state.title, 'Synthetic');
 assert.equal(payload.questions.q_AI.type, 'choice'); assert.equal(payload.questions.q_AI.instructions, 'Classify');
 assert.deepEqual(payload.questions.q_AI.criteria, { match: 'AI research', other: 'Other topics' });
 assert.equal(request.url, 'http://localhost:1234/api/alpha/decisions');
 await client(api, profile, []).evaluateNote({}, [tag()]);
 assert.equal(request.headers.Authorization, undefined);
});
test('a custom decision model ID and full endpoint are sent unchanged', async () => {
 let request;
 const api = load(async value => { request = value; return { status: 200, json: { answers: { q_AI: { choice: 'match', confidence: .9 } } } }; });
 await client(api, { ...api.defaultProfile(), model: 'jev-custom' }, ['test']).evaluateNote({ title: 'Test' }, [tag()]);
 const payload = JSON.parse(request.body); assert.equal(payload.model, 'jev-custom'); assert.equal(payload.questions.q_AI.criteria.match, 'AI research');
 assert.equal(request.headers.Authorization, 'Bearer test'); assert.equal(request.url, 'https://api.typesafe.ai/v1/systemone');
});
test('HTTP errors never expose response content or credentials', async () => {
 const api = load(async () => ({ status: 401, text: 'SENSITIVE BODY', json: { error: 'SECRET' } }));
 await assert.rejects(client(api).evaluateNote({}, [tag()]), e => e.code === 'http' && e.status === 401 && !e.message.includes('SECRET'));
});
test('network failures, synchronous transport errors and timeouts settle safely', async () => {
 const api = load(() => { throw new Error('SENSITIVE URL'); });
 await assert.rejects(client(api).evaluateNote({}, [tag()]), e => e.code === 'network');
 const timed = load(() => new Promise(() => {}), { setTimeout: callback => setTimeout(callback, 5) });
 await assert.rejects(client(timed).evaluateNote({}, [tag()]), e => e.code === 'timeout');
});
test('cancel discards a late API response', async () => {
 let finish; const api = load(() => new Promise(resolve => { finish = resolve; }));
 const controller = new AbortController(); const pending = client(api).evaluateNote({}, [tag()], controller.signal);
 await Promise.resolve(); controller.abort();
 await assert.rejects(pending, e => e.code === 'cancelled');
 finish({ status: 200, json: answer() });
});
test('batch scope includes descendants, excludes sibling prefixes and templates', () => {
 const { inBatchScope, countNotesByFolder, isScannablePath } = load();
 assert.equal(inBatchScope('work/sub/note.md', 'work'), true);
 assert.equal(inBatchScope('work-other/note.md', 'work'), false);
 for (const path of ['.hidden/note.md', 'work/.hidden/n.md', 'work/templates/n.md', '模板/a.md']) assert.equal(inBatchScope(path, ''), false);
 assert.equal(isScannablePath('work/note.md'), true);
});
test('note counts per folder let the scope picker price every level', () => {
 const { countNotesByFolder } = load();
 const counts = countNotesByFolder(['a/one.md', 'a/b/two.md', 'a/b/three.md', 'other/four.md', 'a/templates/skip.md', 'a/b/模板/skip.md']);
 assert.equal(counts.get('a'), 3, 'subfolder notes roll up into their parent');
 assert.equal(counts.get('a/b'), 2);
 assert.equal(counts.get('other'), 1);
 assert.equal(counts.has('a/b/three.md'), false, 'files are not folders');
 assert.equal(counts.get('a/templates'), undefined, 'template notes are never counted');
});
function batch(api, overrides = {}, paths = ['one.md', 'two.md']) {
 const files = paths.map(path => ({ path, basename: path }));
 const session = { client: { profile }, tags: [tag()], threshold: .7 };
 const plugin = { activeModel: profile, settings: { language: 'en', confidenceThreshold: .7, tags: [tag()] }, batchRunning: false,
  createEvaluationSession: () => session, createController: () => new AbortController(), releaseController() {},
  buildNoteState: async file => ({ title: file.basename }),
  evaluateFile: async () => [decision()], readFileTags: async () => [],
  /** What a batch round now writes: one plan per note, one result back. */
  applyTagPlan: async (_file, plan) => ({ added: [...plan.add], removed: [...plan.remove], modified: plan.add.length + plan.remove.length > 0 }),
  errorText: e => e.code || e.message, ...overrides };
 const modal = new api.BatchTagModal({ vault: { getMarkdownFiles: () => files } }, plugin);
 modal.progress = { el: { addClass() {}, removeClass() {} }, status: element(), value: 0, stage() {}, update(n, total) { this.value = total ? Math.floor(n / total * 100) : 0; } };
 modal.metrics = [element(), element(), element()];
 for (const key of ['thresholdLabel', 'currentFile', 'start', 'stop', 'applyBtn', 'backgroundBtn']) modal[key] = element();
 modal.resultsSection = element();
 modal.picker = { setDisabled() {} };
 return { modal, plugin };
}
test('batch progress advances only after completed processing and counts errors honestly', async () => {
 const api = load(); let calls = 0; let current;
 const { modal } = batch(api, { evaluateFile: async () => { assert.equal(current.progress.value, calls * 50); if (++calls === 2) throw new api.ModelError('response'); return [decision()]; } }); current = modal;
 await modal.scan(); assert.equal(modal.processed, 2); assert.equal(modal.modified, 1); assert.equal(modal.failed, 1);
 assert.match(modal.progress.status.text, /1\/2/); assert.equal(modal.failed, 1); assert.equal(modal.progress.value, 100);
});
test('stop during evaluation preserves incomplete progress and never writes returned tags', async () => {
 const api = load(); let finish; let writes = 0;
 const { modal, plugin } = batch(api, { evaluateFile: () => new Promise(resolve => { finish = resolve; }), applyTagPlan: async () => { writes++; return { added: ['AI'], removed: [], modified: true }; } });
 const pending = modal.scan();
 while (!finish) await new Promise(resolve => setTimeout(resolve, 0));
 modal.cancel(); finish([decision()]); await pending;
 assert.equal(writes, 0); assert.equal(modal.processed, 0); assert.equal(modal.progress.value, 0); assert.match(modal.progress.status.text, /stopped/i); assert.equal(plugin.batchRunning, false);
});
test('scanning writes nothing until the user applies the scanned plans', async () => {
 const api = load(); let writes = 0;
 const { modal } = batch(api, { evaluateFile: async () => [decision()], applyTagPlan: async (_file, plan) => { writes++; return { added: [...plan.add], removed: [...plan.remove], modified: true }; } }, ['one.md']);
 await modal.scan();
 assert.equal(writes, 0, 'scanning only proposes changes');
 assert.equal(modal.scanned.length, 1);
 await modal.applyScanned();
 assert.equal(writes, 1);
 assert.equal(modal.added, 1);
});
test('a failed write is reported as a failure and adds nothing', async () => {
 const api = load(); let writes = 0;
 const { modal } = batch(api, { evaluateFile: async () => [decision(), decision({ tagName: 'second' })], applyTagPlan: async () => { writes++; throw new Error('disk'); } }, ['one.md']);
 await modal.scan(); assert.equal(writes, 0);
 await modal.applyScanned(); assert.equal(writes, 1, 'both tags go into one plan'); assert.equal(modal.failed, 1); assert.equal(modal.modified, 0); assert.equal(modal.added, 0);
});
test('authentication failure halts remaining batch; empty scope and concurrent batch do no work', async () => {
 const api = load(); let calls = 0;
 const { modal } = batch(api, { evaluateFile: async () => { calls++; throw new api.ModelError('http', 401); } });
 await modal.scan(); assert.equal(calls, 1); assert.equal(modal.progress.value, 50);
 const empty = batch(api, { evaluateFile: async () => { calls++; return []; } }, []); await empty.modal.scan(); assert.equal(calls, 1);
 const busy = batch(api, { batchRunning: true }); await busy.modal.scan(); assert.match(busy.modal.progress.status.text, /Another batch/);
});
test('a pool that cannot serve any more stops the batch instead of failing note by note', async () => {
 const api = load(); let calls = 0;
 const run = async (error) => { const { modal } = batch(api, { evaluateFile: async () => { calls++; throw error; } }); await modal.scan(); return modal; };
 const exhausted = await run(new api.ModelError('quota'));
 assert.equal(calls, 1); assert.equal(exhausted.progress.value, 50);
 const broke = await run(new api.ModelError('http', 402));
 assert.equal(calls, 2); assert.equal(broke.progress.value, 50);
 const flaky = await run(new api.ModelError('response'));
 assert.equal(calls, 4); assert.equal(flaky.progress.value, 100);
});
test('unchanged notes and rescans reset metrics', async () => {
 const api = load(); const { modal } = batch(api, { readFileTags: async () => ['AI'] }, ['one.md']);
 await modal.scan(); assert.equal(modal.unchanged, 1); assert.equal(modal.modified, 0); await modal.scan(); assert.equal(modal.processed, 1); assert.equal(modal.unchanged, 1);
});
test('multi-key batch runs parallel workers and distributes load across keys', async () => {
 const api = load();
 const pool = new api.KeyPool(['key-1', 'key-2', 'key-3']);
 let maxInFlight = 0;
 const activeTasks = new Set();
 const { modal } = batch(api, {
  createEvaluationSession: () => ({ client: { profile, pool }, tags: [tag()], threshold: .7 }),
  evaluateFile: async (file) => {
   activeTasks.add(file.path);
   if (activeTasks.size > maxInFlight) maxInFlight = activeTasks.size;
   await new Promise(resolve => setTimeout(resolve, 20));
   activeTasks.delete(file.path);
   return [decision()];
  }
 }, ['f1.md', 'f2.md', 'f3.md', 'f4.md', 'f5.md', 'f6.md']);
 await modal.scan();
 assert.equal(modal.processed, 6);
 assert.equal(modal.modified, 6);
 assert.equal(maxInFlight, 3, 'runs 3 workers concurrently with 3 keys');
 assert.equal(modal.thresholdLabel.text, 'Confidence threshold 70%');
 assert.equal(modal.scanned.length, 6);
});
test('batch scan records existing tags, confidence probabilities and approval state', async () => {
 const api = load();
 const { modal } = batch(api, {
  readFileTags: async () => ['Existing'],
  evaluateFile: async () => [decision({ probability: .92 })],
 }, ['one.md']);
 await modal.scan();
 assert.equal(modal.scanned.length, 1);
 assert.deepEqual(plain(modal.scanned[0].existing), ['Existing']);
 assert.deepEqual(plain(modal.scanned[0].plan), { add: ['AI'], remove: [] });
 assert.equal(modal.scanned[0].probabilities.get('ai'), .92);
 assert.equal(modal.scanned[0].approved, true);
 assert.equal(modal.scanned[0].status, 'pending');
 await modal.applyScanned();
 assert.equal(modal.scanned[0].status, 'applied');
 assert.equal(modal.added, 1);
});
test('batch scan hides unchanged notes from the review list', async () => {
 const api = load();
 const { modal } = batch(api, {
  readFileTags: async () => ['Existing'],
  evaluateFile: async () => [decision({ probability: .48, isMatch: false })],
 }, ['one.md']);
 await modal.scan();
 assert.equal(modal.unchanged, 1);
 assert.equal(modal.scanned.length, 0);
 assert.equal(modal.modified, 0);
});
test('key pool balances concurrent in-flight requests across distinct accounts', async () => {
 const api = load();
 const pool = new api.KeyPool(['key-a', 'key-b', 'key-c']);
 const k1 = pool.take();
 const k2 = pool.take();
 const k3 = pool.take();
 assert.deepEqual([k1, k2, k3], ['key-a', 'key-b', 'key-c']);
 assert.equal(pool.activeCount('key-a'), 1);
 assert.equal(pool.activeCount('key-b'), 1);
 assert.equal(pool.activeCount('key-c'), 1);
 pool.release('key-b');
 assert.equal(pool.activeCount('key-b'), 0);
 const next = pool.take();
 assert.equal(next, 'key-b');
 pool.release('key-a');
 pool.release('key-b');
 pool.release('key-c');
});
test('a round appends what it confirmed and never drops anything in append mode', () => {
 const { planTagChanges } = load();
 const managed = new Set(['ai', 'ml']);
 const plan = planTagChanges(['AI', 'ML', 'hand-written'], ['AI', 'CV'], managed, false);
 assert.deepEqual(plain(plan), { add: ['CV'], remove: [] }, 'hand written tags are never candidates for removal');
});
test('overwrite leaves a note carrying exactly the tags this round confirmed', () => {
 const { planTagChanges } = load();
 const managed = new Set(['ai', 'ml', 'cv']);
 const plan = planTagChanges(['AI', 'ML', 'hand-written'], ['AI', 'CV'], managed, true);
 assert.deepEqual(plain(plan), { add: ['CV'], remove: ['ML'] }, 'a managed tag below threshold is dropped, an unowned tag is kept');
 assert.deepEqual(plain(planTagChanges(['AI'], [], managed, true)), { add: [], remove: ['AI'] }, 'nothing confirmed clears every managed tag');
 assert.deepEqual(plain(planTagChanges(['AI'], ['ai'], managed, true)), { add: [], remove: [] }, 'the same tag in a different case is not a change');
});
test('a tag the library never owned is out of reach of both modes', () => {
 const { planTagChanges } = load();
 assert.deepEqual(plain(planTagChanges(['inbox'], ['AI'], new Set(['ai']), true)), { add: ['AI'], remove: [] });
});
test('frontmatter tags are read from every shape Obsidian writes them in', () => {
 const { parseFrontmatterTags, tagList } = load();
 assert.deepEqual(plain(parseFrontmatterTags('---\ntags:\n  - AI\n  - ml\ntitle: Keep\n---\n')), ['AI', 'ml']);
 assert.deepEqual(plain(parseFrontmatterTags('---\ntags: [AI, "#ml"]\n---\n')), ['AI', 'ml'], 'bracketed inline lists');
 assert.deepEqual(plain(parseFrontmatterTags('---\ntags: AI\n---\n')), ['AI'], 'a single string');
 assert.deepEqual(plain(parseFrontmatterTags('---\ntitle: Keep\naliases:\n  - AI\n---\n')), [], 'a list under another key is not a tag');
 assert.deepEqual(plain(parseFrontmatterTags('')), []);
 assert.deepEqual(plain(tagList(['#AI', 'ai', ' ML '])), ['AI', 'ML'], 'normalised and de-duplicated case-insensitively');
});
test('a note is read with its frontmatter tags and its inline tags together', async () => {
 const api = load(); const plugin = new api.PluginClass();
 const files = { 'note.md': '---\ntags:\n  - AI\n---\nBody mentions #CV and #ai again.\n' };
 plugin.app = vaultWith(files).app;
 assert.deepEqual([...await plugin.readFileTags({ path: 'note.md' })], ['AI', 'CV'], 'the period after #CV. is sentence punctuation, not part of the tag');
});
test('overwrite removes the tags a round no longer confirms and keeps the rest', async () => {
 const api = load(); const plugin = new api.PluginClass();
 const files = { 'note.md': '---\ntags:\n  - AI\n  - ML\n  - hand-written\n---\nA note about #CV.\n' };
 plugin.app = vaultWith(files).app;
 const file = { path: 'note.md' };
 const existing = await plugin.readFileTags(file);
 const managed = new Set(['ai', 'ml']);
 const written = await plugin.applyTagPlan(file, api.planTagChanges(existing, ['AI', 'CV'], managed, true));
 assert.deepEqual(plain(written), { added: [], removed: ['ML'], modified: true }, 'the note already carries #CV inline, so only ML is dropped');
 assert.equal(files['note.md'], '---\ntags:\n  - AI\n  - hand-written\n---\nA note about #CV.\n', 'ML is gone, the inline #CV the note already carried is left where it is');
 const again = await plugin.applyTagPlan(file, api.planTagChanges(await plugin.readFileTags(file), ['AI', 'CV'], managed, true));
 assert.deepEqual(plain(again), { added: [], removed: [], modified: false }, 'a second identical round writes nothing');
});
test('batch scanning only proposes additions and never removes existing tags', async () => {
 const api = load();
 const { modal } = batch(api, {
  readFileTags: async () => ['ML', 'hand-written'],
  createEvaluationSession: () => ({ client: { profile }, tags: [tag(), tag('ML')], threshold: .7 }),
  evaluateFile: async () => [decision()],
 }, ['one.md']);
 await modal.scan();
 assert.equal(modal.added, 1);
 assert.equal(modal.removed, 0);
 assert.deepEqual(plain(modal.scanned[0].plan.remove), []);
});
test('frontmatter writes preserve other fields and existing tags, avoid duplicates', async () => {
 const api = load(); const plugin = new api.PluginClass(); const data = { tags: ['old'], title: 'Keep', nested: { key: 1 } };
 plugin.app = { vault: { read: async () => '---\ntitle: Keep\ntags:\n  - old\n---\nbody', modify: async () => {} }, fileManager: { processFrontMatter: async (_file, callback) => callback(data) } };
 assert.equal(await plugin.addTagToFile({}, 'AI'), true); assert.equal(await plugin.addTagToFile({}, 'AI'), false);
 assert.deepEqual(JSON.parse(JSON.stringify(data)), { tags: ['old', 'AI'], title: 'Keep', nested: { key: 1 } });
});
/**
 * Stands in for the Obsidian file APIs, including the documented behaviour that
 * processFrontMatter writes properties as plain body text when the file has no
 * frontmatter block yet. https://forum.obsidian.md/t/77008
 */
function vaultWith(files) {
 const BLOCK = /^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/;
 const parse = (block) => {
  const frontmatter = { tags: (block.match(/^\s+-\s+(.+)$/gm) || []).map(item => item.replace(/^\s*-\s+/, '')) };
  for (const line of block.split(/\r?\n/).slice(1, -1)) {
   const pair = /^([\w-]+):\s*(.+)$/.exec(line);
   if (pair && pair[1] !== 'tags') frontmatter[pair[1]] = pair[2];
  }
  return frontmatter;
 };
 const serialize = (frontmatter, eol) => {
  const lines = Object.keys(frontmatter).filter(key => key !== 'tags').map(key => `${key}: ${frontmatter[key]}`);
  if (frontmatter.tags && frontmatter.tags.length) lines.push('tags:', ...frontmatter.tags.map(tag => `  - ${tag}`));
  return lines.length ? lines.join(eol) + eol : '';
 };
 return {
  files,
  app: {
    vault: { read: async file => files[file.path] ?? '', cachedRead: async file => files[file.path] ?? '', modify: async (file, content) => { files[file.path] = content; } },
   fileManager: {
    async processFrontMatter(file, fn) {
     const content = files[file.path] ?? '';
     const match = BLOCK.exec(content);
     const frontmatter = match ? parse(match[0]) : {};
     fn(frontmatter);
     const eol = content.includes('\r\n') ? '\r\n' : '\n';
     const yaml = serialize(frontmatter, eol);
     // The bug: with no block to update, Obsidian writes the properties as
     // plain text and never adds the --- delimiters, so they end up in the body.
     files[file.path] = match ? content.replace(match[0], yaml ? `---${eol}${yaml}---${eol}` : '') : `${yaml}${content}`;
    },
   },
  },
 };
}
test('a tag added to a note without frontmatter lands in the YAML, not in the body', async () => {
 const api = load(); const plugin = new api.PluginClass();
 const files = { 'plain.md': 'Body only, no properties.\n' };
 plugin.app = vaultWith(files).app;
 assert.equal(await plugin.addTagToFile({ path: 'plain.md' }, 'AI'), true);
 assert.equal(files['plain.md'], '---\ntags:\n  - AI\n---\nBody only, no properties.\n');
 assert.ok(api.hasFrontmatter(files['plain.md']));
});
test('an existing frontmatter block is updated in place and never duplicated', async () => {
 const api = load(); const plugin = new api.PluginClass();
 const files = { 'note.md': '---\ntitle: Keep\ntags:\n  - old\n---\nBody\n' };
 plugin.app = vaultWith(files).app;
 assert.equal(await plugin.addTagToFile({ path: 'note.md' }, 'AI'), true);
 assert.equal(files['note.md'], '---\ntitle: Keep\ntags:\n  - old\n  - AI\n---\nBody\n');
 assert.equal(await plugin.addTagToFile({ path: 'note.md' }, 'AI'), false, 'a tag that is already there is not written again');
 assert.equal(files['note.md'], '---\ntitle: Keep\ntags:\n  - old\n  - AI\n---\nBody\n');
});
test('CRLF notes get a CRLF block so line endings stay consistent', async () => {
 const api = load(); const plugin = new api.PluginClass();
 const files = { 'win.md': 'Body\r\n' };
 plugin.app = vaultWith(files).app;
 await plugin.addTagToFile({ path: 'win.md' }, 'AI');
 assert.equal(files['win.md'], '---\r\ntags:\r\n  - AI\r\n---\r\nBody\r\n', files['win.md']);
 assert.ok(api.hasFrontmatter(files['win.md']));
});
test('removing a tag from a note without frontmatter leaves the file untouched', async () => {
 const api = load(); const plugin = new api.PluginClass();
 const files = { 'plain.md': 'Body with #AI inline.\n' };
 plugin.app = vaultWith(files).app;
 assert.equal(await plugin.removeTagFromFile({ path: 'plain.md' }, 'AI'), true);
 assert.equal(files['plain.md'], 'Body with inline.\n', 'no block is created and no properties leak into the body');
 const clean = { 'clean.md': 'Nothing to remove.\n' };
 plugin.app = vaultWith(clean).app;
 assert.equal(await plugin.removeTagFromFile({ path: 'clean.md' }, 'AI'), false);
 assert.equal(clean['clean.md'], 'Nothing to remove.\n');
});
test('a horizontal rule in the body is not mistaken for frontmatter', async () => {
 const api = load(); const plugin = new api.PluginClass(); const files = { 'rule.md': 'Intro line\n\n---\n\nTail line\n' };
 plugin.app = vaultWith(files).app;
 const state = await plugin.buildNoteState({ basename: 'Note', path: 'rule.md', parent: { path: '.' } });
 assert.ok(state.content_start.includes('Intro line'), 'the body before the rule survives');
 assert.ok(state.content_start.includes('Tail line'), 'the body after the rule is still analysed');
 assert.equal(api.splitFrontmatter('---\ntitle: x\n---\nBody').body, 'Body');
 assert.deepEqual([...api.splitFrontmatter('no block here').frontmatter], []);
 assert.equal(api.withEmptyFrontmatter('---\n---\nBody'), '---\n---\nBody', 'an existing block is left alone');
});
test('note context removes frontmatter and inline tags while preserving headings', async () => {
 const api = load(); const plugin = new api.PluginClass();
 plugin.app = { vault: { read: async () => '---\ntags: [secret]\n---\n# Heading\nContent #oldtag text', cachedRead: async () => '---\ntags: [secret]\n---\n# Heading\nContent #oldtag text' } };
 const state = await plugin.buildNoteState({ basename: 'Note', parent: { path: 'folder' } });
 assert.equal(state.headings[0], 'Heading'); assert.ok(!state.content_start.includes('oldtag')); assert.ok(!state.content_start.includes('secret'));
});
test('account pool rotates round-robin and skips a key that answers with a non-200', async () => {
 const used = [];
 const api = load(async req => { used.push(req.headers.Authorization); return { status: 200, json: answer() }; });
 const pool = new api.KeyPool(['key-a', 'key-b', 'key-c']);
 const bound = client(api, profile, pool);
 for (let round = 0; round < 4; round++) await bound.evaluateNote({}, [tag()]);
 assert.deepEqual(used, ['Bearer key-a', 'Bearer key-b', 'Bearer key-c', 'Bearer key-a']);
 assert.equal(pool.summary().healthy, 3);
});
test('a failing account is recorded and the request continues on the next key', async () => {
 const used = [];
 const codes = { 'Bearer key-a': 429, 'Bearer key-b': 401, 'Bearer key-c': 200 };
 const api = load(async req => { used.push(req.headers.Authorization); return { status: codes[req.headers.Authorization], json: answer() }; });
 const pool = new api.KeyPool(['key-a', 'key-b', 'key-c'], { now: () => 1_000 });
 const bound = client(api, profile, pool);
 const results = await bound.evaluateNote({}, [tag()]);
 assert.equal(results[0].probability, .9);
 assert.deepEqual(used, ['Bearer key-a', 'Bearer key-b', 'Bearer key-c']);
 assert.equal(pool.state('key-a').status, 'limited');
 assert.equal(pool.state('key-b').status, 'invalid');
 assert.equal(pool.state('key-c').status, 'healthy');
 assert.deepEqual([...pool.available()], ['key-c']);
 const summary = pool.summary();
 assert.equal(summary.usable, 1); assert.equal(summary.percent, 1 / 3); assert.equal(summary.limited, 1); assert.equal(summary.dead, 1);
 assert.equal(summary.unchecked, 0);
});
test('rate limited keys return to rotation once the cooldown ends, dead ones never do', async () => {
 const api = load(); let now = 1_000;
 const pool = new api.KeyPool(['limited', 'dead'], { cooldownMs: 500, now: () => now });
 pool.record('limited', 'limited', 0, 429); pool.record('dead', 'banned', 0, 403);
 assert.deepEqual([...pool.available()], []);
 now = 1_600;
 assert.deepEqual([...pool.available()], ['limited']);
 assert.equal(pool.state('dead').status, 'banned');
 pool.record('limited', 'healthy', 812);
 assert.equal(pool.state('limited').latencyMs, 812);
 assert.equal(pool.summary().avgLatencyMs, 812);
});
test('an exhausted pool fails with a quota error instead of sending an unauthenticated request', async () => {
 let calls = 0;
 const api = load(async () => { calls++; return { status: 402, json: {} }; });
 const bound = client(api, profile, ['a', 'b']);
 // Both accounts run dry on the first request, which reports the last status it saw.
 await assert.rejects(bound.evaluateNote({}, [tag()]), e => e.code === 'http' && e.status === 402);
 assert.equal(calls, 2); assert.equal(bound.pool.summary().dead, 2);
 // Nothing is left to send, so the next request never leaves the plugin.
 await assert.rejects(bound.evaluateNote({}, [tag()]), e => e.code === 'quota');
 assert.equal(calls, 2);
});
test('probing records one status per key and returns the model that answered', async () => {
 const codes = { 'Bearer slow': 200, 'Bearer gone': 401 };
 const api = load(async req => ({ status: codes[req.headers.Authorization] ?? 500, json: { model: 'span-01-lite', answers: { q_detect: { type: 'choice', choice: 'other', confidence: .8 } } } }));
 const pool = new api.KeyPool(['slow', 'gone', 'boom']);
 const served = await api.probeKeys(profile, pool);
 assert.equal(served, 'span-01-lite');
 assert.equal(pool.state('slow').status, 'healthy');
 assert.equal(pool.state('gone').status, 'invalid');
 assert.equal(pool.state('boom').status, 'unknown');
 assert.equal(pool.summary().usable, 1);
});
test('TypeSafe and OpenRouter provider definitions and protocols are configured properly', async () => {
 const api = load();
 assert.equal(api.PROVIDERS.typesafe.endpoint, 'https://api.typesafe.ai/v1/systemone');
 assert.equal(api.PROVIDERS.typesafe.model, 'jev-latest');
 assert.equal(api.PROVIDERS.openrouter.endpoint, 'https://openrouter.ai/api/alpha/decisions');
 assert.equal(api.PROVIDERS.openrouter.model, 'respan/span-01-lite:free');

 const orProfile = { id: 'openrouter', name: 'OpenRouter', endpoint: 'https://openrouter.ai/api/alpha/decisions', model: 'respan/span-01-lite:free' };
 assert.equal(api.isNoulProvider(orProfile), true);
 assert.equal(api.isNoulProvider(api.defaultProfile()), false);

 // Test OpenRouter evaluation converts state to string and uses noul questions
 let capturedRequest;
 const orClient = client(load(async (req) => { capturedRequest = req; return { status: 200, json: { model: 'respan/span-01-lite', answers: { q_AI: { type: 'noul', noul: 0.95 } } } }; }), orProfile);
 const evalResult = await orClient.evaluateNote({ title: 'AI Note', headings: ['Intro'], content_start: 'AI content' }, [tag()]);
 assert.equal(evalResult[0].isMatch, true);
 assert.equal(evalResult[0].probability, 0.95);
 assert.equal(evalResult[0].confidence, 0.95);

 const sentBody = JSON.parse(capturedRequest.body);
 assert.equal(typeof sentBody.state, 'string');
 assert.match(sentBody.state, /Title: AI Note/);
 assert.equal(sentBody.questions.q_AI.type, 'noul');
 assert.deepEqual(sentBody.questions.q_AI.criteria, { true: 'AI research', false: 'Other topics' });

 // Test OpenRouter detect
 let detectRequest;
 const detectClient = client(load(async (req) => { detectRequest = req; return { status: 200, json: { model: 'respan/span-01-lite-free', answers: { q_detect: { type: 'noul', noul: 0.92 } } } }; }), orProfile);
 const detectResult = await detectClient.detect();
 assert.equal(detectResult.model, 'respan/span-01-lite-free');
 assert.equal(detectResult.probability, 0.92);
 const sentDetectBody = JSON.parse(detectRequest.body);
 assert.equal(sentDetectBody.questions.q_detect.type, 'noul');
});

test('removeTagFromFile removes tag from frontmatter and note body, preserving other content', async () => {
 const api = load();
 const plugin = new api.PluginClass();

 let fileContent = '---\ntags:\n  - AI\n  - MachineLearning\n---\n# AI Research\nThis is a note about #AI and #DeepLearning.';
 const fm = { tags: ['AI', 'MachineLearning'] };

 plugin.app = {
  fileManager: {
   processFrontMatter: async (_file, cb) => cb(fm),
  },
  vault: {
   read: async () => fileContent,
   modify: async (_file, updated) => { fileContent = updated; },
  },
 };

 const modified = await plugin.removeTagFromFile({}, 'AI');
 assert.equal(modified, true);
 assert.deepEqual(fm.tags, ['MachineLearning']);
 assert.ok(!fileContent.includes('#AI and'));
 assert.ok(fileContent.includes('#DeepLearning'));
 assert.ok(fileContent.includes('# AI Research')); // Heading preserved

 // Calling again should return false since AI tag is already removed
 const modifiedAgain = await plugin.removeTagFromFile({}, 'AI');
 assert.equal(modifiedAgain, false);
});

test('removeTagFromVault removes tag from all affected files and updates settings library', async () => {
 const api = load();
 const plugin = new api.PluginClass();

 const file1 = { path: 'note1.md', basename: 'note1' };
 const file2 = { path: 'note2.md', basename: 'note2' };
 let file1Content = '# Heading\nNote 1 with #AI tag';
 let file2Content = '# Heading\nNote 2 with #Web tag';

 plugin.settings = {
  tags: [
   { name: 'AI', enabled: true },
   { name: 'Web', enabled: true },
  ],
 };
 plugin.saveSettings = async () => {};

 plugin.app = {
  vault: {
   getMarkdownFiles: () => [file1, file2],
   getAbstractFileByPath: path => path === file1.path ? file1 : path === file2.path ? file2 : null,
   read: async (f) => f === file1 ? file1Content : file2Content,
   modify: async (f, updated) => {
    if (f === file1) file1Content = updated;
    else file2Content = updated;
   },
  },
  metadataCache: {
   getFileCache: (f) => ({ tags: f === file1 ? ['#AI'] : ['#Web'] }),
  },
  fileManager: {
   processFrontMatter: async () => {},
  },
 };

 const res = await plugin.removeTagFromVault('AI');
 assert.equal(res.affectedNotes, 1);
 assert.equal(res.totalNotes, 2);
 assert.ok(!file1Content.includes('#AI'));
 assert.ok(file2Content.includes('#Web'));
 assert.deepEqual(plugin.settings.tags, [{ name: 'Web', enabled: true }]);
});

test('addTagDefinition creates new tag with defaults, strips leading hash, and validates inputs', async () => {
 const api = load();
 const plugin = new api.PluginClass();
 plugin.settings = {
  language: 'zh',
  tags: [{ name: 'ExistingTag', enabled: true, instructions: '', matchCriteria: '', otherCriteria: '' }],
 };
 plugin.saveSettings = async () => {};

 // 1. Add valid tag with leading #
 await plugin.addTagDefinition({
  name: '#Python',
  instructions: '',
  matchCriteria: '',
  otherCriteria: '',
  enabled: true,
 });

 assert.equal(plugin.settings.tags.length, 2);
 const added = plugin.settings.tags[1];
 assert.equal(added.name, 'Python');
 assert.equal(added.instructions, '这篇笔记是否主要关于 Python？');
 assert.equal(added.matchCriteria, 'Python 及相关主题。');
 assert.equal(added.otherCriteria, '其他主题。');

 // 2. Reject empty name
 await assert.rejects(async () => {
  await plugin.addTagDefinition({ name: '   ', instructions: '', matchCriteria: '', otherCriteria: '', enabled: true });
 }, /不能为空/);

 // 3. Reject names with spaces or slashes
 await assert.rejects(async () => {
  await plugin.addTagDefinition({ name: 'invalid tag', instructions: '', matchCriteria: '', otherCriteria: '', enabled: true });
 }, /空格或斜杠/);
 await assert.rejects(async () => {
  await plugin.addTagDefinition({ name: 'nested/tag', instructions: '', matchCriteria: '', otherCriteria: '', enabled: true });
 }, /空格或斜杠/);

 // 4. Reject duplicate tag (case-insensitive)
 await assert.rejects(async () => {
  await plugin.addTagDefinition({ name: 'python', instructions: '', matchCriteria: '', otherCriteria: '', enabled: true });
 }, /已存在/);
});

test('updateTagDefinition updates existing tag criteria and ignores missing tags', async () => {
 const api = load();
 const plugin = new api.PluginClass();
 plugin.settings = {
  language: 'en',
  tags: [{ name: 'ML', instructions: 'old', matchCriteria: 'old match', otherCriteria: 'old other', enabled: true }],
 };
 plugin.saveSettings = async () => {};

 const ok = await plugin.updateTagDefinition('ML', {
  instructions: 'New instructions for ML',
  matchCriteria: 'New match criteria',
  otherCriteria: 'New other criteria',
 });
 assert.equal(ok, true);
 assert.equal(plugin.settings.tags[0].instructions, 'New instructions for ML');
 assert.equal(plugin.settings.tags[0].matchCriteria, 'New match criteria');
 assert.equal(plugin.settings.tags[0].otherCriteria, 'New other criteria');

 const missing = await plugin.updateTagDefinition('NonExistent', { instructions: 'xyz' });
 assert.equal(missing, false);
});

test('parseApiKeys parses single, comma-separated and newline-separated keys with deduplication', () => {
 const { parseApiKeys } = load();
 assert.deepEqual([...parseApiKeys('sk-single')], ['sk-single']);
 assert.deepEqual([...parseApiKeys('sk-1, sk-2, sk-3')], ['sk-1', 'sk-2', 'sk-3']);
 assert.deepEqual([...parseApiKeys('sk-1，sk-2')], ['sk-1', 'sk-2']);
 assert.deepEqual([...parseApiKeys('sk-1\nsk-2\nsk-3')], ['sk-1', 'sk-2', 'sk-3']);
 assert.deepEqual([...parseApiKeys('  sk-1 ,  sk-2 , sk-1  ')], ['sk-1', 'sk-2']);
 assert.deepEqual([...parseApiKeys('')], []);
 assert.deepEqual([...parseApiKeys('   ')], []);
 assert.deepEqual([...parseApiKeys(null)], []);
});


/** Tags a note actually carries, frontmatter list items and inline #tags alike. */
const tagsIn = (content) => [
  ...[...content.matchAll(/^\s*-\s+(.+)$/gm)].map(match => match[1]),
  ...[...content.matchAll(/(?:^|\s)#([^\s#]+)/g)].map(match => match[1]),
];
function tagger(api, files, tags) {
  const plugin = new api.PluginClass();
  const mock = vaultWith(files);
  plugin.app = { ...mock.app, vault: { ...mock.app.vault, getMarkdownFiles: () => Object.keys(files).map(path => ({ path })), getAbstractFileByPath: path => files[path] === undefined ? null : { path } }, metadataCache: { getFileCache: file => ({ tags: tagsIn(files[file.path] ?? '') }) } };
  plugin.settings = { language: 'en', provider: 'openrouter', models: [], apiKeys: { typesafe: [], openrouter: ['key'] }, tags, confidenceThreshold: 0.7 };
  plugin.saveSettings = async () => {};
  return plugin;
}
test('renaming a tag applies it to the library and to every note that carried it', async () => {
 const api = load();
 const files = {
  'frontmatter.md': '---\ntags:\n  - AI\n---\nBody stays.\n',
  'inline.md': 'A plain note with #AI in the body.\n',
  'untouched.md': 'Nothing to do here.\n',
 };
 const plugin = tagger(api, files, [{ name: 'AI', enabled: true, instructions: 'Is this note primarily about AI?', matchCriteria: 'AI and related topics.', otherCriteria: 'Other topics.' }]);
 const result = await plugin.renameTag('AI', '人工智能');
 assert.deepEqual({ ...result }, { notes: 2, from: 'AI', to: '人工智能' });
 assert.equal(files['frontmatter.md'], '---\ntags:\n  - 人工智能\n---\nBody stays.\n');
 assert.equal(files['inline.md'], '---\ntags:\n  - 人工智能\n---\nA plain note with in the body.\n', 'the inline tag moves into the frontmatter');
 assert.equal(files['untouched.md'], 'Nothing to do here.\n');
 const rule = plugin.settings.tags[0];
 assert.equal(rule.name, '人工智能');
 assert.equal(rule.instructions, 'Is this note primarily about 人工智能?', 'generated criteria follow the new name');
 assert.equal(rule.matchCriteria, '人工智能 and related topics.');
 assert.equal(rule.enabled, true, 'the rest of the rule is untouched');
 assert.equal(plugin.notesWithTag('人工智能').length, 2);
 assert.equal(plugin.notesWithTag('AI').length, 0);
});
test('renaming leaves hand written criteria alone', async () => {
 const api = load(); const plugin = tagger(api, {}, [{ name: 'AI', enabled: true, instructions: 'Does this note discuss models?', matchCriteria: 'Weights, training runs.', otherCriteria: 'Deployment.' }]);
 await plugin.renameTag('#AI', '人工智能');
 const rule = plugin.settings.tags[0];
 assert.equal(rule.name, '人工智能');
 assert.deepEqual([rule.instructions, rule.matchCriteria, rule.otherCriteria], ['Does this note discuss models?', 'Weights, training runs.', 'Deployment.']);
});
test('renaming updates default criteria while preserving hand written ones', async () => {
 const api = load(); const plugin = tagger(api, {}, [{ name: 'AI', enabled: true, instructions: 'Does this note discuss models?', matchCriteria: 'AI and related topics.', otherCriteria: 'Other topics.' }]);
 await plugin.renameTag('AI', 'ML');
 const rule = plugin.settings.tags[0];
 assert.deepEqual([rule.instructions, rule.matchCriteria, rule.otherCriteria], ['Does this note discuss models?', 'ML and related topics.', 'Other topics.']);
});
test('switching the plugin language translates generated prompts but keeps custom ones', () => {
 const api = load();
 const plugin = tagger(api, {}, [
  { name: 'AI', enabled: true, instructions: 'Is this note primarily about AI?', matchCriteria: 'AI and related topics.', otherCriteria: 'Other topics.' },
  { name: 'Custom', enabled: true, instructions: 'Custom question', matchCriteria: 'Custom match', otherCriteria: 'Custom other' },
 ]);
 plugin.settings.language = 'zh';
 assert.equal(plugin.syncDefaultPromptLanguage(), true);
 const [generated, custom] = plugin.settings.tags;
 assert.deepEqual([generated.instructions, generated.matchCriteria, generated.otherCriteria], ['这篇笔记是否主要关于 AI？', 'AI 及相关主题。', '其他主题。']);
 assert.deepEqual([custom.instructions, custom.matchCriteria, custom.otherCriteria], ['Custom question', 'Custom match', 'Custom other']);
});
test('renaming default prompts uses the currently selected plugin language', async () => {
 const api = load();
 const plugin = tagger(api, {}, [{ name: 'AI', enabled: true, instructions: 'Is this note primarily about AI?', matchCriteria: 'AI and related topics.', otherCriteria: 'Other topics.' }]);
 plugin.settings.language = 'zh';
 await plugin.renameTag('AI', '人工智能');
 const rule = plugin.settings.tags[0];
 assert.deepEqual([rule.instructions, rule.matchCriteria, rule.otherCriteria], ['这篇笔记是否主要关于 人工智能？', '人工智能 及相关主题。', '其他主题。']);
});
test('renaming rejects names that clash, break the rule, or do not exist', async () => {
 const api = load();
 const plugin = tagger(api, {}, [{ name: 'AI', enabled: true, instructions: 'x', matchCriteria: 'y', otherCriteria: 'z' }, { name: 'ML', enabled: true, instructions: 'x', matchCriteria: 'y', otherCriteria: 'z' }]);
 await assert.rejects(plugin.renameTag('AI', 'ML'), /already exists/);
 await assert.rejects(plugin.renameTag('AI', 'two words'), /cannot contain spaces/);
 await assert.rejects(plugin.renameTag('AI', 'a/b'), /cannot contain spaces/);
 await assert.rejects(plugin.renameTag('AI', '  '), /cannot be empty/);
 await assert.rejects(plugin.renameTag('Nope', 'New'), /is not in the library/);
 assert.deepEqual([...plugin.settings.tags].map(tag => tag.name), ['AI', 'ML']);
 assert.deepEqual({ ...(await plugin.renameTag('AI', 'AI')) }, { notes: 0, from: 'AI', to: 'AI' }, 'renaming to the same name is a no-op');
});

test('one round reads the note once and writes the YAML once, whatever the tag count', async () => {
 const api = load(); const plugin = new api.PluginClass();
 const files = { 'note.md': '---\ntags:\n  - AI\n  - ML\n  - CV\n---\nBody\n' };
 let reads = 0; let transactions = 0;
 const inner = vaultWith(files).app;
 plugin.app = {
  vault: { read: async file => { reads++; return inner.vault.read(file); }, modify: inner.vault.modify },
  fileManager: { processFrontMatter: async (file, fn) => { transactions++; return inner.fileManager.processFrontMatter(file, fn); } },
 };
 const written = await plugin.applyTagPlan({ path: 'note.md' }, { add: ['X', 'Y', 'Z'], remove: ['ML', 'CV'] });
 assert.deepEqual(plain(written), { added: ['X', 'Y', 'Z'], removed: ['ML', 'CV'], modified: true });
 assert.equal(transactions, 1, 'five tag changes share one frontmatter transaction');
 assert.equal(reads, 1, 'only one read is needed across inline strip and frontmatter prep');
 assert.equal(files['note.md'], '---\ntags:\n  - AI\n  - X\n  - Y\n  - Z\n---\nBody\n');
});
test('a plan that is already satisfied reads the note but writes nothing', async () => {
 const api = load(); const plugin = new api.PluginClass();
 const files = { 'note.md': '---\ntags:\n  - AI\n---\nBody\n' };
 let writes = 0;
 const inner = vaultWith(files).app;
 plugin.app = {
  vault: { read: inner.vault.read, modify: async (file, content) => { writes++; return inner.vault.modify(file, content); } },
  fileManager: { processFrontMatter: async (file, fn) => { const before = files[file.path]; await inner.fileManager.processFrontMatter(file, fn); if (files[file.path] !== before) writes++; } },
 };
 const written = await plugin.applyTagPlan({ path: 'note.md' }, { add: ['AI'], remove: [] });
 assert.deepEqual(plain(written), { added: [], removed: [], modified: false });
 assert.equal(writes, 0, 'an idempotent plan must not touch the file');
});
test('stripInlineTag drops one tag case insensitively and leaves paths and neighbours alone', () => {
 const { stripInlineTag } = load();
 assert.equal(stripInlineTag('a #AI b #Other c', 'AI'), 'a b #Other c');
 assert.equal(stripInlineTag('a #ai b', 'AI'), 'a b', 'the rule name and the inline tag differ in case');
 assert.equal(stripInlineTag('keep #AI/notes here', 'AI'), 'keep #AI/notes here', 'a path is not a tag');
 assert.equal(stripInlineTag('line one\n#AI\nline two', 'AI'), 'line one\n\nline two', 'the line break survives so structure is intact');
 assert.equal(stripInlineTag('untouched', 'AI'), 'untouched');
});
test('readFileTags answers from the metadata cache without reading the file', async () => {
 const api = load(); const plugin = new api.PluginClass();
 let reads = 0;
 plugin.app = {
  vault: { read: async () => { reads++; return '---\ntags:\n  - Disk\n---\n#Inline\n'; } },
  metadataCache: { getFileCache: () => ({ tags: ['#Cached', '#Other'] }) },
 };
 assert.deepEqual([...await plugin.readFileTags({ path: 'note.md' })], ['Cached', 'Other']);
 assert.equal(reads, 0, 'the cache already knows the answer');
 const uncached = new api.PluginClass();
 uncached.app = { vault: { read: async () => { reads++; return '---\ntags:\n  - Disk\n---\n#Inline\n'; } }, metadataCache: { getFileCache: () => null } };
 assert.deepEqual([...await uncached.readFileTags({ path: 'note.md' })], ['Disk', 'Inline'], 'a note the cache has not parsed falls back to the file');
 assert.equal(reads, 1);
});
test('renaming a tag writes each affected note once instead of removing then adding', async () => {
 const api = load(); const plugin = new api.PluginClass();
 const files = { 'note.md': '---\ntags:\n  - AI\n---\nBody with #AI inline.\n' };
 let transactions = 0;
 const inner = vaultWith(files).app;
 plugin.settings = { tags: [tag('AI')], language: 'en', apiKeys: { typesafe: [], openrouter: [] }, models: [], activeModelId: 'typesafe', provider: 'typesafe', confidenceThreshold: .7 };
 plugin.saveSettings = async () => {};
 plugin.app = {
   vault: { getMarkdownFiles: () => [{ path: 'note.md' }], getAbstractFileByPath: path => path === 'note.md' ? { path } : null, read: inner.vault.read, modify: inner.vault.modify },
  metadataCache: { getFileCache: () => ({ tags: ['#AI'] }) },
  fileManager: { processFrontMatter: async (file, fn) => { transactions++; return inner.fileManager.processFrontMatter(file, fn); } },
 };
 const result = await plugin.renameTag('AI', 'ML');
 assert.equal(result.notes, 1);
 assert.equal(transactions, 1, 'the rename is one transaction, not a removal plus an addition');
 assert.equal(files['note.md'], '---\ntags:\n  - ML\n---\nBody with inline.\n');
});
test('renaming waits for the metadata cache before the library recounts tags', async () => {
 const api = load(); const plugin = new api.PluginClass();
 const files = { 'note.md': '---\ntags:\n  - AI\n---\nBody\n' };
 let cachedTags = ['#AI'];
 const listeners = new Set();
 const inner = vaultWith(files).app;
 plugin.settings = { tags: [tag('AI')], language: 'en', apiKeys: { typesafe: [], openrouter: [] }, models: [], activeModelId: 'typesafe', provider: 'typesafe', confidenceThreshold: .7 };
 plugin.saveSettings = async () => {};
 plugin.app = {
   vault: { getMarkdownFiles: () => [{ path: 'note.md' }], getAbstractFileByPath: path => path === 'note.md' ? { path } : null, read: inner.vault.read, modify: inner.vault.modify },
  metadataCache: {
   getFileCache: () => ({ tags: cachedTags }),
   on: (_name, callback) => { listeners.add(callback); return { callback }; },
   offref: (ref) => { listeners.delete(ref.callback); },
  },
  fileManager: { processFrontMatter: async (file, fn) => inner.fileManager.processFrontMatter(file, fn) },
 };
 const pending = plugin.renameTag('AI', 'ML');
 await new Promise(resolve => setTimeout(resolve, 10));
 cachedTags = ['#ML'];
 for (const callback of [...listeners]) callback({ path: 'note.md' });
 const result = await pending;
 assert.equal(result.notes, 1);
 assert.equal(listeners.size, 0, 'the cache listener is released after the recount');
});

test('probing a pool overlaps requests instead of waiting for each round trip', async () => {
 const api = load(async () => { await new Promise(resolve => setTimeout(resolve, 20)); return { status: 200, json: { model: 'served', answers: { q_detect: { type: 'choice', choice: 'match', confidence: .9 } } } }; });
 const pool = new api.KeyPool(['k1', 'k2', 'k3', 'k4']);
 const started = Date.now();
 const served = await api.probeKeys(profile, pool);
 assert.equal(served, 'served');
 assert.equal(pool.summary().healthy, 4);
 assert.ok(Date.now() - started < 70, 'four probes at 20ms each overlap rather than queueing');
});
test('one client reuses the serialised questions across notes', async () => {
 const bodies = [];
 const both = { answers: { q_AI: { type: 'choice', choice: 'match', confidence: .9 }, q_ML: { type: 'choice', choice: 'other', confidence: .2 } } };
 const api = load(async options => { bodies.push(options.body); return { status: 200, json: both }; });
 const modelClient = client(api);
 const rules = [tag('AI'), tag('ML')];
 await modelClient.evaluateNote({ title: 'one' }, rules);
 await modelClient.evaluateNote({ title: 'two' }, rules);
 const questions = bodies.map(body => /"questions":(.*)\}$/.exec(body)[1]);
 assert.equal(questions[0], questions[1], 'identical rules serialise once');
 assert.match(bodies[0], /^\{"model":"test-model","state":/);
 await modelClient.evaluateNote({ title: 'three' }, [tag('AI')]);
 assert.notEqual(/\"questions\":(.*)\}$/.exec(bodies[2])[1], questions[0], 'a changed rule set is rebuilt');
});
test('a profile without a model ID sends a body that is still valid JSON', async () => {
 let body;
 const api = load(async options => { body = options.body; return { status: 200, json: answer() }; });
 await new api.ModelClient({ ...profile, model: '' }, new api.KeyPool(['k'])).evaluateNote({ title: 'x' }, [tag()]);
 assert.doesNotThrow(() => JSON.parse(body));
 assert.equal(JSON.parse(body).model, undefined);
});
test('decision model catalog builds provider endpoints, filters non-decision models and rotates keys', async () => {
 const seen = [];
 const api = load(async req => {
  seen.push({ url: req.url, auth: req.headers.Authorization });
  if (req.headers.Authorization === 'Bearer bad') return { status: 401, json: {} };
  if (req.url.includes('openrouter.ai')) {
   return {
    status: 200,
    json: {
     data: [
      { id: 'liquid/d1.3-ultra', name: 'LiquidAI: d1.3-ultra', architecture: { output_modalities: ['decisions'] } },
      { id: 'openai/gpt-4o', name: 'GPT-4o', architecture: { output_modalities: ['text'] } },
      { id: 'perplexity/pplx-decider', architecture: { modality: 'text->decisions' } },
     ],
    },
   };
  }
  return {
   status: 200,
   json: { models: [{ name: 'jev-latest' }, { name: 'jev-preview' }] },
  };
 });
 assert.equal(api.catalogEndpoint({ id: 'openrouter', name: 'OpenRouter', endpoint: api.PROVIDERS.openrouter.endpoint, model: '' }), 'https://openrouter.ai/api/v1/models?output_modalities=decisions');
 assert.equal(api.catalogEndpoint({ id: 'typesafe', name: 'TypeSafe', endpoint: api.PROVIDERS.typesafe.endpoint, model: '' }), 'https://api.typesafe.ai/v1/models');
 const orPool = new api.KeyPool(['bad', 'good']);
 const orModels = await api.fetchDecisionModels({ id: 'openrouter', name: 'OpenRouter', endpoint: api.PROVIDERS.openrouter.endpoint, model: '' }, orPool);
 assert.deepEqual(plain(orModels), [
  { id: 'liquid/d1.3-ultra', name: 'LiquidAI: d1.3-ultra' },
  { id: 'perplexity/pplx-decider' },
 ]);
 assert.equal(seen[0].auth, 'Bearer bad');
 assert.equal(seen[1].auth, 'Bearer good');
 const tsModels = await api.fetchDecisionModels({ id: 'typesafe', name: 'TypeSafe', endpoint: api.PROVIDERS.typesafe.endpoint, model: '' }, new api.KeyPool(['ts-key']));
 assert.deepEqual(plain(tsModels), [{ id: 'jev-latest' }, { id: 'jev-preview' }]);
});
test('countNotesByTag counts unique notes per tag case-insensitively', () => {
 const api = load();
 const plugin = new api.PluginClass({}, {});
 const notes = [{ path: 'a.md' }, { path: 'b.md' }, { path: 'c.md' }];
 const caches = {
  'a.md': { tags: ['#AI', '#ai', '#News'] },
  'b.md': { tags: ['#ai'] },
  'c.md': null,
 };
 plugin.app = {
  vault: { getMarkdownFiles: () => notes },
  metadataCache: { getFileCache: file => caches[file.path] },
 };
 const counts = plugin.countNotesByTag();
 assert.equal(counts.get('ai'), 2);
 assert.equal(counts.get('news'), 1);
 assert.equal(counts.get('missing'), undefined);
});

test('tag index caches queries and invalidates them when notes change', () => {
 const api = load();
 const files = [{ path: 'a.md' }, { path: 'b.md' }];
 const caches = new Map([['a.md', { tags: ['#AI', '#ai', '#News'] }], ['b.md', { tags: ['#AI'] }]]);
 let scans = 0;
 const index = new api.TagIndex(() => { scans++; return files; }, file => caches.get(file.path) || null);
 assert.equal(index.notesWithTag('ai').length, 2);
 assert.equal(scans, 1);
 const scansBeforeChanges = scans;
 caches.set('a.md', { tags: ['#ML'] });
 index.changed();
 assert.deepEqual(plain([...index.countNotesByTag()].sort((a, b) => a[0].localeCompare(b[0]))), [['ai', 1], ['ml', 1]]);
 assert.deepEqual(plain(index.notesWithTag('ai').map(file => file.path)), ['b.md']);
 caches.delete('b.md');
 index.changed();
 assert.equal(index.notesWithTag('ai').length, 0);
 const moved = { path: 'moved.md' };
 caches.delete('a.md');
 caches.set(moved.path, { tags: ['#ML'] });
 files[0] = moved;
 index.changed();
 assert.deepEqual(plain(index.notesWithTag('ml').map(file => file.path)), ['moved.md']);
 assert.equal(scans, scansBeforeChanges + 4, 'queries recompute after each metadata change');
 index.invalidate();
 caches.set('b.md', { tags: ['#ML'] });
 assert.equal(index.notesWithTag('ml').length, 2);
 assert.equal(scans, scansBeforeChanges + 5);
});

test('multi-tag stripping matches repeated single-tag removal and preserves paths and punctuation', () => {
 const api = load();
 const tags = ['AI', 'ML', 'CV', 'AI', 'a.b'];
 const body = 'a #AI b #Other c\n#ml, #CV. keep #AI/notes\n#a.b! #NotRequested';
 let expected = body;
 for (const tag of tags) expected = api.stripInlineTag(expected, tag);
 assert.equal(api.stripInlineTags(body, tags), expected);
 assert.match(api.stripInlineTags(body, tags), /#AI\/notes/);
 assert.match(api.stripInlineTags(body, tags), /#NotRequested/);
 assert.equal(api.stripInlineTags(body, []), body);
});

test('long note context preserves the first eight headings while limiting text cleaning to the excerpts', async () => {
 const api = load(); const plugin = new api.PluginClass(); let reads = 0;
 const text = `# First\n${'body '.repeat(3000)}\n${Array.from({ length: 10 }, (_, index) => `## Heading ${index}\n#oldtag\n`).join('')}\n${'tail '.repeat(3000)} #tailtag`;
 plugin.app = { vault: { cachedRead: async () => { reads++; return text; }, read: async () => { throw new Error('classification must use cachedRead'); } } };
 const state = await plugin.buildNoteState({ basename: 'Long', parent: { path: 'folder' } });
 assert.equal(state.headings.length, 8);
 assert.equal(state.headings[0], 'First');
 assert.equal(state.headings[7], 'Heading 6');
 assert.ok(!state.content_start.includes('oldtag'));
 assert.ok(!state.content_excerpt.includes('tailtag'));
 assert.equal(state.content_start.length, 450);
 assert.ok(state.content_excerpt.length <= 260);
 assert.equal(reads, 1);
});

test('batch prefetch stays bounded and cancellation discards prepared notes', async () => {
 const api = load();
 let finishRead;
 let reads = 0;
 const resolvers = [];
 const { modal } = batch(api, { createEvaluationSession: () => ({ client: { profile, pool: new api.KeyPool(['key']) }, tags: [tag()], threshold: .7 }), buildNoteState: async file => { reads++; await new Promise(resolve => { resolvers[reads - 1] = resolve; finishRead = resolve; }); return { title: file.path }; } }, ['a.md', 'b.md', 'c.md', 'd.md']);
 const pending = modal.scan();
 await new Promise(resolve => setTimeout(resolve, 10));
 while (!finishRead) await new Promise(resolve => setTimeout(resolve, 0));
 assert.equal(reads, 2, 'one-key scans keep at most two prepared or in-flight reads');
 resolvers[0]();
 while (reads < 2 && !finishRead) await new Promise(resolve => setTimeout(resolve, 0));
 assert.equal(reads, 2);
 modal.cancel();
 finishRead();
 await pending;
 assert.equal(modal.processed, 0);
 assert.equal(modal.scanned.length, 0);
});

test('detectAndSyncVaultTags replaces stale tags, keeps custom rules, deduplicates case-insensitively and skips hidden/template paths', async () => {
 const api = load();
 const plugin = new api.PluginClass();
 let saves = 0;
 let invalidations = 0;
 plugin.tagIndex = { changed: () => { invalidations++; } };
 plugin.saveSettings = async () => { saves++; };
 plugin.settings = {
  language: 'zh',
  tags: [
   { name: 'old-tag', instructions: 'old', matchCriteria: 'old', otherCriteria: 'old' },
   { name: '算法原理', instructions: '自定义问题', matchCriteria: '自定义匹配', otherCriteria: '自定义排除' },
  ],
 };
 const files = [
  { path: 'Notes/a.md', content: '' },
  { path: 'Notes/b.md', content: '---\ntags:\n  - 工程实现\n---\n#工程实现 #Bad/Nested' },
  { path: '.obsidian/skip.md', content: '' },
  { path: 'Templates/skip.md', content: '' },
  { path: '模板/skip.md', content: '' },
 ];
 const caches = {
  'Notes/a.md': { tags: ['#算法原理', '#算法原理', '#AI日报'] },
  'Notes/b.md': null,
  '.obsidian/skip.md': { tags: ['#HiddenTag'] },
  'Templates/skip.md': { tags: ['#TemplateTag'] },
  '模板/skip.md': { tags: ['#TemplateTagZh'] },
 };
 plugin.app = {
  vault: {
   getMarkdownFiles: () => files,
   read: async file => file.content,
  },
  metadataCache: {
   getFileCache: file => caches[file.path] ?? null,
  },
 };

 const res = await plugin.detectAndSyncVaultTags();
 assert.deepEqual(plain(res), { added: 2, removed: 1, total: 3 });
 assert.equal(saves, 1);
 assert.equal(invalidations, 1);
 assert.deepEqual(plain(plugin.settings.tags.map(t => t.name).sort()), ['AI日报', '工程实现', '算法原理'].sort());
 const preserved = plugin.settings.tags.find(t => t.name === '算法原理');
 assert.equal(preserved.instructions, '自定义问题');
 assert.equal(preserved.matchCriteria, '自定义匹配');
 assert.equal(preserved.otherCriteria, '自定义排除');
 assert.equal(api.notices.at(-1), '标签库已更新：新增 2 个，移除 1 个。');
 assert.ok(!api.notices.at(-1).includes('🏷'));
});

test('detectAndSyncVaultTags clears stale tags when vault becomes untagged and handles empty state cleanly', async () => {
 const api = load();
 const plugin = new api.PluginClass();
 let saves = 0;
 plugin.saveSettings = async () => { saves++; };
 plugin.settings = {
  language: 'en',
  tags: [
   { name: 'stale-a', instructions: 'a', matchCriteria: 'a', otherCriteria: 'a' },
   { name: 'stale-b', instructions: 'b', matchCriteria: 'b', otherCriteria: 'b' },
  ],
 };
 plugin.app = {
  vault: { getMarkdownFiles: () => [{ path: 'Notes/empty.md' }] },
  metadataCache: { getFileCache: () => ({ tags: [] }) },
 };

 const cleared = await plugin.detectAndSyncVaultTags();
 assert.deepEqual(plain(cleared), { added: 0, removed: 2, total: 0 });
 assert.equal(plugin.settings.tags.length, 0);
 assert.equal(saves, 1);
 assert.equal(api.notices.at(-1), 'Tag library updated: -2.');

 const emptyAgain = await plugin.detectAndSyncVaultTags();
 assert.deepEqual(plain(emptyAgain), { added: 0, removed: 0, total: 0 });
 assert.equal(saves, 1);
 assert.equal(api.notices.at(-1), 'No vault tags found.');
});

test('detectAndSyncVaultTags emits concise emoji-free notices for add-only and up-to-date states in both languages', async () => {
 const api = load();
 const plugin = new api.PluginClass();
 let saves = 0;
 plugin.saveSettings = async () => { saves++; };
 plugin.settings = { language: 'zh', tags: [] };
 plugin.app = {
  vault: { getMarkdownFiles: () => [{ path: 'Notes/n1.md' }] },
  metadataCache: { getFileCache: () => ({ tags: ['#界面设计'] }) },
 };

 const addedZh = await plugin.detectAndSyncVaultTags();
 assert.deepEqual(plain(addedZh), { added: 1, removed: 0, total: 1 });
 assert.equal(api.notices.at(-1), '标签库已更新：新增 1 个。');

 const upToDateZh = await plugin.detectAndSyncVaultTags();
 assert.deepEqual(plain(upToDateZh), { added: 0, removed: 0, total: 1 });
 assert.equal(saves, 1);
 assert.equal(api.notices.at(-1), '标签库已是最新。');

 plugin.settings.language = 'en';
 const upToDateEn = await plugin.detectAndSyncVaultTags();
 assert.deepEqual(plain(upToDateEn), { added: 0, removed: 0, total: 1 });
 assert.equal(api.notices.at(-1), 'Tag library is already up to date.');

 plugin.app.metadataCache.getFileCache = () => ({ tags: ['#界面设计', '#工程实现'] });
 const addedEn = await plugin.detectAndSyncVaultTags();
 assert.deepEqual(plain(addedEn), { added: 1, removed: 0, total: 2 });
 assert.equal(api.notices.at(-1), 'Tag library updated: +1.');
 for (const msg of api.notices) assert.ok(!msg.includes('🏷'));
});

test('BatchTagModal syncTagSelection drops removed tags and auto-selects newly synced tags while keeping manual deselections', () => {
 const api = load();
 const { modal, plugin } = batch(api);
 plugin.settings.tags = [tag('Alpha'), tag('Beta')];
 modal.syncTagSelection();
 assert.deepEqual([...modal.selectedTags].sort(), ['alpha', 'beta']);

 modal.selectedTags.delete('beta');
 plugin.settings.tags = [tag('Beta'), tag('Gamma')];
 modal.syncTagSelection();
 assert.deepEqual([...modal.selectedTags].sort(), ['gamma']);
});

test('batch scan hides unchanged notes and separates scan failures into failedEntries', async () => {
 const api = load();
 const { modal } = batch(api, {
  readFileTags: async file => file.path === 'same.md' ? ['AI'] : ['Other'],
  evaluateFile: async file => {
   if (file.path === 'broken.md') throw new api.ModelError('response');
   return [decision({ probability: .91 })];
  },
 }, ['same.md', 'changed.md', 'broken.md']);
 await modal.scan();
 assert.equal(modal.processed, 3);
 assert.equal(modal.unchanged, 1);
 assert.equal(modal.scanned.length, 1);
 assert.equal(modal.scanned[0].file.path, 'changed.md');
 assert.deepEqual(plain(modal.scanned[0].existing), ['Other']);
 assert.deepEqual(plain(modal.scanned[0].plan.add), ['AI']);
 assert.equal(modal.failedEntries.length, 1);
 assert.equal(modal.failedEntries[0].file.path, 'broken.md');
});

test('batch applyScanned only writes approved entries and keeps skipped entries in the review list', async () => {
 const api = load();
 const writtenPaths = [];
 const { modal } = batch(api, {
  evaluateFile: async () => [decision({ probability: .88 })],
  applyTagPlan: async (file, plan) => {
   writtenPaths.push(file.path);
   return { added: [...plan.add], removed: [...plan.remove], modified: true };
  },
 }, ['keep.md', 'skip.md']);
 await modal.scan();
 assert.equal(modal.scanned.length, 2);
 modal.scanned[1].approved = false;
 assert.equal(modal.approvedPendingEntries().length, 1);
 await modal.applyScanned();
 assert.deepEqual(writtenPaths, ['keep.md']);
 assert.equal(modal.scanned[0].status, 'applied');
 assert.equal(modal.scanned[1].status, 'pending');
 assert.equal(modal.scanned[1].approved, false);
 assert.equal(modal.pendingEntries().length, 1);
});

test('batch applyEntry applies a single note independently without touching other pending notes', async () => {
 const api = load();
 const writtenPaths = [];
 const { modal } = batch(api, {
  evaluateFile: async () => [decision({ probability: .95 })],
  applyTagPlan: async (file, plan) => {
   writtenPaths.push(file.path);
   return { added: [...plan.add], removed: [...plan.remove], modified: true };
  },
 }, ['first.md', 'second.md']);
 await modal.scan();
 await modal.applyEntry(modal.scanned[1]);
 assert.deepEqual(writtenPaths, ['second.md']);
 assert.equal(modal.scanned[0].status, 'pending');
 assert.equal(modal.scanned[0].approved, true);
 assert.equal(modal.scanned[1].status, 'applied');
 assert.equal(modal.scanned[1].approved, false);
});

test('onload registers separate ribbon icons for single-note and batch classification', async () => {
 const api = load();
 const plugin = new api.PluginClass();
 const ribbons = [];
 let batchOpened = 0;
 plugin.loadData = async () => ({ language: 'zh', tags: [] });
 plugin.saveData = async () => {};
 plugin.addRibbonIcon = (icon, title, callback) => { ribbons.push({ icon, title, callback }); };
 plugin.addCommand = () => {};
 plugin.registerEvent = () => {};
 plugin.addSettingTab = () => {};
 plugin.openBatchPanel = () => { batchOpened++; };
 plugin.app = {
  vault: { getMarkdownFiles: () => [], on: () => ({}) },
  metadataCache: { on: () => ({}) },
  workspace: { on: () => ({}), getActiveFile: () => null },
 };
 await plugin.onload();
 assert.deepEqual(ribbons.map(item => ({ icon: item.icon, title: item.title })), [
  { icon: 'tags', title: '笔记分类' },
  { icon: 'layers', title: '批量分类' },
 ]);
 ribbons[1].callback();
 assert.equal(batchOpened, 1);
});

test('BatchTagModal defaults to grid-3 layout, persists layout changes, and clamps threshold updates', () => {
 const api = load();
 let saves = 0;
 const { modal, plugin } = batch(api, { saveSettings: async () => { saves++; } });
 assert.equal(modal.batchTagLayout(), 'grid-3');

 modal.setBatchTagLayout('list');
 assert.equal(plugin.settings.batchTagLayout, 'list');
 assert.equal(modal.batchTagLayout(), 'list');
 assert.equal(saves, 1);

 modal.setBatchTagLayout('grid-2');
 assert.equal(plugin.settings.batchTagLayout, 'grid-2');
 assert.equal(saves, 2);

 modal.setThreshold(0.02, false);
 assert.equal(plugin.settings.confidenceThreshold, 0.1);
 modal.setThreshold(0.99, false);
 assert.equal(plugin.settings.confidenceThreshold, 0.95);
 modal.setThreshold(0.75, false);
 assert.equal(plugin.settings.confidenceThreshold, 0.75);
});

test('background scan emits concise notices for all four completion states in zh and en', async () => {
 const api = load();
 for (const [lang, expected] of [
  ['zh', ['后台扫描完成：1 篇待审批', '后台扫描完成：1 篇待审批，1 篇失败', '后台扫描完成：1 篇失败', '后台扫描完成：无标签变更']],
  ['en', ['Background scan done: 1 to review', 'Background scan done: 1 to review, 1 failed', 'Background scan done: 1 failed', 'Background scan done: no changes']],
 ]) {
  const { modal, plugin } = batch(api);
  plugin.settings.language = lang;
  modal.scanned = [{ file: { path: 'a.md', basename: 'a' }, existing: [], plan: { add: ['AI'], remove: [] }, probabilities: new Map(), approved: true, status: 'pending' }];
  modal.failed = 0;
  assert.equal(modal.formatBackgroundNotice(), expected[0]);
  modal.failed = 1;
  assert.equal(modal.formatBackgroundNotice(), expected[1]);
  modal.scanned = [];
  assert.equal(modal.formatBackgroundNotice(), expected[2]);
  modal.failed = 0;
  assert.equal(modal.formatBackgroundNotice(), expected[3]);
 }
});

test('BatchTagModal appendNewReviewItems appends only newly scanned entries without rebuilding existing rows', () => {
 const api = load();
 const { modal } = batch(api);
 const createMockNode = (cls = '') => {
  const node = {
   cls,
   children: [],
   classes: new Set(cls ? cls.split(/\s+/) : []),
   scrollTop: 0,
   textContent: '',
   disabled: false,
   checked: false,
   style: {},
   setText(v) { this.textContent = v; },
   setAttribute() {},
   addClass(c) { this.classes.add(c); },
   removeClass(c) { this.classes.delete(c); },
   toggleClass(c, active) { if (active) this.classes.add(c); else this.classes.delete(c); },
   empty() { this.children = []; },
   createDiv(opts = {}) { const c = createMockNode(typeof opts === 'string' ? opts : opts.cls || ''); if (opts?.text) c.textContent = opts.text; this.children.push(c); return c; },
   createEl(_tag, opts = {}) { const c = createMockNode(opts.cls || ''); if (opts.text) c.textContent = opts.text; this.children.push(c); return c; },
   createSpan(opts = {}) { const c = createMockNode(opts.cls || ''); if (opts.text) c.textContent = opts.text; this.children.push(c); return c; },
  };
  return node;
 };
 const listEl = createMockNode('jev-review-list');
 modal.reviewListEl = listEl;
 modal.renderedScannedCount = 0;
 const e1 = { file: { path: 'a.md', basename: 'a' }, existing: [], plan: { add: ['AI'], remove: [] }, probabilities: new Map([['ai', 0.9]]), approved: true, status: 'pending' };
 modal.scanned = [e1];
 modal.appendNewReviewItems();
 assert.equal(listEl.children.length, 1);
 const firstRowRef = listEl.children[0];

 const e2 = { file: { path: 'b.md', basename: 'b' }, existing: ['Old'], plan: { add: ['ML'], remove: [] }, probabilities: new Map([['ml', 0.85]]), approved: true, status: 'pending' };
 modal.scanned.push(e2);
 modal.appendNewReviewItems();
 assert.equal(listEl.children.length, 2);
 assert.strictEqual(listEl.children[0], firstRowRef, 'existing row node is preserved without full DOM rebuild');
});

test('applyTagPlan skips vault.read when adding tags to a note with cached frontmatterPosition', async () => {
 const api = load();
 const plugin = new api.PluginClass();
 const files = { 'cached.md': '---\ntags:\n  - Existing\n---\nBody\n' };
 const inner = vaultWith(files).app;
 let reads = 0;
 let transactions = 0;
 plugin.app = {
  vault: {
   read: async file => { reads++; return inner.vault.read(file); },
   modify: inner.vault.modify,
  },
  metadataCache: {
   getFileCache: () => ({ frontmatterPosition: { start: { line: 0 }, end: { line: 3 } } }),
  },
  fileManager: {
   processFrontMatter: async (file, fn) => { transactions++; return inner.fileManager.processFrontMatter(file, fn); },
  },
 };
 const written = await plugin.applyTagPlan({ path: 'cached.md' }, { add: ['AI'], remove: [] });
 assert.deepEqual(plain(written), { added: ['AI'], removed: [], modified: true });
 assert.equal(reads, 0, 'no redundant vault.read when frontmatterPosition is already cached');
 assert.equal(transactions, 1);
 assert.equal(files['cached.md'], '---\ntags:\n  - Existing\n  - AI\n---\nBody\n');
});

test('KeyPool.take selects least-active healthy keys in round-robin order without breaking cooldowns', () => {
 const { KeyPool } = load();
 let now = 1000;
 const pool = new KeyPool(['k1', 'k2', 'k3'], { cooldownMs: 5000, now: () => now });
 assert.equal(pool.take(), 'k1');
 assert.equal(pool.take(), 'k2');
 assert.equal(pool.take(), 'k3');
 assert.equal(pool.take(), 'k1');
 pool.record('k2', 'limited', 0, 429);
 pool.release('k2');
 pool.release('k1');
 pool.release('k1');
 pool.release('k3');
 // k1 and k3 have 0 active; k2 is in cooldown; cursor sits after k1 so k3 comes next
 assert.equal(pool.take(), 'k3');
 pool.release('k3');
 now += 5001;
 // k2 cooldown expired and now selectable again
 assert.equal(pool.take(), 'k1');
 assert.equal(pool.take(), 'k2');
});
test('source never calls Obsidian APIs newer than the declared minimum version', () => {
 const srcDir = path.join(process.cwd(), 'src');
 const files = readdirSync(srcDir, { recursive: true }).filter(name => String(name).endsWith('.ts'));
 assert.ok(files.length > 0);
 for (const file of files) {
  const text = readFileSync(path.join(srcDir, String(file)), 'utf8');
  for (const forbidden of ['setInstant', 'noticeEl', 'messageEl']) assert.ok(!text.includes(forbidden), `${file} must not reference ${forbidden}`);
 }
});
test('styles.css never uses standalone row-gap or column-gap declarations', () => {
 const css = readFileSync(path.join(process.cwd(), 'styles.css'), 'utf8');
 assert.ok(!/(^|[;{\s])(row-gap|column-gap)\s*:/m.test(css), 'use the gap shorthand so partial multicolumn support cannot break layout');
 assert.match(css, /\.jev-batch-stats \{[^}]*gap: 10px 0;/, 'the batch stats gap keeps its computed layout via the shorthand');
});
test('zh and en translation key sets are identical', () => {
 const { translations } = load();
 assert.deepEqual(Object.keys(translations.zh).sort(), Object.keys(translations.en).sort());
});
test('applyTagPlan counts only inline tags the body actually carried as removed', async () => {
 const api = load(); const plugin = new api.PluginClass();
 const files = { 'note.md': 'Body with #AI inline and plain text.\n' };
 plugin.app = vaultWith(files).app;
 const written = await plugin.applyTagPlan({ path: 'note.md' }, { add: [], remove: ['AI', 'Missing'] });
 assert.deepEqual(plain(written), { added: [], removed: ['AI'], modified: true }, 'a removal target absent from the body is not counted');
 assert.equal(files['note.md'], 'Body with inline and plain text.\n');
 const clean = { 'plain.md': 'Nothing to remove here.\n' };
 plugin.app = vaultWith(clean).app;
 const untouched = await plugin.applyTagPlan({ path: 'plain.md' }, { add: [], remove: ['AI', 'Missing'] });
 assert.deepEqual(plain(untouched), { added: [], removed: [], modified: false }, 'when neither body nor frontmatter carries the targets nothing is reported changed');
 assert.equal(clean['plain.md'], 'Nothing to remove here.\n');
});
function fakeEngine(api, overrides = {}) {
 const files = ['a.md', 'b.md', 'c.md'].map(path => ({ path, basename: path.replace(/\.md$/, '') }));
 const deps = {
  prepare: async file => file,
  evaluate: async () => [decision()],
  buildPlan: async () => ({ existing: [], plan: { add: ['AI'], remove: [] }, probabilities: new Map([['ai', .9]]) }),
  apply: async () => ({ added: ['AI'], removed: [], modified: true }),
  errorText: error => error.message || String(error),
  ...overrides,
 };
 return { engine: new api.BatchEngine(deps), files, tags: [tag()] };
}
test('batch engine never exceeds the requested concurrency', async () => {
 const api = load();
 let inFlight = 0; let maxInFlight = 0;
 const { engine, files, tags } = fakeEngine(api, {
  evaluate: async () => { inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); await new Promise(resolve => setTimeout(resolve, 15)); inFlight--; return [decision()]; },
 });
 const many = [...files, ...files.map(file => ({ path: `x-${file.path}`, basename: file.basename }))];
 const entries = []; const failures = [];
 const summary = await engine.scan({ files: many, tags, concurrency: 2, onEntry: entry => entries.push(entry), onFailure: (file, error) => failures.push([file.path, error]) });
 assert.equal(maxInFlight, 2, 'two workers at most, whatever the queue depth');
 assert.equal(entries.length, 6); assert.equal(failures.length, 0);
 assert.equal(summary.processed, 6); assert.equal(summary.aborted, false);
});
test('batch engine discards late results after cancellation', async () => {
 const api = load();
 let finish; let evaluations = 0;
 const { engine, files, tags } = fakeEngine(api, {
  evaluate: () => { evaluations++; return new Promise(resolve => { finish = resolve; }); },
 });
 const controller = new AbortController();
 const entries = [];
 const pending = engine.scan({ files: files.slice(0, 2), tags, concurrency: 1, signal: controller.signal, onEntry: entry => entries.push(entry) });
 while (!finish) await new Promise(resolve => setTimeout(resolve, 0));
 controller.abort();
 finish([decision()]);
 const summary = await pending;
 assert.equal(summary.aborted, true);
 assert.equal(summary.processed, 0, 'a result that lands after cancellation is not counted');
 assert.equal(entries.length, 0);
 assert.equal(evaluations, 1, 'no further notes are started');
});
test('batch engine collects a failed note without interrupting the batch', async () => {
 const api = load();
 const { engine, files, tags } = fakeEngine(api, {
  evaluate: async prepared => { if (prepared.path === 'b.md') throw new Error('boom'); return [decision()]; },
 });
 const entries = []; const failures = []; const progress = [];
 const summary = await engine.scan({ files, tags, concurrency: 1, onEntry: entry => entries.push(entry), onFailure: (file, error) => failures.push({ path: file.path, error }), onProgress: value => progress.push(value) });
 assert.deepEqual(entries.map(entry => entry.file.path), ['a.md', 'c.md']);
 assert.deepEqual(failures, [{ path: 'b.md', error: 'boom' }]);
 assert.equal(summary.processed, 3); assert.equal(summary.failures, 1); assert.equal(summary.aborted, false);
 assert.equal(progress.at(-1).processed, 3); assert.equal(progress.at(-1).total, 3);
});
test('batch engine applyEntries writes only the entries it is given and reports each outcome', async () => {
 const api = load();
 const written = [];
 const { engine, files } = fakeEngine(api, {
  apply: async file => { written.push(file.path); if (file.path === 'b.md') throw new Error('disk full'); return { added: ['AI'], removed: [], modified: true }; },
 });
 const make = file => ({ file, existing: [], plan: { add: ['AI'], remove: [] }, probabilities: new Map(), approved: true, status: 'pending' });
 const entries = files.map(make);
 const outcomes = [];
 await engine.applyEntries(entries.slice(0, 2), { onEntry: (entry, result) => outcomes.push([entry.file.path, result ? 'ok' : entry.error]) });
 assert.deepEqual(written, ['a.md', 'b.md'], 'the third entry was never handed to the engine');
 assert.deepEqual(outcomes, [['a.md', 'ok'], ['b.md', 'disk full']]);
 assert.equal(entries[0].status, 'applied'); assert.equal(entries[0].approved, false);
 assert.equal(entries[1].status, 'failed'); assert.equal(entries[1].error, 'disk full');
 assert.equal(entries[2].status, 'pending', 'unapproved entries stay pending');
});
