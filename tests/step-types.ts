import { triggeredStep, Threadify } from '../index.js';
import type { Connection, ThreadInstance, StepResult } from '../index.js';
import { ThreadifyBrowser } from '../browser.js';
import type { Connection as BrowserConnection, StepScope } from '../browser.js';

declare const thread: ThreadInstance;
declare const connection: Connection;
declare const browser: BrowserConnection;

const syncValue: Promise<number> = thread.step('count', () => 42);
const payment: Promise<{ id: string }> = connection.step('order:1', 'pay', async ctx => {
  ctx.thread({ label: 'Order', rulebook: 'orders' });
  ctx.idempotencyKey('p1');
  ctx.serviceName('payments');
  ctx.waitFor({ timeout: 5000 });
  const id = await ctx.step('provider', child => {
    child.addContext({ currency: 'GBP' });
    child.success('Captured');
    return 'p1';
  });
  ctx.addContext({ paymentId: id });
  return { id };
});
const inBrowser: Promise<boolean> = browser.step({ threadId: 'id' }, 'click', ctx => {
  ctx.failed('Declined');
  return false;
});
const scoped: Promise<StepScope> = thread.step('confirm', ctx => ctx);
const report: Promise<StepResult | undefined> = scoped.then(ctx => ctx.result);

// @ts-expect-error Step callbacks are required.
thread.step('pay');
// @ts-expect-error Manual reports are removed.
connection.record('key', 'pay');
// @ts-expect-error A thread ID cannot carry creation options.
connection.step({ threadId: 'id' }, 'pay', ctx => ctx.thread({ label: 'Order' }));
// @ts-expect-error Custom outcomes belong inside the callback.
thread.step('pay', () => 42, { success: 'Paid' });
// @ts-expect-error Children cannot start another level.
thread.step('pay', ctx => ctx.step('check', child => child.step('nested', () => {})));

const receipt = triggeredStep<{ orderId: string }>('send_receipt', {
  async run(ctx) {
    ctx.addContext({ orderId: ctx.input.orderId });
    ctx.success('Sent');
    return { sent: true };
  },
});
Threadify.connect('https://engine.test', 'key', 'orders', { steps: [receipt] });
// @ts-expect-error A triggered step requires an options object with run.
triggeredStep('missing');
// @ts-expect-error triggerOnly was removed; triggeredStep is always Engine-dispatched.
triggeredStep('legacy', { triggerOnly: true, run: () => {} });
// @ts-expect-error The transport option was removed.
Threadify.connect('https://engine.test', 'key', 'orders', { transport: 'websocket' });
// @ts-expect-error The transport option was removed.
Threadify.create({ engineUrl: 'https://engine.test', apiKey: 'key', transport: 'grpc' });
// @ts-expect-error The transport option was removed.
ThreadifyBrowser.connect('https://engine.test', { transport: 'websocket', getAccessToken: () => ({ token: 'tfb_1', expires_at: '' }) });
