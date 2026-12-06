-- A lot's current bidder is a real reference, not a loose id.
--
-- Deleting a vendor's account removed their bids but left `currentBidderId`
-- pointing at a row that no longer existed, and settlement then failed when it
-- tried to read the winner. `ON DELETE SET NULL` governs future deletions; the
-- rows already like that have to be repaired first, or the constraint below
-- fails and the deploy stops.
--
-- The API may already be serving requests while this runs, so every statement
-- here is written to leave a bid that arrives mid-migration alone.

-- 1. Drop the references that point at nothing.
UPDATE "CropLot" l
SET "currentBidderId" = NULL
WHERE l."currentBidderId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "Vendor" v WHERE v."id" = l."currentBidderId");

-- 2. Re-derive the current bid for live lots that lost their winner, from the
--    highest bid that survived. Only where the bidder is still null, so a bid
--    committed since step 1 — which sets a real bidder — is never overwritten.
--    Only ACTIVE lots: a SOLD lot keeps its sale, and handing it to a surviving
--    losing bidder would invent a winner the farmer never accepted.
WITH live AS (
  SELECT "id" FROM "CropLot" WHERE "status" = 'ACTIVE' AND "currentBidderId" IS NULL
),
surviving AS (
  SELECT DISTINCT ON ("lotId") "lotId", "vendorId", "amountPerMaund"
  FROM "CropBid"
  WHERE "lotId" IN (SELECT "id" FROM live)
  ORDER BY "lotId", "amountPerMaund" DESC
)
UPDATE "CropLot" l
SET "currentBidderId" = surviving."vendorId",
    "currentBidPerMaund" = surviving."amountPerMaund"
FROM surviving
WHERE l."id" = surviving."lotId"
  AND l."currentBidderId" IS NULL;

-- 3. Where nothing survived, the lot has no bid at all: clear the price and the
--    countdown too, so it reads as open rather than as won by nobody.
UPDATE "CropLot" l
SET "currentBidPerMaund" = NULL,
    "bidClosesAt" = NULL
WHERE l."status" = 'ACTIVE'
  AND l."currentBidderId" IS NULL
  AND l."currentBidPerMaund" IS NOT NULL;

-- 4. The foreign key needs this to resolve a vendor deletion without a scan.
CREATE INDEX "CropLot_currentBidderId_idx" ON "CropLot"("currentBidderId");

ALTER TABLE "CropLot" ADD CONSTRAINT "CropLot_currentBidderId_fkey"
  FOREIGN KEY ("currentBidderId") REFERENCES "Vendor"("id") ON DELETE SET NULL ON UPDATE CASCADE;
