import * as React from "react";
import { useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound } from "lucide-react";
import {
  getOrganizationStatus,
  getSalesforceAuthorizeUrl,
  hasOnboardingSession,
  resendVerificationEmail,
  saveSalesforceCredentials,
} from "@/api/onboarding";
import { OnboardingUnavailable } from "@/components/onboarding/OnboardingUnavailable";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { errorMessage, errorStatus } from "@/lib/api-error";

function RedirectNote() {
  return (
    <p className="text-center text-xs text-muted-foreground">
      You'll be redirected to Salesforce to sign in and approve access — that's normal, and we never see your Salesforce password.
    </p>
  );
}

export function SalesforceCredentialsPage() {
  const { organizationId } = useParams<{ organizationId: string }>();
  // Undefined until edited, so the saved values show without an effect copying them into state.
  const [consumerKey, setConsumerKey] = React.useState<string>();
  const [consumerSecret, setConsumerSecret] = React.useState("");
  const [loginUrl, setLoginUrl] = React.useState<string>();
  const [changingCredentials, setChangingCredentials] = React.useState(false);

  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: ["onboarding", organizationId, "status"],
    queryFn: () => getOrganizationStatus(organizationId!),
    enabled: !!organizationId && hasOnboardingSession(organizationId),
    // The confirmation link is opened in another tab/mail app — pick the result up without a manual reload.
    // A 404 means the setup key no longer opens this setup, and polling won't change that.
    refetchInterval: (query) => (query.state.data?.emailVerified || errorStatus(query.state.error) === 404 ? false : 5000),
  });
  const org = status.data;
  // Another browser resumed the setup (which replaces the key) or it is gone: the key stored here opens nothing.
  const keyRejected = status.isError && errorStatus(status.error) === 404;

  const emailPending = org?.emailVerified === false;
  const savedCredentials = org?.credentialsSaved ? org : undefined;
  // Connected but the package deploy hasn't finished: the API refuses to change a connected organization's Connected App.
  const connected = org?.connectionStatus === "connected";
  const showForm = !savedCredentials || (changingCredentials && !connected);
  const consumerKeyValue = consumerKey ?? savedCredentials?.consumerKey ?? "";
  const loginUrlValue = loginUrl ?? savedCredentials?.loginUrl ?? "";

  const resend = useMutation({ mutationFn: () => resendVerificationEmail(organizationId!) });

  // Takes the browser to Salesforce to authorize. The form saves the typed credentials first; the saved ones are used as they are.
  const connect = useMutation({
    mutationFn: async ({ saveCredentials }: { saveCredentials: boolean }) => {
      if (saveCredentials) {
        await saveSalesforceCredentials(organizationId!, {
          consumerKey: consumerKeyValue,
          consumerSecret,
          loginUrl: loginUrlValue.trim() || undefined,
        });
      }
      return getSalesforceAuthorizeUrl(organizationId!);
    },
    onSuccess: (authorizationUrl) => {
      // Full-page navigation, same convention as AdminLoginPage's "Login with Salesforce" —
      // this must leave the SPA entirely to reach Salesforce's hosted authorization page.
      window.location.href = authorizationUrl;
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: ["onboarding", organizationId, "status"] });
    },
  });
  const failure = connect.isError
    ? errorMessage(
        connect.error,
        connect.variables?.saveCredentials
          ? "Couldn't save these credentials. Double-check them and try again."
          : "Couldn't start the connection to Salesforce. Please try again.",
      )
    : undefined;

  if (!organizationId || !hasOnboardingSession(organizationId) || keyRejected) return <OnboardingUnavailable />;

  if (status.isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center px-4">
        <p role="status" className="text-sm text-muted-foreground">
          Loading…
        </p>
      </div>
    );
  }

  // Any other load failure (network, server): offer a retry. Once data exists the page keeps showing it.
  if (status.isError && !status.data) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-muted/30 px-4">
        <Card role="alert" className="w-full max-w-md">
          <CardHeader className="items-center text-center">
            <CardTitle as="h1">Couldn't load your setup</CardTitle>
            <CardDescription>Check your connection and try again.</CardDescription>
          </CardHeader>
          <CardContent>
            <Button className="w-full" onClick={() => void status.refetch()}>
              Try again
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-muted/30 px-4">
      <Card className="w-full max-w-md">
        <CardHeader className="items-center text-center">
          <KeyRound className="mb-2 h-8 w-8 text-primary" />
          <CardTitle as="h1">Connect Your Salesforce Org</CardTitle>
          {org && (
            <p className="break-words text-sm text-muted-foreground">
              Setting up <span className="font-medium text-foreground">{org.name}</span> ({org.slug})
            </p>
          )}
          <CardDescription>
            {!savedCredentials
              ? "Paste the Consumer Key and Consumer Secret from the Connected App you just created."
              : connected
                ? "Salesforce is connected, but setup hasn't finished. Reconnect to run it again."
                : "Your Connected App credentials are saved. Continue to Salesforce to approve access."}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {emailPending && (
            <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900" role="status">
              Confirm your email first — we sent you a link{org?.contactEmailMasked ? ` at ${org.contactEmailMasked}` : ""}. This page unlocks as soon as you open it.{" "}
              <button
                type="button"
                className="font-medium underline disabled:opacity-60"
                disabled={resend.isPending || resend.isSuccess}
                onClick={() => resend.mutate()}
              >
                {resend.isSuccess ? "Sent — check your inbox" : resend.isPending ? "Sending…" : "Resend the email"}
              </button>
              {resend.isError && <span className="block text-destructive">{errorMessage(resend.error, "Couldn't resend right now. Try again in a minute.")}</span>}
            </div>
          )}
          {org?.connectionStatus === "error" && org.connectionError && (
            <div role="alert" className="rounded-md bg-destructive/10 p-3 text-destructive">
              <p className="text-sm font-medium">Salesforce couldn't connect</p>
              <p className="mt-1 break-words text-xs">{org.connectionError}</p>
            </div>
          )}
          {savedCredentials && (
            <>
              <dl className="space-y-3 rounded-md border bg-muted/30 p-3">
                <div>
                  <dt className="text-xs text-muted-foreground">Consumer Key</dt>
                  <dd className="break-all font-mono text-xs">{savedCredentials.consumerKey}</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">Consumer Secret</dt>
                  <dd className="text-xs">Saved — never shown</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">Login URL</dt>
                  <dd className="break-all font-mono text-xs">{savedCredentials.loginUrl}</dd>
                </div>
              </dl>
              {!showForm && (
                <div className="space-y-3">
                  {failure && (
                    <p role="alert" className="text-sm text-destructive">
                      {failure}
                    </p>
                  )}
                  <Button className="w-full" onClick={() => connect.mutate({ saveCredentials: false })} disabled={connect.isPending || emailPending}>
                    {connect.isPending ? "Connecting…" : connected ? "Reconnect and finish setup" : "Continue to Salesforce"}
                  </Button>
                  <RedirectNote />
                </div>
              )}
              {connected ? (
                <p className="text-xs text-muted-foreground">
                  Salesforce is already connected for this company, so its Connected App can't be changed here. To use a different Connected App, ask your TDM platform operator to reset the connection.
                </p>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  className="w-full"
                  aria-expanded={changingCredentials}
                  aria-controls="credentials-form"
                  onClick={() => setChangingCredentials((open) => !open)}
                >
                  Change credentials
                </Button>
              )}
            </>
          )}
          {showForm && (
            <form
              id="credentials-form"
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                connect.mutate({ saveCredentials: true });
              }}
            >
              <div className="space-y-1.5">
                <Label htmlFor="consumerKey">Consumer Key</Label>
                <Input id="consumerKey" value={consumerKeyValue} onChange={(e) => setConsumerKey(e.target.value)} required minLength={10} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="consumerSecret">Consumer Secret</Label>
                <Input
                  id="consumerSecret"
                  type="password"
                  value={consumerSecret}
                  onChange={(e) => setConsumerSecret(e.target.value)}
                  required
                  minLength={10}
                />
                {savedCredentials && (
                  <p className="text-xs text-muted-foreground">The saved secret is never shown — enter it again to change these credentials.</p>
                )}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="loginUrl">
                  Salesforce Login URL <span className="font-normal text-muted-foreground">(optional)</span>
                </Label>
                <Input
                  id="loginUrl"
                  value={loginUrlValue}
                  onChange={(e) => setLoginUrl(e.target.value)}
                  type="url"
                  pattern="https://.*"
                  placeholder="https://your-domain.my.salesforce.com"
                />
                <p className="text-xs text-muted-foreground">
                  Find this under Setup → My Domain. Leave blank to keep the saved login page (the default Salesforce login page until you set one) — but
                  many orgs require their own My Domain URL here, or the connection will fail with "cross-org OAuth" blocked.
                </p>
              </div>
              {failure && (
                <p role="alert" className="text-sm text-destructive">
                  {failure}
                </p>
              )}
              <Button type="submit" className="w-full" disabled={connect.isPending || emailPending}>
                {connect.isPending ? "Connecting…" : "Connect with Salesforce"}
              </Button>
              <RedirectNote />
            </form>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
