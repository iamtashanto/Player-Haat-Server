-- Older clients set ON_TAP even without an explicit choice. Ask users to opt in again.
ALTER TABLE "PlayerProfile" ALTER COLUMN "contactVisibility" SET DEFAULT 'AFTER_ACCEPT';
UPDATE "PlayerProfile" SET "contactVisibility" = 'AFTER_ACCEPT' WHERE "contactVisibility" = 'ON_TAP';
