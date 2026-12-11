const admin = require("firebase-admin");
const crypto = require("crypto");

const DEFAULT_DATABASE_URL = "https://trexel-38a17-default-rtdb.asia-southeast1.firebasedatabase.app";
const SAFE_ORDER_ID = /^order_[A-Za-z0-9]+$/;
const SAFE_PAYMENT_ID = /^pay_[A-Za-z0-9]+$/;
let servicesPromise = null;

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function getRazorpayConfig() {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keyId || !keySecret) {
    throw httpError(503, "Donation checkout is not configured. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.");
  }
  return { keyId, keySecret };
}

function getFirebaseServices() {
  if (servicesPromise) return servicesPromise;
  servicesPromise = Promise.resolve().then(() => {
    const rawAccount = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (!rawAccount) {
      throw httpError(503, "Donation confirmation requires FIREBASE_SERVICE_ACCOUNT_JSON in the server environment.");
    }

    let serviceAccount;
    try {
      serviceAccount = JSON.parse(rawAccount);
    } catch (error) {
      throw httpError(503, "FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON.");
    }

    if (!admin.apps.length) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        databaseURL: process.env.FIREBASE_DATABASE_URL || DEFAULT_DATABASE_URL
      });
    }

    return { auth: admin.auth(), database: admin.database() };
  }).catch(error => {
    servicesPromise = null;
    throw error;
  });
  return servicesPromise;
}

async function authorize(req, auth) {
  const authorization = req.headers.authorization || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) throw httpError(401, "Sign in with a verified email to donate.");

  let claims;
  try {
    claims = await auth.verifyIdToken(match[1]);
  } catch (error) {
    throw httpError(401, "Your sign-in has expired. Sign in again to donate.");
  }
  if (claims.email_verified !== true) throw httpError(403, "Verify your email before donating.");
  return claims.uid;
}

function parseJsonBody(req) {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) return req.body;
  const text = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : req.body;
  if (typeof text !== "string" || !text) throw httpError(400, "A JSON request body is required.");
  try {
    return JSON.parse(text);
  } catch (error) {
    throw httpError(400, "The request body is not valid JSON.");
  }
}

async function razorpayRequest(method, path, body) {
  const { keyId, keySecret } = getRazorpayConfig();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  const headers = {
    Accept: "application/json",
    Authorization: "Basic " + Buffer.from(keyId + ":" + keySecret).toString("base64")
  };
  const options = { method, headers, signal: controller.signal };
  if (body) {
    headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(body);
  }

  try {
    const response = await fetch("https://api.razorpay.com/v1" + path, options);
    let data;
    try {
      data = await response.json();
    } catch (error) {
      throw httpError(502, "Razorpay returned an unreadable response.");
    }
    if (!response.ok) {
      console.error("Razorpay API request failed.", response.status);
      throw httpError(502, "Razorpay could not complete the payment request. Check that your account and API keys are active.");
    }
    return data;
  } catch (error) {
    if (error.status) throw error;
    console.error("Could not reach Razorpay.", error);
    throw httpError(error.name === "AbortError" ? 504 : 502,
      error.name === "AbortError" ? "Razorpay did not respond in time. Please try again." : "Could not reach Razorpay. Please try again.");
  } finally {
    clearTimeout(timeout);
  }
}

function sendError(res, error, context) {
  const status = Number.isInteger(error.status) ? error.status : 500;
  if (status >= 500) console.error(context, error.message || "Unknown error");
  return res.status(status).json({
    error: { message: error.message || "Could not complete the donation payment." }
  });
}

async function createDonationOrder(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: { message: "Method not allowed." } });
  }

  try {
    const services = await getFirebaseServices();
    const uid = await authorize(req, services.auth);
    const body = parseJsonBody(req);
    const amount = body && body.amount;
    if (!Number.isSafeInteger(amount) || amount < 1 || !Number.isSafeInteger(amount * 100)) {
      throw httpError(400, "Enter a whole-number donation amount of at least ₹1.");
    }

    const receipt = "don_" + crypto.randomUUID().replace(/-/g, "");
    const order = await razorpayRequest("POST", "/orders", {
      amount: amount * 100,
      currency: "INR",
      receipt,
      notes: { userId: uid, purpose: "Trexel PDF donation" }
    });
    if (!order || !SAFE_ORDER_ID.test(order.id) || order.amount !== amount * 100 || order.currency !== "INR") {
      throw httpError(502, "Razorpay returned an invalid payment order.");
    }
    return res.status(200).json({
      keyId: getRazorpayConfig().keyId,
      orderId: order.id,
      amount: order.amount,
      currency: order.currency
    });
  } catch (error) {
    return sendError(res, error, "Could not create Razorpay donation order.");
  }
}

function signaturesMatch(secret, message, suppliedHex) {
  if (typeof suppliedHex !== "string" || !/^[a-f0-9]{64}$/i.test(suppliedHex)) return false;
  const expected = crypto.createHmac("sha256", secret).update(message).digest();
  const supplied = Buffer.from(suppliedHex, "hex");
  return supplied.length === expected.length && crypto.timingSafeEqual(expected, supplied);
}

