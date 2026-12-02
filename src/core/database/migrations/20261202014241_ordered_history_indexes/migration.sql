DROP INDEX "deliveries_webhook_idx";--> statement-breakpoint
CREATE INDEX "deliveries_webhook_idx" ON "webhook_deliveries" ("webhook_id","created_at","id");--> statement-breakpoint
DROP INDEX "licenses_expiry_idx";--> statement-breakpoint
CREATE INDEX "licenses_expiry_idx" ON "licenses" ("expires_at","id");--> statement-breakpoint
CREATE INDEX "deliveries_created_idx" ON "webhook_deliveries" ("created_at","id");--> statement-breakpoint
CREATE INDEX "licenses_expiry_desc_idx" ON "licenses" ("expires_at" DESC NULLS LAST,"id" DESC);