const admin = require("firebase-admin");
const { randomUUID } = require("crypto");

const DEFAULT_DATABASE_URL = "https://trexel-38a17-default-rtdb.asia-southeast1.firebasedatabase.app";
const FREE_LIMIT_BYTES = 250000000;
const PAID_LIMIT_BYTES = 500000000000;
const MAX_SNAPSHOTS_PER_DOCUMENT = 50;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const LOCK_TTL_MS = 15 * 60 * 1000;
const SIGNED_URL_TTL_MS = 5 * 60 * 1000;
const SAFE_ID = /^[A-Za-z0-9_-]{1,160}$/;
let servicesPromise = null;

function httpError(status, message, details) {
  const error = new Error(message);
  error.status = status;
  error.details = details;
  return error;
}

function getServices() {
  if (servicesPromise) return servicesPromise;
  servicesPromise = Promise.resolve().then(() => {
    const rawAccount = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (!rawAccount) {
      throw httpError(503, "Cloud snapshots require FIREBASE_SERVICE_ACCOUNT_JSON in the server environment.");
    }

    let serviceAccount;
    try {
      serviceAccount = JSON.parse(rawAccount);
    } catch (error) {
      throw httpError(503, "FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON.");
    }

    const databaseURL = process.env.FIREBASE_DATABASE_URL || DEFAULT_DATABASE_URL;
    const storageBucket = process.env.FIREBASE_STORAGE_BUCKET || serviceAccount.storage_bucket;
    if (!storageBucket) throw httpError(503, "FIREBASE_STORAGE_BUCKET is not configured.");

    if (!admin.apps.length) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        databaseURL,
        storageBucket
      });
    }

    return {
      auth: admin.auth(),
      database: admin.database(),
      bucket: admin.storage().bucket(storageBucket)
    };
  }).catch(error => {
    servicesPromise = null;
    throw error;
  });
  return servicesPromise;
}

async function authorize(req, auth) {
  const authorization = req.headers.authorization || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) throw httpError(401, "Sign in to sync snapshots.");

  let claims;
  try {
    claims = await auth.verifyIdToken(match[1]);
  } catch (error) {
    throw httpError(401, "Your sign-in has expired. Sign in again to sync snapshots.");
  }
  if (claims.email_verified !== true) throw httpError(403, "Verify your email before syncing snapshots.");
  return claims.uid;
}

function normalizeLimit(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw httpError(500, "Firebase snapshot limit " + name + " must be a positive whole number of bytes.");
  }
  return parsed;
}

async function readLimits(database) {
  const snapshot = await database.ref("snapshotConfig/limits").once("value");
  const config = snapshot.val() || {};
  return {
    freeBytes: normalizeLimit(config.freeBytes, FREE_LIMIT_BYTES, "freeBytes"),
    paidBytes: normalizeLimit(config.paidBytes, PAID_LIMIT_BYTES, "paidBytes")
  };
}

function safeSnapshotAssetPath(uid, snapshotId, assetId) {
  return "users/" + uid + "/snapshots/" + snapshotId + "/assets/" + assetId;
}

async function assetSize(bucket, uid, snapshotId, assetId) {
  if (!SAFE_ID.test(assetId)) return 0;
  try {
    const [metadata] = await bucket.file(safeSnapshotAssetPath(uid, snapshotId, assetId)).getMetadata();
    return Number(metadata.size) || 0;
  } catch (error) {
    if (error.code === 404 || error.code === "storage/object-not-found") return 0;
    throw error;
  }
}

async function readSnapshotEntries(database, bucket, uid) {
  const snapshot = await database.ref("users/" + uid + "/snapshots").once("value");
  const records = snapshot.val() || {};
  return Promise.all(Object.entries(records).map(async ([id, record]) => {
    if (record.serverManaged === true && Number.isSafeInteger(record.bytesRequired) && record.bytesRequired >= 0) {
      const assetBytes = Object.values(record.assetSizes || {}).reduce((total, size) =>
        total + (Number.isSafeInteger(size) && size > 0 ? size : 0), 0);
      return {
        id,
        record,
        bytes: record.bytesRequired,
        assetBytes,
        dataBytes: Math.max(0, record.bytesRequired - assetBytes)
      };
    }
    const imageBytes = await Promise.all((Array.isArray(record.assetIds) ? record.assetIds : [])
      .map(assetId => assetSize(bucket, uid, id, assetId)));
    const jsonBytes = Buffer.byteLength(JSON.stringify(record), "utf8");
    const assetTotal = imageBytes.reduce((total, size) => total + size, 0);
    return {
      id,
      record,
      bytes: jsonBytes + assetTotal,
      dataBytes: jsonBytes,
      assetBytes: assetTotal
    };
  }));
}

