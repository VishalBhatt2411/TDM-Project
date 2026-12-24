-- Single-use links emailed to an organization's contact mailbox so it can resume an INCOMPLETE onboarding setup (see OnboardingService.requestResumeLink).
-- CreateTable
CREATE TABLE "OnboardingResumeLink" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OnboardingResumeLink_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "OnboardingResumeLink_tokenHash_key" ON "OnboardingResumeLink"("tokenHash");

-- CreateIndex
CREATE INDEX "OnboardingResumeLink_organizationId_createdAt_idx" ON "OnboardingResumeLink"("organizationId", "createdAt");

-- AddForeignKey
ALTER TABLE "OnboardingResumeLink" ADD CONSTRAINT "OnboardingResumeLink_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

