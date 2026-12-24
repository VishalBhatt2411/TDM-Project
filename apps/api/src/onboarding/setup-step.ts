import type { OrganizationRecord } from "@tdm/postgres-adapter";

/**
 * Where an incomplete organization's wizard stands, so a returning person lands on the right screen:
 * "connected_app" — only a brand-new sign-up opens here (the web app navigates to it directly); a returning person never does;
 * "credentials"   — the key and secret are not both saved yet, or they are saved but Salesforce has not been authorized (or the
 *                   authorization was reset). A person resuming has already created the Connected App, so they land on its credentials;
 * "connecting"    — authorization was attempted: it failed, or it succeeded and the package deploy is not finished.
 */
export type SetupStep = "connected_app" | "credentials" | "connecting";

export function resolveSetupStep(
  org: Pick<OrganizationRecord, "sfConsumerKey" | "hasConsumerSecret" | "connectionStatus">,
): SetupStep {
  if (!org.sfConsumerKey || !org.hasConsumerSecret) return "credentials";
  return org.connectionStatus === "pending" ? "credentials" : "connecting";
}
