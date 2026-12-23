import { useNavigate, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Puzzle } from "lucide-react";
import { getOrganizationStatus } from "@/api/onboarding";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { OnboardingUnavailable } from "@/components/onboarding/OnboardingUnavailable";
import { CopyableField } from "@/components/ui/copyable-field";

export function ConnectedAppInstructionsPage() {
  const { organizationId } = useParams<{ organizationId: string }>();
  const navigate = useNavigate();
  const { data: org, isLoading, isError } = useQuery({
    queryKey: ["onboarding-status", organizationId],
    queryFn: () => getOrganizationStatus(organizationId!),
    enabled: !!organizationId,
  });

  if (isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center px-4">
        <p className="text-sm text-muted-foreground">Loading…</p>
      </div>
    );
  }
  if (isError || !org) return <OnboardingUnavailable />;

  return (
    <div className="flex min-h-screen items-center justify-center bg-muted/30 px-4 py-10">
      <Card className="w-full max-w-2xl">
        <CardHeader className="items-center text-center">
          <Puzzle className="mb-2 h-8 w-8 text-primary" />
          <CardTitle as="h1">Create a Connected App in Salesforce</CardTitle>
          <CardDescription>
            One-time setup in your own Salesforce org for <span className="font-medium text-foreground">{org.name}</span>. Takes about 5 minutes.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <ol className="list-decimal space-y-3 pl-5 text-sm">
            <li>
              In Salesforce Setup, go to <span className="font-medium">App Manager</span> → <span className="font-medium">New Connected App</span>.
            </li>
            <li>
              Enter any Connected App Name and Contact Email, then enable <span className="font-medium">OAuth Settings</span>.
            </li>
            <li>
              Paste these Callback URLs exactly as shown, one per line — the first connects your org, the second lets your staff sign in:
            </li>
          </ol>
          <CopyableField label="Callback URLs" value={org.salesforceCallbackUrls.join("\n")} />
          <ol start={4} className="list-decimal space-y-3 pl-5 text-sm">
            <li>
              Under Selected OAuth Scopes, add all three: <span className="font-medium">Manage user data via APIs (api)</span>,{" "}
              <span className="font-medium">Perform requests at any time (refresh_token, offline_access)</span>, and{" "}
              <span className="font-medium">Access your basic information (id, profile, email, address, phone)</span>.
            </li>
            <li>
              Check <span className="font-medium">Require Proof Key for Code Exchange (PKCE)</span> and save.
            </li>
            <li>
              Salesforce takes a few minutes to activate a new Connected App. Once it's ready, open it and copy its{" "}
              <span className="font-medium">Consumer Key</span> and <span className="font-medium">Consumer Secret</span> — you'll paste those next.
            </li>
            <li>
              If you created an <span className="font-medium">External Client App</span> instead, its OAuth policies allow sign-in only from its
              own org — use that org's My Domain URL on the next step, and sign in as a user of that same org.
            </li>
            <li>
              Also note your org's <span className="font-medium">My Domain URL</span> (Setup → My Domain) — you'll need it on the next step for
              orgs that don't allow connecting through the default Salesforce login page.
            </li>
          </ol>
          <p className="rounded-md bg-muted/40 p-3 text-xs text-muted-foreground">
            Some Salesforce orgs block creating Connected Apps through automated tools entirely, so this manual step works for every org, including
            yours.
          </p>
          <Button className="w-full" onClick={() => navigate(`/onboarding/${org.id}/credentials`)}>
            I've created my Connected App
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
