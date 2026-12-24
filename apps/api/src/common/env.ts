import "dotenv/config";
import { isUUID } from "class-validator";

/**
 * The API's single, validated view of its environment. Evaluated once, on first import —
 * before AppModule's decorators run — so a missing/weak secret stops the process at boot
 * with an actionable message instead of silently falling back to an insecure default.
 *
 * Dev-only conveniences (localhost origins/redirects) apply only when NODE_ENV is not
 * "production"; in production every externally-reachable URL must be set explicitly
 * and served over HTTPS.
 */
export interface AppEnv {
  isProduction: boolean;
  port: number;
  jwtSecret: string;
  encryptionKey: string;
  webOrigin: string;
  adminWebOrigin: string;
  corsOrigins: string[];
  trustProxyHops: number;
  enableApiDocs: boolean;
  /** Each tenant's customer app is served on "<org slug>.<tenantBaseDomain>". */
  tenantBaseDomain: string;
  sfOAuthRedirectUri: string;
  sfOnboardingRedirectUri: string;
  anthropicApiKey?: string;
  /** Vision-capable model used for the advisory licence-photo read. */
  anthropicModel: string;
  /**
   * "in-process": the API's own cron timers run the background jobs (a long-running server).
   * "external": an outside scheduler triggers them over HTTP (serverless, where no process outlives a request).
   */
  schedulerMode: SchedulerMode;
  /** Bearer secret an external scheduler presents to trigger a job; only set in "external" mode. */
  jobTriggerSecret?: string;
  /**
   * scrypt hash ("salt:key" hex, see hashSecret) of the platform operator password that opens the
   * operator console (/platform). Unset, the console and its API don't exist (404).
   */
  platformOperatorPasswordHash?: string;
  /**
   * Tenant whose Salesforce org sends every onboarding email (sign-up confirmation, resend, resume link), so the sender
   * never depends on the request's Host header. Unset → the tenant the platform's own origin host resolves to.
   */
  onboardingMailOrganizationId?: string;
  /** The platform's own SMTP mailbox for onboarding mail (ONBOARDING_SMTP_USER + _PASSWORD, set together); unset → the pinned-Salesforce sender. */
  onboardingSmtp?: { host: string; port: number; user: string; password: string; fromName: string };
  /** Upstash Redis REST credentials for rate-limit counters shared across serverless instances; unset → per-instance memory. */
  upstashRedis?: { url: string; token: string };
}

export type SchedulerMode = "in-process" | "external";
const SCHEDULER_MODES: readonly SchedulerMode[] = ["in-process", "external"];

const MIN_JWT_SECRET_LENGTH = 32;