function snapshotAge(entry) {
  const timestamp = Date.parse(entry.record.createdAt || "");
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function planPruning(entries, documentKey, incomingBytes, limitBytes) {
  if (incomingBytes > limitBytes) {
    throw httpError(413, "This snapshot is larger than your entire cloud storage limit.", {
      limitBytes,
      requiredBytes: incomingBytes
    });
  }

  const oldestFirst = entries.slice().sort((a, b) => snapshotAge(a) - snapshotAge(b));
  const removeIds = new Set();
  let usedBytes = entries.reduce((total, entry) => total + entry.bytes, 0);

  const sameDocument = oldestFirst.filter(entry => entry.record.documentKey === documentKey);
  const perDocumentExcess = Math.max(0, sameDocument.length - (MAX_SNAPSHOTS_PER_DOCUMENT - 1));
  for (const entry of sameDocument.slice(0, perDocumentExcess)) {
    removeIds.add(entry.id);
    usedBytes -= entry.bytes;
  }

  for (const entry of oldestFirst) {
    if (usedBytes + incomingBytes <= limitBytes) break;
    if (removeIds.has(entry.id)) continue;
    removeIds.add(entry.id);
    usedBytes -= entry.bytes;
  }

  if (usedBytes + incomingBytes > limitBytes) {
    throw httpError(413, "There is not enough account storage for this snapshot.", {
      limitBytes,
      requiredBytes: incomingBytes,
      usedBytes: Math.max(0, usedBytes)
    });
  }
  return Array.from(removeIds);
}

async function acquireLock(database, uid) {
  const token = randomUUID();
  const lockRef = database.ref("snapshotLocks/" + uid);
  const result = await lockRef.transaction(current => {
    if (current && Number(current.expiresAt) > Date.now()) return;
    return { token, expiresAt: Date.now() + LOCK_TTL_MS };
  });
  if (!result.committed) throw httpError(409, "Another snapshot update is in progress. Try again shortly.");
  return token;
}

async function releaseLock(database, uid, token) {
  const lockRef = database.ref("snapshotLocks/" + uid);
  await lockRef.transaction(current => current && current.token === token ? null : undefined);
}

async function deleteStoragePrefix(bucket, prefix) {
  const [files] = await bucket.getFiles({ prefix });
  const results = await Promise.all(files.map(file =>
    file.delete({ ignoreNotFound: true }).then(() => null).catch(error => error)
  ));
  return results.filter(Boolean);
}

async function cleanupExpiredReservations(database, bucket, uid) {
  const ref = database.ref("snapshotReservations/" + uid);
  const snapshot = await ref.once("value");
  const reservations = snapshot.val() || {};
  for (const [uploadId, reservation] of Object.entries(reservations)) {
    if (Number(reservation.expiresAt) > Date.now()) continue;
    const errors = await deleteStoragePrefix(bucket, "users/" + uid + "/snapshotStaging/" + uploadId + "/");
    if (errors.length) throw httpError(500, "Could not clean up an expired snapshot upload.");
    const committed = reservation.cloudId
      ? (await database.ref("users/" + uid + "/snapshots/" + reservation.cloudId).once("value")).val()
      : null;
    if (!committed || committed.reservationId !== uploadId) {
      const finalErrors = await deleteStoragePrefix(bucket, "users/" + uid + "/snapshots/" + reservation.cloudId + "/assets/");
      if (finalErrors.length) throw httpError(500, "Could not clean up an expired snapshot upload.");
    }
    await ref.child(uploadId).remove();
  }
}

function normalizeSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object" ||
    typeof snapshot.documentKey !== "string" || !snapshot.documentKey ||
    !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 1 ||
    typeof snapshot.createdAt !== "string" || !Number.isFinite(Date.parse(snapshot.createdAt)) ||
    !Array.isArray(snapshot.objects)) {
    throw httpError(400, "The snapshot data is invalid.");
  }
  return {
    documentKey: snapshot.documentKey.slice(0, 256),
    revision: snapshot.revision,
    createdAt: snapshot.createdAt,
    name: String(snapshot.name || "Unnamed PDF").slice(0, 512),
    label: String(snapshot.label || "Saved version").slice(0, 256),
    objects: snapshot.objects
  };
}

