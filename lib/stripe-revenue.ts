/**
 * Revenue attribution — Stripe price + CRM lead date + CRM campaign
 *
 * Flow:
 *   1. Fetch paid CRM bookings in date range (by Meta lead date)
 *   2. Collect client emails
 *   3. Look up Stripe charges by those emails → get actual charge amount/currency
 *   4. If no Stripe charge found for a client, look up clientName in
 *      stripe_pending_registrations (same DB) to find their payment email,
 *      then use that to get the Stripe charge amount/currency
 *   5. If still not found, fall back to CRM paymentPlan price
 *   6. Group revenue by metaCampaignName
 */

import Stripe from "stripe";
import { MongoClient } from "mongodb";

const USD_TO_INR = 90;
const CAD_TO_INR = 60;
const GBP_TO_INR = 120;
const EUR_TO_INR = 98;
const AUD_TO_INR = 58;

/**
 * CRM `paymentPlan.currency` and Stripe's own currency field are both seen in the
 * wild as either an ISO code ("USD") or a bare symbol ("$", "£", "€", "₹") — the
 * CRM form that sets this field stores whatever the price picker displayed, not
 * a normalized code. Mapped to ISO codes here so toINR/fmtRevenue have one place
 * that needs to recognize every representation.
 */
const CURRENCY_ALIASES: Record<string, string> = {
  "$": "USD",
  "£": "GBP",
  "€": "EUR",
  "₹": "INR",
  "RS": "INR",
  "RS.": "INR",
};

function normalizeCurrency(currency: string): string {
  const raw = (currency || "USD").trim().toUpperCase();
  return CURRENCY_ALIASES[raw] ?? raw;
}

/**
 * Campaign-name aliases — CRM freezes `metaCampaignName` at the value that was
 * live when the lead came in, so a Meta campaign that gets renamed ends up split
 * across two names in `campaignbookings` even though it's the same campaign id.
 * The dashboard joins CRM revenue to Meta campaigns BY NAME, so without this map
 * the old-name bucket finds no campaign row and its revenue/paid count vanish.
 *
 * Key = stale name (lowercased), value = current Meta campaign name (lowercased).
 *
 * 120247766497660177 — renamed "USA Job - Arun – United Kingdom" -> "UK Job - Arun
 * – United Kingdom" on 24 Aug 2026. The bare id also appears as a name on some
 * leads that never got name-mapped.
 */
const CAMPAIGN_NAME_ALIASES: Record<string, string> = {
  "usa job - arun – united kingdom": "uk job - arun – united kingdom",
  "120247766497660177": "uk job - arun – united kingdom",
  "c:120247766497660177": "uk job - arun – united kingdom",
};

/** Collapse a raw CRM metaCampaignName to the current Meta campaign name (lowercased). */
export function canonicalCampaignKey(name: string): string {
  const key = (name || "").trim().toLowerCase();
  return CAMPAIGN_NAME_ALIASES[key] ?? key;
}

function toINR(amount: number, currency: string): number {
  const cur = normalizeCurrency(currency);
  if (cur === "CAD") return amount * CAD_TO_INR;
  if (cur === "GBP") return amount * GBP_TO_INR;
  if (cur === "EUR") return amount * EUR_TO_INR;
  if (cur === "AUD") return amount * AUD_TO_INR;
  if (cur === "INR") return amount;
  return amount * USD_TO_INR;
}

function fmtRevenue(amount: number, currency: string): string {
  const cur = normalizeCurrency(currency);
  const n = amount.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (cur === "USD") return `$${n}`;
  if (cur === "CAD") return `CA$${n}`;
  if (cur === "GBP") return `£${n}`;
  if (cur === "INR") return `₹${n}`;
  return `${cur} ${n}`;
}

let crmClient: MongoClient | null = null;
let dashboardClient: MongoClient | null = null;

async function getCrmDb() {
  if (!crmClient) {
    crmClient = new MongoClient(process.env.SALES_MONGO_URI!);
    await crmClient.connect();
  }
  return crmClient.db("test");
}

// stripe_pending_registrations lives in the dashboard cluster (CLIENTS_TRACKING_MONGODB_URI),
// not in the CRM cluster (SALES_MONGO_URI)
async function getDashboardDb() {
  if (!dashboardClient) {
    dashboardClient = new MongoClient(process.env.CLIENTS_TRACKING_MONGODB_URI!);
    await dashboardClient.connect();
  }
  return dashboardClient.db();
}

