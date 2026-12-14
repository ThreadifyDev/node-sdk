import { Threadify } from '@threadify/sdk';

/**
 * Customer Checkout Flow Example
 * 
 * Instruments a complete checkout thread with 5 steps:
 * 1. validate_cart
 * 2. check_inventory
 * 3. process_payment
 * 4. generate_shipping_label
 * 5. send_confirmation
 *
 * Uses addRefs to attach a customerId for cross-system lookup.
 */

async function runCheckout(connection, customerId, orderId) {
  // Create or resume the checkout using the application order ID.
  const thread = await connection.thread(orderId, { label: "Checkout Thread" });
  console.log('Thread resolved:', thread.threadId);

  // Attach external references for support and CRM lookups.
  await thread.addRefs({
    customerId: customerId,
    order_id: orderId,
  });

  await thread.step('validate_cart', ctx => {
    ctx.addContext({ items: 3, total: 249.97, currency: 'USD' });
  });

  await thread.step('check_inventory', ctx => {
    ctx.addContext({ sku_count: 3, warehouse: 'US-EAST-1' });
    return checkInventory();
  });

  const payment = await thread.step('process_payment', async ctx => {
    ctx.addContext({ amount: 249.97, method: 'card', last4: '4242' });
    const result = await ctx.step('authorize', () => processPayment(249.97));
    ctx.success('Payment collected');
    return result;
  });
  await thread.addRefs({ stripe_payment_id: payment.id });

  await thread.step('generate_shipping_label', async ctx => {
    const label = await generateShippingLabel();
    ctx.addContext({ carrier: 'UPS', tracking: label.trackingNumber });
  });

  // A notification failure should not prevent checkout completion.
  try {
    await thread.step('send_confirmation', ctx => {
      ctx.addContext({ channel: 'email', template: 'order_confirmed' });
      return sendConfirmationEmail(customerId);
    });
  } catch (error) {
    console.warn('Could not complete the confirmation step', error);
  }

  console.log('Checkout complete:', thread.threadId);
  await thread.complete();
  return thread.threadId;
}

// --- Stub functions (replace with real implementations) ---

async function checkInventory() {
  // Simulate inventory check
  return { available: true };
}

async function processPayment(amount) {
  // Simulate Stripe charge
  return { id: `pi_${Math.random().toString(36).slice(2, 14)}`, status: 'succeeded' };
}

async function generateShippingLabel() {
  // Simulate UPS label generation
  return { trackingNumber: `1Z${Math.random().toString(36).slice(2, 10).toUpperCase()}` };
}

async function sendConfirmationEmail(customerId) {
  // Simulate email service call
  return { sent: true };
}

// Keep one connection open for the lifetime of the application.
const connection = await Threadify.connect(
  process.env.THREADIFY_ENGINE_URL || 'http://localhost:8081',
  process.env.THREADIFY_API_KEY,
  'checkout-service'
);
try {
  const threadId = await runCheckout(connection, 'cust_abc123xyz', `ORD-${Date.now()}`);
  console.log('Done. View thread:', threadId);
} finally {
  await connection.close();
}
