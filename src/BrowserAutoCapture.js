const DEFAULT_EVENTS = ['click', 'submit', 'change'];
const MARKED = '[data-threadify-step]';

function elementFrom(event) {
  const path = event.composedPath?.() || [event.target];
  return path.find(node => node?.nodeType === 1) || null;
}

/** The marked element an event belongs to. Unmarked elements are never recorded. */
function markedElement(target, type, boundary) {
  let element = null;
  if (type === 'submit') element = target.closest?.(`form${MARKED}`) || null;
  else if (type === 'change') element = target.closest?.(`input${MARKED}, select${MARKED}, textarea${MARKED}`) || null;
  else if (type === 'click') {
    element = target.closest?.(MARKED) || null;
    // Forms and fields record on submit and change, not when clicked.
    if (element?.matches?.('form, input:not([type="button"]):not([type="submit"]), select, textarea')) element = null;
  }
  if (!element || !(element === boundary || boundary.contains?.(element))) return null;
  return element;
}

function contextFrom(element, boundary, type) {
  const context = {};
  for (let node = element; node?.nodeType === 1; node = node.parentElement) {
    for (const attribute of node.attributes || []) {
      if (!attribute.name.startsWith('data-threadify-context-')) continue;
      const key = attribute.name.slice('data-threadify-context-'.length).replaceAll('-', '_');
      if (key && context[key] === undefined && Object.keys(context).length < 32) context[key] = attribute.value.slice(0, 512);
    }
    if (node === boundary) break;
  }
  const inputs = type === 'submit' ? element.querySelectorAll?.('[data-threadify-context]') || [] : [element];
  for (const input of inputs) {
    const key = input.getAttribute?.('data-threadify-context');
    if (!key || !/^[a-zA-Z][\w.-]{0,127}$/.test(key) || ['password', 'file'].includes(input.type) || Object.keys(context).length >= 32) continue;
    context[key] = String(input.value ?? '').slice(0, 512);
  }
  return context;
}

/**
 * Records steps for elements marked with data-threadify-step, the declarative
 * form of a step callback. Everything else on the page is ignored.
 */
export class BrowserAutoCapture {
  constructor({ thread, root = globalThis.document, events = DEFAULT_EVENTS, onError, onRecorded } = {}) {
    if (!thread || typeof thread.step !== 'function') throw new TypeError('A Threadify thread is required');
    if (!root || typeof root.addEventListener !== 'function') throw new TypeError('A DOM root is required');
    if (!Array.isArray(events) || events.some(event => !DEFAULT_EVENTS.includes(event))) throw new TypeError('Unsupported browser event');
    this.thread = thread;
    this.root = root;
    this.onError = onError;
    this.onRecorded = onRecorded;
    this.scopes = [];
    this.events = [...new Set(events)];
    this.listener = event => this._captureEvent(event);
    for (const event of this.events) root.addEventListener(event, this.listener);
  }

  /** Record a component's marked elements on its own thread. Nearest scope wins. */
  scope(root, { thread } = {}) {
    if (!root || !this.root.contains?.(root)) throw new TypeError('Component root must be inside the capture root');
    if (thread !== undefined && typeof thread?.step !== 'function') throw new TypeError('Invalid component thread');
    const scope = { root, thread: thread || this.thread };
    this.scopes.push(scope);
    return () => { const i = this.scopes.indexOf(scope); if (i >= 0) this.scopes.splice(i, 1); };
  }

  _captureEvent(event) {
    const target = elementFrom(event);
    if (!target || !this.root.contains?.(target)) return;
    let scope = null;
    for (let node = target; node && node !== this.root; node = node.parentElement) {
      scope = this.scopes.find(item => item.root === node);
      if (scope) break;
    }
    const boundary = scope?.root || this.root;
    const element = markedElement(target, event.type, boundary);
    if (!element) return;
    const step = element.getAttribute?.('data-threadify-step')?.trim();
    if (!step) return;
    const context = contextFrom(element, boundary, event.type);
    const path = globalThis.location?.pathname || '';
    const activeThread = scope?.thread || this.thread;
    Promise.resolve()
      .then(() => activeThread.step(step, ctx => { ctx.addContext(context); return ctx; }))
      .then(ctx => this.onRecorded?.({ step, context, eventType: event.type, path, result: ctx.result }))
      .catch(error => this.onError?.(error));
  }

  stop() {
    for (const event of this.events) this.root.removeEventListener(event, this.listener);
    this.scopes.length = 0;
  }
}
