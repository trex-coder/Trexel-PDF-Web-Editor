const { randomUUID } = require("crypto");
const snapshotCloud = require("./snapshot-cloud");

const LOCK_TTL_MS = 15 * 60 * 1000;
const SIGNED_URL_TTL_MS = 5 * 60 * 1000;
const UPLOAD_URL_TTL_MS = 60 * 60 * 1000;
const MAX_STATE_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const SAFE_ID = /^[A-Za-z0-9_-]{1,160}$/;

function httpError(status, message, details) {
  const error = new Error(message);
  error.status = status;
  error.details = details;
  return error;
}

function documentPrefix(uid, documentId, storageId) {
  return "users/" + uid + "/documents/" + documentId + "/" + storageId + "/";
}

function recordAssets(value) {
  if (Array.isArray(value)) return value;
  if (value === undefined || value === null) return [];
  if (typeof value !== "object") throw httpError(500, "A cloud document has invalid image metadata.");
  const keys = Object.keys(value).sort((a, b) => Number(a) - Number(b));
  if (keys.some((key, index) => !/^(0|[1-9]\d*)$/.test(key) || Number(key) !== index)) {
    throw httpError(500, "A cloud document has invalid image metadata.");
  }
  return keys.map(key => value[key]);
}

function normalizeRequest(body) {
  const documentId = body.documentId;
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 512) : "";
  const fileSizeBytes = body.fileSizeBytes;
  const stateSizeBytes = body.stateSizeBytes;
  const assets = body.assets;
  if (typeof documentId !== "string" || !SAFE_ID.test(documentId) ||
      !name || !Number.isSafeInteger(fileSizeBytes) || fileSizeBytes < 1 ||
      !Number.isSafeInteger(stateSizeBytes) || stateSizeBytes < 1 || stateSizeBytes > MAX_STATE_BYTES ||
      !Array.isArray(assets) || assets.length > 100) {
    throw httpError(400, "The cloud document details are invalid.");
  }
  const seen = new Set();
  const normalizedAssets = assets.map(asset => {
    if (!asset || typeof asset.assetId !== "string" || !SAFE_ID.test(asset.assetId) ||
        (asset.type !== "image/png" && asset.type !== "image/jpeg") ||
        !Number.isSafeInteger(asset.sizeBytes) || asset.sizeBytes < 1 || asset.sizeBytes > MAX_IMAGE_BYTES ||
        seen.has(asset.assetId)) {
      throw httpError(400, "Document images must be unique PNG or JPEG files no larger than 10 MB.");
    }
    seen.add(asset.assetId);
    return { assetId: asset.assetId, type: asset.type, sizeBytes: asset.sizeBytes };
  });
  return { documentId, name, fileSizeBytes, stateSizeBytes, assets: normalizedAssets };
}

async function acquireDocumentLock(database, uid) {
  const token = randomUUID();
  const ref = database.ref("documentLocks/" + uid);
  const result = await ref.transaction(current => {
    if (current && Number(current.expiresAt) > Date.now()) return;
    return { token, expiresAt: Date.now() + LOCK_TTL_MS };
  });
  if (!result.committed) throw httpError(409, "Another cloud document save is in progress. Try again shortly.");
  return token;
}

async function releaseDocumentLock(database, uid, token) {
  const ref = database.ref("documentLocks/" + uid);
  await ref.transaction(current => current && current.token === token ? null : undefined);
}

async function deleteStoragePrefix(bucket, prefix) {
  const [files] = await bucket.getFiles({ prefix });
  const results = await Promise.all(files.map(file =>
    file.delete({ ignoreNotFound: true }).then(() => null).catch(error => error)
  ));
  return results.filter(Boolean);
}

async function readFileMetadata(bucket, path, expectedSize, expectedType) {
  try {
    const [metadata] = await bucket.file(path).getMetadata();
    const size = Number(metadata.size);
    if (!Number.isSafeInteger(size) || size !== expectedSize || metadata.contentType !== expectedType) {
      throw httpError(500, "A saved cloud document file does not match its stored metadata.");
    }
    return size;
  } catch (error) {
    if (error.status) throw error;
    if (error.code === 404 || error.code === "storage/object-not-found") {
      throw httpError(500, "A saved cloud document file is missing from storage.");
    }
    throw error;
  }
}

