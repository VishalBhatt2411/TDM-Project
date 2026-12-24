import * as React from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Loader2, MailWarning } from "lucide-react";
import { hasOnboardingSession, verifyOrganizationEmail } from "@/api/onboarding";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { isWellFormedEmailedLink, readEmailedLink } from "@/lib/onboarding-routes";

/**
 * Landing page of the emailed confirmation link (`#org=<id>&token=<token>`). The token rides in
 * the URL fragment so it never reaches a server log, and is wiped from the address bar on load.
 * Once confirmed, a browser that started the setup continues straight to the credentials step it was blocked on.
 */
export function VerifyEmailPage() {
  const [credentials] = React.useState(() => readEmailedLink(window.location.hash));
  const wellFormed = isWellFormedEmailedLink(credentials);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  // Only the browser that created the company holds its setup token; a link opened elsewhere (a phone's mail app) can't continue.
  const canContinueHere = wellFormed && hasOnboardingSession(credentials.organizationId);
  const credentialsPath = `/onboarding/${credentials.organizationId}/credentials`;

  React.useEffect(() => {
    window.history.replaceState(null, "", window.location.pathname);
  }, []);

  // A query (not an effect) so React StrictMode's double mount can't spend the single-use token twice.
  // The queryFn must resolve a value: TanStack Query v5 treats `undefined` as an error, and the API call returns void.
  const verification = useQuery({
    queryKey: ["onboarding", "verify-email", credentials.organizationId],
    queryFn: async () => {
      await verifyOrganizationEmail(credentials);
      return true;
    },
    enabled: wellFormed,
    retry: false,
    staleTime: Infinity,
    gcTime: Infinity,
  });

  const failed = !wellFormed || verification.isError;
  const working = wellFormed && !verification.isSuccess && !verification.isError;

  React.useEffect(() => {
    if (!verification.isSuccess || !canContinueHere) return;
    // The credentials page may hold a cached "unverified" status from before the link was opened.
    void queryClient.invalidateQueries({ queryKey: ["onboarding", credentials.organizationId, "status"] });
    navigate(credentialsPath, { replace: true });
  }, [verification.isSuccess, canContinueHere, queryClient, navigate, credentials.organizationId, credentialsPath]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-muted/30 px-4">
      <Card className="w-full max-w-md text-center">
        <CardHeader className="items-center">
          {working && <Loader2 className="mb-2 h-8 w-8 animate-spin text-primary" />}
          {verification.isSuccess && <CheckCircle2 className="mb-2 h-8 w-8 text-primary" />}
          {failed && <MailWarning className="mb-2 h-8 w-8 text-destructive" />}
          <CardTitle as="h1">{working ? "Confirming your email…" : failed ? "Link not valid" : "Email confirmed"}</CardTitle>
          <CardDescription>
            {working && "One moment."}
            {verification.isSuccess &&
              (canContinueHere
                ? "Taking you back to your setup…"
                : "Return to the browser where you started setup — it unlocks automatically. No longer have it? Enter your identifier and email on the setup page and we will email you a link to continue here.")}
            {failed &&
              (canContinueHere
                ? "This confirmation link is invalid or has expired. Open your setup page and choose “Resend the email”."
                : "This confirmation link is invalid or has expired. Enter your identifier and email on the setup page and we will email you a link to continue here.")}
          </CardDescription>
        </CardHeader>
        {(failed || (verification.isSuccess && !canContinueHere)) && (
          <CardContent>
            <Link to={canContinueHere ? credentialsPath : "/onboarding"} className={buttonVariants({ variant: "outline" })}>
              {canContinueHere ? "Back to setup" : "Continue or start a setup"}
            </Link>
          </CardContent>
        )}
      </Card>
    </div>
  );
}
