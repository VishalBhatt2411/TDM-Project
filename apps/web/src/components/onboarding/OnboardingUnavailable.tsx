import { Link } from "react-router-dom";
import { ShieldAlert } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

/**
 * A wizard step this browser can't continue: it holds no usable setup token for it (it never had one, or another browser
 * took the setup over), or the organization doesn't exist.
 */
export function OnboardingUnavailable() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-muted/30 px-4">
      <Card className="w-full max-w-md">
        <CardHeader className="items-center text-center">
          <ShieldAlert className="mb-2 h-8 w-8 text-muted-foreground" />
          <CardTitle as="h1">This setup can't be continued in this browser</CardTitle>
          <CardDescription>A company's setup can only be continued where its setup key is stored.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-center text-sm text-muted-foreground">
            Started it earlier? Enter the same identifier and email on the setup page and we will email you a link to pick up where you left off.
          </p>
          <Link to="/onboarding" className={cn(buttonVariants(), "w-full")}>
            Continue or start a setup
          </Link>
        </CardContent>
      </Card>
    </div>
  );
}