function normalizeAssets(assets, snapshot) {
  if (!Array.isArray(assets)) throw httpError(400, "Snapshot image details are missing.");
  const references = new Set();
  snapshot.objects.forEach(object => {
    if (object && object.t === "image") {
      if (typeof object.assetId !== "string" || !SAFE_ID.test(object.assetId)) {
        throw httpError(400, "The snapshot contains an invalid image reference.");
      }
      references.add(object.assetId);
    }
  });

  const normalized = new Map();
  for (const asset of assets) {
    if (!asset || typeof asset.assetId !== "string" || !SAFE_ID.test(asset.assetId) ||
      (asset.type !== "image/png" && asset.type !== "image/jpeg") ||
      !Number.isSafeInteger(asset.sizeBytes) || asset.sizeBytes < 1 || asset.sizeBytes > MAX_IMAGE_BYTES) {
      throw httpError(400, "Snapshot images must be PNG or JPEG files no larger than 10 MB.");
    }
    if (normalized.has(asset.assetId)) throw httpError(400, "The snapshot contains duplicate image references.");
    normalized.set(asset.assetId, {
      assetId: asset.assetId,
      type: asset.type,
      sizeBytes: asset.sizeBytes
    });
  }
  if (normalized.size !== references.size || Array.from(references).some(id => !normalized.has(id))) {
    throw httpError(400, "Every inserted image in the snapshot must be uploaded with it.");
  }
  return Array.from(normalized.values());
}

function requestSnapshotRecord(snapshot, assets) {
  return {
    documentKey: snapshot.documentKey,
    revision: snapshot.revision,
    createdAt: snapshot.createdAt,
    name: snapshot.name,
    label: snapshot.label,
    objects: snapshot.objects,
    assetIds: assets.map(asset => asset.assetId),
    assetTypes: Object.fromEntries(assets.map(asset => [asset.assetId, asset.type])),
    assetSizes: Object.fromEntries(assets.map(asset => [asset.assetId, asset.sizeBytes]))
  };
}

async function handleQuotaGet(req, res, services, uid) {
  const [limits, entries] = await Promise.all([
    readLimits(services.database),
    readSnapshotEntries(services.database, services.bucket, uid)
  ]);
  const usedBytes = entries.reduce((total, entry) => total + entry.bytes, 0);
  const dataBytes = entries.reduce((total, entry) => total + entry.dataBytes, 0);
  const assetBytes = entries.reduce((total, entry) => total + entry.assetBytes, 0);
  return res.status(200).json({
    quota: {
      tier: "free",
      usedBytes,
      dataBytes,
      assetBytes,
      limitBytes: limits.freeBytes,
      freeBytes: limits.freeBytes,
      paidBytes: limits.paidBytes,
      snapshotCount: entries.length
    }
  });
}

