# Donation checkout setup

Donations use Razorpay Checkout. The checkout can offer UPI, cards, net banking, and the other methods enabled for the merchant account. Donations require a verified Trexel PDF account.

## Required server environment

Configure these variables in the deployment environment. Do not put secret values in the browser or commit them:

- `RAZORPAY_KEY_ID`
- `RAZORPAY_KEY_SECRET`
- `RAZORPAY_WEBHOOK_SECRET`
- `FIREBASE_SERVICE_ACCOUNT_JSON`
- `FIREBASE_DATABASE_URL` (optional; defaults to the Trexel Realtime Database URL)

Use Razorpay test-mode keys while testing. The Firebase service account must have permission to verify Firebase ID tokens and update the Realtime Database. The server verifies each checkout payment with Razorpay before atomically updating `/fundraising/raisedTotal`; signed `payment.captured` webhooks also record payments when a donor closes the page after checkout.

## Configure the Razorpay webhook

In the Razorpay Dashboard, add a webhook pointing to:

```text
https://YOUR_DOMAIN/api/donation-webhook
```

Subscribe to the `payment.captured` event and set the webhook secret to the same value as `RAZORPAY_WEBHOOK_SECRET`. Keep this secret distinct from the Razorpay API key secret. The endpoint verifies the webhook signature against the unmodified request body and deduplicates captured payments.

Before switching to live keys, complete a test donation and confirm that the checkout methods enabled for the account work and that the raised total changes only after capture.

## Fees

Razorpay has no setup or annual maintenance fee, but it is not free per transaction. Its [India pricing](https://razorpay.com/pricing/) lists a 2% platform fee plus 18% GST on that fee for successful domestic transactions, including standard UPI; contracted rates or eligibility may differ. Check the merchant Dashboard for the account's actual pricing and settlement terms.

The integration uses Razorpay's [Orders API](https://razorpay.com/docs/api/orders/create/) and Razorpay Checkout. Payment methods are subject to account activation and Razorpay's availability.
