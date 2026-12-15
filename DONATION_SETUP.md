# UPI donation setup

The web landing page displays the static UPI QR in `Asset/donation-upi-qr.png` and the UPI ID shown in the donation dialog. Donors scan the QR with any UPI app. The page does not initiate, verify, or automatically record payments.

## Raised-total meter

The donation dialog continues to read the live total from `/api/donation-total`, which reads the Firebase Realtime Database value at `/fundraising/raisedTotal`. After confirming a donation, update that value in the database; the web meter will display it the next time the dialog is opened.

The existing donation order, verification, and webhook API files are not used by the web landing page.
