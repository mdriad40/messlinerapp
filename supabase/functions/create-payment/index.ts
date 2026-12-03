// Supabase Edge Function: create-payment
// Official bKash Tokenized Checkout API (v1.2.0-beta)
// Server-Side Payment Initiator — Keeps credentials 100% hidden and secure.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders } from "../_shared/cors.ts";

const BKASH_BASE_URL = (Deno.env.get("BKASH_BASE_URL") || "https://tokenized.pay.bka.sh/v1.2.0-beta").replace(/\/+$/, "");
const BKASH_APP_KEY = Deno.env.get("BKASH_APP_KEY") || "";
const BKASH_APP_SECRET = Deno.env.get("BKASH_APP_SECRET") || "";
const BKASH_USERNAME = Deno.env.get("BKASH_USERNAME") || "";
const BKASH_PASSWORD = Deno.env.get("BKASH_PASSWORD") || "";

const ADMIN_SUPABASE_URL = Deno.env.get("ADMIN_SUPABASE_URL") || "https://cvhpuuqwvfhorsuslcel.supabase.co";
const ADMIN_SUPABASE_ANON_KEY = Deno.env.get("ADMIN_SUPABASE_ANON_KEY") || "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImN2aHB1dXF3dmZob3JzdXNsY2VsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTE0Njg5NzYsImV4cCI6MjEwNzA0NDk3Nn0.aUyPb0395ZOYjTrRO-mEOtCa7ut_pxF6aPJPgcCI31E";

function isTrustedCallbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    const extraHosts = (Deno.env.get("ALLOWED_CALLBACK_HOSTS") || "")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean);

    if (
      host === "messliner.com" ||
      host.endsWith(".messliner.com") ||
      host.endsWith(".vercel.app") ||
      host.endsWith(".netlify.app") ||
      host === "localhost" ||
      host === "127.0.0.1" ||
      extraHosts.includes(host)
    ) {
      return true;
    }
    return false;
  } catch (_) {
    return false;
  }
}

async function resolveServerSubscriptionAmount(type: string, metadata: any): Promise<number | null> {
  if (!type || (!type.startsWith("subscription") && type !== "pro_preorder")) {
    return null;
  }

  let proMonthlyRate = 60;
  let proYearlyRate = 499;
  let paygoMonthlyRate = 2.49;
  let paygoYearlyRate = 29.99;

  try {
    const adminSupabase = createClient(ADMIN_SUPABASE_URL, ADMIN_SUPABASE_ANON_KEY);
    const { data: plansRows, error: plansErr } = await adminSupabase
      .from("subscription_plans")
      .select("*")
      .order("updated_at", { ascending: false })
      .limit(1);

    if (!plansErr && plansRows && plansRows.length > 0) {
      const cfg = plansRows[0];
      if (cfg.pro_monthly_rate !== undefined && cfg.pro_monthly_rate !== null) proMonthlyRate = parseFloat(cfg.pro_monthly_rate);
      if (cfg.pro_yearly_rate !== undefined && cfg.pro_yearly_rate !== null) proYearlyRate = parseFloat(cfg.pro_yearly_rate);
      if (cfg.paygo_monthly_rate !== undefined && cfg.paygo_monthly_rate !== null) paygoMonthlyRate = parseFloat(cfg.paygo_monthly_rate);
      if (cfg.paygo_yearly_rate !== undefined && cfg.paygo_yearly_rate !== null) paygoYearlyRate = parseFloat(cfg.paygo_yearly_rate);
    }
  } catch (_) {}

  const plan = metadata?.plan === "pay_as_you_go" ? "pay_as_you_go" : "pro";
  const billingCycle = (metadata?.billingCycle || (type === "pro_preorder" ? "yearly" : "monthly")).toLowerCase() === "yearly" ? "yearly" : "monthly";

  if (plan === "pro") {
    return billingCycle === "yearly" ? proYearlyRate : proMonthlyRate;
  }

  const rawMembers = parseInt(String(metadata?.membersCount || metadata?.membersLimit || 25));
  const clampedMembers = Math.max(25, Math.min(200, isNaN(rawMembers) ? 25 : rawMembers));
  return billingCycle === "yearly"
    ? Math.round(clampedMembers * paygoYearlyRate)
    : Math.round(clampedMembers * paygoMonthlyRate);
}

