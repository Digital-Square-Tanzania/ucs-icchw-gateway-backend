CREATE TABLE "team_member_nin_history" (
    "id" TEXT NOT NULL,
    "team_member_id" TEXT NOT NULL,
    "nin" TEXT NOT NULL,
    "voided" BOOLEAN NOT NULL DEFAULT false,
    "void_reason" TEXT,
    "replaced_by_nin" TEXT,
    "updated_by_user_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "retired_at" TIMESTAMP(3),

    CONSTRAINT "team_member_nin_history_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "team_member_nin_history_team_member_id_voided_idx" ON "team_member_nin_history"("team_member_id", "voided");

CREATE INDEX "team_member_nin_history_nin_idx" ON "team_member_nin_history"("nin");

ALTER TABLE "team_member_nin_history" ADD CONSTRAINT "team_member_nin_history_team_member_id_fkey" FOREIGN KEY ("team_member_id") REFERENCES "openmrs_team_members"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "team_member_nin_history" ADD CONSTRAINT "team_member_nin_history_updated_by_user_id_fkey" FOREIGN KEY ("updated_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
