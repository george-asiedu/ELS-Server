-- AlterTable
ALTER TABLE "customer_notes" ALTER COLUMN "notes" SET DATA TYPE TEXT;

-- AlterTable
ALTER TABLE "orders" ALTER COLUMN "deliveryNote" SET DATA TYPE TEXT;

-- AlterTable
ALTER TABLE "profiles" ADD COLUMN     "phoneHash" TEXT;

-- AlterTable
ALTER TABLE "vouchers" ALTER COLUMN "message" SET DATA TYPE TEXT;

-- CreateIndex
CREATE INDEX "profiles_phoneHash_idx" ON "profiles"("phoneHash");
