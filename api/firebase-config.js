const REQUIRED_CONFIG = {
  apiKey: "FIREBASE_API_KEY",
  authDomain: "FIREBASE_AUTH_DOMAIN",
  projectId: "FIREBASE_PROJECT_ID",
  storageBucket: "FIREBASE_STORAGE_BUCKET",
  messagingSenderId: "FIREBASE_MESSAGING_SENDER_ID",
  appId: "FIREBASE_APP_ID"
};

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
