# Cloud snapshot quota setup

Cloud snapshots use the Firebase client SDK directly. No Firebase service-account secret or server-side snapshot API is required.

Snapshot history is cloud-only and requires a verified Firebase account. Existing browser-stored snapshot history is cleared by the editor; new snapshots are held in memory only until their cloud upload succeeds. Keep the editor open if an upload is pending.

## Firebase client configuration

The app's `/api/firebase-config` endpoint reads the Firebase web configuration from Vercel environment variables. Configure:

- `FIREBASE_API_KEY`
- `FIREBASE_AUTH_DOMAIN`
- `FIREBASE_PROJECT_ID`
- `FIREBASE_STORAGE_BUCKET`
- `FIREBASE_MESSAGING_SENDER_ID`
- `FIREBASE_APP_ID`
- `FIREBASE_DATABASE_URL`: optional; defaults to the Trexel Realtime Database URL already used by the app.

## Deploy Firebase security rules

Deploy `firebase.database.rules.json` and `firebase.storage.rules`. These rules allow only verified users to read and write snapshots under their own UID, and limit each uploaded image to 10 MB in PNG or JPEG format.

If browser uploads are blocked by CORS, apply `firebase.storage.cors.json` to the bucket:

```text
gcloud storage buckets update gs://YOUR_STORAGE_BUCKET --cors-file=firebase.storage.cors.json
```

## Configure account limits

In Firebase Realtime Database, set:

- `/snapshotConfig/limits/freeBytes` to `250000000` for 250 MB.
- `/snapshotConfig/limits/paidBytes` to `500000000000` for 500 GB.

If either value is absent, the default above is used. Values are decimal bytes. Paid access is not implemented yet, so all accounts currently use `freeBytes`; the paid value is dormant until paid-entitlement checks exist.

The client prunes oldest snapshots to fit the configured limit and keeps at most 50 per PDF. Since uploads are direct from the client, these quota and retention limits are best-effort and can be bypassed by a modified client; Firebase rules still isolate each user's data. Original PDF files are not uploaded.