async function readDocumentEntries(database, uid) {
  const records = (await database.ref("users/" + uid + "/documents").once("value")).val() || {};
  return Promise.all(Object.entries(records).map(async ([id, record]) => {
    if (!SAFE_ID.test(id) || !record || record.documentId !== id ||
        typeof record.storageId !== "string" || !SAFE_ID.test(record.storageId) ||
        !Number.isSafeInteger(record.fileSizeBytes) || !Number.isSafeInteger(record.stateSizeBytes)) {
      throw httpError(500, "A cloud document record is invalid. Contact support before changing your files.");
    }
    const assets = recordAssets(record.assets);
    if (assets.some(asset => !asset || typeof asset.assetId !== "string" || !SAFE_ID.test(asset.assetId) ||
        (asset.type !== "image/png" && asset.type !== "image/jpeg") ||
        !Number.isSafeInteger(asset.sizeBytes) || asset.sizeBytes < 1)) {
      throw httpError(500, "A cloud document has invalid image metadata.");
    }
    const normalized = Object.assign({}, record, { assets });
    const dataBytes = record.fileSizeBytes + record.stateSizeBytes +
      assets.reduce((total, asset) => total + asset.sizeBytes, 0);
    if (!Number.isSafeInteger(dataBytes) || !Number.isSafeInteger(record.bytesRequired) ||
        record.bytesRequired < dataBytes) {
      throw httpError(500, "A cloud document has invalid storage accounting metadata.");
    }
    const bytes = record.bytesRequired;
    return { id, record: normalized, bytes };
  }));
}

function requiredBytes(record, dataBytes) {
  let total = dataBytes;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    record.bytesRequired = total;
    const measured = dataBytes + Buffer.byteLength(JSON.stringify(record), "utf8");
    if (measured === total) break;
    total = measured;
  }
  record.bytesRequired = total;
  return total;
}

async function makeUploadPolicy(bucket, path, contentType, sizeBytes) {
  const [policy] = await bucket.file(path).generateSignedPostPolicyV4({
    expires: Date.now() + UPLOAD_URL_TTL_MS,
    fields: { key: path, "Content-Type": contentType },
    conditions: [
      ["content-length-range", 1, sizeBytes + 65536],
      ["eq", "$Content-Type", contentType],
      ["eq", "$key", path]
    ]
  });
  return { url: policy.url, fields: policy.fields, contentType };
}

async function removeExpiredReservations(database, bucket, uid) {
  const ref = database.ref("documentReservations/" + uid);
  const reservations = (await ref.once("value")).val() || {};
  for (const [uploadId, reservation] of Object.entries(reservations)) {
    if (Number(reservation.expiresAt) > Date.now()) continue;
    const errors = await deleteStoragePrefix(bucket, documentPrefix(uid, reservation.documentId, uploadId));
    if (errors.length) throw httpError(500, "Could not clean up an expired cloud document upload.");
    await ref.child(uploadId).remove();
  }
}

async function handleList(services, uid, res) {
  const [limits, snapshots, documents] = await Promise.all([
    snapshotCloud.readLimits(services.database),
    snapshotCloud.readSnapshotEntries(services.database, services.bucket, uid),
    readDocumentEntries(services.database, uid)
  ]);
  const snapshotBytes = snapshots.reduce((total, entry) => total + entry.bytes, 0);
  const documentBytes = documents.reduce((total, entry) => total + entry.bytes, 0);
  const recent = documents.map(({ id, record }) => ({
    id,
    name: record.name,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    fileSizeBytes: record.fileSizeBytes
  })).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return res.status(200).json({
    documents: recent,
    quota: {
      usedBytes: snapshotBytes + documentBytes,
      snapshotBytes,
      documentBytes,
      limitBytes: limits.freeBytes,
      snapshotCount: snapshots.length,
      documentCount: documents.length
    }
  });
}

async function signedReadUrl(bucket, path) {
  const [url] = await bucket.file(path).getSignedUrl({
    action: "read",
    expires: Date.now() + SIGNED_URL_TTL_MS
  });
  return url;
}