export type CampaignRevenue = {
  meetings: number;
  paid: number;
  revenueDisplay: string;
  revenueINR: number;
};

export type PaidClient = {
  campaign: string;
  adSet: string;
  poster: string;
  name: string;
  email: string;
  amountDisplay: string;
  revenueINR: number;
  leadDate: string;
};

export async function getStripeRevenueBycampaign(
  from: Date,
  to: Date,
  existingCrmMap: Map<string, CampaignRevenue>
): Promise<{
  revenueMap: Map<string, CampaignRevenue>;
  revenueByDate: Map<string, number>;
  paidClients: PaidClient[];
}> {

  const db = await getCrmDb();
  const fromStr = from.toISOString().slice(0, 10);
  const toStr = to.toISOString().slice(0, 10) + "T23:59:59";

  // Step 1 — fetch paid CRM bookings where Meta lead date is in range
  // We filter by when the lead came in (Meta ad date), but show the actual payment amount
  const paidBookings = await db.collection("campaignbookings").find(
    {
      bookingStatus: "paid",
      metaCampaignName: { $ne: null, $exists: true },
      $or: [
        { "metaRawData.created_time": { $gte: fromStr, $lte: toStr } },
        { $and: [{ "metaRawData.created_time": { $exists: false } }, { bookingCreatedAt: { $gte: from, $lte: to } }] },
        { $and: [{ "metaRawData.created_time": null }, { bookingCreatedAt: { $gte: from, $lte: to } }] },
      ],
    },
    {
      projection: {
        clientEmail: 1,
        clientName: 1,
        metaCampaignName: 1,
        metaAdsetName: 1,
        metaAdName: 1,
        "metaRawData.adset_name": 1,
        "metaRawData.ad_name": 1,
        bookingCreatedAt: 1,
        "metaRawData.created_time": 1,
        paymentPlan: 1,
      },
    }
  ).toArray();

  // Dedupe by clientEmail
  const dedupedByEmail = new Map<string, typeof paidBookings[0]>();
  for (const b of paidBookings) {
    const key = (b.clientEmail || "").toLowerCase();
    const existing = dedupedByEmail.get(key);
    if (!existing) { dedupedByEmail.set(key, b); continue; }
    if (b.metaCampaignName && !existing.metaCampaignName) dedupedByEmail.set(key, b);
  }

  if (dedupedByEmail.size === 0) {
    return { revenueMap: new Map(existingCrmMap), revenueByDate: new Map(), paidClients: [] };
  }

  // Step 2 — fetch Stripe charges for these emails to get real price/currency
  // Search a wide window (from - 90 days to to + 30 days) to catch charges near the lead date
  const stripeEmailToCharge = new Map<string, { amount: number; currency: string }>();
  try {
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, { apiVersion: "2026-06-24.dahlia" });
    const clientEmails = [...dedupedByEmail.keys()]; // already lowercased

    // Fetch charges in a wide window around the date range
    const wideFrom = Math.floor(new Date(from.getTime() - 90 * 86400000).getTime() / 1000);
    const wideTo = Math.floor(new Date(to.getTime() + 30 * 86400000).getTime() / 1000);

    const charges: Stripe.Charge[] = [];
    let startingAfter: string | undefined;
    while (true) {
      const params: Stripe.ChargeListParams = {
        limit: 100,
        created: { gte: wideFrom, lte: wideTo },
      };
      if (startingAfter) params.starting_after = startingAfter;
      const page = await stripe.charges.list(params);
      charges.push(...page.data.filter((c) => c.status === "succeeded" && c.amount > 0));
      if (!page.has_more) break;
      startingAfter = page.data[page.data.length - 1].id;
    }

    // Build a map of ALL Stripe charge emails → amount (largest charge wins per email)
    const allStripeCharges = new Map<string, { amount: number; currency: string }>();
    for (const charge of charges) {
      const email = (charge.billing_details?.email || charge.receipt_email || "").toLowerCase().trim();
      if (!email) continue;
      const existing = allStripeCharges.get(email);
      if (!existing || charge.amount > existing.amount) {
        allStripeCharges.set(email, {
          amount: charge.amount / 100,
          currency: charge.currency.toUpperCase(),
        });
      }
    }

    // Step 2a — direct email match
    for (const clientEmail of clientEmails) {
      const charge = allStripeCharges.get(clientEmail);
      if (charge) stripeEmailToCharge.set(clientEmail, charge);
    }

    // Step 2b — for clients with no direct email match, look up their name in
    // stripe_pending_registrations to find the payment email they used on Stripe.
    // This handles cases where the client booked with one email but paid with another.
    const unmatchedEmails = clientEmails.filter((e) => !stripeEmailToCharge.has(e));
    if (unmatchedEmails.length > 0) {
      try {
        const unmatchedNames = unmatchedEmails
          .map((e) => (dedupedByEmail.get(e)?.clientName || "").trim())
          .filter(Boolean);

        if (unmatchedNames.length > 0) {
          const dashboardDb = await getDashboardDb();
          const pendingRegs = await dashboardDb.collection("stripe_pending_registrations").find(
            { name: { $in: unmatchedNames } },
            { projection: { email: 1, name: 1 } }
          ).toArray();

          const nameToPaymentEmail = new Map<string, string>();
          for (const reg of pendingRegs) {
            if (reg.name && reg.email) {
              nameToPaymentEmail.set(reg.name.trim().toLowerCase(), reg.email.toLowerCase().trim());
            }
          }

          for (const clientEmail of unmatchedEmails) {
            const clientName = (dedupedByEmail.get(clientEmail)?.clientName || "").trim().toLowerCase();
            if (!clientName) continue;
            const paymentEmail = nameToPaymentEmail.get(clientName);
            if (!paymentEmail) continue;
            const charge = allStripeCharges.get(paymentEmail);
            if (charge) stripeEmailToCharge.set(clientEmail, charge);
          }
        }
      } catch (e) {
        console.error("stripe_pending_registrations name lookup failed", e);
      }
    }
  } catch (e) {
    console.error("Stripe lookup failed, falling back to CRM prices", e);
  }

  // Step 3 — build revenue maps using Stripe price if available, else CRM price
  const revenueMap = new Map<string, CampaignRevenue>(existingCrmMap);
  const revenueByDate = new Map<string, number>();
  const paidClients: PaidClient[] = [];

  for (const [email, booking] of dedupedByEmail.entries()) {
    const campaignName = (booking.metaCampaignName || "").trim();
    if (!campaignName) continue;

    // Use Stripe amount if found, otherwise fall back to CRM paymentPlan
    const stripeCharge = stripeEmailToCharge.get(email);
    const price = stripeCharge?.amount ?? booking.paymentPlan?.price ?? 0;
    const currency = stripeCharge?.currency ?? booking.paymentPlan?.currency ?? "usd";
    if (price <= 0) continue;

    const revenueINR = toINR(price, currency);
    const display = fmtRevenue(price, currency);

    // Lead date from CRM (Meta lead date, not Stripe charge date)
    const leadDateRaw = booking.metaRawData?.created_time || booking.bookingCreatedAt;
    const dateStr = leadDateRaw
      ? new Date(leadDateRaw).toISOString().slice(0, 10)
      : from.toISOString().slice(0, 10);

    const campKey = canonicalCampaignKey(campaignName);
    const existing = revenueMap.get(campKey) ?? { meetings: 0, paid: 0, revenueDisplay: "", revenueINR: 0 };
    existing.paid += 1;
    existing.revenueINR += revenueINR;
    existing.revenueDisplay = existing.revenueDisplay
      ? `${existing.revenueDisplay} + ${display}`
      : display;
    revenueMap.set(campKey, existing);

    revenueByDate.set(dateStr, (revenueByDate.get(dateStr) ?? 0) + revenueINR);

    paidClients.push({
      campaign: campaignName,
      adSet: booking.metaAdsetName || booking.metaRawData?.adset_name || "—",
      poster: booking.metaAdName || booking.metaRawData?.ad_name || "—",
      name: booking.clientName || email,
      email,
      amountDisplay: display,
      revenueINR,
      leadDate: dateStr,
    });
  }

  paidClients.sort((a, b) => b.leadDate.localeCompare(a.leadDate));

  return { revenueMap, revenueByDate, paidClients };
}