async function grantToken(): Promise<string> {
  if (!BKASH_APP_KEY || !BKASH_APP_SECRET || !BKASH_USERNAME || !BKASH_PASSWORD) {
    throw new Error("Missing bKash credentials in Supabase environment secrets (BKASH_APP_KEY, BKASH_APP_SECRET, BKASH_USERNAME, BKASH_PASSWORD)");
  }

  const tokenRes = await fetch(`${BKASH_BASE_URL}/tokenized/checkout/token/grant`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Accept": "application/json",
      "username": BKASH_USERNAME,
      "password": BKASH_PASSWORD
    },
    body: JSON.stringify({
      app_key: BKASH_APP_KEY,
      app_secret: BKASH_APP_SECRET
    })
  });

  const tokenData = await tokenRes.json();
  if (!tokenRes.ok || !tokenData.id_token) {
    const errMsg = tokenData.statusMessage || tokenData.errorMessage || "Failed to grant bKash token";
    throw new Error(`bKash Token Grant Failed: ${errMsg} (Status: ${tokenRes.status})`);
  }

  return tokenData.id_token;
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    if (req.method !== "POST") {
      return new Response(
        JSON.stringify({ error: "Method not allowed" }),
        { status: 405, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const body = await req.json();
    const { amount, customerPhone, merchantInvoiceNumber, callbackURL, type, metadata } = body;

    let numAmount = parseFloat(String(amount)) || 0;
    if (!Number.isFinite(numAmount) || numAmount <= 0 || numAmount > 500000) {
      return new Response(
        JSON.stringify({ error: "Invalid payment amount" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    if (!callbackURL || typeof callbackURL !== "string" || !isTrustedCallbackUrl(callbackURL)) {
      return new Response(
        JSON.stringify({ error: "Valid, trusted callbackURL is required" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // Enforce server-side subscription price to prevent client-side amount tampering
    if (type && (type.startsWith("subscription") || type === "pro_preorder")) {
      const serverPrice = await resolveServerSubscriptionAmount(type, metadata || {});
      if (serverPrice !== null && serverPrice > 0) {
        if (numAmount < serverPrice - 1) {
          return new Response(
            JSON.stringify({ error: `Invalid subscription amount. Required: ৳${serverPrice.toFixed(2)}` }),
            { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }
        numAmount = serverPrice;
      }
    }

    // 1. Grant bKash Bearer Token
    const idToken = await grantToken();

    // 2. Call bKash Create Payment
    const invoiceNo = merchantInvoiceNumber || "INV-" + Date.now();
    const createRes = await fetch(`${BKASH_BASE_URL}/tokenized/checkout/create`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "Authorization": idToken,
        "X-APP-Key": BKASH_APP_KEY
      },
      body: JSON.stringify({
        mode: "0011",
        payerReference: invoiceNo,
        callbackURL: callbackURL,
        amount: numAmount.toFixed(2),
        currency: "BDT",
        intent: "sale",
        merchantInvoiceNumber: invoiceNo
      })
    });

    const createData = await createRes.json();

    if (!createRes.ok || (createData.statusCode && createData.statusCode !== "0000")) {
      const msg = createData.statusMessage || createData.errorMessage || "bKash checkout create failed";
      return new Response(
        JSON.stringify({ error: msg, raw: createData }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // Returns bkashURL, paymentID, statusCode, statusMessage
    return new Response(
      JSON.stringify(createData),
      {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      }
    );
  } catch (err: any) {
    return new Response(
      JSON.stringify({ error: err.message || "Failed to initiate payment with official bKash" }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