async function handleOpen(services, uid, documentId, res) {
  if (typeof documentId !== "string" || !SAFE_ID.test(documentId)) throw httpError(400, "The cloud document identifier is invalid.");
  const record = (await services.database.ref("users/" + uid + "/documents/" + documentId).once("value")).val();
  if (!record) throw httpError(404, "This cloud document is no longer available.");
  if (typeof record.storageId !== "string" || !SAFE_ID.test(record.storageId)) {
    throw httpError(500, "The cloud document storage location is invalid.");
  }
  const assetsList = recordAssets(record.assets);
  if (assetsList.some(asset => !asset || typeof asset.assetId !== "string" || !SAFE_ID.test(asset.assetId) ||
      (asset.type !== "image/png" && asset.type !== "image/jpeg"))) {
    throw httpError(500, "The cloud document image metadata is invalid.");
  }
  const prefix = documentPrefix(uid, documentId, record.storageId);
  const fileChecks = [
    readFileMetadata(services.bucket, prefix + "source.pdf", record.fileSizeBytes, "application/pdf"),
    readFileMetadata(services.bucket, prefix + "state.json", record.stateSizeBytes, "application/json"),
    ...assetsList.map(asset =>
      readFileMetadata(services.bucket, prefix + "assets/" + asset.assetId, asset.sizeBytes, asset.type))
  ];
  const [, sourceUrl, stateUrl, assets] = await Promise.all([
    Promise.all(fileChecks),
    signedReadUrl(services.bucket, prefix + "source.pdf"),
    signedReadUrl(services.bucket, prefix + "state.json"),
    Promise.all(assetsList.map(async asset => ({
      assetId: asset.assetId,
      type: asset.type,
      url: await signedReadUrl(services.bucket, prefix + "assets/" + asset.assetId)
    })))
  ]);
  return res.status(200).json({
    document: {
      id: documentId,
      name: record.name,
      fileSizeBytes: record.fileSizeBytes,
      sourceUrl,
      stateUrl,
      assets
    }
  });
}

async function handlePrepare(req, services, uid, res) {
  const request = normalizeRequest(req.body || {});
  const uploadId = randomUUID();
  const token = await acquireDocumentLock(services.database, uid);
  const reservationRef = services.database.ref("documentReservations/" + uid + "/" + uploadId);
  let reservationSaved = false;
  try {
    await removeExpiredReservations(services.database, services.bucket, uid);
    const [limits, snapshots, entries] = await Promise.all([
      snapshotCloud.readLimits(services.database),
      snapshotCloud.readSnapshotEntries(services.database, services.bucket, uid),
      readDocumentEntries(services.database, uid)
    ]);
    const existing = entries.find(entry => entry.id === request.documentId);
    const snapshotBytes = snapshots.reduce((total, entry) => total + entry.bytes, 0);
    const documentBytes = entries.reduce((total, entry) => total + entry.bytes, 0) - (existing ? existing.bytes : 0);
    const createdAt = existing ? existing.record.createdAt : new Date().toISOString();
    const record = {
      documentId: request.documentId,
      storageId: uploadId,
      name: request.name,
      createdAt,
      updatedAt: new Date().toISOString(),
      fileSizeBytes: request.fileSizeBytes,
      stateSizeBytes: request.stateSizeBytes,
      assets: request.assets,
      serverManaged: true
    };
    const dataBytes = request.fileSizeBytes + request.stateSizeBytes +
      request.assets.reduce((total, asset) => total + asset.sizeBytes, 0);
    if (!Number.isSafeInteger(dataBytes)) throw httpError(400, "The cloud document size is invalid.");
    const incomingBytes = requiredBytes(record, dataBytes);
    if (!Number.isSafeInteger(incomingBytes)) throw httpError(400, "The cloud document size is invalid.");
    const usedBytes = snapshotBytes + documentBytes;
    if (incomingBytes > limits.freeBytes || usedBytes + incomingBytes > limits.freeBytes) {
      throw httpError(413, "There is not enough cloud storage for this PDF and its edit state.", {
        requiredBytes: incomingBytes,
        usedBytes,
        limitBytes: limits.freeBytes
      });
    }
    const reservation = {
      token,
      uploadId,
      documentId: request.documentId,
      expiresAt: Date.now() + LOCK_TTL_MS,
      record,
      uploads: []
    };
    const base = documentPrefix(uid, request.documentId, uploadId);
    const uploads = await Promise.all([
      makeUploadPolicy(services.bucket, base + "source.pdf", "application/pdf", request.fileSizeBytes)
        .then(policy => Object.assign({ kind: "pdf" }, policy)),
      makeUploadPolicy(services.bucket, base + "state.json", "application/json", request.stateSizeBytes)
        .then(policy => Object.assign({ kind: "state" }, policy)),
      ...request.assets.map(asset =>
        makeUploadPolicy(services.bucket, base + "assets/" + asset.assetId, asset.type, asset.sizeBytes)
          .then(policy => Object.assign({ kind: "asset", assetId: asset.assetId }, policy)))
    ]);
    reservation.uploads.push(...uploads);
    await reservationRef.set(reservation);
    reservationSaved = true;
    return res.status(200).json({
      uploadId,
      uploads: reservation.uploads,
      quota: { usedBytes, requiredBytes: incomingBytes, limitBytes: limits.freeBytes }
    });
  } catch (error) {
    if (reservationSaved) await reservationRef.remove().catch(cleanupError =>
      console.error("Could not remove a failed document reservation.", cleanupError.message || "Unknown error"));
    await releaseDocumentLock(services.database, uid, token).catch(cleanupError =>
      console.error("Could not release a failed document lock.", cleanupError.message || "Unknown error"));
    throw error;
  }
}

