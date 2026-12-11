# Donation checkout setup

Donations use Razorpay Standard Payment Links. Checkout opens as a full-page Razorpay-hosted page and can offer UPI, cards, net banking, and the other methods enabled for the merchant account. Donations require a verified Trexel PDF account.

## Required server environment

Configure these variables in the deployment environment. Do not put secret values in the browser or commit them:

- `RAZORPAY_KEY_ID`
- `RAZORPAY_KEY_SECRET`
- `RAZORPAY_WEBHOOK_SECRET`
- `DONATION_CALLBACK_URL`
- `FIREBASE_SERVICE_ACCOUNT_JSON`
- `FIREBASE_DATABASE_URL` (optional; defaults to the Trexel Realtime Database URL)

Set `DONATION_CALLBACK_URL` to the HTTPS root URL for the deployed Trexel PDF site, for example `https://YOUR_DOMAIN/`. Configure the matching URL for each Vercel environment (Production, Preview, and Development as applicable); do not add query parameters.

Use Razorpay test-mode keys while testing. The Firebase service account must have permission to verify Firebase ID tokens and update the Realtime Database. The server verifies Razorpay's signed callback and fetches the authoritative Payment Link and captured payment before atomically updating `/fundraising/raisedTotal`. The signed webhook also records a payment if the donor closes the hosted checkout before returning.

## Configure the Razorpay webhook

In the Razorpay Dashboard, add a webhook pointing to:

```text
https://YOUR_DOMAIN/api/donation-webhook
```

Subscribe to the `payment_link.paid` event and set the webhook secret to the same value as `RAZORPAY_WEBHOOK_SECRET`. Keep this secret distinct from the Razorpay API key secret. The endpoint verifies the webhook signature against the unmodified request body, re-checks the paid link and captured payment with Razorpay, and deduplicates payments. If you already configured `payment.captured`, replace it with `payment_link.paid`.

Before switching to live keys, complete a test donation and confirm that the checkout methods enabled for the account work and that the raised total changes only after capture.

## Fees

Razorpay has no setup or annual maintenance fee, but it is not free per transaction. Its [India pricing](https://razorpay.com/pricing/) lists a 2% platform fee plus 18% GST on that fee for successful domestic transactions, including standard UPI; contracted rates or eligibility may differ. Check the merchant Dashboard for the account's actual pricing and settlement terms.

The integration uses Razorpay's [Standard Payment Links API](https://razorpay.com/docs/api/payments/payment-links/create-standard/). Payment methods are subject to account activation and Razorpay's availability. Test mode currently limits an account to 30 Payment Links.
