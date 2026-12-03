/* ============================================================================
   Messliner — Universal Payment & Verification Engine (payment.js)
   Centralized, strictly server-verified payment initiator and verifier for bKash.
   Reusable across:
   1. SMS Balance Recharge (Admin / Manager)
   2. Messliner Pro Annual Pre-Order (Marketing / Pro Checkout)
   3. Member Add Money / Deposit (Member Portal)
   4. Shared Bill Payments (Member Portal)
   ============================================================================ */

const MesslinerPayment = {
  // Public Supabase client defaults (matches js/supabase-config.js so Vercel works without js/env.js)
  DEFAULT_SUPABASE_URL: "https://pgnjvtmofglkjplotrha.supabase.co",
  DEFAULT_SUPABASE_ANON_KEY: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InBnbmp2dG1vZmdsa2pwbG90cmhhIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODc0MTQxMzcsImV4cCI6MjEwMjk5MDEzN30.qqJR5ob2_3g-yRi0-_uOvgfemjMy6UuzjcKth5_QbC0",

  /**
   * Resolves public Supabase URL, Anon Key, and Edge Function endpoints
   * from window.__ENV__ with safe public fallbacks.
   */
  _getSupabaseConfig() {
    const env = (typeof window !== 'undefined' && window.__ENV__) ? window.__ENV__ : {};
    const supabaseUrl = (env.SUPABASE_URL || this.DEFAULT_SUPABASE_URL).replace(/\/+$/, '');
    const anonKey = env.SUPABASE_ANON_KEY || this.DEFAULT_SUPABASE_ANON_KEY;
    const createPaymentEndpoint = env.FUNCTIONS?.createPayment || `${supabaseUrl}/functions/v1/create-payment`;
    const verifyPaymentEndpoint = env.FUNCTIONS?.verifyPayment || `${supabaseUrl}/functions/v1/verify-payment`;
    return { supabaseUrl, anonKey, createPaymentEndpoint, verifyPaymentEndpoint };
  },

  /**
   * Universal Payment Initiator
   * @param {Object} options
   *   - amount: number (e.g. 100)
   *   - type: 'sms_recharge' | 'pro_preorder' | 'member_deposit' | 'bill_payment' | 'subscription_pro' | 'subscription_pay_as_you_go'
   *   - phone: string
   *   - diningId: string
   *   - callbackUrl: string (optional, defaults to callback.html)
   *   - metadata: object (name, email, messName, userId, billId)
   */
  async initiatePayment(options) {
    const amountVal = parseFloat(options.amount) || 0;
    if (amountVal <= 0) {
      throw new Error('Please specify a valid payment amount.');
    }

    const type = options.type || 'sms_recharge';
    const customerPhone = (options.phone && options.phone !== '01700000000')
      ? options.phone
      : (options.customerPhone && options.customerPhone !== '01700000000' ? options.customerPhone : '');
    const diningId = options.diningId || (typeof Messliner !== 'undefined' ? Messliner.state?.diningId : '') || localStorage.getItem('currentDiningId') || '';

    // Choose appropriate callback page
    let callbackURL = options.callbackUrl;
    if (!callbackURL) {
      let page = 'callback.html';
      if (type === 'pro_preorder') {
        page = 'preorder-callback.html';
      } else if (type === 'member_deposit' || type === 'bill_payment') {
        page = 'dashboard.html?bkashPayment=auto';
      }
      try {
        callbackURL = new URL(page, window.location.href).href;
      } catch (_) {
        callbackURL = window.location.origin + '/' + page;
      }
    }

    // Save pending transaction state in localStorage for post-redirect UI sync
    const pendingPayload = {
      type: type,
      amount: amountVal,
      phone: customerPhone,
      diningId: diningId,
      metadata: options.metadata || {},
      initiatedAt: Date.now(),
      invoiceNumber: 'INV-' + Date.now()
    };

    if (type === 'pro_preorder') {
      localStorage.setItem('ml_pending_pro_preorder', JSON.stringify({ ...pendingPayload, ...options.metadata }));
    } else if (type === 'member_deposit' || type === 'bill_payment') {
      localStorage.setItem('ml_pending_member_payment', JSON.stringify(pendingPayload));
      localStorage.setItem('ml_pending_bkash_recharge', JSON.stringify(pendingPayload));
    } else {
      localStorage.setItem('ml_pending_bkash_recharge', JSON.stringify(pendingPayload));
    }
    localStorage.setItem('ml_pending_universal_payment', JSON.stringify(pendingPayload));

    // Initiate via Official Supabase Edge Function (Keeps bKash AppSecret & Password 100% hidden)
    const { anonKey, createPaymentEndpoint } = this._getSupabaseConfig();

    try {
      const edgeRes = await fetch(createPaymentEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'apikey': anonKey,
          'Authorization': `Bearer ${anonKey}`
        },
        body: JSON.stringify({
          amount: amountVal.toFixed(2),
          customerPhone: customerPhone,
          merchantInvoiceNumber: pendingPayload.invoiceNumber,
          callbackURL: callbackURL,
          type: type,
          metadata: options.metadata || {}
        })
      });

      const edgeData = await edgeRes.json().catch(() => ({}));
      if (edgeRes.ok && edgeData && edgeData.bkashURL) {
        window.location.href = edgeData.bkashURL;
        return edgeData;
      }
      throw new Error(edgeData?.error || edgeData?.statusMessage || `Payment initiation failed (HTTP ${edgeRes.status}).`);
    } catch (edgeErr) {
      console.error('[MesslinerPayment] Create payment error:', edgeErr);
      throw edgeErr;
    }
  },

  /**
   * Universal Payment Verifier & Fulfiller
   * Strictly calls Official Serverless Edge Function to execute bKash payment & fulfill balances.
   * Client-side fallback fulfillment is intentionally disabled for security and anti-double-credit safety.
   */
  async verifyAndFulfill(params) {
    const { paymentID, trxID, type, amount, diningId, metadata, customerPhone } = params;

    if (!paymentID || paymentID.trim().length < 5) {
      return { success: false, error: 'Invalid or missing paymentID' };
    }

    const cleanPaymentId = paymentID.trim();
    const targetAmount = parseFloat(amount) || 0;
    const { anonKey, verifyPaymentEndpoint } = this._getSupabaseConfig();

    try {
      const edgeRes = await fetch(verifyPaymentEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'apikey': anonKey,
          'Authorization': `Bearer ${anonKey}`
        },
        body: JSON.stringify({
          paymentID: cleanPaymentId,
          trxID: trxID || '',
          diningId: diningId || '',
          amount: targetAmount,
          type: type || 'subscription_pro',
          customerPhone: customerPhone || '',
          metadata: metadata || {}
        })
      });

      const edgeData = await edgeRes.json().catch(() => ({}));
      if (edgeRes.ok && edgeData && edgeData.success) {
        return edgeData;
      }
      return {
        success: false,
        processing: Boolean(edgeData?.processing),
        error: edgeData?.error || `Server payment verification failed (HTTP ${edgeRes.status}).`
      };
    } catch (edgeErr) {
      console.error('[MesslinerPayment] Edge verification error:', edgeErr);
      return {
        success: false,
        error: 'Unable to reach payment verification server. Please check your connection and try again.'
      };
    }
  },

  /**
   * Restore / Recover an unfulfilled or dropped bKash payment via Server Edge Function
   */
  async restorePaymentByTrx(options = {}) {
    const { paymentID, trxID, phone, diningId, plan, billingCycle } = options;
    const targetId = (paymentID || trxID || '').trim();
    if (!targetId || targetId.length < 5) {
      throw new Error('Please specify a valid Payment ID or bKash TrxID.');
    }

    return this.verifyAndFulfill({
      paymentID: targetId,
      trxID: trxID || targetId,
      type: 'subscription_' + (plan || 'pro'),
      diningId: diningId || localStorage.getItem('currentDiningId') || '',
      customerPhone: phone || '',
      metadata: {
        plan: plan || 'pro',
        billingCycle: billingCycle || 'monthly',
        phone: phone || ''
      }
    });
  }
};

// Expose globally
window.MesslinerPayment = MesslinerPayment;
