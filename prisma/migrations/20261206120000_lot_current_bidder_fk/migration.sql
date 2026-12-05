-- A lot's current bidder is a real reference, not a loose id.
--
-- Deleting a vendor's account removed their bids but left `currentBidderId`
-- pointing at a row that no longer existed, and settlement then failed when it
-- tried to read the winner. Set null instead: the lot survives, and the bid
-- claim in `placeBid` treats a null bidder as "no bid" on the next round.
ALTER TABLE "CropLot" ADD CONSTRAINT "CropLot_currentBidderId_fkey"
  FOREIGN KEY ("currentBidderId") REFERENCES "Vendor"("id") ON DELETE SET NULL ON UPDATE CASCADE;
