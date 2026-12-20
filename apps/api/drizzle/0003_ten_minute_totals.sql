CREATE TABLE "readings_ten_minute" (
	"device_id" integer NOT NULL,
	"bucket" timestamp with time zone NOT NULL,
	"n" integer NOT NULL,
	"sum_adc" bigint NOT NULL,
	"min_adc" integer NOT NULL,
	"max_adc" integer NOT NULL,
	CONSTRAINT "readings_ten_minute_device_id_bucket_pk" PRIMARY KEY("device_id","bucket")
);
--> statement-breakpoint
ALTER TABLE "readings_ten_minute" ADD CONSTRAINT "readings_ten_minute_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- Keep writers out until the trigger and the backfill are both in place.
LOCK TABLE "readings_minute" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
CREATE FUNCTION refresh_readings_ten_minute() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	-- One writer at a time per device, so that each sees the other's minutes before adding them up.
	PERFORM pg_advisory_xact_lock(hashtext('readings_ten_minute'), d.device_id)
	FROM (SELECT DISTINCT device_id FROM changed ORDER BY 1) AS d;

	DELETE FROM readings_ten_minute h
	USING (SELECT DISTINCT device_id, date_bin('10 minutes', bucket, timestamptz '2000-01-01Z') AS start FROM changed) AS c
	WHERE h.device_id = c.device_id AND h.bucket = c.start AND NOT EXISTS (
		SELECT 1 FROM readings_minute m
		WHERE m.device_id = c.device_id AND m.bucket >= c.start AND m.bucket < c.start + interval '10 minutes');

	INSERT INTO readings_ten_minute (device_id, bucket, n, sum_adc, min_adc, max_adc)
	SELECT m.device_id, c.start, sum(m.n), sum(m.sum_adc), min(m.min_adc), max(m.max_adc)
	FROM (SELECT DISTINCT device_id, date_bin('10 minutes', bucket, timestamptz '2000-01-01Z') AS start FROM changed) AS c
	JOIN readings_minute m
		ON m.device_id = c.device_id AND m.bucket >= c.start AND m.bucket < c.start + interval '10 minutes'
	GROUP BY m.device_id, c.start
	ON CONFLICT (device_id, bucket) DO UPDATE SET
		n = excluded.n, sum_adc = excluded.sum_adc, min_adc = excluded.min_adc, max_adc = excluded.max_adc;
	RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER readings_ten_minute_insert AFTER INSERT ON "readings_minute"
REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION refresh_readings_ten_minute();
--> statement-breakpoint
CREATE TRIGGER readings_ten_minute_update AFTER UPDATE ON "readings_minute"
REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION refresh_readings_ten_minute();
--> statement-breakpoint
CREATE TRIGGER readings_ten_minute_delete AFTER DELETE ON "readings_minute"
REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION refresh_readings_ten_minute();
--> statement-breakpoint
INSERT INTO "readings_ten_minute" (device_id, bucket, n, sum_adc, min_adc, max_adc)
SELECT device_id, date_bin('10 minutes', bucket, timestamptz '2000-01-01Z'), sum(n), sum(sum_adc), min(min_adc), max(max_adc)
FROM "readings_minute" GROUP BY 1, 2;
