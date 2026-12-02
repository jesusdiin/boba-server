-- Solicitudes de acceso anticipado (formulario de la landing).
CREATE TABLE IF NOT EXISTS "access_requests" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "whatsapp" TEXT,
    "business" TEXT NOT NULL,
    "city" TEXT NOT NULL,
    "device" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'new',
    "user_agent" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "access_requests_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "access_requests_email_key" ON "access_requests"("email");
CREATE INDEX IF NOT EXISTS "access_requests_created_at_idx" ON "access_requests"("created_at");
