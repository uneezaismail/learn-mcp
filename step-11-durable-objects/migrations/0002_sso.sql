-- Enterprise SSO (OIDC + SAML) provider table for @better-auth/sso on Cloudflare D1

CREATE TABLE IF NOT EXISTS "ssoProvider" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "issuer" TEXT NOT NULL,
  "oidcConfig" TEXT,
  "samlConfig" TEXT,
  "userId" TEXT REFERENCES "user"("id") ON DELETE CASCADE,
  "providerId" TEXT NOT NULL UNIQUE,
  "organizationId" TEXT,
  "domain" TEXT NOT NULL,
  "domainVerified" INTEGER NOT NULL DEFAULT 0
);
