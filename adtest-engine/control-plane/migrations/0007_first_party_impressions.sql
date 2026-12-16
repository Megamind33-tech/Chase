-- Add publisher-measured ad impressions so reconciliation compares like with like.
-- ad_requests are not equivalent to rendered impressions and must never be used as a revenue basis.
ALTER TABLE first_party_analytics ADD COLUMN impressions INTEGER;
