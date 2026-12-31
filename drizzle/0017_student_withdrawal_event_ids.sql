ALTER TABLE "student_withdrawals" ADD CONSTRAINT "student_withdrawals_student_user_id_unique" UNIQUE("student_user_id");--> statement-breakpoint
ALTER TABLE "student_withdrawals" DROP CONSTRAINT "student_withdrawals_pkey";--> statement-breakpoint
ALTER TABLE "student_withdrawals" ADD COLUMN "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
CREATE INDEX "student_withdrawals_student_date_idx" ON "student_withdrawals" USING btree ("student_user_id","withdrawn_at" DESC NULLS LAST,"id" DESC NULLS LAST);
