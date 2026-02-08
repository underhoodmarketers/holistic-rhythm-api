import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import Stripe from "stripe";
import { createClient } from "@supabase/supabase-js";

dotenv.config();

const app = express();

// IMPORTANT: Stripe webhook needs raw body. So we add JSON parser AFTER webhook route.
app.use(cors({ origin: true }));

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
  apiVersion: "2024-06-20",
});

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// ----------------------------
// Health check
// ----------------------------
app.get("/health", (req, res) => res.json({ ok: true }));

// ----------------------------
// Create PaymentIntent (one-time) for a package
// App will call this, then show PaymentSheet using client_secret
// ----------------------------
app.use(express.json());

app.post("/payments/create-intent", async (req, res) => {
  try {
    const { profile_id, package_id } = req.body;
    if (!profile_id || !package_id) {
      return res.status(400).json({ error: "Missing profile_id or package_id" });
    }

    // Load package
    const { data: pkg, error: pkgErr } = await supabase
      .from("packages")
      .select("*")
      .eq("id", package_id)
      .single();

    if (pkgErr || !pkg) {
      return res.status(404).json({ error: "Package not found" });
    }

    // Load profile (for email)
    const { data: profile, error: profErr } = await supabase
      .from("profiles")
      .select("*")
      .eq("id", profile_id)
      .single();

    if (profErr || !profile) {
      return res.status(404).json({ error: "Profile not found" });
    }

    // Create or reuse Stripe customer
    let stripeCustomerId = null;

    // Check if user already has an active/previous membership with a stripe_customer_id
    const { data: existingMembership } = await supabase
      .from("memberships")
      .select("stripe_customer_id")
      .eq("profile_id", profile_id)
      .not("stripe_customer_id", "is", null)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (existingMembership?.stripe_customer_id) {
      stripeCustomerId = existingMembership.stripe_customer_id;
    } else {
      const customer = await stripe.customers.create({
        email: profile.email,
        name: profile.full_name || undefined,
        metadata: {
          profile_id,
        },
      });
      stripeCustomerId = customer.id;
    }

    const intent = await stripe.paymentIntents.create({
      amount: pkg.price_cents,
      currency: "usd",
      customer: stripeCustomerId,
      automatic_payment_methods: { enabled: true },
      metadata: {
        profile_id,
        package_id,
        package_name: pkg.name,
        duration_months: String(pkg.duration_months),
        unlimited: String(!!pkg.unlimited),
        classes_per_week: pkg.classes_per_week ? String(pkg.classes_per_week) : "",
      },
    });

    return res.json({
      paymentIntentClientSecret: intent.client_secret,
      customerId: stripeCustomerId,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Server error" });
  }
});

// ----------------------------
// Stripe Webhook
// Activates membership + adds credits when payment succeeds
// ----------------------------
app.post(
  "/payments/webhook",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    const sig = req.headers["stripe-signature"];

    let event;
    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        sig,
        process.env.STRIPE_WEBHOOK_SECRET
      );
    } catch (err) {
      console.error("Webhook signature verification failed.", err.message);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    try {
      if (event.type === "payment_intent.succeeded") {
        const intent = event.data.object;

        const profile_id = intent.metadata?.profile_id;
        const package_id = intent.metadata?.package_id;

        if (!profile_id || !package_id) {
          console.warn("Missing metadata on PaymentIntent");
          return res.json({ received: true });
        }

        // Get package
        const { data: pkg, error: pkgErr } = await supabase
          .from("packages")
          .select("*")
          .eq("id", package_id)
          .single();

        if (pkgErr || !pkg) {
          console.warn("Package not found for webhook");
          return res.json({ received: true });
        }

        // Create membership
        const startDate = new Date();
        const endDate = new Date(startDate);
        endDate.setMonth(endDate.getMonth() + pkg.duration_months);

        const { data: membership, error: memErr } = await supabase
          .from("memberships")
          .insert({
            profile_id,
            package_id,
            stripe_customer_id: intent.customer || null,
            stripe_subscription_id: null,
            start_date: startDate.toISOString().slice(0, 10),
            end_date: endDate.toISOString().slice(0, 10),
            status: "active",
          })
          .select()
          .single();

        if (memErr) {
          console.error("Failed to create membership", memErr);
          return res.json({ received: true });
        }

        // Add credits to ledger
        // Simple v1 rule:
        // - If unlimited: no credits added (app checks unlimited flag on package)
        // - Else: add duration_months * 4 * classes_per_week
        let creditsToAdd = 0;
        if (!pkg.unlimited) {
          const cpw = pkg.classes_per_week || 0;
          creditsToAdd = pkg.duration_months * 4 * cpw;
        }

        if (creditsToAdd > 0) {
          const { error: ledErr } = await supabase.from("credits_ledger").insert({
            profile_id,
            membership_id: membership.id,
            amount: creditsToAdd,
            type: "package_credit",
            expires_at: endDate.toISOString(),
          });

          if (ledErr) console.error("Failed to add credits", ledErr);
        }

        console.log("Membership activated for", profile_id);
      }

      res.json({ received: true });
    } catch (e) {
      console.error("Webhook handler error", e);
      res.status(500).json({ error: "Webhook handler error" });
    }
  }
);

// Start server
const port = process.env.PORT || 3001;
app.listen(port, () => console.log(`API running on ${port}`));