async function getCapturedPayment(orderId, paymentId, uid) {
  if (typeof orderId !== "string" || !SAFE_ORDER_ID.test(orderId) ||
      typeof paymentId !== "string" || !SAFE_PAYMENT_ID.test(paymentId)) {
    throw httpError(400, "The payment identifiers are invalid.");
  }

  const order = await razorpayRequest("GET", "/orders/" + encodeURIComponent(orderId));
  if (!order || order.id !== orderId || order.currency !== "INR" ||
      !order.notes || order.notes.userId !== uid) {
    throw httpError(403, "This payment order does not belong to your account.");
  }

  let payment = await razorpayRequest("GET", "/payments/" + encodeURIComponent(paymentId));
  if (!payment || payment.id !== paymentId || payment.order_id !== orderId ||
      !Number.isSafeInteger(payment.amount) || payment.amount % 100 !== 0 ||
      payment.amount !== order.amount || payment.currency !== "INR") {
    throw httpError(400, "The payment details do not match this donation.");
  }

  if (payment.status === "authorized") {
    payment = await razorpayRequest("POST", "/payments/" + encodeURIComponent(paymentId) + "/capture", {
      amount: order.amount,
      currency: "INR"
    });
  }
  if (!payment || payment.status !== "captured" || payment.order_id !== orderId ||
      !Number.isSafeInteger(payment.amount) || payment.amount % 100 !== 0 ||
      payment.amount !== order.amount || payment.currency !== "INR") {
    throw httpError(409, "The payment has not been captured yet. Please check again shortly.");
  }
  return { orderId, paymentId, amount: payment.amount / 100 };
}

async function recordDonation(database, donation) {
  const marker = crypto.createHash("sha256").update(donation.paymentId).digest("hex");
  const fundraisingRef = database.ref("fundraising");
  let invalidTotal = false;
  const result = await fundraisingRef.transaction(current => {
    const state = current && typeof current === "object" && !Array.isArray(current) ? current : {};
    const currentTotal = state.raisedTotal === undefined || state.raisedTotal === null ? 0 : state.raisedTotal;
    if (!Number.isSafeInteger(currentTotal) || currentTotal < 0 ||
        !Number.isSafeInteger(currentTotal + donation.amount)) {
      invalidTotal = true;
      return;
    }

    const processed = state.processedPayments && typeof state.processedPayments === "object"
      ? state.processedPayments
      : {};
    if (processed[marker]) return;

    return {
      ...state,
      raisedTotal: currentTotal + donation.amount,
      processedPayments: { ...processed, [marker]: true }
    };
  }, undefined, false);

  const state = result.snapshot && result.snapshot.val();
  if (invalidTotal) throw httpError(500, "The fundraising total is invalid or too large to update safely.");
  if (!result.committed && !(state && state.processedPayments && state.processedPayments[marker])) {
    throw httpError(500, "Could not record the confirmed donation.");
  }
  if (!state || !Number.isSafeInteger(state.raisedTotal) || state.raisedTotal < 0) {
    throw httpError(500, "The fundraising total could not be read after recording the donation.");
  }
  return state.raisedTotal;
}

async function verifyDonationPayment(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: { message: "Method not allowed." } });
  }

  try {
    const services = await getFirebaseServices();
    const uid = await authorize(req, services.auth);
    const body = parseJsonBody(req);
    const orderId = body.razorpay_order_id;
    const paymentId = body.razorpay_payment_id;
    const signature = body.razorpay_signature;
    const { keySecret } = getRazorpayConfig();
    if (typeof orderId !== "string" || !SAFE_ORDER_ID.test(orderId) ||
        typeof paymentId !== "string" || !SAFE_PAYMENT_ID.test(paymentId) ||
        !signaturesMatch(keySecret, orderId + "|" + paymentId, signature)) {
      throw httpError(400, "Razorpay could not verify this payment. No donation was recorded.");
    }

    const donation = await getCapturedPayment(orderId, paymentId, uid);
    const raisedTotal = await recordDonation(services.database, donation);
    return res.status(200).json({ verified: true, raisedTotal });
  } catch (error) {
    return sendError(res, error, "Could not verify Razorpay donation.");
  }
}

function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", chunk => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) reject(httpError(413, "The webhook request is too large."));
      else resolve(Buffer.concat(chunks));
    });
    req.on("error", reject);
  });
}

async function handleDonationWebhook(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: { message: "Method not allowed." } });
  }

  try {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret) throw httpError(503, "Donation webhooks require RAZORPAY_WEBHOOK_SECRET in the server environment.");
    const rawBody = await readRawBody(req, 1024 * 1024);
    const signature = req.headers["x-razorpay-signature"];
    if (!signaturesMatch(secret, rawBody, signature)) {
      throw httpError(400, "The Razorpay webhook signature is invalid.");
    }

    let event;
    try {
      event = JSON.parse(rawBody.toString("utf8"));
    } catch (error) {
      throw httpError(400, "The Razorpay webhook body is not valid JSON.");
    }
    if (event.event !== "payment.captured") return res.status(200).json({ received: true });

    const entity = event.payload && event.payload.payment && event.payload.payment.entity;
    if (!entity || typeof entity.order_id !== "string" || !SAFE_ORDER_ID.test(entity.order_id) ||
        typeof entity.id !== "string" || !SAFE_PAYMENT_ID.test(entity.id)) {
      throw httpError(400, "The captured payment details are invalid.");
    }
    const services = await getFirebaseServices();
    const order = await razorpayRequest("GET", "/orders/" + encodeURIComponent(entity.order_id));
    if (!order || !order.notes || typeof order.notes.userId !== "string") {
      throw httpError(400, "The donation order could not be verified.");
    }
    const donation = await getCapturedPayment(entity.order_id, entity.id, order.notes.userId);
    const raisedTotal = await recordDonation(services.database, donation);
    return res.status(200).json({ received: true, raisedTotal });
  } catch (error) {
    return sendError(res, error, "Could not process Razorpay donation webhook.");
  }
}

module.exports = {
  createDonationOrder,
  verifyDonationPayment,
  handleDonationWebhook
};
