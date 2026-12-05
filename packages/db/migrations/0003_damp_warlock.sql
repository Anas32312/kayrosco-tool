ALTER TABLE "content_items" ADD COLUMN "place_confidence" real;--> statement-breakpoint
ALTER TABLE "content_items" ADD COLUMN "place_method" text;--> statement-breakpoint
ALTER TABLE "content_items" ADD COLUMN "hashtags" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "content_items" ADD COLUMN "thumbnail_url" text;--> statement-breakpoint
ALTER TABLE "content_items" ADD COLUMN "metadata" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "content_items" ADD COLUMN "simhash" text;--> statement-breakpoint
ALTER TABLE "enrichments" ADD COLUMN "quality" real;--> statement-breakpoint
ALTER TABLE "enrichments" ADD COLUMN "language" text;--> statement-breakpoint
ALTER TABLE "enrichments" ADD COLUMN "topics" jsonb;--> statement-breakpoint
ALTER TABLE "enrichments" ADD COLUMN "embedding_model" text;--> statement-breakpoint
ALTER TABLE "places" ADD COLUMN "aliases" jsonb DEFAULT '[]'::jsonb NOT NULL;