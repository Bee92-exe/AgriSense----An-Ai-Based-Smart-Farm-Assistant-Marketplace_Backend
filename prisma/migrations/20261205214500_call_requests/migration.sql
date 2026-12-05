-- A call/message request between two accounts. Additive: one new table.
CREATE TABLE "CallRequest" (
    "id" UUID NOT NULL,
    "requesterId" UUID NOT NULL,
    "targetId" UUID NOT NULL,
    "context" VARCHAR(20) NOT NULL,
    "contextId" UUID,
    "channel" VARCHAR(10) NOT NULL DEFAULT 'call',
    "note" TEXT,
    "status" VARCHAR(20) NOT NULL DEFAULT 'REQUESTED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "doneAt" TIMESTAMP(3),

    CONSTRAINT "CallRequest_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "CallRequest_targetId_status_idx" ON "CallRequest"("targetId", "status");
CREATE INDEX "CallRequest_requesterId_status_idx" ON "CallRequest"("requesterId", "status");

ALTER TABLE "CallRequest" ADD CONSTRAINT "CallRequest_requesterId_fkey" FOREIGN KEY ("requesterId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CallRequest" ADD CONSTRAINT "CallRequest_targetId_fkey" FOREIGN KEY ("targetId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
