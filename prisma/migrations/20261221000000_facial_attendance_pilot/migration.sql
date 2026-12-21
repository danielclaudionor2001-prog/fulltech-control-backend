CREATE TYPE "AttendanceFaceStatus" AS ENUM ('PENDING', 'APPROVED', 'REVOKED');
CREATE TYPE "AttendancePurpose" AS ENUM ('ENROLL', 'PUNCH');
CREATE TYPE "AttendanceChallengeStatus" AS ENUM ('CREATED', 'PROCESSING', 'COMPLETED', 'FAILED');
CREATE TYPE "AttendancePunchKind" AS ENUM ('ENTRY', 'BREAK_START', 'BREAK_END', 'EXIT');

CREATE TABLE "AttendanceFaceProfile" (
  "id" TEXT NOT NULL, "userId" TEXT NOT NULL, "providerFaceId" TEXT,
  "status" "AttendanceFaceStatus" NOT NULL DEFAULT 'PENDING',
  "noticeVersion" TEXT NOT NULL, "acknowledgedAt" TIMESTAMP(3) NOT NULL,
  "approvedById" TEXT, "approvedAt" TIMESTAMP(3), "revokedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AttendanceFaceProfile_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "AttendanceChallenge" (
  "id" TEXT NOT NULL, "userId" TEXT NOT NULL, "purpose" "AttendancePurpose" NOT NULL,
  "kind" "AttendancePunchKind", "profileId" TEXT, "providerSessionId" TEXT,
  "noticeVersion" TEXT NOT NULL, "status" "AttendanceChallengeStatus" NOT NULL DEFAULT 'CREATED',
  "expiresAt" TIMESTAMP(3) NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AttendanceChallenge_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "AttendancePunch" (
  "id" TEXT NOT NULL, "userId" TEXT NOT NULL, "challengeId" TEXT NOT NULL,
  "kind" "AttendancePunchKind" NOT NULL, "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AttendancePunch_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "AttendanceFaceCleanup" (
  "id" TEXT NOT NULL, "providerFaceId" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AttendanceFaceCleanup_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AttendanceFaceProfile_userId_key" ON "AttendanceFaceProfile"("userId");
CREATE UNIQUE INDEX "AttendanceFaceProfile_providerFaceId_key" ON "AttendanceFaceProfile"("providerFaceId");
CREATE UNIQUE INDEX "AttendanceChallenge_providerSessionId_key" ON "AttendanceChallenge"("providerSessionId");
CREATE UNIQUE INDEX "AttendanceChallenge_id_userId_key" ON "AttendanceChallenge"("id", "userId");
CREATE INDEX "AttendanceChallenge_userId_createdAt_idx" ON "AttendanceChallenge"("userId", "createdAt");
CREATE UNIQUE INDEX "AttendancePunch_challengeId_key" ON "AttendancePunch"("challengeId");
CREATE UNIQUE INDEX "AttendancePunch_challengeId_userId_key" ON "AttendancePunch"("challengeId", "userId");
CREATE INDEX "AttendancePunch_userId_recordedAt_idx" ON "AttendancePunch"("userId", "recordedAt");
CREATE UNIQUE INDEX "AttendanceFaceCleanup_providerFaceId_key" ON "AttendanceFaceCleanup"("providerFaceId");
ALTER TABLE "AttendanceFaceProfile" ADD CONSTRAINT "AttendanceFaceProfile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "AttendanceChallenge" ADD CONSTRAINT "AttendanceChallenge_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "AttendancePunch" ADD CONSTRAINT "AttendancePunch_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "AttendancePunch" ADD CONSTRAINT "AttendancePunch_challengeId_userId_fkey" FOREIGN KEY ("challengeId", "userId") REFERENCES "AttendanceChallenge"("id", "userId") ON DELETE RESTRICT ON UPDATE CASCADE;
