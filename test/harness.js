/**
 * @file harness.js
 * @brief Loads the real background.js and content.js into vm contexts with fake chrome APIs and a minimal DOM.
 */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const TWEET_ID = '1850000000000000000';

function runFile(context, file) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), context, { filename: file });
}

// chrome.storage returns object keys sorted, not in insertion order.
function sortKeys(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]));
}

function createStorageArea() {
  const data = {};
  return {
    data,
    async get(keys) {
      return sortKeys(structuredClone(keys === null ? data : { ...keys, ...data }));
    },
    async set(values) {
      Object.assign(data, structuredClone(values));
    }
  };
}

// outcomes maps a media ID to what its download does:
// 'complete' | 'hold' | 'complete_before_id' | { error } (interrupted) | { reject } (never starts)
function createBrowser(outcomes = {}) {
  const sync = createStorageArea();
  const session = createStorageArea();
  const downloads = new Map();
  let worker = null;
  let nextId = 1;
  let countWriteFault = null;

  function emitState(id, state, error) {
    const item = downloads.get(id);
    const previous = item.state;
    Object.assign(item, { state, error });
    const delta = { id, state: { previous, current: state } };
    if (error) delta.error = { current: error };
    if (!worker) startWorker();
    worker.onChanged.forEach((listener) => listener(delta));
  }

  function startWorker() {
    const instance = { onMessage: [], onChanged: [] };
    // Code of a stopped worker must not run on, so its storage calls never return.
    const whileRunning = (area) => ({
      get: (keys) => (worker === instance ? area.get(keys) : new Promise(() => {})),
      set: (values) => (worker === instance ? area.set(values) : new Promise(() => {}))
    });
    const syncArea = whileRunning(sync);
    const writeSync = syncArea.set;
    syncArea.set = async (values) => {
      if (!countWriteFault || !('downloadCount' in values)) return writeSync(values);
      const fault = countWriteFault;
      countWriteFault = null;
      if (fault === 'rejected') throw new Error('MAX_WRITE_OPERATIONS_PER_MINUTE');
      if (fault === 'stopped after') await writeSync(values);
      worker = null;
      return new Promise(() => {});
    };
    const event = (listeners) => ({ addListener: (listener) => listeners.push(listener) });
    const context = vm.createContext({
      URL,
      Set,
      crypto,
      console: { ...console, warn() {}, error() {} },
      importScripts: (file) => runFile(context, file),
      chrome: {
        storage: { sync: syncArea, session: whileRunning(session) },
        runtime: { onInstalled: event([]), onMessage: event(instance.onMessage) },
        downloads: {
          onChanged: event(instance.onChanged),
          async search({ id }) {
            return downloads.has(id) ? [{ ...downloads.get(id) }] : [];
          },
          async download({ url, filename }) {
            const outcome = outcomes[url.match(/media\/([\w-]+)/)[1]] ?? 'complete';
            if (outcome.reject) throw new Error(outcome.reject);
            // A download call of a stopped worker never reaches its continuation.
            if (outcome === 'never_starts') return new Promise(() => {});
            const id = nextId++;
            downloads.set(id, { id, filename, state: 'in_progress' });
            if (outcome === 'complete_before_id') emitState(id, 'complete');
            if (outcome === 'complete') setImmediate(() => emitState(id, 'complete'));
            if (outcome.error) setImmediate(() => emitState(id, 'interrupted', outcome.error));
            return id;
          }
        }
      }
    });
    runFile(context, 'background.js');
    worker = instance;
  }

  return {
    sync,
    session,
    downloads,
    emitState,
    stopWorker() {
      worker = null;
    },
    // The next write of the counter: 'stopped before' | 'stopped after' (worker shutdown) | 'rejected'.
    failNextCountWrite(fault) {
      countWriteFault = fault;
    },
    messageCount: 0,
    sendMessage(message) {
      this.messageCount += 1;
      if (!worker) startWorker();
      return new Promise((resolve) => {
        worker.onMessage.forEach((listener) =>
          listener(structuredClone(message), {}, (response) => resolve(structuredClone(response)))
        );
      });
    }
  };
}

class FakeElement {
  constructor() {
    this.children = [];
    this.dataset = {};
    this.listeners = {};
    this.className = '';
    this.textContent = '';
    this.title = '';
    this.nodeType = 1;
    this.isConnected = true;
  }

  setAttribute() {}

  addEventListener(type, listener) {
    this.listeners[type] = listener;
  }

  appendChild(child) {
    this.children.push(child);
  }

  querySelector(selector) {
    return this.children
      .map((child) => (`.${child.className}` === selector ? child : child.querySelector(selector)))
      .find(Boolean) ?? null;
  }
}

// Renders one tweet with the given media IDs and returns its real download button.
function openTweet(browser, mediaIds) {
  const timers = [];
  const actionBar = new FakeElement();
  const findInBar = actionBar.querySelector.bind(actionBar);
  actionBar.querySelector = (selector) => (selector === '[data-testid="reply"]' ? {} : findInBar(selector));

  const article = new FakeElement();
  const link = {
    parentElement: article,
    getAttribute: () => `/user/status/${TWEET_ID}`,
    querySelector: () => ({})
  };
  const images = mediaIds.map((id) => ({
    parentElement: article,
    src: `https://pbs.twimg.com/media/${id}?format=jpg&name=small`
  }));
  actionBar.parentElement = article;
  article.querySelectorAll = (selector) =>
    ({
      'a[href*="/status/"]': [link],
      'img[src*="pbs.twimg.com/media/"]': images,
      'div[role="group"]': [actionBar]
    })[selector] ?? [];

  const context = vm.createContext({
    URL,
    console: { ...console, warn() {} },
    Node: { ELEMENT_NODE: 1 },
    MutationObserver: class {
      observe() {}
    },
    window: { addEventListener() {}, location: { pathname: '/' } },
    document: {
      body: new FakeElement(),
      addEventListener() {},
      createElement: () => new FakeElement(),
      querySelectorAll: (selector) => (selector === 'article[data-testid="tweet"]' ? [article] : [])
    },
    requestAnimationFrame() {},
    setInterval() {},
    // Short waits (result polling) run for real but fast; the longer ones reset the button and are fired by the test.
    setTimeout(callback, delay) {
      // unref: a failed test must not keep the process alive through endless polling.
      if (delay <= 1000) return setTimeout(callback, 1).unref();
      timers.push(callback);
      return callback;
    },
    clearTimeout(timer) {
      if (timers.includes(timer)) timers.splice(timers.indexOf(timer), 1);
      else clearTimeout(timer);
    },
    chrome: {
      runtime: { id: 'test', sendMessage: (message) => browser.sendMessage(message) },
      storage: { sync: browser.sync, onChanged: { addListener() {} } }
    }
  });
  runFile(context, 'settings_common.js');
  runFile(context, 'content.js');

  const button = actionBar.querySelector('.x-img-dl-btn');
  return {
    get state() {
      return button.dataset.state;
    },
    get label() {
      return button.querySelector('.x-img-dl-count').textContent;
    },
    get title() {
      return button.title;
    },
    removeFromPage() {
      button.isConnected = false;
    },
    click() {
      button.listeners.click({ preventDefault() {}, stopPropagation() {} });
    },
    fireResetTimers() {
      timers.splice(0).forEach((callback) => callback());
    }
  };
}

async function waitFor(condition, what) {
  const deadline = Date.now() + 2000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

module.exports = { createBrowser, openTweet, waitFor };
