-- The write-protection, enforced by Postgres itself.
--
-- Every commit of a document runs as the role `ratecon_intake`. That role may
-- create a load, and may update only the columns a document is allowed to fill.
-- It holds no UPDATE privilege on carrier_pay_cents or status and no DELETE on
-- loads, so a bug in the commit path cannot change what a carrier is owed:
-- the database refuses the statement.
--
-- Undo is not a document's write. It is a person taking a commit back, it has to
-- be able to remove a load, and it runs as the application's own role. Its
-- limits are in src/intake.ts and its tests.
--
-- The column list below must equal FILLABLE_COLUMNS in src/fields.ts. A test
-- compares the two, so they cannot drift apart.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'ratecon_intake') THEN
    CREATE ROLE ratecon_intake NOLOGIN;
  END IF;
END $$;

GRANT ratecon_intake TO CURRENT_USER;

GRANT SELECT ON loads, load_vehicles, intakes TO ratecon_intake;
GRANT INSERT ON loads, load_vehicles TO ratecon_intake;
GRANT UPDATE (
  broker_fee_cents, payment_terms,
  pickup_date, pickup_name, pickup_address, origin_zip,
  delivery_date, delivery_name, delivery_address, destination_zip
) ON loads TO ratecon_intake;

-- Recording the outcome on the intake row itself.
GRANT UPDATE (status, load_id, applied, decided_at) ON intakes TO ratecon_intake;
