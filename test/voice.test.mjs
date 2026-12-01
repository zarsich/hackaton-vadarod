import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { bindVoice } from '../public/voice.js';

class Element extends EventTarget {
  attributes = new Map();
  classList = { add() {}, remove() {}, toggle() {} };
  dataset = {};
  value = '';
  textContent = '';
  maxLength = 2000;
  hidden = true;
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  replaceChildren() {}
  append() {}
  focus() {}
  edit(value) {
    this.value = value;
    this.dispatchEvent(new Event('input'));
  }
  click() { this.dispatchEvent(new Event('click')); }
}

function fixture(t, { available = async () => 'available', install, supported = true, secure = true, legacy = false } = {}) {
  const instances = [];
  const checks = [];
  const installs = [];
  class Recognition extends EventTarget {
    static available(options) {
      checks.push(options);
      return available(options);
    }

    constructor() {
      super();
      instances.push(this);
    }

    get processLocally() { return this.local ?? false; }
    set processLocally(value) { this.local = value; }
    start() { this.started = true; }
    stop() { this.stopped = true; }
    abort() { this.aborted = true; }
    emit(type, payload = {}) {
      const event = Object.assign(new Event(type), payload);
      this.dispatchEvent(event);
      this[`on${type}`]?.(event);
    }
  }
  if (legacy) delete Recognition.prototype.processLocally;
  if (install) Recognition.install = options => {
    installs.push(options);
    return install(options);
  };
  const setup = new Element();
  const globals = {
    SpeechRecognition: supported && !legacy ? Recognition : undefined,
    webkitSpeechRecognition: legacy ? Recognition : undefined,
    isSecureContext: secure,
    document: {
      createElementNS: () => new Element(),
      getElementById: id => id === 'voice-setup' ? setup : null,
    },
    fetch: () => assert.fail('Voice input must not call a network endpoint'),
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
  }
  const button = new Element();
  const input = new Element();
  const status = new Element();
  const hint = new Element();
  const drafts = [];
  const voice = bindVoice({ button, input, status, hint, onInput: () => drafts.push(input.value) });
  return { button, input, status, setup, voice, instances, checks, drafts, installs };
}

const speech = text => ({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal: true })] });

test('local Russian speech can be stopped and becomes an editable draft', async t => {
  const { button, input, status, instances, checks, drafts } = fixture(t);
  input.value = 'Пожалуйста,';
  button.click();
  await setImmediate();
  assert.equal(checks.length, 1);
  assert.deepEqual(checks[0].langs, ['ru-RU']);
  assert.equal(checks[0].processLocally, true);
  const [rec] = instances;
  assert.equal(rec.started, true);
  assert.equal(rec.processLocally, true);
  assert.equal(rec.lang, 'ru-RU');
  rec.emit('start');
  assert.equal(button.attributes.get('aria-pressed'), 'true');
  const recording = status.textContent;
  button.click();
  assert.equal(rec.stopped, true);
  assert.notEqual(status.textContent, recording);
  rec.emit('result', speech('покажи остаток'));
  rec.emit('end');
  assert.equal(input.value, 'Пожалуйста, покажи остаток');
  assert.equal(drafts.at(-1), input.value);
  input.edit(`${input.value} по счетам`);
  assert.equal(input.value, 'Пожалуйста, покажи остаток по счетам');
});

for (const [reason, options] of [
  ['missing API', { supported: false }],
  ['cloud-capable legacy API without local control', { legacy: true }],
  ['insecure context', { secure: false }],
  ['missing language pack', { available: async () => 'downloadable' }],
  ['availability check failed', { available: async () => { throw new Error('check failed'); } }],
]) {
  test(`text fallback does not start recognition (${reason})`, async t => {
    const { button, input, status, instances, drafts } = fixture(t, options);
    input.value = 'Мой черновик';
    button.click();
    await setImmediate();
    assert.ok(instances.every(rec => !rec.started));
    assert.equal(status.hidden, false);
    assert.match(status.textContent, /текст/iu);
    assert.equal(input.value, 'Мой черновик');
    assert.deepEqual(drafts, []);
  });
}