async function handlePrepare(req, res, services, uid) {
  const snapshot = normalizeSnapshot(req.body.snapshot);
  const assets = normalizeAssets(req.body.assets, snapshot);
  const record = requestSnapshotRecord(snapshot, assets);
  const uploadId = randomUUID();
  Object.assign(record, { bytesRequired: 0, serverManaged: true, reservationId: uploadId });
  const imageBytes = assets.reduce((total, asset) => total + asset.sizeBytes, 0);
  let incomingBytes = Buffer.byteLength(JSON.stringify(record), "utf8") + imageBytes;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    record.bytesRequired = incomingBytes;
    const measuredBytes = Buffer.byteLength(JSON.stringify(record), "utf8") + imageBytes;
    if (measuredBytes === incomingBytes) break;
    incomingBytes = measuredBytes;
  }
  const snapshotsRef = services.database.ref("users/" + uid + "/snapshots");
  const cloudId = snapshotsRef.push().key;
  const token = await acquireLock(services.database, uid);
  let reservationSaved = false;

  try {
    await cleanupExpiredReservations(services.database, services.bucket, uid);
    const [limits, entries] = await Promise.all([
      readLimits(services.database),
      readSnapshotEntries(services.database, services.bucket, uid)
    ]);
    const pruneIds = planPruning(entries, snapshot.documentKey, incomingBytes, limits.freeBytes);
    const reservation = {
      token,
      uploadId,
      cloudId,
      expiresAt: Date.now() + LOCK_TTL_MS,
      bytesRequired: incomingBytes,
      snapshot: record,
      assets,
      pruneIds
    };
    await services.database.ref("snapshotReservations/" + uid + "/" + uploadId).set(reservation);
    reservationSaved = true;
    const uploads = [];
    for (const asset of assets) {
      const path = "users/" + uid + "/snapshotStaging/" + uploadId + "/assets/" + asset.assetId;
      const [policy] = await services.bucket.file(path).generateSignedPostPolicyV4({
        expires: Date.now() + SIGNED_URL_TTL_MS,
        fields: { key: path, "Content-Type": asset.type },
        conditions: [
          ["content-length-range", 1, asset.sizeBytes + 65536],
          ["eq", "$Content-Type", asset.type],
          ["eq", "$key", path]
        ]
      });
      uploads.push({ assetId: asset.assetId, url: policy.url, fields: policy.fields, contentType: asset.type });
    }
    return res.status(200).json({
      uploadId,
      cloudId,
      uploads,
      pruneIds,
      quota: { usedBytes: entries.reduce((total, entry) => total + entry.bytes, 0), limitBytes: limits.freeBytes }
    });
  } catch (error) {
    if (reservationSaved) {
      try {
        await services.database.ref("snapshotReservations/" + uid + "/" + uploadId).remove();
      } catch (cleanupError) {
        console.error("Could not remove a failed snapshot reservation.", cleanupError.message || "Unknown error");
      }
    }
    try {
      await releaseLock(services.database, uid, token);
    } catch (cleanupError) {
      console.error("Could not release a failed snapshot reservation lock.", cleanupError.message || "Unknown error");
    }
    throw error;
  }
}

async function cleanupSnapshotAssets(bucket, uid, snapshotId, record) {
  const errors = [];
  for (const assetId of Array.isArray(record.assetIds) ? record.assetIds : []) {
    if (!SAFE_ID.test(assetId)) continue;
    try {
      await bucket.file(safeSnapshotAssetPath(uid, snapshotId, assetId)).delete({ ignoreNotFound: true });
    } catch (error) {
      errors.push(error);
    }
  }
  return errors;
}

