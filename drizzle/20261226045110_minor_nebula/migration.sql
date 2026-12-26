CREATE TABLE "line_service_groups" (
	"line_id" text,
	"id" text,
	"name" jsonb NOT NULL,
	"sort_order" integer NOT NULL,
	"hash" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "line_service_groups_pkey" PRIMARY KEY("line_id","id")
);
--> statement-breakpoint
ALTER TABLE "lines_next" ADD COLUMN "service_groups" jsonb DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "services_next" ADD COLUMN "group_id" text;--> statement-breakpoint
ALTER TABLE "services" ADD COLUMN "group_id" text;--> statement-breakpoint
CREATE INDEX "line_service_groups_line_sort_idx" ON "line_service_groups" ("line_id","sort_order");--> statement-breakpoint
ALTER TABLE "line_service_groups" ADD CONSTRAINT "line_service_groups_line_id_lines_id_fkey" FOREIGN KEY ("line_id") REFERENCES "lines"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "services" ADD CONSTRAINT "services_line_id_group_id_line_service_groups_line_id_id_fkey" FOREIGN KEY ("line_id","group_id") REFERENCES "line_service_groups"("line_id","id");