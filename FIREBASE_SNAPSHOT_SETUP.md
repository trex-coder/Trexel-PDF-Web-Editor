# Cloud document and snapshot storage setup

Cloud PDFs are saved through `/api/cloud-documents`. The API uses Firebase Admin to enforce the configured storage limit, issue signed upload/download URLs, and keep each account's files private. New edits are no longer uploaded as a chain of cloud snapshots.

Saving to cloud stores the original PDF, the current editable state, and any inserted image assets. Choose **Save PDF and edits to cloud** when closing a document; only saved cloud documents appear in the startup page's Recent list and can be reopened without selecting the original file again. Cloud document saves require a verified Firebase account.

While saving, a floating toast shows upload progress and percentage through file transfer and server verification. It remains visible until the save succeeds or fails; keep the editor open until it completes.

## Firebase client configuration

The app's `/api/firebase-config` endpoint reads the Firebase web configuration from Vercel environment variables. Configure these client values:

- `FIREBASE_API_KEY`
- `FIREBASE_AUTH_DOMAIN`
- `FIREBASE_PROJECT_ID`
- `FIREBASE_STORAGE_BUCKET`
- `FIREBASE_MESSAGING_SENDER_ID`
- `FIREBASE_APP_ID`
- `FIREBASE_DATABASE_URL`: optional; defaults to the Trexel Realtime Database URL already used by the app.

The cloud document API also requires these server-side Vercel values:

- `FIREBASE_SERVICE_ACCOUNT_JSON`: the full Firebase service-account JSON, stored as a secret environment variable and never exposed to the browser.
- `FIREBASE_STORAGE_BUCKET`: the project's Firebase Storage bucket.
- `FIREBASE_DATABASE_URL`: the project's Realtime Database URL (optional if using the default Trexel URL).

## Deploy Firebase security rules

Deploy `firebase.database.rules.json` and `firebase.storage.rules`. The client-side snapshot rules allow only verified users to access snapshots under their own UID and limit snapshot images to 10 MB in PNG or JPEG format. Cloud document reads and writes go through the authenticated server API; download links expire after five minutes and upload links after one hour.

Apply `firebase.storage.cors.json` to the bucket so the browser can upload through the signed links:

```text
gcloud storage buckets update gs://YOUR_STORAGE_BUCKET --cors-file=firebase.storage.cors.json
```

## Configure account limits

In Firebase Realtime Database, set:

- `/snapshotConfig/limits/freeBytes` to `250000000` for 250 MB.
- `/snapshotConfig/limits/paidBytes` to `500000000000` for 500 GB.

If either value is absent, the default above is used. Values are decimal bytes. Paid access is not implemented yet, so all accounts currently use `freeBytes`.

Cloud document saves are checked server-side against the combined size of saved PDFs, edit states, inserted images, and existing snapshot history. A save is rejected if the full document would exceed the available limit; existing cloud documents are not automatically deleted to make room. Older cloud snapshots remain available in Snapshot Manager and continue to count against quota until deleted. New edits are saved as the current PDF plus its edit state when you choose the cloud-save close action. The Recent list includes cloud documents only, not PDFs merely opened locally.
