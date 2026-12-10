# Mobile media and billing

AI-credit and Premium purchases support the Bonde wallet and Flutterwave hosted bank-transfer
checkout. Server verification checks the exact reference, amount, currency, domain and
payment channel. Callback/reconciliation races grant each purchase once. Closing checkout
never confirms or cancels a payment. See [Flutterwave + Sudo](flutterwave-sudo.md).

Annual Premium costs ₦72,000 and releases 100 credits each month during the paid term.
Wallet mandates may renew automatically with the recorded consent; external bank transfers
cover one paid term and require manual renewal. Existing paid entitlements are preserved.

Voice transcription, private chat uploads, preview and send confirmation retain their
existing OpenAI/storage configuration. Payment-provider secrets never enter the app.
Data/TV vending remains disabled until a replacement supplier is configured.
