(function () {
  'use strict';
  const ORDER_KEY = 'hs_bank_order';
  const ATTEMPT_KEY = 'hs_bank_attempt';
  const form = document.getElementById('bankOrderForm');
  const section = document.getElementById('bank-section');
  const fields = document.getElementById('bankCustomerFields');
  const addressFields = document.getElementById('bankAddressFields');
  const submit = document.getElementById('bankPlaceOrder');
  const details = document.getElementById('bankOrderDetails');
  const message = document.getElementById('bankMessage');
  let attempt = readSaved(ATTEMPT_KEY);
  let savedOrder = readSaved(ORDER_KEY);
  let order = null;
  let pendingBody = null;
  let busy = false;
  let restoring = false;

  function readSaved(key) {
    try { return JSON.parse(sessionStorage.getItem(key) || 'null'); }
    catch (error) { return null; }
  }
  function save(key, value) {
    try {
      if (value) sessionStorage.setItem(key, JSON.stringify(value));
      else sessionStorage.removeItem(key);
      return true;
    } catch (error) { return false; }
  }
  function paypalSelected() {
    return document.querySelector('input[name="paymentMethod"]:checked').value === 'paypal';
  }
  function selectBank() {
    document.querySelector('input[name="paymentMethod"][value="bank"]').checked = true;
  }
  function locked() { return busy || restoring || !!attempt || !!savedOrder || !!order; }
  function say(text, error) {
    message.textContent = text;
    message.classList.toggle('is-error', !!error);
  }
  function randomHex(bytes) {
    const values = new Uint8Array(bytes);
    crypto.getRandomValues(values);
    return Array.from(values, value => value.toString(16).padStart(2, '0')).join('');
  }
  async function fingerprint(body) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(body)));
    return Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('');
  }
  async function bankRequest(path, options) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch(API_BASE + path, Object.assign({}, options, { signal: controller.signal, cache: 'no-store' }));
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.ok !== true) {
        const error = new Error(typeof result.error === 'string' ? result.error : 'Your order could not be confirmed. Please retry.');
        error.status = response.status;
        error.code = result.code || '';
        throw error;
      }
      return result;
    } finally { clearTimeout(timeout); }
  }
  function customerDetails() {
    const value = id => document.getElementById(id).value.trim();
    const customer = { name: value('bankName'), email: value('bankEmail').toLowerCase(), phone: value('bankPhone') };
    const shippingType = attempt ? attempt.cartBody.shippingType : getCartState().body.shippingType;
    if (shippingType !== 'pickup') {
      customer.address = {
        line1: value('bankAddress1'), line2: value('bankAddress2'), city: value('bankCity'),
        region: value('bankRegion'), postalCode: value('bankPostalCode'), country: value('bankCountry')
      };
    }
    return customer;
  }
  function synchronize() {
    const bankSelected = !paypalSelected();
    section.classList.toggle('hidden', !bankSelected);
    document.getElementById('paypal-section').classList.toggle('hidden', bankSelected || !!order);
    document.getElementById('paymentMethods').disabled = checkoutBusy || paymentNeedsSupport || paymentCompleted || locked();
    if (order || savedOrder || restoring) return;
    const state = getCartState();
    const pickup = (attempt ? attempt.cartBody.shippingType : state.body.shippingType) === 'pickup';
    addressFields.classList.toggle('hidden', pickup);
    addressFields.disabled = pickup;
    fields.disabled = busy || !!pendingBody || checkoutBusy || paymentNeedsSupport || paymentCompleted;
    const issue = attempt ? '' : getOrderIssue(state);
    document.getElementById('bankReadiness').textContent = busy ? 'Preparing your order…' : issue;
    submit.disabled = busy || checkoutBusy || paymentNeedsSupport || paymentCompleted || !!issue;
    submit.textContent = busy ? 'Preparing your order…' : (attempt ? 'Retry the same order' : 'Place an order');
  }
  function updateCheckout() {
    updateControls(getCartState());
    synchronize();
  }
  function validateOrder(value) {
    if (!value || !/^\d{12}$/.test(String(value.reference)) || !['awaiting_transfer', 'transfer_reported', 'paid', 'cancelled'].includes(value.status)) {
      throw new Error('The server returned incomplete order details. Retry loading your order.');
    }
    moneyAmount(value.total);
    if (!value.bank || typeof value.bank.iban !== 'string' || typeof value.bank.accountHolder !== 'string') {
      throw new Error('The bank details could not be loaded. Retry before making a transfer.');
    }
    if (!value.shipping || !Array.isArray(value.items) || !value.items.length) throw new Error('Your order summary could not be loaded. Retry loading your order.');
    const subtotal = moneyAmount(value.subtotal);
    const discount = moneyAmount(value.discount || 0);
    const shipping = moneyAmount(value.shipping.amount);
    if (discount > subtotal || Math.round(Number(value.total) * 100) !== Math.round(subtotal * 100) - Math.round(discount * 100) + Math.round(shipping * 100)) {
      throw new Error('Your order total could not be verified. Retry loading your order.');
    }
    value.items.forEach(item => {
      if (!Number.isSafeInteger(item.quantity) || item.quantity < 1) throw new Error('Your order quantities could not be loaded.');
      moneyAmount(item.lineTotal);
    });
    return value;
  }
  function bankInstructions() {
    if (order && order.status === 'transfer_reported') return 'Your transfer is awaiting manual verification. Take a screenshot or save these order details.';
    if (order && order.status === 'paid') return 'Your payment has been confirmed. Keep this order number for your records.';
    if (order && order.status === 'cancelled') return 'Keep this order number and contact HS Nutrition if you need help with this cancelled order.';
    return 'Important: use your order number as the bank transfer reference. Take a screenshot or save these details before making your transfer.';
  }
  function showOrder(value, token, clearCart) {
    const sameCart = attempt && getCartState().signature === JSON.stringify(attempt.cartBody) && JSON.stringify(readCart()) === JSON.stringify(cart);
    order = validateOrder(value);
    savedOrder = { reference: String(order.reference), orderToken: token };
    const saved = save(ORDER_KEY, savedOrder);
    attempt = null;
    pendingBody = null;
    if (saved) save(ATTEMPT_KEY, null);
    selectBank();
    if (clearCart && sameCart) {
      try { localStorage.removeItem(CART_KEY); } catch (error) {}
      cart = [];
      clearCheckoutCoupon();
    }
    if (quoteController) quoteController.abort();
    quoteVersion++;
    clearCheckoutToken();
    document.querySelector('.checkout-card h1').textContent = 'Your Order';
    document.getElementById('shippingBox').classList.add('hidden');
    document.getElementById('couponBox').classList.add('hidden');
    document.getElementById('paymentMethods').classList.add('hidden');
    document.getElementById('bankOrderFormPanel').classList.add('hidden');
    document.getElementById('bankRestoreRetry').classList.add('hidden');
    document.getElementById('cartList').innerHTML = (order.items || []).map(item =>
      '<div class="item"><div class="item-title">' + escapeHTML(item.quantity) + ' × ' + escapeHTML(item.title) + '</div><div class="item-sub">' + fmtEUR(moneyAmount(item.lineTotal)) + '</div></div>'
    ).join('');
    document.getElementById('subtotalValue').textContent = fmtEUR(moneyAmount(order.subtotal));
    document.getElementById('shippingLabel').textContent = order.shipping.label || 'Shipping';
    document.getElementById('shippingValue').textContent = fmtEUR(moneyAmount(order.shipping.amount));
    document.getElementById('totalAmount').textContent = fmtEUR(moneyAmount(order.total));
    const discount = moneyAmount(order.discount || 0);
    document.getElementById('discountRow').classList.toggle('hidden', discount === 0);
    document.getElementById('discountLabel').textContent = 'Discount';
    document.getElementById('discountValue').textContent = '− ' + fmtEUR(discount);
    renderOrder();
    updateCheckout();
  }
  function renderOrder() {
    const reported = order.status === 'transfer_reported';
    const paid = order.status === 'paid';
    const cancelled = order.status === 'cancelled';
    const status = paid ? 'PAYMENT CONFIRMED' : (cancelled ? 'ORDER CANCELLED' : (reported ? 'TRANSFER REPORTED' : 'AWAITING BANK TRANSFER'));
    const heading = paid ? 'Thank you for your order' : (cancelled ? 'This order has been cancelled' : (reported ? 'Transfer reported' : 'Your order is ready'));
    const introduction = paid ? 'Your payment has been verified by HS Nutrition.' : (cancelled ? 'Please contact HS Nutrition if you need help with this order.' : (reported ? 'Our team will check your transfer and contact you shortly.' : 'Complete your bank transfer using the details below.'));
    const warningHeading = reported ? 'AWAITING MANUAL VERIFICATION' : (paid || cancelled ? 'KEEP YOUR ORDER NUMBER' : 'BANK TRANSFER REFERENCE — IMPORTANT');
    const amountLabel = reported || paid || cancelled ? 'Order total' : 'Amount to transfer';
    const bank = order.bank;
    const bankRow = (label, value) => value ? '<div><dt>' + label + '</dt><dd>' + escapeHTML(value) + '</dd></div>' : '';
    details.innerHTML =
      '<div class="bank-order-top"><span class="bank-order-label">' + status + '</span><h2>' + heading + '</h2><p class="bank-intro">' + introduction + '</p></div>' +
      (reported || paid ? '<div class="bank-thanks" role="status"><h3>Thank you for your purchase. We will contact you shortly.</h3><p>' + (paid ? 'Your payment has been confirmed.' : 'Your payment is awaiting manual verification.') + '</p></div>' : '') +
      '<div class="bank-order-card"><label class="bank-reference-label" for="bankOrderReference">Your order number</label>' +
      '<input class="bank-reference" id="bankOrderReference" readonly value="' + escapeHTML(order.reference) + '" aria-describedby="bankReferenceWarning">' +
      '<p class="bank-reference-warning" id="bankReferenceWarning"><strong>' + warningHeading + '</strong>' + bankInstructions() + '</p>' +
      '<dl class="bank-details"><div class="bank-amount"><dt>' + amountLabel + '</dt><dd>' + fmtEUR(order.total) + '</dd></div>' +
      bankRow('Account holder', bank.accountHolder) +
      '<div><dt>IBAN</dt><dd class="bank-iban-row"><input id="bankIban" class="bank-iban" aria-label="IBAN" readonly value="' + escapeHTML(bank.iban) + '"><button class="bank-copy" type="button" data-copy="bankIban">Copy IBAN</button></dd></div>' +
      bankRow('BIC / SWIFT', bank.bic) + bankRow('Account number', bank.accountNumber) + bankRow('National sort code', bank.nsc) + '</dl>' +
      '<div class="bank-order-actions"><button class="bank-secondary" type="button" data-copy="bankOrderReference">Copy order number</button><button class="bank-secondary" id="bankSaveDetails" type="button">Save order details</button></div>' +
      (!paid && !cancelled ? '<button class="bank-primary" id="bankTransferSent" type="button"' + (reported ? ' disabled' : '') + '>' + (reported ? 'Transfer reported' : 'I have made the transfer') + '</button><p class="bank-verification-note">Transfers are checked manually. Your payment is confirmed once HS Nutrition verifies that the funds have arrived.</p>' : '') +
      '<a class="bank-back-link" href="/">Continue shopping</a></div>';
    details.classList.remove('hidden');
    details.querySelectorAll('[data-copy]').forEach(button => button.addEventListener('click', () => copyValue(button.dataset.copy)));
    document.getElementById('bankSaveDetails').addEventListener('click', downloadDetails);
    const sent = document.getElementById('bankTransferSent');
    if (sent && !reported) sent.addEventListener('click', reportTransfer);
  }
  async function copyValue(id) {
    const input = document.getElementById(id);
    try {
      await navigator.clipboard.writeText(input.value);
      say(id === 'bankIban' ? 'IBAN copied.' : 'Order number copied. Use it as your bank transfer reference.');
    } catch (error) {
      input.focus();
      input.select();
      say('The number is selected. Copy it from the field above.');
    }
  }
  function downloadDetails() {
    const bank = order.bank;
    const awaiting = order.status === 'awaiting_transfer';
    const status = { awaiting_transfer: 'Awaiting bank transfer', transfer_reported: 'Transfer reported — awaiting manual verification', paid: 'Payment confirmed', cancelled: 'Order cancelled' }[order.status];
    const text = [
      'HS NUTRITION — BANK TRANSFER ORDER', '', 'Order number: ' + order.reference,
      'Order status: ' + status, (awaiting ? 'Amount to transfer: ' : 'Order total: ') + fmtEUR(order.total), 'Account holder: ' + bank.accountHolder,
      'IBAN: ' + bank.iban, 'BIC / SWIFT: ' + (bank.bic || ''),
      'Account number: ' + (bank.accountNumber || ''), 'National sort code: ' + (bank.nsc || ''),
      '', bankInstructions()
    ].join('\n');
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'HS-Nutrition-order-' + order.reference + '.txt';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    say(awaiting ? 'Your order details have been saved. Keep your order number for your bank transfer reference.' : 'Your order details have been saved. Keep your order number for your records.');
  }
  async function reportTransfer() {
    if (busy || !order || order.status !== 'awaiting_transfer') return;
    busy = true;
    const button = document.getElementById('bankTransferSent');
    button.disabled = true;
    button.textContent = 'Sending confirmation…';
    say('');
    try {
      const response = await bankRequest('/api/checkout/bank-orders/' + order.reference + '/transfer-sent', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderToken: savedOrder.orderToken })
      });
      order = validateOrder(response.order);
      renderOrder();
      details.focus();
    } catch (error) {
      say('Your transfer confirmation could not be saved. Retry this button to update the same order. Your order number is ' + order.reference + '.', true);
      button.disabled = false;
      button.textContent = 'I have made the transfer';
    } finally { busy = false; updateCheckout(); }
  }
  async function restoreOrder() {
    if (!savedOrder || restoring) return;
    restoring = true;
    selectBank();
    document.getElementById('bankOrderFormPanel').classList.add('hidden');
    say('Loading your saved order…');
    updateCheckout();
    try {
      const result = await bankRequest('/api/checkout/bank-orders/' + encodeURIComponent(savedOrder.reference), {
        headers: { 'X-Order-Token': savedOrder.orderToken }
      });
      showOrder(result.order, savedOrder.orderToken, false);
      say('');
    } catch (error) {
      say('We could not load order ' + savedOrder.reference + '. Retry loading your order before placing another one.', true);
      document.getElementById('bankRestoreRetry').classList.remove('hidden');
    } finally { restoring = false; updateCheckout(); }
  }
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy || order || savedOrder || paypalSelected() || checkoutBusy || paymentCompleted || paymentNeedsSupport) return;
    if (!attempt && getOrderIssue(getCartState())) { synchronize(); return; }
    if (!form.reportValidity()) return;
    busy = true;
    say('');
    updateCheckout();
    try {
      const cartBody = attempt ? attempt.cartBody : structuredClone(getCartState().body);
      const body = pendingBody || Object.assign({}, cartBody, { customer: customerDetails() });
      const signature = await fingerprint(body);
      if (attempt && signature !== attempt.fingerprint) {
        say('A previous order request is awaiting confirmation. Enter the same customer details as before to recover that order safely.', true);
        return;
      }
      if (!attempt) {
        attempt = { key: crypto.randomUUID ? crypto.randomUUID() : randomHex(24), orderToken: randomHex(32), fingerprint: signature, cartBody };
        if (!save(ATTEMPT_KEY, attempt)) {
          attempt = null;
          throw new Error('Your browser could not save this order request. Enable session storage and retry.');
        }
      }
      pendingBody = body;
      synchronize();
      const result = await bankRequest('/api/checkout/bank-orders', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': attempt.key },
        body: JSON.stringify(Object.assign({}, pendingBody, { orderToken: attempt.orderToken }))
      });
      showOrder(result.order, result.orderToken || attempt.orderToken, true);
      say('');
      details.focus();
    } catch (error) {
      if (!attempt || [400, 401, 403].includes(error.status)) {
        attempt = null;
        pendingBody = null;
        save(ATTEMPT_KEY, null);
        say(error.message, true);
      } else {
        say('We could not confirm whether your order was created. Use “Retry the same order” to recover it. Your details and order number will stay linked to the same request.', true);
      }
    } finally { busy = false; updateCheckout(); }
  });
  document.querySelectorAll('input[name="paymentMethod"]').forEach(input => input.addEventListener('change', updateCheckout));
  window.addEventListener('hs:checkout-state', synchronize);
  document.getElementById('bankRestoreRetry').addEventListener('click', restoreOrder);
  window.HSBankCheckout = { isLocked: locked, isPayPalSelected: paypalSelected, hasOrder: () => !!order };

  if (attempt && (!attempt.key || !/^[a-f0-9]{64}$/.test(attempt.orderToken || '') || !attempt.cartBody || !attempt.fingerprint)) {
    attempt = null;
    save(ATTEMPT_KEY, null);
  }
  if (savedOrder && (!/^\d{12}$/.test(String(savedOrder.reference)) || !/^[a-f0-9]{64}$/.test(savedOrder.orderToken || ''))) {
    savedOrder = null;
    save(ORDER_KEY, null);
  }
  if (attempt) {
    selectBank();
    const shippingValue = { pickup: 'pickup', no_tracked: '7', tracked: '10' }[attempt.cartBody.shippingType];
    const shippingInput = document.querySelector('input[name="checkoutShipping"][value="' + shippingValue + '"]');
    if (shippingInput) shippingInput.checked = true;
    say('A previous order request is awaiting confirmation. Re-enter the same customer details and retry the same order.', true);
  }
  updateCheckout();
  if (savedOrder) void restoreOrder();
})();
