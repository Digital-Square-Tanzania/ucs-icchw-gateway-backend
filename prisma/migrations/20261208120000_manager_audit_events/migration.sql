CREATE TABLE "manager_audit_events" (
    "id" TEXT NOT NULL,
    "user_id" TEXT,
    "email" TEXT NOT NULL,
    "name" TEXT,
    "role" TEXT,
    "method" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "status_code" INTEGER NOT NULL,
    "result" VARCHAR(500) NOT NULL,
    "ip" TEXT,
    "duration_ms" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "manager_audit_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "manager_audit_events_created_at_idx" ON "manager_audit_events"("created_at");
CREATE INDEX "manager_audit_events_user_id_idx" ON "manager_audit_events"("user_id");
CREATE INDEX "manager_audit_events_email_idx" ON "manager_audit_events"("email");
CREATE INDEX "manager_audit_events_role_idx" ON "manager_audit_events"("role");
CREATE INDEX "manager_audit_events_action_idx" ON "manager_audit_events"("action");
CREATE INDEX "manager_audit_events_status_code_idx" ON "manager_audit_events"("status_code");
