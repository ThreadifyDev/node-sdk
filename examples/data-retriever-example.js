import { Threadify } from '@threadify/sdk';

// Run customer-checkout-example.js first, then pass its printed thread ID as argv[2].
const threadId = process.argv[2];
if (!threadId) throw new Error('Usage: node examples/data-retriever-example.js <thread-id>');

const connection = await Threadify.connect(
  process.env.THREADIFY_ENGINE_URL || 'http://localhost:8081',
  process.env.THREADIFY_API_KEY,
  'data-retriever-service'
);

try {
  const thread = await connection.getThread(threadId);
  console.log('Thread:', thread.id, thread.status, thread.rulebookName);
  const { order_id: orderId, customerId } = thread.refs ?? {};
  if (orderId) {
    const order = await connection.getThreadByRef({ order_id: orderId });
    console.log('Order thread:', order?.id);
  }
  if (customerId) {
    const orders = await connection.getThreadsByRef({ customerId }, { limit: 10 });
    console.log('Recent customer threads:', orders.map(order => order.id));
  }

  for (const step of await thread.steps()) {
    console.log(step.stepName, step.status, step.retryCount);
  }

  // The lookup returns an array even when only one step matches.
  const [payment] = await thread.steps('process_payment');
  if (payment) {
    const startAt = new Date(Date.now() - 86400000).toISOString();
    const history = await payment.history({ startAt, limit: 50, activityType: 'step_recorded' });
    console.log('Payment attempts in the last day:', history.length);
    const substeps = await payment.subSteps();
    console.log('Payment substeps:', substeps);
    if (!history.length || !substeps.length) {
      console.log('History and substeps are archived asynchronously. For a new checkout, try again in a few seconds.');
    }
  }

  const failures = await thread.steps(undefined, { status: 'failed' });
  for (const step of failures) {
    console.log('Failed step:', step.stepName, await step.history({ limit: 5 }));
  }
  for (const result of await thread.validationResults({ limit: 10 })) {
    console.log('Validation:', result.stepName, result.overallStatus);
  }
} finally {
  await connection.close();
}
