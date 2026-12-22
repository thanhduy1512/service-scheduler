-- Needed to combine "=" on ids with "&&" on ranges in one GiST index.
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE dealership (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name      text NOT NULL,
  timezone  text NOT NULL,               -- IANA name, used for opening hours only
  opens_at  time NOT NULL,
  closes_at time NOT NULL,
  CHECK (opens_at < closes_at)
);

CREATE TABLE customer (
  id    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name  text NOT NULL,
  email text NOT NULL UNIQUE
);

CREATE TABLE vehicle (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES customer (id),
  vin         text NOT NULL UNIQUE CHECK (vin ~ '^[A-HJ-NPR-Z0-9]{17}$'),
  make        text NOT NULL,
  model       text NOT NULL
);

CREATE TABLE skill (
  id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE
);

CREATE TABLE service_type (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name              text NOT NULL UNIQUE,
  duration_minutes  integer NOT NULL CHECK (duration_minutes BETWEEN 1 AND 1440),
  required_skill_id uuid NOT NULL REFERENCES skill (id)
);

CREATE TABLE service_bay (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dealership_id uuid NOT NULL REFERENCES dealership (id),
  name          text NOT NULL,
  UNIQUE (dealership_id, name),
  UNIQUE (id, dealership_id)             -- target of the appointment composite FK
);

CREATE TABLE technician (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dealership_id uuid NOT NULL REFERENCES dealership (id),
  name          text NOT NULL,
  UNIQUE (id, dealership_id)
);

CREATE TABLE technician_skill (
  technician_id uuid NOT NULL REFERENCES technician (id) ON DELETE CASCADE,
  skill_id      uuid NOT NULL REFERENCES skill (id),
  PRIMARY KEY (technician_id, skill_id)
);

CREATE TABLE appointment (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dealership_id   uuid NOT NULL REFERENCES dealership (id),
  customer_id     uuid NOT NULL REFERENCES customer (id),
  vehicle_id      uuid NOT NULL REFERENCES vehicle (id),
  service_type_id uuid NOT NULL REFERENCES service_type (id),
  technician_id   uuid NOT NULL,
  bay_id          uuid NOT NULL,
  slot            tstzrange NOT NULL,
  status          text NOT NULL DEFAULT 'CONFIRMED' CHECK (status IN ('CONFIRMED', 'CANCELLED')),
  idempotency_key text UNIQUE,
  request_hash    text,                  -- detects a key reused with a different body
  created_at      timestamptz NOT NULL DEFAULT now(),

  -- Bay and technician must belong to the appointment's dealership.
  FOREIGN KEY (bay_id, dealership_id) REFERENCES service_bay (id, dealership_id),
  FOREIGN KEY (technician_id, dealership_id) REFERENCES technician (id, dealership_id),

  -- Only finite, non-empty, half-open [start, end) slots.
  CONSTRAINT appointment_slot_half_open CHECK (
    NOT isempty(slot)
    AND NOT lower_inf(slot) AND NOT upper_inf(slot)
    AND lower_inc(slot) AND NOT upper_inc(slot)
  ),

  CONSTRAINT appointment_no_bay_overlap
    EXCLUDE USING gist (bay_id WITH =, slot WITH &&) WHERE (status = 'CONFIRMED'),
  CONSTRAINT appointment_no_technician_overlap
    EXCLUDE USING gist (technician_id WITH =, slot WITH &&) WHERE (status = 'CONFIRMED'),
  CONSTRAINT appointment_no_vehicle_overlap
    EXCLUDE USING gist (vehicle_id WITH =, slot WITH &&) WHERE (status = 'CONFIRMED')
);

CREATE INDEX appointment_dealership_slot_idx
  ON appointment USING gist (dealership_id, slot) WHERE (status = 'CONFIRMED');
