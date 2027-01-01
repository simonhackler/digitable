CREATE TABLE "rules_match" (
	"room_id" text PRIMARY KEY NOT NULL,
	"room_name" text NOT NULL,
	"password_hash" text,
	"private_room_id" uuid NOT NULL,
	"publication_id" uuid NOT NULL,
	"fence" uuid NOT NULL,
	"revision" bigint,
	"roster" text[],
	"names" text[],
	"seed" text,
	"execution" json
);
--> statement-breakpoint
CREATE TABLE "rules_artwork" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" text NOT NULL,
	"project_id" text NOT NULL,
	"checkpoint_id" text NOT NULL,
	"expected_digest" text NOT NULL,
	"slots" json NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rules_bundle" (
	"digest" text PRIMARY KEY NOT NULL,
	"bytes" "bytea" NOT NULL,
	CONSTRAINT "rules_bundle_size" CHECK (octet_length("rules_bundle"."bytes") between 1 and 4194304)
);
--> statement-breakpoint
CREATE TABLE "rules_object" (
	"key" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "rules_publication" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" text,
	"project_name" text NOT NULL,
	"pin" json NOT NULL,
	"manifest" json NOT NULL,
	"manifest_digest" text NOT NULL,
	"bundle_digest" text NOT NULL,
	"setup" json NOT NULL,
	"layout" json NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rules_submission" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" text NOT NULL,
	"key" text NOT NULL,
	"fingerprint" text NOT NULL,
	"password_hash" text,
	"project_id" text NOT NULL,
	"checkpoint_id" text NOT NULL,
	"expected_digest" text NOT NULL,
	"artwork_id" uuid,
	"archive_digest" text NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"stage" text,
	"code" text,
	"lease" uuid,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rules_submission_owner_key" UNIQUE("owner_id","key")
);
--> statement-breakpoint
ALTER TABLE "private_room" ADD COLUMN "publication_id" uuid;--> statement-breakpoint
ALTER TABLE "rules_match" ADD CONSTRAINT "rules_match_private_room_id_private_room_id_fk" FOREIGN KEY ("private_room_id") REFERENCES "public"."private_room"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rules_match" ADD CONSTRAINT "rules_match_publication_id_rules_publication_id_fk" FOREIGN KEY ("publication_id") REFERENCES "public"."rules_publication"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rules_artwork" ADD CONSTRAINT "rules_artwork_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rules_publication" ADD CONSTRAINT "rules_publication_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rules_publication" ADD CONSTRAINT "rules_publication_bundle_digest_rules_bundle_digest_fk" FOREIGN KEY ("bundle_digest") REFERENCES "public"."rules_bundle"("digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rules_submission" ADD CONSTRAINT "rules_submission_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rules_submission" ADD CONSTRAINT "rules_submission_artwork_id_rules_artwork_id_fk" FOREIGN KEY ("artwork_id") REFERENCES "public"."rules_artwork"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "rules_artwork_created" ON "rules_artwork" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "rules_object_expiry" ON "rules_object" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "rules_publication_project" ON "rules_publication" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "rules_submission_queue" ON "rules_submission" USING btree ("available_at") WHERE "rules_submission"."state" in ('queued','building','checking');--> statement-breakpoint
CREATE INDEX "rules_submission_created" ON "rules_submission" USING btree ("created_at");--> statement-breakpoint
ALTER TABLE "private_room" ADD CONSTRAINT "private_room_publication_id_rules_publication_id_fk" FOREIGN KEY ("publication_id") REFERENCES "public"."rules_publication"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_room" ADD CONSTRAINT "private_room_publication_id_unique" UNIQUE("publication_id");
