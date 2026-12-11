const TOTAL_PATH = "fundraising/raisedTotal";
const DEFAULT_DATABASE_URL = "https://trexel-38a17-default-rtdb.asia-southeast1.firebasedatabase.app";

module.exports = async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: { message: "Method not allowed." } });
  }

  const configuredUrl = process.env.FIREBASE_DATABASE_URL || DEFAULT_DATABASE_URL;
  if (!configuredUrl) {
    return res.status(503).json({
      error: { message: "The Firebase Realtime Database URL is not configured." }
    });
  }

  let databaseUrl;
  try {
    databaseUrl = new URL(configuredUrl);
  } catch (error) {
    return res.status(500).json({ error: { message: "FIREBASE_DATABASE_URL is invalid." } });
  }

  const host = databaseUrl.hostname.toLowerCase();
  if (
    databaseUrl.protocol !== "https:" ||
    databaseUrl.username ||
    databaseUrl.password ||
    databaseUrl.port ||
    databaseUrl.pathname !== "/" ||
    databaseUrl.search ||
    databaseUrl.hash ||
    !(host.endsWith(".firebaseio.com") || host.endsWith(".firebasedatabase.app"))
  ) {
    return res.status(500).json({ error: { message: "FIREBASE_DATABASE_URL must be an HTTPS Firebase Realtime Database URL." } });
  }

  const endpoint = databaseUrl.toString().replace(/\/+$/, "") + "/" + TOTAL_PATH + ".json";
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  try {
    const response = await fetch(endpoint, {
      headers: { Accept: "application/json" },
      signal: controller.signal
    });
    if (!response.ok) {
      console.error("Firebase Realtime Database rejected the raised-total read.", response.status);
      return res.status(502).json({
        error: { message: "Could not read the raised total. Check the Firebase database read rules." }
      });
    }

    let value;
    try {
      value = await response.json();
    } catch (error) {
      return res.status(502).json({ error: { message: "Firebase returned an unreadable raised total." } });
    }

    const raisedTotal = value === null ? 0 : value;
    if (!Number.isSafeInteger(raisedTotal) || raisedTotal < 0) {
      return res.status(502).json({ error: { message: "The Firebase raised total must be a non-negative whole number." } });
    }

    res.setHeader("Cache-Control", "public, max-age=30");
    return res.status(200).json({ raisedTotal });
  } catch (error) {
    console.error("Could not read the Firebase raised total.", error);
    const status = error && error.name === "AbortError" ? 504 : 502;
    const message = status === 504
      ? "The Firebase raised-total request timed out."
      : "Could not reach the Firebase Realtime Database.";
    return res.status(status).json({ error: { message } });
  } finally {
    clearTimeout(timeout);
  }
};
