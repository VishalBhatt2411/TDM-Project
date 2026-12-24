import * as React from "react";
import { Link, useNavigate } from "react-router-dom";
import { useMutation } from "@tanstack/react-query";
import { MailCheck } from "lucide-react";
import { resumeSetup } from "@/api/onboarding";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { errorMessage, errorStatus } from "@/lib/api-error";
import { isWellFormedEmailedLink, onboardingStepRoute, readEmailedLink } from "@/lib/onboarding-routes";
import { cn } from "@/lib/utils";

/**
 * Landing page of the emailed "continue your setup" link (`#org=<id>&token=<token>`). Opening the link only shows this
 * page — a mail scanner that runs scripts must not spend the single-use link — so the button redeems it. The token rides
 * in the URL fragment, so it never reaches a server log, and stays there until the link has been used: a reload after a
 * failed attempt can then try again.
 */
export function ContinueSetupPage() {
  const navigate = useNavigate();
  const [link] = React.useState(() => readEmailedLink(window.location.hash));
  const wellFormed = isWellFormedEmailedLink(link);

  const resume = useMutation({
    // Started without variables on purpose: the token stays in this component, out of the mutation cache.
    mutationFn: () => resumeSetup(link),
    onSuccess: (organization) => {
      window.history.replaceState(null, "", window.location.pathname);
      navigate(onboardingStepRoute(organization.id, organization.setupStep), { replace: true });
    },
  });
  // Spent, expired or wrong: only a new link helps. Any other failure (network, server) may pass, so the same button retries.
  const linkRejected = errorStatus(resume.error) === 400;

  return (
    <main className="flex min-h-screen items-center justify-center bg-muted/30 px-4">
      <Card className="w-full max-w-md">
        <CardHeader className="items-center text-center">
          <MailCheck className="mb-2 h-8 w-8 text-primary" />
          <CardTitle as="h1">Continue your setup</CardTitle>
          <CardDescription>
            This continues your company's setup in this browser. If another browser was setting it up, that browser stops working — only one
            browser at a time can continue a setup.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {wellFormed ? (
            <>
              {resume.isError && (
                <p role="alert" className="mb-4 text-center text-sm text-destructive">
                  {errorMessage(resume.error, "Couldn't continue your setup. Check your connection and try again.")}
                </p>
              )}
              {linkRejected ? (
                <Link to="/onboarding" className={cn(buttonVariants(), "w-full")}>
                  Request a new link
                </Link>
              ) : (
                <Button
                  className="w-full"
                  onClick={() => resume.mutate()}
                  disabled={resume.isPending || resume.isSuccess}
                  aria-busy={resume.isPending}
                >
                  {resume.isError ? "Try again" : "Continue setup in this browser"}
                </Button>
              )}
              <div role="status">
                {resume.isPending && <p className="mt-4 text-center text-sm text-muted-foreground">Continuing your setup…</p>}
              </div>
            </>
          ) : (
            <>
              <p role="alert" className="mb-4 text-center text-sm text-destructive">
                This link is incomplete. Open the link from your email again.
              </p>
              <Link to="/onboarding" className={cn(buttonVariants({ variant: "outline" }), "w-full")}>
                Request a new link
              </Link>
            </>
          )}
        </CardContent>
      </Card>
    </main>
  );
}