function loadEnv(source: NodeJS.ProcessEnv): AppEnv {
  const errors: string[] = [];
  const isProduction = source.NODE_ENV === "production";

  const read = (name: string): string | undefined => {
    const value = source[name]?.trim();
    return value ? value : undefined;
  };
  const required = (name: string): string => {
    const value = read(name);
    if (!value) errors.push(`${name} is required.`);
    return value ?? "";
  };
  /** Required in production; a localhost default is allowed only in development. */
  const url = (name: string, devDefault: string): string => {
    const value = read(name) ?? (isProduction ? undefined : devDefault);
    if (!value) {
      errors.push(`${name} is required in production.`);
      return "";
    }
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      errors.push(`${name} must be an absolute URL.`);
      return value;
    }
    if (isProduction && parsed.protocol !== "https:") {
      errors.push(`${name} must use https in production.`);
    }
    return value.replace(/\/+$/, "");
  };

  required("DATABASE_URL");

  const jwtSecret = required("JWT_SECRET");
  if (jwtSecret && jwtSecret.length < MIN_JWT_SECRET_LENGTH) {
    errors.push(`JWT_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters.`);
  }

  const encryptionKey = required("ENCRYPTION_KEY");
  if (encryptionKey && !/^[0-9a-fA-F]{64}$/.test(encryptionKey)) {
    errors.push("ENCRYPTION_KEY must be a 64-character hex string (32 bytes).");
  }

  const port = Number(read("PORT") ?? 3000);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) errors.push("PORT must be a valid TCP port.");

  const trustProxyHops = Number(read("TRUST_PROXY_HOPS") ?? (isProduction ? 1 : 0));
  if (!Number.isInteger(trustProxyHops) || trustProxyHops < 0) errors.push("TRUST_PROXY_HOPS must be a non-negative integer.");

  const tenantBaseDomain = (read("TENANT_BASE_DOMAIN") ?? (isProduction ? "" : "localhost")).toLowerCase();
  if (!tenantBaseDomain) {
    errors.push("TENANT_BASE_DOMAIN is required in production.");
  } else if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(tenantBaseDomain)) {
    errors.push("TENANT_BASE_DOMAIN must be a bare hostname (no scheme, port or path), e.g. tdm.example.com.");
  }

  const schedulerMode = (read("SCHEDULER_MODE") ?? "in-process") as SchedulerMode;
  if (!SCHEDULER_MODES.includes(schedulerMode)) errors.push(`SCHEDULER_MODE must be one of: ${SCHEDULER_MODES.join(", ")}.`);
  const jobTriggerSecret = read("JOB_TRIGGER_SECRET");
  if (schedulerMode === "external" && (!jobTriggerSecret || jobTriggerSecret.length < MIN_JWT_SECRET_LENGTH)) {
    errors.push(`JOB_TRIGGER_SECRET of at least ${MIN_JWT_SECRET_LENGTH} characters is required when SCHEDULER_MODE=external.`);
  }

  const platformOperatorPasswordHash = read("PLATFORM_OPERATOR_PASSWORD_HASH")?.toLowerCase();
  if (platformOperatorPasswordHash && !/^[0-9a-f]{32}:[0-9a-f]{128}$/.test(platformOperatorPasswordHash)) {
    errors.push("PLATFORM_OPERATOR_PASSWORD_HASH must be generated with `npm run platform:hash-password -w apps/api`.");
  }

  // Ids are generated lower-case and compared as text, so an upper-case paste is normalised rather than silently never matching.
  const onboardingMailOrganizationId = read("ONBOARDING_MAIL_ORGANIZATION_ID")?.toLowerCase();
  if (onboardingMailOrganizationId && !isUUID(onboardingMailOrganizationId)) {
    errors.push("ONBOARDING_MAIL_ORGANIZATION_ID must be an organization id (a UUID).");
  }

  const smtpUser = read("ONBOARDING_SMTP_USER");
  const smtpPassword = read("ONBOARDING_SMTP_PASSWORD");
  if (!smtpUser !== !smtpPassword && isProduction) {
    errors.push("ONBOARDING_SMTP_USER and ONBOARDING_SMTP_PASSWORD must be set together (for Gmail, an App Password).");
  } else if (smtpUser && !/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(smtpUser)) {
    errors.push("ONBOARDING_SMTP_USER must be the mailbox's email address.");
  }
  const smtpPort = Number(read("ONBOARDING_SMTP_PORT") ?? 465);
  if (!Number.isInteger(smtpPort) || smtpPort <= 0 || smtpPort > 65535) errors.push("ONBOARDING_SMTP_PORT must be a valid TCP port.");

  const upstashUrl = read("UPSTASH_REDIS_REST_URL");
  const upstashToken = read("UPSTASH_REDIS_REST_TOKEN");
  if (!upstashUrl !== !upstashToken) {
    errors.push("UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN must be set together.");
  } else if (upstashUrl && !/^https:\/\//.test(upstashUrl)) {
    errors.push("UPSTASH_REDIS_REST_URL must be an https URL.");
  }

  const webOrigin = url("WEB_ORIGIN", "http://localhost:5173");
  const adminWebOrigin = read("ADMIN_WEB_ORIGIN") ? url("ADMIN_WEB_ORIGIN", webOrigin) : webOrigin;

  const env: AppEnv = {
    isProduction,
    port,
    jwtSecret,
    encryptionKey,
    webOrigin,
    adminWebOrigin,
    corsOrigins: [...new Set([webOrigin, adminWebOrigin])],
    trustProxyHops,
    enableApiDocs: read("ENABLE_API_DOCS") ? read("ENABLE_API_DOCS") === "true" : !isProduction,
    tenantBaseDomain,
    sfOAuthRedirectUri: url("SF_OAUTH_REDIRECT_URI", "http://localhost:3000/api/v1/admin/auth/salesforce/callback"),
    sfOnboardingRedirectUri: url("SF_ONBOARDING_REDIRECT_URI", "http://localhost:3000/api/v1/onboarding/salesforce/callback"),
    anthropicApiKey: read("ANTHROPIC_API_KEY"),
    anthropicModel: read("ANTHROPIC_MODEL") ?? "claude-sonnet-5-5",
    schedulerMode,
    jobTriggerSecret: schedulerMode === "external" ? jobTriggerSecret : undefined,
    platformOperatorPasswordHash,
    onboardingMailOrganizationId,
    onboardingSmtp:
      smtpUser && smtpPassword
        ? { host: read("ONBOARDING_SMTP_HOST") ?? "smtp.gmail.com", port: smtpPort, user: smtpUser, password: smtpPassword, fromName: read("ONBOARDING_MAIL_FROM_NAME") ?? "TDM Platform" }
        : undefined,
    upstashRedis: upstashUrl && upstashToken ? { url: upstashUrl.replace(/\/+$/, ""), token: upstashToken } : undefined,
  };

  if (errors.length > 0) {
    throw new Error(`Invalid environment configuration:\n  - ${errors.join("\n  - ")}`);
  }
  return env;
}

export const env: AppEnv = loadEnv(process.env);