async function handleCommit(req, res, services, uid) {
  const uploadId = req.body.uploadId;
  if (typeof uploadId !== "string" || !SAFE_ID.test(uploadId)) throw httpError(400, "The snapshot upload identifier is invalid.");
  const reservationRef = services.database.ref("snapshotReservations/" + uid + "/" + uploadId);
  const reservationSnapshot = await reservationRef.once("value");
  const reservation = reservationSnapshot.val();
  if (!reservation) throw httpError(404, "The pending snapshot upload was not found. Start the sync again.");
  const lockSnapshot = await services.database.ref("snapshotLocks/" + uid).once("value");
  if (!lockSnapshot.val() || lockSnapshot.val().token !== reservation.token) {
    throw httpError(409, "The snapshot upload expired. Start the sync again.");
  }

  const snapshotsRef = services.database.ref("users/" + uid + "/snapshots");
  const existing = (await snapshotsRef.child(reservation.cloudId).once("value")).val();
  if (existing && existing.reservationId === uploadId) {
    const cleanupErrors = await deleteStoragePrefix(services.bucket, "users/" + uid + "/snapshotStaging/" + uploadId + "/");
    await reservationRef.remove();
    await releaseLock(services.database, uid, reservation.token);
    const warnings = cleanupErrors.length ? ["Some temporary image files could not be removed."] : [];
    return res.status(200).json({ cloudId: reservation.cloudId, prunedIds: reservation.pruneIds || [], warnings });
  }

  const [limits, entries] = await Promise.all([
    readLimits(services.database),
    readSnapshotEntries(services.database, services.bucket, uid)
  ]);
  reservation.pruneIds = planPruning(entries, reservation.snapshot.documentKey, reservation.bytesRequired, limits.freeBytes);
  await reservationRef.update({ pruneIds: reservation.pruneIds });

  for (const asset of reservation.assets) {
    const stagingPath = "users/" + uid + "/snapshotStaging/" + uploadId + "/assets/" + asset.assetId;
    const [metadata] = await services.bucket.file(stagingPath).getMetadata();
    if (Number(metadata.size) !== asset.sizeBytes || metadata.contentType !== asset.type) {
      throw httpError(400, "An uploaded image did not match its reserved size or type.");
    }
  }

  for (const asset of reservation.assets) {
    const stagingPath = "users/" + uid + "/snapshotStaging/" + uploadId + "/assets/" + asset.assetId;
    const finalPath = safeSnapshotAssetPath(uid, reservation.cloudId, asset.assetId);
    await services.bucket.file(stagingPath).copy(services.bucket.file(finalPath));
    await services.bucket.file(finalPath).setMetadata({ contentType: asset.type });
  }

  const record = Object.assign({}, reservation.snapshot, {
    bytesRequired: reservation.bytesRequired,
    serverManaged: true,
    reservationId: uploadId
  });
  const oldEntries = [];
  for (const id of reservation.pruneIds || []) {
    const old = (await snapshotsRef.child(id).once("value")).val();
    if (old) oldEntries.push({ id, record: old });
  }
  const updates = {};
  updates["users/" + uid + "/snapshots/" + reservation.cloudId] = record;
  oldEntries.forEach(entry => { updates["users/" + uid + "/snapshots/" + entry.id] = null });
  await services.database.ref().update(updates);

  const warnings = [];
  for (const entry of oldEntries) {
    const errors = await cleanupSnapshotAssets(services.bucket, uid, entry.id, entry.record);
    if (errors.length) warnings.push("Some image files from pruned snapshots could not be removed.");
  }
  const stagingErrors = await deleteStoragePrefix(services.bucket, "users/" + uid + "/snapshotStaging/" + uploadId + "/");
  if (stagingErrors.length) warnings.push("Some temporary image files could not be removed.");
  await reservationRef.remove();
  await releaseLock(services.database, uid, reservation.token);
  return res.status(200).json({ cloudId: reservation.cloudId, prunedIds: reservation.pruneIds || [], warnings });
}

async function handleCancel(req, res, services, uid) {
  const uploadId = req.body.uploadId;
  if (typeof uploadId !== "string" || !SAFE_ID.test(uploadId)) throw httpError(400, "The snapshot upload identifier is invalid.");
  const reservationRef = services.database.ref("snapshotReservations/" + uid + "/" + uploadId);
  const reservation = (await reservationRef.once("value")).val();
  if (!reservation) return res.status(200).json({ cancelled: true });
  const existing = (await services.database.ref("users/" + uid + "/snapshots/" + reservation.cloudId).once("value")).val();
  const warnings = [];
  const stagingErrors = await deleteStoragePrefix(services.bucket, "users/" + uid + "/snapshotStaging/" + uploadId + "/");
  if (stagingErrors.length) warnings.push("Some temporary snapshot image files could not be removed.");
  if (!existing || existing.reservationId !== uploadId) {
    const finalErrors = await deleteStoragePrefix(services.bucket, "users/" + uid + "/snapshots/" + reservation.cloudId + "/assets/");
    if (finalErrors.length) warnings.push("Some temporary snapshot image files could not be removed.");
  }
  await reservationRef.remove();
  await releaseLock(services.database, uid, reservation.token);
  return res.status(200).json({ cancelled: true, warnings });
}

