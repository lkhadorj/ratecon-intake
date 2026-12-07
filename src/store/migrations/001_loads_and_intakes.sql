-- Order numbers are matched on their letters and digits only, in any case, so
-- "KH-40652", "kh 40652" and "KH40652" are one order. The rule lives here, and
-- both the stored key and every lookup go through it, so they cannot disagree.
CREATE FUNCTION order_number_key(order_ref text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  RETURN lower(regexp_replace(order_ref, '[^a-zA-Z0-9]', '', 'g'));

-- Loads: the business record. Money is whole cents, never floating point.
CREATE TABLE loads (
  id                integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_ref         text    NOT NULL,
  order_key         text    GENERATED ALWAYS AS (order_number_key(order_ref)) STORED CHECK (order_key <> ''),
  -- One order number can cover several legs with different routes. Leg 1 is the first seen.
  leg               integer NOT NULL DEFAULT 1 CHECK (leg >= 1),
  broker_name       text    NOT NULL,
  origin            text    NOT NULL,
  destination       text    NOT NULL,
  carrier_pay_cents integer NOT NULL CHECK (carrier_pay_cents > 0),
  status            text    NOT NULL DEFAULT 'booked'
                    CHECK (status IN ('booked', 'picked_up', 'delivered', 'paid')),
  broker_fee_cents  integer CHECK (broker_fee_cents >= 0),
  payment_terms     text,
  pickup_date       date,
  pickup_name       text,
  pickup_address    text,
  origin_zip        text,
  delivery_date     date,
  delivery_name     text,
  delivery_address  text,
  destination_zip   text,
  -- Goes up by one on every update, so a preview can tell the load changed under it.
  version           integer     NOT NULL DEFAULT 1,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_key, leg)
);

CREATE TABLE load_vehicles (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  load_id     integer NOT NULL REFERENCES loads (id) ON DELETE CASCADE,
  description text    NOT NULL,
  vin         text
);
CREATE INDEX load_vehicles_load_id ON load_vehicles (load_id);

CREATE FUNCTION bump_load_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;

CREATE TRIGGER loads_bump_version BEFORE UPDATE ON loads
  FOR EACH ROW EXECUTE FUNCTION bump_load_version();

-- Intakes: one row per distinct file. It keeps the model's answer exactly as
-- returned, so the commit writes what the person previewed (the model is not
-- asked twice), and it records what the commit wrote, which is what undo reverses.
CREATE TABLE intakes (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sha256        text    NOT NULL UNIQUE,
  filename      text    NOT NULL,
  source        text    NOT NULL CHECK (source IN ('upload', 'email')),
  email_from    text,
  email_subject text,
  model         text    NOT NULL,
  extraction    jsonb   NOT NULL,
  findings      jsonb   NOT NULL,
  status        text    NOT NULL DEFAULT 'previewed'
                CHECK (status IN ('previewed', 'committed', 'discarded', 'undone')),
  load_id       integer REFERENCES loads (id) ON DELETE SET NULL,
  applied       jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  decided_at    timestamptz
);
CREATE INDEX intakes_load_id ON intakes (load_id);
