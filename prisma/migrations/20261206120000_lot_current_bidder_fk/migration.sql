-- A lot's current bidder is a real reference, not a loose id.
--
-- Deleting a vendor's account removed their bids but left `currentBidderId`
-- pointing at a row that no longer existed, and settlement then failed when it
-- tried to read the winner. `ON DELETE SET NULL` governs future deletions; the
-- rows already like that have to be repaired first, or the constraint below
-- fails and the deploy stops.

-- Where the deleted vendor's bid was not the only one, the lot is still live and
-- its current bid belongs to the highest bid that survived.
WITH orphaned AS (
  SELECT l."id"
  FROM "CropLot" l
  WHERE l."currentBidderId" IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM "Vendor" v WHERE v."id" = l."currentBidderId")
),
surviving AS (
  SELECT DISTINCT ON ("lotId") "lotId", "vendorId", "amountPerMaund"
  FROM "CropBid"
  WHERE "lotId" IN (SELECT "id" FROM orphaned)
  ORDER BY "lotId", "amountPerMaund" DESC
)
UPDATE "CropLot" l
SET "currentBidderId" = surviving."vendorId",
    "currentBidPerMaund" = surviving."amountPerMaund"
FROM surviving
WHERE l."id" = surviving."lotId";

-- Where nothing survived, the lot has no bid at all: clear the price and the
-- countdown too, so it reads as open rather than as won by nobody.
UPDATE "CropLot" l
SET "currentBidderId" = NULL,
    "currentBidPerMaund" = NULL,
    "bidClosesAt" = NULL
WHERE l."currentBidderId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "Vendor" v WHERE v."id" = l."currentBidderId");

-- The foreign key needs this to resolve a vendor deletion quickly.
CREATE INDEX "CropLot_currentBidderId_idx" ON "CropLot"("currentBidderId");

ALTER TABLE "CropLot" ADD CONSTRAINT "CropLot_currentBidderId_fkey"
  FOREIGN KEY ("currentBidderId") REFERENCES "Vendor"("id") ON DELETE SET NULL ON UPDATE CASCADE;