async function handleCleanup(req, res, services, uid) {
  const token = await acquireLock(services.database, uid);
  try {
    await cleanupExpiredReservations(services.database, services.bucket, uid);
    const [limits, entries] = await Promise.all([
      readLimits(services.database),
      readSnapshotEntries(services.database, services.bucket, uid)
    ]);
    const oldestFirst = entries.slice().sort((a, b) => snapshotAge(a) - snapshotAge(b));
    const removeIds = new Set();
    const groups = new Map();
    for (const entry of oldestFirst) {
      if (typeof entry.record.documentKey !== "string") continue;
      if (!groups.has(entry.record.documentKey)) groups.set(entry.record.documentKey, []);
      groups.get(entry.record.documentKey).push(entry);
    }
    for (const group of groups.values()) {
      group.slice(0, Math.max(0, group.length - MAX_SNAPSHOTS_PER_DOCUMENT))
        .forEach(entry => removeIds.add(entry.id));
    }

    let remainingBytes = entries.reduce((total, entry) => total + entry.bytes, 0);
    for (const entry of entries) {
      if (removeIds.has(entry.id)) remainingBytes -= entry.bytes;
    }
    for (const entry of oldestFirst) {
      if (remainingBytes <= limits.freeBytes) break;
      if (removeIds.has(entry.id)) continue;
      removeIds.add(entry.id);
      remainingBytes -= entry.bytes;
    }

    const removed = entries.filter(entry => removeIds.has(entry.id));
    if (removed.length) {
      const updates = {};
      removed.forEach(entry => { updates["users/" + uid + "/snapshots/" + entry.id] = null });
      await services.database.ref().update(updates);
    }
    const warnings = [];
    for (const entry of removed) {
      const errors = await cleanupSnapshotAssets(services.bucket, uid, entry.id, entry.record);
      if (errors.length) warnings.push("Some image files from pruned snapshots could not be removed.");
    }
    return res.status(200).json({ removedIds: removed.map(entry => entry.id), warnings });
  } finally {
    await releaseLock(services.database, uid, token);
  }
}

async function handleDelete(req, res, services, uid) {
  const ids = req.body && req.body.snapshotIds;
  if (!Array.isArray(ids) || ids.length > 100 || ids.some(id => typeof id !== "string" || !SAFE_ID.test(id))) {
    throw httpError(400, "Choose valid snapshots to delete.");
  }
  if (!ids.length) return res.status(200).json({ deletedIds: [], warnings: [] });
  const token = await acquireLock(services.database, uid);
  try {
    const snapshotsRef = services.database.ref("users/" + uid + "/snapshots");
    const entries = [];
    for (const id of Array.from(new Set(ids))) {
      const record = (await snapshotsRef.child(id).once("value")).val();
      if (record) entries.push({ id, record });
    }
    const updates = {};
    entries.forEach(entry => { updates["users/" + uid + "/snapshots/" + entry.id] = null });
    if (entries.length) await services.database.ref().update(updates);
    const warnings = [];
    for (const entry of entries) {
      const errors = await cleanupSnapshotAssets(services.bucket, uid, entry.id, entry.record);
      if (errors.length) warnings.push("Some image files could not be removed.");
    }
    return res.status(200).json({ deletedIds: entries.map(entry => entry.id), warnings });
  } finally {
    await releaseLock(services.database, uid, token);
  }
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  try {
    const services = await getServices();
    const uid = await authorize(req, services.auth);
    if (req.method === "GET") return await handleQuotaGet(req, res, services, uid);
    if (req.method === "DELETE") return await handleDelete(req, res, services, uid);
    if (req.method === "POST") {
      const action = req.body && req.body.action;
      if (action === "prepare") return await handlePrepare(req, res, services, uid);
      if (action === "commit") return await handleCommit(req, res, services, uid);
      if (action === "cancel") return await handleCancel(req, res, services, uid);
      if (action === "cleanup") return await handleCleanup(req, res, services, uid);
    }
    res.setHeader("Allow", "GET, POST, DELETE");
    return res.status(405).json({ error: { message: "Method or snapshot action not allowed." } });
  } catch (error) {
    const status = Number.isInteger(error.status) ? error.status : 500;
    if (status >= 500) console.error("Snapshot cloud request failed.", error.message || "Unknown error");
    return res.status(status).json({
      error: { message: error.message || "Could not complete the snapshot cloud request." },
      details: error.details
    });
  }
};

module.exports.config = { api: { bodyParser: { sizeLimit: "4mb" } } };
module.exports.getServices = getServices;
module.exports.authorize = authorize;
module.exports.readLimits = readLimits;
module.exports.readSnapshotEntries = readSnapshotEntries;
