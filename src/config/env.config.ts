import dotenv from "dotenv";
import path from "path";

const envFilePath = path.resolve(process.cwd(), `.env`);

dotenv.config({ path: envFilePath });
const requiredVars = [
  "PORT",
  "DATABASE_URL",
  "JWT_SECRET",
  "JWT_REFRESH_EXPIRES",
  "JWT_EXPIRATION",
  "NODE_ENV",
  "AWS_S3_BUCKET_NAME",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_REGION",
  "AWS_CLOUDFRONT_URL",
  "PLUNK_SECRET_KEY",
  "SENDER_EMAIL",
  "CLIENT_URL",
];
const missing = requiredVars.filter((v) => !process.env[v]);

// How many reverse proxies sit in front of the app. Without the right value
// every request appears to come from the proxy, so per-IP rate limits turn
// into one shared limit for all visitors. Render puts one load balancer in
// front and sets RENDER=true, so that's the default there; elsewhere it's 0
// unless TRUST_PROXY_HOPS says otherwise.
const configuredTrustProxyHops = Number(
  process.env.TRUST_PROXY_HOPS ?? (process.env.RENDER === "true" ? 1 : 0),
);
const trustProxyHops =
  Number.isSafeInteger(configuredTrustProxyHops) &&
  configuredTrustProxyHops >= 0
    ? configuredTrustProxyHops
    : 0;

if (missing.length > 0) {
  throw new Error(
    `Missing required environment variables in ${envFilePath}: ${missing.join(", ")}`,
  );
}

