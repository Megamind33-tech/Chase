ALTER TABLE smartlink_probes ADD COLUMN requested_region TEXT;
CREATE INDEX probes_region_status ON smartlink_probes(requested_region, status, id);
