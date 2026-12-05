ALTER TABLE "User"
  ADD COLUMN "staffRole" TEXT,
  ADD COLUMN "staffAccessVersion" TEXT,
  ADD COLUMN "staffPermissions" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "staffPreviousRole" "UserRole";

ALTER TABLE "RefreshToken" ADD COLUMN "staffAccessVersion" TEXT;
