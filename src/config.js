require('dotenv').config();

// Fireblocks Sandbox webhook signing public key.
// Replace with Production public key when going live.
const FIREBLOCKS_SANDBOX_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAw+fZuC+0vDYTf8fYnCN6
71iHg98lPHBmafmqZqb+TUexn9sH6qNIBZ5SgYFxFK6dYXIuJ5uoORzihREvZVZP
8DphdeKOMUrMr6b+Cchb2qS8qz8WS7xtyLU9GnBn6M5mWfjkjQr1jbilH15Zvcpz
ECC8aPUAy2EbHpnr10if2IHkIAWLYD+0khpCjpWtsfuX+LxqzlqQVW9xc6z7tshK
eCSEa6Oh8+ia7Zlu0b+2xmy2Arb6xGl+s+Rnof4lsq9tZS6f03huc+XVTmd6H2We
WxFMfGyDCX2akEg2aAvx7231/6S0vBFGiX0C+3GbXlieHDplLGoODHUt5hxbPJnK
IwIDAQAB
-----END PUBLIC KEY-----`;

module.exports = {
  sumsub: {
    apiUrl     : process.env.SUMSUB_API_URL     || 'https://api.sumsub.com',
    appToken   : process.env.SUMSUB_APP_TOKEN,
    secretKey  : process.env.SUMSUB_SECRET_KEY,
    trLevelName: process.env.TR_LEVEL_NAME      || 'travel-rule-sdk',
    sdkTtlSecs : parseInt(process.env.TR_SDK_TTL_SECS) || 3600,
  },

  fireblocks: {
    // Override via FIREBLOCKS_PUBLIC_KEY env var for production key
    publicKey: process.env.FIREBLOCKS_PUBLIC_KEY || FIREBLOCKS_SANDBOX_PUBLIC_KEY,
  },

  mail: {
    host            : process.env.MAILTRAP_HOST         || 'sandbox.smtp.mailtrap.io',
    port            : parseInt(process.env.MAILTRAP_PORT) || 2525,
    user            : process.env.MAILTRAP_USER,
    pass            : process.env.MAILTRAP_PASS,
    fromName        : process.env.EMAIL_FROM_NAME        || 'Travel Rule System',
    fromAddress     : process.env.EMAIL_FROM_ADDRESS     || 'noreply@example.com',
    defaultNotifyEmail: process.env.DEFAULT_NOTIFY_EMAIL,
  },

  app: {
    baseUrl      : process.env.APP_BASE_URL   || 'http://localhost:3000',
    port         : parseInt(process.env.PORT) || 3000,
    webhookSecret: process.env.WEBHOOK_SECRET,
  },
};