async function validateUploadedFile(bucket, path, expectedSize, expectedType) {
  await readFileMetadata(bucket, path, expectedSize, expectedType);
}

async function handleCommit(req, services, uid, res) {
  const uploadId = req.body && req.body.uploadId;
  if (typeof uploadId !== "string" || !SAFE_ID.test(uploadId)) {
    throw httpError(400, "The cloud document upload identifier is invalid.");
  }
  const reservationRef = services.database.ref("documentReservations/" + uid + "/" + uploadId);
  const reservation = (await reservationRef.once("value")).val();
  if (!reservation) throw httpError(404, "The pending cloud document upload was not found. Start the save again.");
  const lock = (await services.database.ref("documentLocks/" + uid).once("value")).val();
  if (!lock || lock.token !== reservation.token) throw httpError(409, "The cloud document upload expired. Start the save again.");

  const documentRef = services.database.ref("users/" + uid + "/documents/" + reservation.documentId);
  const existing = (await documentRef.once("value")).val();
  if (existing && existing.storageId === uploadId) {
    await reservationRef.remove();
    await releaseDocumentLock(services.database, uid, reservation.token);
    return res.status(200).json({ documentId: reservation.documentId, document: existing });
  }

  const record = reservation.record;
  const prefix = documentPrefix(uid, reservation.documentId, uploadId);
  await validateUploadedFile(services.bucket, prefix + "source.pdf", record.fileSizeBytes, "application/pdf");
  await validateUploadedFile(services.bucket, prefix + "state.json", record.stateSizeBytes, "application/json");
  const assets = recordAssets(record.assets);
  for (const asset of assets) {
    await validateUploadedFile(services.bucket, prefix + "assets/" + asset.assetId, asset.sizeBytes, asset.type);
  }
  const [stateBytes] = await services.bucket.file(prefix + "state.json").download();
  let state;
  try {
    state = JSON.parse(stateBytes.toString("utf8"));
  } catch (error) {
    throw httpError(400, "The uploaded edit state is not valid JSON.");
  }
  if (!state || typeof state !== "object" || Array.isArray(state) ||
      state.version !== 1 || state.cloudDocumentId !== reservation.documentId || !Array.isArray(state.objects)) {
    throw httpError(400, "The uploaded edit state does not match this PDF.");
  }
  const referencedAssets = Array.from(new Set(state.objects
    .filter(object => object && object.t === "image")
    .map(object => object.assetId)));
  const reservedAssets = assets.map(asset => asset.assetId).sort();
  if (JSON.stringify(referencedAssets.sort()) !== JSON.stringify(reservedAssets)) {
    throw httpError(400, "The uploaded edit state does not match this PDF or its image files.");
  }

  const [limits, snapshots, entries] = await Promise.all([
    snapshotCloud.readLimits(services.database),
    snapshotCloud.readSnapshotEntries(services.database, services.bucket, uid),
    readDocumentEntries(services.database, uid)
  ]);
  const oldEntry = entries.find(entry => entry.id === reservation.documentId);
  const usedBytes = snapshots.reduce((total, entry) => total + entry.bytes, 0) +
    entries.reduce((total, entry) => total + entry.bytes, 0) - (oldEntry ? oldEntry.bytes : 0);
  if (usedBytes + record.bytesRequired > limits.freeBytes) {
    throw httpError(413, "Cloud storage changed during this save. There is no longer enough space for this PDF.");
  }

  await documentRef.set(record);
  const warnings = [];
  if (existing && existing.storageId !== uploadId) {
    const cleanupErrors = await deleteStoragePrefix(services.bucket,
      documentPrefix(uid, reservation.documentId, existing.storageId));
    if (cleanupErrors.length) warnings.push("The previous cloud document files could not all be removed.");
  }
  await reservationRef.remove();
  await releaseDocumentLock(services.database, uid, reservation.token);
  return res.status(200).json({ documentId: reservation.documentId, document: record, warnings });
}

