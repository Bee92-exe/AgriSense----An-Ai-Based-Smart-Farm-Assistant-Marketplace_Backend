CREATE TABLE "CropLot" (
    "id" UUID NOT NULL,
    "farmerId" UUID NOT NULL,
    "crop" VARCHAR(40) NOT NULL,
    "title" VARCHAR(160) NOT NULL,
    "description" TEXT,
    "quantityKg" DOUBLE PRECISION NOT NULL,
    "askingPricePerMaund" DOUBLE PRECISION NOT NULL,
    "district" VARCHAR(120) NOT NULL,
    "imageUrl" TEXT,
    "status" VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "currentBidPerMaund" DOUBLE PRECISION,
    "currentBidderId" UUID,
    "bidClosesAt" TIMESTAMP(3),
    "soldAt" TIMESTAMP(3),
    "soldPricePerMaund" DOUBLE PRECISION,
    "buyerVendorId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CropLot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CropBid" (
    "id" UUID NOT NULL,
    "lotId" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "amountPerMaund" DOUBLE PRECISION NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CropBid_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CropSale" (
    "id" UUID NOT NULL,
    "lotId" UUID NOT NULL,
    "farmerId" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "quantityKg" DOUBLE PRECISION NOT NULL,
    "ratePerMaund" DOUBLE PRECISION NOT NULL,
    "total" DOUBLE PRECISION NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'CONFIRMED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CropSale_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CropLot_status_expiresAt_idx" ON "CropLot"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "CropLot_farmerId_idx" ON "CropLot"("farmerId");

-- CreateIndex
CREATE INDEX "CropBid_lotId_createdAt_idx" ON "CropBid"("lotId", "createdAt");

-- CreateIndex
CREATE INDEX "CropBid_vendorId_idx" ON "CropBid"("vendorId");

-- CreateIndex
CREATE UNIQUE INDEX "CropSale_lotId_key" ON "CropSale"("lotId");

-- CreateIndex
CREATE INDEX "CropSale_farmerId_idx" ON "CropSale"("farmerId");

-- CreateIndex
CREATE INDEX "CropSale_vendorId_idx" ON "CropSale"("vendorId");

-- AddForeignKey
ALTER TABLE "CropLot" ADD CONSTRAINT "CropLot_farmerId_fkey" FOREIGN KEY ("farmerId") REFERENCES "Farmer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CropBid" ADD CONSTRAINT "CropBid_lotId_fkey" FOREIGN KEY ("lotId") REFERENCES "CropLot"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CropBid" ADD CONSTRAINT "CropBid_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CropSale" ADD CONSTRAINT "CropSale_lotId_fkey" FOREIGN KEY ("lotId") REFERENCES "CropLot"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CropSale" ADD CONSTRAINT "CropSale_farmerId_fkey" FOREIGN KEY ("farmerId") REFERENCES "Farmer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CropSale" ADD CONSTRAINT "CropSale_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