test('ending without a transcript does not modify or forward the draft', async t => {
  const { button, input, status, instances, drafts } = fixture(t);
  input.value = 'Не менять';
  button.click();
  await setImmediate();
  const [rec] = instances;
  rec.emit('start');
  rec.emit('end');
  assert.equal(input.value, 'Не менять');
  assert.deepEqual(drafts, []);
  assert.match(status.textContent, /реч|повтор|текст/iu);
});

test('dictation respects the existing composer length limit', async t => {
  const { button, input, instances } = fixture(t);
  input.maxLength = 12;
  input.value = 'Мой';
  button.click();
  await setImmediate();
  const [rec] = instances;
  rec.emit('start');
  rec.emit('result', speech('длинный запрос'));
  rec.emit('end');
  assert.equal(input.value.length, 12);
  assert.match(input.value, /^Мой /u);
});

test('permission denial leaves the typed draft and permits a fresh attempt', async t => {
  const { button, input, status, instances, drafts } = fixture(t);
  input.value = 'Набранный текст';
  button.click();
  await setImmediate();
  const [first] = instances;
  first.emit('error', { error: 'not-allowed' });
  first.emit('end');
  assert.match(status.textContent, /микрофон/iu);
  assert.equal(input.value, 'Набранный текст');
  assert.deepEqual(drafts, []);
  button.click();
  await setImmediate();
  assert.equal(instances.length, 2);
  assert.equal(instances[1].started, true);
});

test('editing during the language check or recording invalidates stale speech events', async t => {
  let resolve;
  const check = new Promise(done => { resolve = done; });
  const { button, input, instances, drafts } = fixture(t, { available: () => check });
  button.click();
  input.edit('Ручной ввод');
  resolve('available');
  await setImmediate();
  assert.ok(instances.every(rec => !rec.started));

  button.click();
  await setImmediate();
  const rec = instances.at(-1);
  assert.equal(rec.started, true);
  rec.emit('start');
  input.edit('Исправлено вручную');
  rec.emit('result', speech('устаревший результат'));
  rec.emit('end');
  assert.equal(input.value, 'Исправлено вручную');
  assert.deepEqual(drafts, []);
});

test('cancelling before the recognizer starts discards its pending results', async t => {
  const { button, input, voice, instances, drafts } = fixture(t);
  input.value = 'Начало черновика';
  button.click();
  await setImmediate();
  const [rec] = instances;
  assert.equal(rec.started, true);
  voice.cancel();
  assert.equal(rec.aborted, true);
  rec.emit('start');
  rec.emit('result', speech('текст после отмены'));
  rec.emit('end');
  assert.equal(input.value, 'Начало черновика');
  assert.deepEqual(drafts, []);
});

test('a second click while waiting for microphone startup stops or aborts the session', async t => {
  const { button, instances } = fixture(t);
  button.click();
  await setImmediate();
  const [rec] = instances;
  assert.equal(rec.started, true);
  button.click();
  if (!rec.aborted && !rec.stopped) rec.emit('start');
  assert.ok(rec.aborted || rec.stopped);
  rec.emit('end');
});

test('language model preparation requires explicit consent and does not start recording', async t => {
  let ready = false;
  let finishInstall;
  const installation = new Promise(resolve => { finishInstall = resolve; });
  const { button, input, setup, status, instances, installs } = fixture(t, {
    available: async () => ready ? 'available' : 'downloadable',
    install: async () => { await installation; ready = true; return true; },
  });
  input.value = 'Не отправлять';
  button.click();
  await setImmediate();
  assert.equal(setup.hidden, false);
  assert.deepEqual(installs, []);
  assert.ok(instances.every(rec => !rec.started));

  setup.click();
  button.click();
  assert.equal(setup.disabled, true);
  finishInstall();
  await setImmediate();
  assert.equal(installs.length, 1);
  assert.deepEqual(installs[0].langs, ['ru-RU']);
  assert.equal(installs[0].processLocally, true);
  assert.ok(instances.every(rec => !rec.started));
  assert.equal(input.value, 'Не отправлять');
  assert.match(status.textContent, /пакет подготовлен/iu);

  button.click();
  await setImmediate();
  assert.equal(instances.at(-1)?.started, true);
});
