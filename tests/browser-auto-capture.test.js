import assert from 'node:assert/strict';
import test from 'node:test';
import { BrowserAutoCapture } from '@threadify/sdk/browser';

class Element {
  constructor(tagName, parentElement = null, attrs = {}) {
    this.nodeType = 1;
    this.tagName = tagName.toUpperCase();
    this.parentElement = parentElement;
    this.attrs = attrs;
    this.attributes = Object.entries(attrs).map(([name, value]) => ({ name, value }));
    this.id = attrs.id || '';
    this.type = attrs.type;
    this.listeners = new Map();
  }
  getAttribute(name) { return this.attrs[name] ?? null; }
  contains(other) { for (let node = other; node; node = node.parentElement) if (node === this) return true; return false; }
  // Enough of CSS for the selectors auto-capture uses: tag, [attr], tag[attr] and the button :not() guard.
  matches(selector) { return selector.split(',').some(raw => {
    const part = raw.trim();
    const attr = part.match(/\[([\w-]+)\]$/)?.[1];
    const tag = part.replace(/:not\([^)]*\)/g, '').replace(/\[[\w-]+\]$/, '');
    if (tag && this.tagName.toLowerCase() !== tag) return false;
    if (attr && this.getAttribute(attr) === null) return false;
    if (part.includes(':not(') && ['button', 'submit'].includes(this.type)) return false;
    return Boolean(tag || attr);
  }); }
  closest(selector) { for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node; return null; }
  querySelectorAll() { return []; }
  addEventListener(name, callback) { this.listeners.set(name, callback); }
  removeEventListener(name) { this.listeners.delete(name); }
  fire(type, target) { this.listeners.get(type)?.({ type, target, composedPath: () => [target] }); }
}

function recordingThread(calls, label = 'root') {
  return { step: async (name, fn) => fn({
    addContext(context) { calls.push({ thread: label, name, context }); },
    result: { stepId: name },
  }) };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('auto capture records only elements marked with data-threadify-step', async () => {
  const calls = [];
  const root = new Element('main');
  const component = new Element('section', root, { 'data-threadify-context-order-id': '42' });
  const marked = new Element('button', component, { 'data-threadify-step': 'order_placed' });
  const label = new Element('span', marked);
  const unmarked = new Element('button', component, { id: 'help' });
  const link = new Element('a', root, { href: '/docs' });
  const recorded = [];
  const capture = new BrowserAutoCapture({ thread: recordingThread(calls), root, onRecorded: event => recorded.push(event) });

  root.fire('click', unmarked);
  root.fire('click', link);
  root.fire('click', label);
  await flush();

  assert.deepEqual(calls, [{ thread: 'root', name: 'order_placed', context: { order_id: '42' } }]);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].result.stepId, 'order_placed');
  assert.equal(recorded[0].step, 'order_placed');
  assert.equal(recorded[0].eventType, 'click');

  capture.stop();
  root.fire('click', marked);
  await flush();
  assert.equal(calls.length, 1);
});

test('marked forms record on submit and marked fields on change, never on click', async () => {
  const calls = [];
  const root = new Element('main');
  const form = new Element('form', root, { 'data-threadify-step': 'address_submitted' });
  const field = new Element('select', form, { 'data-threadify-step': 'delivery_slot_chosen' });
  const capture = new BrowserAutoCapture({ thread: recordingThread(calls), root });

  root.fire('click', form);
  root.fire('click', field);
  root.fire('change', field);
  root.fire('submit', form);
  await flush();

  assert.deepEqual(calls.map(call => call.name), ['delivery_slot_chosen', 'address_submitted']);
  capture.stop();
});

test('a scope records its marked elements on its own thread until removed', async () => {
  const calls = [];
  const root = new Element('main');
  const component = new Element('section', root);
  const marked = new Element('button', component, { 'data-threadify-step': 'quote_requested' });
  const capture = new BrowserAutoCapture({ thread: recordingThread(calls), root });
  const remove = capture.scope(component, { thread: recordingThread(calls, 'component') });

  root.fire('click', marked);
  await flush();
  remove();
  root.fire('click', marked);
  await flush();

  assert.deepEqual(calls.map(call => call.thread), ['component', 'root']);
  capture.stop();
});

test('auto capture needs a thread that can record steps', () => {
  const root = new Element('main');
  assert.throws(() => new BrowserAutoCapture({ thread: {}, root }), /thread is required/);
  const capture = new BrowserAutoCapture({ thread: recordingThread([]), root });
  assert.throws(() => capture.scope(new Element('section', root), { thread: {} }), /Invalid component thread/);
  capture.stop();
});