export const env = {
  port: Number(process.env.PORT),
  databaseUrl: process.env.DATABASE_URL as string,
  nodeEnv: (process.env.NODE_ENV as string).trim().toLowerCase(),
  // Defaults to trusting no proxy headers; configure to match the real proxy chain.
  trustProxyHops,
  JWT_SECRET: process.env.JWT_SECRET as string,
  JWT_EXPIRATION: process.env.JWT_EXPIRATION as string,
  JWT_REFRESH_EXPIRES: process.env.JWT_REFRESH_EXPIRES as string,
  aws: {
    s3BucketName: process.env.AWS_S3_BUCKET_NAME as string,
    accessKeyId: process.env.AWS_ACCESS_KEY_ID as string,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY as string,
    region: process.env.AWS_REGION as string,
    cloudFrontUrl: ((process.env.AWS_CLOUDFRONT_URL as string) || "").replace(
      /\/$/,
      "",
    ),
  },
  // The address emails are sent FROM (verified with the email provider).
  senderEmail: process.env.SENDER_EMAIL as string,
  // The address shown to people as the platform contact: support lines in
  // emails, "paid to" on receipts, and where platform alerts fall back to.
  // Separate from senderEmail so the From address can stay as it is.
  platformEmail:
    (process.env.PLATFORM_EMAIL as string)?.trim() || "zuristudios53@gmail.com",
  // Plunk transactional email (replaces SendGrid). apiUrl is overridable in case
  // the account is on a different Plunk host.
  //
  // NOTE ON ATTACHMENTS: receipts are sent as PDF attachments (see
  // notifications/receiptPdf.ts). Plunk documents `attachments` on its
  // /v1/email/send endpoint, while the default below is the older /v1/send.
  // If receipts arrive with the body but no PDF, the endpoint is silently
  // ignoring the field — set PLUNK_API_URL to
  // https://api.useplunk.com/v1/email/send and re-test.
  plunk: {
    secretKey: process.env.PLUNK_SECRET_KEY as string,
    apiUrl:
      (process.env.PLUNK_API_URL as string) ||
      "https://next-api.useplunk.com/v1/send",
  },
  // Optional. When set, BullMQ queues (email sending, payment reconciliation)
  // run against this Redis instance and jobs are processed in the background
  // with retries. When unset, the app still works: emails send synchronously
  // inline and there's no reconciliation sweep — see src/queue/README.md.
  // Hosting dashboards (e.g. Render) keep quotes pasted from a .env file as
  // part of the value, which breaks the connection, so strip them.
  redisUrl: (process.env.REDIS_URL ?? "").trim().replace(/^["']|["']$/g, ""),
  // Recurring jobs (reconciliation, reminders) run from this process. On by
  // default only in production, so a laptop pointed at a shared database
  // doesn't start sending reminder emails. Set SCHEDULER_ENABLED=true|false to
  // override. Each job can also be switched off from the platform console.
  // Which part of the app this process runs. "api" answers requests and only
  // adds jobs to the queues; "worker" runs the queue workers and the scheduler
  // and answers no requests; "all" (the default, for development) does both.
  // In production they are two services so background work can never slow the API.
  appRole: (["api", "worker"].includes(
    (process.env.APP_ROLE ?? "").trim().toLowerCase(),
  )
    ? (process.env.APP_ROLE as string).trim().toLowerCase()
    : "all") as "all" | "api" | "worker",
  schedulerEnabled:
    process.env.SCHEDULER_ENABLED !== undefined
      ? process.env.SCHEDULER_ENABLED.trim().toLowerCase() === "true"
      : (process.env.NODE_ENV ?? "").trim().toLowerCase() === "production",
  clientUrl: process.env.CLIENT_URL as string,
  // The API's public address, for things emails must fetch (the logo).
  apiPublicUrl: (
    (process.env.API_PUBLIC_URL as string) || "https://api.zuristudios.com"
  ).replace(/\/$/, ""),
  // Encrypts authenticator-app secrets (32 random bytes, base64). Optional:
  // without it a key is derived from JWT_SECRET. Set it in production, and
  // never change it once set, or everyone's two-step sign-in stops working.
  // Two-step sign-in is optional for studio admins and the super admin: they
  // can turn it on from their security settings, but it never blocks the
  // dashboard. Set REQUIRE_2FA_FOR_ADMINS=true to make it mandatory again.
  require2faForAdmins:
    (process.env.REQUIRE_2FA_FOR_ADMINS ?? "false").trim().toLowerCase() ===
    "true",
  // Cloudflare Turnstile (the security check on guest actions). Required in production.
  turnstileSecret: (process.env.TURNSTILE_SECRET_KEY as string) || "",
  // Optional extra fixed guest keys (the live key is managed in the super admin).
  guestApiKeys: (process.env.GUEST_API_KEYS ?? "")
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean),
  totpEncryptionKey: (process.env.TOTP_ENCRYPTION_KEY as string) || "",
  // Encrypts personal fields in the database (phones, addresses, notes, payout
  // numbers): see src/security/fieldCrypto.ts. Both keys are required in
  // production; FIELD_BLIND_INDEX_KEY makes phone search work. Never
  // change or lose FIELD_ENCRYPTION_KEY: to rotate, give the new key a new
  // FIELD_ENCRYPTION_KEY_ID and move the old one to FIELD_ENCRYPTION_OLD_KEYS
  // ("k1:base64,..."), then run scripts/encrypt-fields.ts.
  fieldEncryption: {
    key: (process.env.FIELD_ENCRYPTION_KEY as string) || "",
    keyId: (process.env.FIELD_ENCRYPTION_KEY_ID ?? "k1").trim() || "k1",
    oldKeys: (process.env.FIELD_ENCRYPTION_OLD_KEYS ?? "")
      .split(",")
      .map((k) => k.trim())
      .filter(Boolean),
    blindIndexKey: (process.env.FIELD_BLIND_INDEX_KEY as string) || "",
  },
  // WhatsApp Cloud API (Meta). Business-started messages must use templates
  // Meta has approved; their names are configurable. Off until the token and
  // phone number id are set.
  whatsapp: {
    token: (process.env.WHATSAPP_TOKEN as string) || "",
    phoneNumberId: (process.env.WHATSAPP_PHONE_NUMBER_ID as string) || "",
    apiVersion: (process.env.WHATSAPP_API_VERSION as string) || "v21.0",
    language: (process.env.WHATSAPP_TEMPLATE_LANGUAGE as string) || "en",
    templates: {
      confirmed:
        (process.env.WHATSAPP_TEMPLATE_CONFIRMED as string) ||
        "booking_confirmed",
      reminder:
        (process.env.WHATSAPP_TEMPLATE_REMINDER as string) ||
        "booking_reminder",
    },
  },
  // Web push (VAPID). Generate once with `npx web-push generate-vapid-keys`.
  // Without the keys, push stays off and the app says so.
  vapid: {
    publicKey: (process.env.VAPID_PUBLIC_KEY as string) || "",
    privateKey: (process.env.VAPID_PRIVATE_KEY as string) || "",
    subject:
      (process.env.VAPID_SUBJECT as string) || "mailto:zuristudios53@gmail.com",
  },
  // Studio slug used when a request carries no studio hint (subdomain/header).
  // Apex host of the platform, e.g. "app.example.com"; its subdomains are
  // studios and the apex itself is the super-admin surface.
  rootDomain: (process.env.ROOT_DOMAIN as string) || "",
  // Session cookie SameSite. "lax" when the site and API share a domain; "none"
  // only for a cross-site development setup (e.g. Vercel + Render).
  cookieSameSite: (process.env.COOKIE_SAMESITE === "none" ? "none" : "lax") as
    | "none"
    | "lax",
  paystack: {
    secretKey: (process.env.PAYSTACK_SECRET_KEY ?? "").trim(),
    publicKey: (process.env.PAYSTACK_PUBLIC_KEY ?? "").trim(),
    configured: Boolean(
      (process.env.PAYSTACK_SECRET_KEY ?? "").trim() &&
      (process.env.PAYSTACK_PUBLIC_KEY ?? "").trim(),
    ),
    // Paystack's fee on a local Ghana payment, in percent. Used to add the fee
    // for customers when a business has them pay it.
    feePercent: Number(process.env.PAYSTACK_FEE_PERCENT) || 1.95,
    // Subscription plan codes (created once on Paystack). Retained for reference
    // but no longer used for billing: Paystack subscriptions can only be charged
    // to a card, and Ghana studios pay by Mobile Money, which cannot auto-recur.
    // Billing is therefore a one-time charge per period + manual renewal.
    plans: {
      STANDARD_MONTHLY:
        (process.env.PAYSTACK_PLAN_STANDARD_MONTHLY as string) || "",
      STANDARD_YEARLY:
        (process.env.PAYSTACK_PLAN_STANDARD_YEARLY as string) || "",
      PREMIUM_MONTHLY:
        (process.env.PAYSTACK_PLAN_PREMIUM_MONTHLY as string) || "",
      PREMIUM_YEARLY:
        (process.env.PAYSTACK_PLAN_PREMIUM_YEARLY as string) || "",
    },
    // Default plan prices in GHS per period, used until the super admin sets
    // prices in the platform console (Billing). The console's values are what
    // is charged and shown; these are only the fallback. The *_YEARLY values
    // are no longer read: a yearly price is always 10x the monthly one (see
    // YEARLY_MONTHS_CHARGED in platform/platformService).
    prices: {
      STANDARD_MONTHLY: Number(process.env.PLAN_STANDARD_MONTHLY) || 150,
      STANDARD_YEARLY: Number(process.env.PLAN_STANDARD_YEARLY) || 1500,
      PREMIUM_MONTHLY: Number(process.env.PLAN_PREMIUM_MONTHLY) || 350,
      STOREFRONT_MONTHLY: Number(process.env.PLAN_STOREFRONT_MONTHLY) || 200,
      PREMIUM_YEARLY: Number(process.env.PLAN_PREMIUM_YEARLY) || 3500,
    },
  },
};