async function handleCancel(req, services, uid, res) {
  const uploadId = req.body && req.body.uploadId;
  if (typeof uploadId !== "string" || !SAFE_ID.test(uploadId)) throw httpError(400, "The upload identifier is invalid.");
  const reservationRef = services.database.ref("documentReservations/" + uid + "/" + uploadId);
  const reservation = (await reservationRef.once("value")).val();
  if (!reservation) return res.status(200).json({ cancelled: true });
  const errors = await deleteStoragePrefix(services.bucket,
    documentPrefix(uid, reservation.documentId, uploadId));
  if (errors.length) throw httpError(500, "The incomplete cloud document could not be fully removed.");
  await reservationRef.remove();
  await releaseDocumentLock(services.database, uid, reservation.token);
  return res.status(200).json({ cancelled: true });
}

async function handleDelete(req, services, uid, res) {
  const documentId = req.query && req.query.id;
  if (typeof documentId !== "string" || !SAFE_ID.test(documentId)) {
    throw httpError(400, "The cloud document identifier is invalid.");
  }
  const token = await acquireDocumentLock(services.database, uid);
  try {
    const ref = services.database.ref("users/" + uid + "/documents/" + documentId);
    const record = (await ref.once("value")).val();
    if (!record) return res.status(200).json({ deleted: false });
    if (typeof record.storageId !== "string" || !SAFE_ID.test(record.storageId)) {
      throw httpError(500, "The cloud document storage location is invalid.");
    }
    await ref.remove();
    const errors = await deleteStoragePrefix(services.bucket,
      documentPrefix(uid, documentId, record.storageId));
    if (errors.length) {
      return res.status(200).json({
        deleted: true,
        warning: "The document was removed from your list, but some stored files could not be deleted."
      });
    }
    return res.status(200).json({ deleted: true });
  } finally {
    await releaseDocumentLock(services.database, uid, token);
  }
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  try {
    const services = await snapshotCloud.getServices();
    const uid = await snapshotCloud.authorize(req, services.auth);
    if (req.method === "GET") {
      const documentId = req.query && req.query.id;
      if (documentId) return await handleOpen(services, uid, documentId, res);
      return await handleList(services, uid, res);
    }
    if (req.method === "DELETE") return await handleDelete(req, services, uid, res);
    if (req.method === "POST") {
      const action = req.body && req.body.action;
      if (action === "prepare") return await handlePrepare(req, services, uid, res);
      if (action === "commit") return await handleCommit(req, services, uid, res);
      if (action === "cancel") return await handleCancel(req, services, uid, res);
    }
    res.setHeader("Allow", "GET, POST, DELETE");
    return res.status(405).json({ error: { message: "Method or cloud document action not allowed." } });
  } catch (error) {
    const status = Number.isInteger(error.status) ? error.status : 500;
    if (status >= 500) console.error("Cloud document request failed.", error.message || "Unknown error");
    return res.status(status).json({
      error: { message: error.message || "Could not complete the cloud document request." },
      details: error.details
    });
  }
};

module.exports.config = { api: { bodyParser: { sizeLimit: "1mb" } } };
