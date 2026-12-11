const REQUIRED_CONFIG = {
  apiKey: "FIREBASE_API_KEY",
  authDomain: "FIREBASE_AUTH_DOMAIN",
  projectId: "FIREBASE_PROJECT_ID",
  storageBucket: "FIREBASE_STORAGE_BUCKET",
  messagingSenderId: "FIREBASE_MESSAGING_SENDER_ID",
  appId: "FIREBASE_APP_ID"
};
const DEFAULT_DATABASE_URL = "https://trexel-38a17-default-rtdb.asia-southeast1.firebasedatabase.app";

module.exports = async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: { message: "Method not allowed." } });
  }

  const firebaseConfig = {};
  const missing = [];
  Object.entries(REQUIRED_CONFIG).forEach(([key, envName]) => {
    const value = process.env[envName];
    if (!value) missing.push(envName);
    firebaseConfig[key] = value || "";
  });

  if (process.env.FIREBASE_MEASUREMENT_ID) {
    firebaseConfig.measurementId = process.env.FIREBASE_MEASUREMENT_ID;
  }

  const configuredDatabaseUrl = process.env.FIREBASE_DATABASE_URL || DEFAULT_DATABASE_URL;
  if (configuredDatabaseUrl) {
    let databaseUrl;
    try {
      databaseUrl = new URL(configuredDatabaseUrl);
    } catch (error) {
      return res.status(500).json({
        error: { message: "FIREBASE_DATABASE_URL is invalid." }
      });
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
      return res.status(500).json({
        error: { message: "FIREBASE_DATABASE_URL must be an HTTPS Firebase Realtime Database URL." }
      });
    }
    firebaseConfig.databaseURL = databaseUrl.toString().replace(/\/+$/, "");
  }

  if (missing.length) {
    return res.status(500).json({
      error: {
        message: "Firebase is not configured.",
        missing
      }
    });
  }

  res.setHeader("Cache-Control", "public, max-age=300");
  return res.status(200).json({ firebaseConfig });
};
