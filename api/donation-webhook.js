const { handleDonationWebhook } = require("./_donation-payment");

module.exports = handleDonationWebhook;
module.exports.config = { api: { bodyParser: false } };
