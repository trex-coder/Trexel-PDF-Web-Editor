# Cloud snapshot quota setup

Cloud snapshot writes are handled by the Vercel API so users cannot bypass the per-account quota with direct Firebase writes.

## Vercel environment

Configure these server environment variables:

- `FIREBASE_SERVICE_ACCOUNT_JSON`: the Firebase service-account JSON, stored as a Vercel secret. Do not put this value in client-side configuration.
- `FIREBASE_STORAGE_BUCKET`: the project's Cloud Storage bucket name.
- `FIREBASE_DATABASE_URL`: optional; defaults to the Trexel Realtime Database URL already used by the app.

The service account needs Firebase Authentication token verification, Realtime Database read/write, and Cloud Storage object read/write permissions.

## Deploy Firebase security settings

Deploy `firebase.database.rules.json` and `firebase.storage.rules`. The database rules keep snapshot reads private to the verified owner and block client writes. Storage rules block direct client writes; the API uses short-lived signed upload URLs.

Apply the bucket CORS policy in `firebase.storage.cors.json` to the Firebase Storage bucket so the browser can upload to those signed URLs. For example, with Google Cloud CLI:

```text
gcloud storage buckets update gs://YOUR_STORAGE_BUCKET --cors-file=firebase.storage.cors.json
```

## Edit account limits

In Firebase Realtime Database, set:

- `/snapshotConfig/limits/freeBytes` to `250000000` for 250 MB.
- `/snapshotConfig/limits/paidBytes` to `500000000000` for 500 GB.

If either value is absent, the default above is used. Values are decimal bytes. Paid access is not implemented yet, so all accounts currently use `freeBytes`; the paid value is dormant until trusted paid-entitlement checks exist.

If you lower the active limit below an account's current usage, its next sync prunes the oldest snapshots until it fits. The API also keeps at most 50 snapshots per PDF. Original PDF files are not uploaded.
