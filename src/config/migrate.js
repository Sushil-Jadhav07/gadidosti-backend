require('dotenv').config();
const pool = require('./db');

const runMigrations = async (client) => {
  try {
    console.log('🚀 Running migrations...');

    await client.query(`
      CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

      -- ENUM types
      DO $$ BEGIN
        CREATE TYPE user_role AS ENUM ('client', 'broker', 'driver', 'admin');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      DO $$ BEGIN
        CREATE TYPE user_status AS ENUM ('active', 'inactive', 'blocked', 'pending_verification');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      DO $$ BEGIN
        CREATE TYPE otp_purpose AS ENUM ('registration', 'login', 'password_reset', 'phone_verify');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      -- USERS table
      CREATE TABLE IF NOT EXISTS users (
        id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        name            VARCHAR(100) NOT NULL,
        email           VARCHAR(150) UNIQUE,
        phone           VARCHAR(15) UNIQUE NOT NULL,
        password_hash   TEXT,
        role            user_role NOT NULL DEFAULT 'client',
        status          user_status NOT NULL DEFAULT 'pending_verification',
        is_phone_verified BOOLEAN DEFAULT FALSE,
        is_email_verified BOOLEAN DEFAULT FALSE,
        profile_image   TEXT,
        last_login_at   TIMESTAMPTZ,
        created_at      TIMESTAMPTZ DEFAULT NOW(),
        updated_at      TIMESTAMPTZ DEFAULT NOW()
      );

      -- OTP table
      CREATE TABLE IF NOT EXISTS otps (
        id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        phone       VARCHAR(15) NOT NULL,
        otp_code    VARCHAR(6) NOT NULL,
        purpose     otp_purpose NOT NULL DEFAULT 'login',
        is_used     BOOLEAN DEFAULT FALSE,
        attempts    INT DEFAULT 0,
        expires_at  TIMESTAMPTZ NOT NULL,
        created_at  TIMESTAMPTZ DEFAULT NOW()
      );

      -- REFRESH TOKENS table
      CREATE TABLE IF NOT EXISTS refresh_tokens (
        id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash  TEXT NOT NULL UNIQUE,
        is_revoked  BOOLEAN DEFAULT FALSE,
        user_agent  TEXT,
        ip_address  INET,
        expires_at  TIMESTAMPTZ NOT NULL,
        created_at  TIMESTAMPTZ DEFAULT NOW()
      );

      -- AUDIT LOG table
      CREATE TABLE IF NOT EXISTS audit_logs (
        id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        user_id     UUID REFERENCES users(id) ON DELETE SET NULL,
        action      VARCHAR(100) NOT NULL,
        entity      VARCHAR(100),
        entity_id   UUID,
        meta        JSONB,
        ip_address  INET,
        created_at  TIMESTAMPTZ DEFAULT NOW()
      );

      -- Indexes
      CREATE INDEX IF NOT EXISTS idx_users_phone   ON users(phone);
      CREATE INDEX IF NOT EXISTS idx_users_email   ON users(email);
      CREATE INDEX IF NOT EXISTS idx_users_role    ON users(role);
      CREATE INDEX IF NOT EXISTS idx_users_status  ON users(status);
      CREATE INDEX IF NOT EXISTS idx_otps_phone    ON otps(phone);
      CREATE INDEX IF NOT EXISTS idx_otps_expires  ON otps(expires_at);
      CREATE INDEX IF NOT EXISTS idx_refresh_user  ON refresh_tokens(user_id);
      CREATE INDEX IF NOT EXISTS idx_audit_user    ON audit_logs(user_id);

      -- Auto-update updated_at trigger
      CREATE OR REPLACE FUNCTION update_updated_at_column()
      RETURNS TRIGGER AS $$
      BEGIN NEW.updated_at = NOW(); RETURN NEW; END;
      $$ language 'plpgsql';

      DROP TRIGGER IF EXISTS update_users_updated_at ON users;
      CREATE TRIGGER update_users_updated_at
        BEFORE UPDATE ON users
        FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
    `);

    // ── Google Sign-In columns (idempotent) ──
    await client.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS google_id VARCHAR(255) UNIQUE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_provider VARCHAR(20) NOT NULL DEFAULT 'phone';
      ALTER TABLE users ALTER COLUMN phone DROP NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_users_google_id ON users(google_id);
    `);

    // ── Profile fields (address, company name) + notifications table ──
    await client.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS address TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS company_name VARCHAR(150);

      CREATE TABLE IF NOT EXISTS notifications (
        id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title       VARCHAR(150) NOT NULL,
        message     TEXT NOT NULL,
        type        VARCHAR(50) NOT NULL DEFAULT 'general',
        is_read     BOOLEAN NOT NULL DEFAULT FALSE,
        meta        JSONB,
        created_at  TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_notifications_user_id  ON notifications(user_id);
      CREATE INDEX IF NOT EXISTS idx_notifications_unread   ON notifications(user_id, is_read);
      CREATE INDEX IF NOT EXISTS idx_notifications_created  ON notifications(created_at DESC);
    `);

    // ── KYC (broker/driver document verification) ──
    await client.query(`
      DO $$ BEGIN
        CREATE TYPE kyc_status AS ENUM ('not_submitted', 'pending', 'approved', 'rejected');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      ALTER TABLE users ADD COLUMN IF NOT EXISTS kyc_status kyc_status NOT NULL DEFAULT 'not_submitted';

      CREATE TABLE IF NOT EXISTS kyc_submissions (
        id                UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        user_id           UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        documents         JSONB NOT NULL DEFAULT '{}'::jsonb,
        rejection_reason  TEXT,
        reviewed_by       UUID REFERENCES users(id) ON DELETE SET NULL,
        reviewed_at       TIMESTAMPTZ,
        submitted_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_kyc_submissions_user_id ON kyc_submissions(user_id);
      CREATE INDEX IF NOT EXISTS idx_users_kyc_status ON users(kyc_status);
    `);

    // ── KYC status rename: not_submitted/pending/approved -> pending/submitted/verified ──
    // (idempotent — only runs if the old label 'not_submitted' still exists)
    await client.query(`
      DO $$ BEGIN
        IF EXISTS (
          SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
          WHERE t.typname = 'kyc_status' AND e.enumlabel = 'not_submitted'
        ) THEN
          ALTER TYPE kyc_status RENAME VALUE 'approved' TO 'verified';
          ALTER TYPE kyc_status RENAME VALUE 'pending' TO 'submitted';
          ALTER TYPE kyc_status RENAME VALUE 'not_submitted' TO 'pending';
        END IF;
      END $$;
    `);

    // ── BOOKINGS (client bookings + progress timeline) ──
    await client.query(`
      DO $$ BEGIN
        CREATE TYPE booking_status AS ENUM ('pending', 'confirmed', 'assigned', 'en_route_pickup', 'picked_up', 'in_transit', 'delivered', 'completed', 'cancelled');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      -- 'assigned' was added after booking_status first shipped — back-fill it on
      -- any DB that already had the type without this value (safe no-op otherwise).
      DO $$ BEGIN
        ALTER TYPE booking_status ADD VALUE IF NOT EXISTS 'assigned' AFTER 'confirmed';
      EXCEPTION WHEN others THEN NULL; END $$;

      DO $$ BEGIN
        CREATE TYPE truck_category AS ENUM ('small', 'medium', 'large', 'part');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      DO $$ BEGIN
        CREATE TYPE transport_type AS ENUM ('intra', 'inter');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      DO $$ BEGIN
        CREATE TYPE payment_status AS ENUM ('paid', 'pending', 'refunded');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      CREATE TABLE IF NOT EXISTS bookings (
        id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        booking_number      VARCHAR(20),
        client_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        broker_id           UUID REFERENCES users(id) ON DELETE SET NULL,
        driver_id           UUID REFERENCES users(id) ON DELETE SET NULL,
        truck_id            UUID,
        status              booking_status NOT NULL DEFAULT 'pending',
        pickup_location     TEXT NOT NULL,
        pickup_lat          NUMERIC(9,6),
        pickup_lng          NUMERIC(9,6),
        drop_location       TEXT NOT NULL,
        drop_lat            NUMERIC(9,6),
        drop_lng            NUMERIC(9,6),
        truck_type          TEXT,
        truck_category      truck_category,
        weight              NUMERIC(10,2),
        weight_unit         TEXT NOT NULL DEFAULT 'tons',
        quantity            INT,
        material            TEXT,
        transport_type      transport_type NOT NULL DEFAULT 'intra',
        scheduled_date      TIMESTAMPTZ,
        amount              NUMERIC(12,2),
        payment_status      payment_status NOT NULL DEFAULT 'pending',
        current_step        INT NOT NULL DEFAULT 0,
        pricing_breakdown   JSONB,
        rating              JSONB,
        distance            NUMERIC(8,2),
        platform_fee        NUMERIC(12,2),
        created_at          TIMESTAMPTZ DEFAULT NOW(),
        updated_at          TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS booking_timeline (
        id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        booking_id   UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
        step         TEXT NOT NULL,
        done         BOOLEAN NOT NULL DEFAULT FALSE,
        occurred_at  TIMESTAMPTZ,
        position     INT NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_bookings_client   ON bookings(client_id);
      CREATE INDEX IF NOT EXISTS idx_bookings_broker   ON bookings(broker_id);
      CREATE INDEX IF NOT EXISTS idx_bookings_driver   ON bookings(driver_id);
      CREATE INDEX IF NOT EXISTS idx_bookings_status   ON bookings(status);
      CREATE INDEX IF NOT EXISTS idx_booking_timeline_booking ON booking_timeline(booking_id);

      DROP TRIGGER IF EXISTS update_bookings_updated_at ON bookings;
      CREATE TRIGGER update_bookings_updated_at
        BEFORE UPDATE ON bookings
        FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
    `);

    // ── VEHICLES (trucks + driver profiles) ──
    await client.query(`
      DO $$ BEGIN
        CREATE TYPE truck_status AS ENUM ('available', 'on_trip', 'maintenance');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      DO $$ BEGIN
        CREATE TYPE driver_status AS ENUM ('available', 'on_trip', 'offline');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      CREATE TABLE IF NOT EXISTS trucks (
        id                UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        broker_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        driver_id         UUID REFERENCES users(id) ON DELETE SET NULL,
        registration      TEXT NOT NULL UNIQUE,
        type              TEXT,
        category          truck_category,
        capacity          TEXT,
        make              TEXT,
        year              INT,
        insurance_expiry  DATE,
        status            truck_status NOT NULL DEFAULT 'available',
        created_at        TIMESTAMPTZ DEFAULT NOW(),
        updated_at        TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS driver_profiles (
        user_id         UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        broker_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        license_no      TEXT,
        license_expiry  DATE,
        aadhaar         TEXT,
        truck_id        UUID REFERENCES trucks(id) ON DELETE SET NULL,
        total_trips     INT NOT NULL DEFAULT 0,
        avatar          TEXT,
        status          driver_status NOT NULL DEFAULT 'available',
        created_at      TIMESTAMPTZ DEFAULT NOW(),
        updated_at      TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_trucks_broker           ON trucks(broker_id);
      CREATE INDEX IF NOT EXISTS idx_trucks_driver           ON trucks(driver_id);
      CREATE INDEX IF NOT EXISTS idx_driver_profiles_broker  ON driver_profiles(broker_id);
      CREATE INDEX IF NOT EXISTS idx_driver_profiles_truck   ON driver_profiles(truck_id);

      DROP TRIGGER IF EXISTS update_trucks_updated_at ON trucks;
      CREATE TRIGGER update_trucks_updated_at
        BEFORE UPDATE ON trucks
        FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

      DROP TRIGGER IF EXISTS update_driver_profiles_updated_at ON driver_profiles;
      CREATE TRIGGER update_driver_profiles_updated_at
        BEFORE UPDATE ON driver_profiles
        FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
    `);

    // bookings.truck_id -> trucks(id): trucks table is created above (vehicles block runs after
    // bookings), so the FK is added here rather than inline on the bookings table.
    await client.query(`
      DO $$ BEGIN
        ALTER TABLE bookings ADD CONSTRAINT fk_bookings_truck FOREIGN KEY (truck_id) REFERENCES trucks(id) ON DELETE SET NULL;
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `);

    // Client Rating's `rating` column was added to the bookings table after it first
    // shipped — the inline column in CREATE TABLE IF NOT EXISTS above is a no-op on any
    // DB that already had the table, so back-fill it explicitly here.
    await client.query(`
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS rating JSONB;
    `);

    // booking_number is a short human-readable reference (BKG-YYYYMM-NNN) shown in the UI
    // instead of the raw UUID. Same no-op-on-existing-table caveat as rating above.
    await client.query(`
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS booking_number VARCHAR(20);
    `);

    // Back-fill any bookings created before booking_number existed, numbering them
    // sequentially within their creation month in chronological order.
    await client.query(`
      WITH numbered AS (
        SELECT id, 'BKG-' || TO_CHAR(created_at, 'YYYYMM') || '-' ||
               LPAD(ROW_NUMBER() OVER (PARTITION BY TO_CHAR(created_at, 'YYYYMM') ORDER BY created_at)::text, 3, '0') AS generated
        FROM bookings
        WHERE booking_number IS NULL
      )
      UPDATE bookings b SET booking_number = numbered.generated
      FROM numbered WHERE b.id = numbered.id;
    `);

    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_booking_number ON bookings(booking_number);
    `);

    // ── JOBS + TRIPS ──
    await client.query(`
      DO $$ BEGIN
        CREATE TYPE job_status AS ENUM ('pending', 'accepted', 'expired', 'declined');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      CREATE TABLE IF NOT EXISTS job_requests (
        id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        booking_id   UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
        broker_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        distance     NUMERIC(8,2),
        amount       NUMERIC(12,2),
        expires_at   TIMESTAMPTZ,
        status       job_status NOT NULL DEFAULT 'pending',
        created_at   TIMESTAMPTZ DEFAULT NOW()
      );

      -- Job requests no longer expire; expires_at is a harmless nullable leftover column.
      ALTER TABLE job_requests ALTER COLUMN expires_at DROP NOT NULL;

      CREATE TABLE IF NOT EXISTS trips (
        id                          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        booking_id                  UUID NOT NULL UNIQUE REFERENCES bookings(id) ON DELETE CASCADE,
        driver_id                   UUID REFERENCES users(id) ON DELETE SET NULL,
        broker_id                   UUID REFERENCES users(id) ON DELETE SET NULL,
        status                      booking_status NOT NULL DEFAULT 'confirmed',
        pickup_contact_person       TEXT,
        pickup_contact_phone        TEXT,
        pickup_address              TEXT,
        pickup_time                 TIMESTAMPTZ,
        pickup_lat                  NUMERIC(9,6),
        pickup_lng                  NUMERIC(9,6),
        drop_contact_person         TEXT,
        drop_contact_phone          TEXT,
        drop_address                TEXT,
        drop_time                   TIMESTAMPTZ,
        drop_lat                    NUMERIC(9,6),
        drop_lng                    NUMERIC(9,6),
        distance                    NUMERIC(8,2),
        estimated_time              TEXT,
        cargo_material              TEXT,
        cargo_weight                NUMERIC(10,2),
        cargo_quantity              INT,
        cargo_special_instructions  TEXT,
        cargo_value                 NUMERIC(12,2),
        earnings                    NUMERIC(12,2),
        started_at                  TIMESTAMPTZ,
        current_lat                 NUMERIC(9,6),
        current_lng                 NUMERIC(9,6),
        pod_url                     TEXT,
        created_at                  TIMESTAMPTZ DEFAULT NOW(),
        updated_at                  TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS trip_timeline (
        id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        trip_id      UUID NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
        step         TEXT NOT NULL,
        done         BOOLEAN NOT NULL DEFAULT FALSE,
        occurred_at  TIMESTAMPTZ,
        position     INT NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_job_requests_broker   ON job_requests(broker_id);
      CREATE INDEX IF NOT EXISTS idx_job_requests_status   ON job_requests(status);
      CREATE INDEX IF NOT EXISTS idx_trips_driver          ON trips(driver_id);
      CREATE INDEX IF NOT EXISTS idx_trips_broker          ON trips(broker_id);
      CREATE INDEX IF NOT EXISTS idx_trip_timeline_trip    ON trip_timeline(trip_id);

      DROP TRIGGER IF EXISTS update_trips_updated_at ON trips;
      CREATE TRIGGER update_trips_updated_at
        BEFORE UPDATE ON trips
        FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
    `);

    // ── PAYMENTS (settlements) + DISPUTES ──
    await client.query(`
      DO $$ BEGIN
        CREATE TYPE settlement_status AS ENUM ('paid', 'pending');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      DO $$ BEGIN
        CREATE TYPE dispute_status AS ENUM ('open', 'under_review', 'resolved');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      DO $$ BEGIN
        CREATE TYPE dispute_raised_by AS ENUM ('client', 'broker');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      DO $$ BEGIN
        CREATE TYPE dispute_issue_type AS ENUM (
          'damaged_goods', 'payment_delay', 'cancellation_fee', 'route_dispute',
          'late_delivery', 'fuel_surcharge', 'wrong_items', 'weight_discrepancy'
        );
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      CREATE TABLE IF NOT EXISTS settlements (
        id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        booking_id     UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
        broker_id      UUID REFERENCES users(id) ON DELETE SET NULL,
        driver_id      UUID REFERENCES users(id) ON DELETE SET NULL,
        amount         NUMERIC(12,2) NOT NULL,
        platform_fee   NUMERIC(12,2) NOT NULL DEFAULT 0,
        net_earnings   NUMERIC(12,2) GENERATED ALWAYS AS (amount - platform_fee) STORED,
        status         settlement_status NOT NULL DEFAULT 'pending',
        settled_at     TIMESTAMPTZ,
        created_at     TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS disputes (
        id                 UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        booking_id         UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
        raised_by_user_id  UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        raised_by_role     dispute_raised_by NOT NULL,
        issue_type         dispute_issue_type NOT NULL,
        description        TEXT NOT NULL,
        status             dispute_status NOT NULL DEFAULT 'open',
        resolution         TEXT,
        created_at         TIMESTAMPTZ DEFAULT NOW(),
        updated_at         TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_settlements_booking  ON settlements(booking_id);
      CREATE INDEX IF NOT EXISTS idx_settlements_broker   ON settlements(broker_id);
      CREATE INDEX IF NOT EXISTS idx_settlements_driver   ON settlements(driver_id);
      CREATE INDEX IF NOT EXISTS idx_disputes_booking     ON disputes(booking_id);
      CREATE INDEX IF NOT EXISTS idx_disputes_raised_by   ON disputes(raised_by_user_id);
      CREATE INDEX IF NOT EXISTS idx_disputes_status      ON disputes(status);

      DROP TRIGGER IF EXISTS update_disputes_updated_at ON disputes;
      CREATE TRIGGER update_disputes_updated_at
        BEFORE UPDATE ON disputes
        FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
    `);

    // ── SETTINGS + PRICING (singleton config rows) ──
    await client.query(`
      CREATE TABLE IF NOT EXISTS pricing_config (
        id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        config      JSONB NOT NULL,
        updated_at  TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS admin_settings (
        id                   UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        platform_name        TEXT NOT NULL DEFAULT 'SSK Logistics',
        contact_email        TEXT NOT NULL DEFAULT 'support@ssklogistics.in',
        commission_rate      NUMERIC(5,2) NOT NULL DEFAULT 10,
        email_alerts         BOOLEAN NOT NULL DEFAULT TRUE,
        sms_alerts           BOOLEAN NOT NULL DEFAULT TRUE,
        push_notifications   BOOLEAN NOT NULL DEFAULT TRUE,
        updated_at           TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // Fixed IDs so app code can address these singleton rows without a lookup query.
    await client.query(
      `INSERT INTO pricing_config (id, config)
       VALUES ($1, $2::jsonb)
       ON CONFLICT (id) DO NOTHING`,
      [
        '00000000-0000-0000-0000-000000000001',
        JSON.stringify({
          intraCity: {
            small:  { baseFare: 500,  perKmRate: 25, platformFee: 0.10, waitingCharge: 100, demandMultiplier: 1 },
            medium: { baseFare: 800,  perKmRate: 35, platformFee: 0.10, waitingCharge: 150, demandMultiplier: 1 },
            large:  { baseFare: 1200, perKmRate: 45, platformFee: 0.10, waitingCharge: 200, demandMultiplier: 1 },
          },
          interCity: {
            baseRatePerKm: 40,
            fuelSurcharge: 0.15,
            tollHandling: 'fixed',
            tollFixedAmount: 500,
            platformFee: 0.08,
          },
          partTruck: {
            platformFee: 0.12,
          },
        }),
      ]
    );

    await client.query(
      `INSERT INTO admin_settings (id) VALUES ($1) ON CONFLICT (id) DO NOTHING`,
      ['00000000-0000-0000-0000-000000000002']
    );

    // ── BROKER PROFILES (service zone + availability, mirrors db/13broker_profiles.sql) ──
    await client.query(`
      CREATE TABLE IF NOT EXISTS broker_profiles (
        user_id         UUID            PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        service_city    TEXT,
        is_online       BOOLEAN         NOT NULL DEFAULT TRUE,
        created_at      TIMESTAMPTZ     DEFAULT NOW(),
        updated_at      TIMESTAMPTZ     DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_broker_profiles_service_city ON broker_profiles(service_city);

      DROP TRIGGER IF EXISTS update_broker_profiles_updated_at ON broker_profiles;
      CREATE TRIGGER update_broker_profiles_updated_at
        BEFORE UPDATE ON broker_profiles
        FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
    `);

    // 'no_broker_available' was added after booking_status first shipped — same
    // defensive backfill pattern as 'assigned' above (own client.query call so the
    // ADD VALUE runs in its own implicit transaction).
    await client.query(`
      DO $$ BEGIN
        ALTER TYPE booking_status ADD VALUE IF NOT EXISTS 'no_broker_available';
      EXCEPTION WHEN others THEN NULL; END $$;
    `);

    // ── IDEMPOTENCY KEYS (mirrors db/14idempotency_keys.sql) ──
    await client.query(`
      CREATE TABLE IF NOT EXISTS idempotency_keys (
        id                 UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
        idempotency_key    TEXT         NOT NULL,
        user_id            UUID         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        endpoint           TEXT         NOT NULL,
        response_snapshot  JSONB        NOT NULL,
        created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW()
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_idempotency_keys_unique
        ON idempotency_keys(idempotency_key, user_id, endpoint);
    `);

    // ── DRIVER LOCATION (live location on driver_profiles, mirrors db/12driver_location.sql) ──
    await client.query(`
      ALTER TABLE driver_profiles ADD COLUMN IF NOT EXISTS current_lat NUMERIC(9,6);
      ALTER TABLE driver_profiles ADD COLUMN IF NOT EXISTS current_lng NUMERIC(9,6);
      ALTER TABLE driver_profiles ADD COLUMN IF NOT EXISTS last_location_at TIMESTAMPTZ;
    `);

    // ── TRIP INCIDENTS (mid-trip issue reporting, mirrors db/15trip_incidents.sql) ──
    await client.query(`
      DO $$ BEGIN
        CREATE TYPE trip_incident_reason AS ENUM ('accident', 'breakdown', 'traffic_block', 'medical', 'other');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      DO $$ BEGIN
        CREATE TYPE trip_incident_status AS ENUM ('reported', 'acknowledged', 'resolved');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      CREATE TABLE IF NOT EXISTS trip_incidents (
        id            UUID                    PRIMARY KEY DEFAULT uuid_generate_v4(),
        trip_id       UUID                    NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
        driver_id     UUID                    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        reason        trip_incident_reason    NOT NULL,
        notes         TEXT,
        status        trip_incident_status    NOT NULL DEFAULT 'reported',
        reported_at   TIMESTAMPTZ             NOT NULL DEFAULT NOW(),
        resolved_at   TIMESTAMPTZ,
        resolution    TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_trip_incidents_trip    ON trip_incidents(trip_id);
      CREATE INDEX IF NOT EXISTS idx_trip_incidents_driver  ON trip_incidents(driver_id);
      CREATE INDEX IF NOT EXISTS idx_trip_incidents_status  ON trip_incidents(status);
    `);

    // ── PROOF OF DELIVERY ── Stores POD photo bytes the same way kyc_files does (bytea,
    // not local disk) for STORAGE_PROVIDER=postgres — see PostgresStorageProvider.js.
    // Served back out via GET /api/trips/pod/file/:id (trip.controller.js).
    await client.query(`
      CREATE TABLE IF NOT EXISTS pod_files (
        id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        trip_id     UUID NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
        filename    TEXT,
        mime_type   TEXT,
        data        BYTEA NOT NULL,
        created_at  TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_pod_files_trip ON pod_files(trip_id);
    `);

    // ── DISPUTE NUMBER (mirrors db/16dispute_number.sql) ──
    await client.query(`
      ALTER TABLE disputes ADD COLUMN IF NOT EXISTS dispute_number VARCHAR(20);
    `);

    // Back-fill any disputes created before dispute_number existed, numbering them
    // sequentially in chronological order.
    await client.query(`
      WITH numbered AS (
        SELECT id, 'DSP-' || LPAD(ROW_NUMBER() OVER (ORDER BY created_at)::text, 3, '0') AS generated
        FROM disputes
        WHERE dispute_number IS NULL
      )
      UPDATE disputes d SET dispute_number = numbered.generated
      FROM numbered WHERE d.id = numbered.id;
    `);

    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_disputes_dispute_number ON disputes(dispute_number);
    `);

    // ── KYC FILES (uploaded document bytes when STORAGE_PROVIDER=postgres, mirrors db/17kyc_files.sql) ──
    await client.query(`
      CREATE TABLE IF NOT EXISTS kyc_files (
        id            UUID            PRIMARY KEY DEFAULT uuid_generate_v4(),
        user_id       UUID            NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        document_key  TEXT            NOT NULL,
        filename      TEXT            NOT NULL,
        mime_type     TEXT            NOT NULL,
        data          BYTEA           NOT NULL,
        created_at    TIMESTAMPTZ     NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_kyc_files_user_id ON kyc_files(user_id);
    `);

    // ── NEGOTIATION OFFERS (bid/counter-offer pricing, mirrors db/18negotiation_offers.sql) ──
    // 'countered' sits between 'pending' (awaiting broker) and 'accepted'/'declined' — a
    // job_request flips pending -> countered when a broker counters, and countered -> pending
    // when the client counters back, so the two sides take turns responding. Own client.query
    // call so the ADD VALUE runs in its own implicit transaction (same as 'assigned' above).
    await client.query(`
      DO $$ BEGIN
        ALTER TYPE job_status ADD VALUE IF NOT EXISTS 'countered' AFTER 'pending';
      EXCEPTION WHEN others THEN NULL; END $$;
    `);

    await client.query(`
      ALTER TABLE job_requests ADD COLUMN IF NOT EXISTS offer_history JSONB NOT NULL DEFAULT '[]'::jsonb;
    `);

    // ── MECHANIC REQUESTS (breakdown assistance workflow, mirrors db/19mechanic_requests.sql) ──
    await client.query(`
      DO $$ BEGIN
        CREATE TYPE mechanic_request_status AS ENUM ('requested', 'mechanic_assigned', 'in_progress', 'resolved');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      CREATE TABLE IF NOT EXISTS mechanic_requests (
        id                UUID                        PRIMARY KEY DEFAULT uuid_generate_v4(),
        trip_incident_id  UUID                        NOT NULL UNIQUE REFERENCES trip_incidents(id) ON DELETE CASCADE,
        status            mechanic_request_status     NOT NULL DEFAULT 'requested',
        mechanic_name     TEXT,
        mechanic_phone    TEXT,
        notes             TEXT,
        created_at        TIMESTAMPTZ                 NOT NULL DEFAULT NOW(),
        updated_at        TIMESTAMPTZ                 NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_mechanic_requests_incident ON mechanic_requests(trip_incident_id);
      CREATE INDEX IF NOT EXISTS idx_mechanic_requests_status   ON mechanic_requests(status);

      DROP TRIGGER IF EXISTS update_mechanic_requests_updated_at ON mechanic_requests;
      CREATE TRIGGER update_mechanic_requests_updated_at
        BEFORE UPDATE ON mechanic_requests
        FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
    `);

    // ── LIVE CHAT (chat_threads + chat_messages, mirrors db/20chat.sql) ──
    // One thread per booking; participants (client/broker/driver) are derived live from
    // bookings.client_id/broker_id/driver_id at access-check time, not duplicated here.
    await client.query(`
      CREATE TABLE IF NOT EXISTS chat_threads (
        id          UUID          PRIMARY KEY DEFAULT uuid_generate_v4(),
        booking_id  UUID          NOT NULL UNIQUE REFERENCES bookings(id) ON DELETE CASCADE,
        created_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS chat_messages (
        id          UUID          PRIMARY KEY DEFAULT uuid_generate_v4(),
        thread_id   UUID          NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
        sender_id   UUID          NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        message     TEXT          NOT NULL,
        read_at     TIMESTAMPTZ,
        created_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_chat_messages_thread  ON chat_messages(thread_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_chat_messages_unread  ON chat_messages(thread_id, read_at) WHERE read_at IS NULL;
    `);

    // ── DELIVERY COMPLETION (multi-photo POD + driver QR + COD tracking, mirrors db/21delivery_completion.sql) ──
    await client.query(`
      CREATE TABLE IF NOT EXISTS trip_pod_photos (
        id            UUID            PRIMARY KEY DEFAULT uuid_generate_v4(),
        trip_id       UUID            NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
        url           TEXT            NOT NULL,
        uploaded_at   TIMESTAMPTZ     NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_trip_pod_photos_trip ON trip_pod_photos(trip_id);

      ALTER TABLE driver_profiles ADD COLUMN IF NOT EXISTS payment_qr_url TEXT;

      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_mode TEXT;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ;

      -- Free-text notes the client leaves at booking time (special instructions, requested
      -- add-on services like "Helper Required") — previously only lived in the client app's
      -- form state and was never actually sent to or stored by the API.
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS notes TEXT;
    `);

    // ── BOOKING CITY (mirrors db/22booking_city.sql) ──
    // The single city both pickup_location and drop_location must fall within for an
    // intra-city booking (enforced in booking.validation.js) — null for inter-city bookings,
    // which cross city lines by definition and have no single "city" to record.
    await client.query(`
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS city TEXT;
    `);

    // ── BOOKING EXTRA STOPS + NOTHING REQUIRED (mirrors db/23booking_stops.sql) ──
    // Extra pickup/drop stops beyond the single pickup_location/drop_location pair — e.g.
    // picking up from two warehouses before heading to drop. Each is a JSONB array of
    // { location, lat, lng } objects; defaults to an empty array rather than null so callers
    // never have to null-check before iterating.
    // Also drops the NOT NULL constraint on pickup_location/drop_location — createBookingValidation
    // no longer requires either, and the DB constraint has to match or every omitted-location
    // booking would 500 on insert instead of saving.
    await client.query(`
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS loading_locations JSONB NOT NULL DEFAULT '[]'::jsonb;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS unloading_locations JSONB NOT NULL DEFAULT '[]'::jsonb;
      ALTER TABLE bookings ALTER COLUMN pickup_location DROP NOT NULL;
      ALTER TABLE bookings ALTER COLUMN drop_location DROP NOT NULL;
    `);

    // ── DRIVER ASSIGNMENT TIMEOUT (mirrors db/24driver_timeout.sql) ──
    // Marks when the "driver not available" notification was sent for a booking stuck in
    // 'confirmed' (client accepted a broker) with no driver assigned 5+ minutes later — see
    // src/cron/driverAssignmentTimeoutSweep.js. Kept null until sent so the sweep (running
    // every minute) never notifies the same booking twice.
    await client.query(`
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS driver_timeout_notified_at TIMESTAMPTZ;
    `);

    // ── DRIVER REQUESTS (mirrors db/25driver_requests.sql) ──
    // Parallel path to job_requests (broker-broadcast negotiation) — this one is for a client
    // who picks a specific truck+driver directly off GET /api/vehicles/trucks/nearby instead
    // of waiting for brokers to respond to a broadcast. Mirrors job_requests' shape (status
    // enum, offer_history) deliberately, just client<->driver instead of client<->broker.
    await client.query(`
      DO $$ BEGIN
          CREATE TYPE driver_request_status AS ENUM ('pending', 'countered', 'accepted', 'declined');
      EXCEPTION
          WHEN duplicate_object THEN RAISE NOTICE 'Type driver_request_status already exists, skipping.';
      END $$;

      CREATE TABLE IF NOT EXISTS driver_requests (
          id                  UUID                    PRIMARY KEY DEFAULT uuid_generate_v4(),
          booking_id          UUID                    NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
          truck_id            UUID                    NOT NULL REFERENCES trucks(id) ON DELETE CASCADE,
          driver_id           UUID                    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          broker_id           UUID                    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          amount              NUMERIC(12,2),
          status              driver_request_status  NOT NULL DEFAULT 'pending',
          offer_history       JSONB                   NOT NULL DEFAULT '[]'::jsonb,
          driver_timeout_at   TIMESTAMPTZ,
          created_at          TIMESTAMPTZ             DEFAULT NOW(),
          updated_at          TIMESTAMPTZ             DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_driver_requests_booking ON driver_requests(booking_id);
      CREATE INDEX IF NOT EXISTS idx_driver_requests_driver  ON driver_requests(driver_id);
      CREATE INDEX IF NOT EXISTS idx_driver_requests_broker  ON driver_requests(broker_id);
      CREATE INDEX IF NOT EXISTS idx_driver_requests_timeout_sweep
          ON driver_requests(status, driver_timeout_at, updated_at);

      DROP TRIGGER IF EXISTS update_driver_requests_updated_at ON driver_requests;
      CREATE TRIGGER update_driver_requests_updated_at
          BEFORE UPDATE ON driver_requests
          FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
    `);

    // ── BOOKING SOFT DELETE (mirrors db/26booking_soft_delete.sql) ──
    // Broker/driver "delete" is a soft hide (deleted_at set) — never removes the row, so it
    // stays fully visible to admin (GET /api/bookings ignores deleted_at for role='admin').
    // Only DELETE /api/bookings/:id called by an actual admin does a real DELETE FROM.
    // deleted_by records who hid it (the broker_id owner — see booking.controller.js's
    // deleteBooking, which uses this same broker_id match for both a real broker and a
    // self-registered driver who is their own broker_id).
    await client.query(`
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS deleted_by UUID REFERENCES users(id) ON DELETE SET NULL;
    `);

    // ── DEVICE TOKENS (mirrors db/27device_tokens.sql) ──
    // One row per device a user is logged into — token is globally unique; re-registering it
    // (e.g. a different account logs into the same device) reassigns user_id via ON CONFLICT
    // rather than erroring. Also adds driver_profiles.stale_notified_at, which debounces the
    // "driver's live location has gone stale mid-trip" notification (see
    // src/cron/staleDriverLocationSweep.js) so it's sent once per stale period, not every tick.
    await client.query(`
      CREATE TABLE IF NOT EXISTS device_tokens (
          id          UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
          user_id     UUID         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          token       TEXT         NOT NULL UNIQUE,
          platform    TEXT,
          created_at  TIMESTAMPTZ  DEFAULT NOW(),
          updated_at  TIMESTAMPTZ  DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_device_tokens_user ON device_tokens(user_id);

      ALTER TABLE driver_profiles ADD COLUMN IF NOT EXISTS stale_notified_at TIMESTAMPTZ;
    `);

    // ── DRIVER REQUESTS: LINK TO BROKER-ASSIGN ORIGIN (mirrors db/28_driver_request_job_link.sql) ──
    // Distinguishes the two origins a driver_requests row can come from: NULL = direct
    // client-pick (client chose the truck themselves), set = broker-assign (broker picked the
    // driver from their fleet for an already-negotiated job_requests booking). Needed so
    // decline/expiry notifications go to the right party — see driverRequest.controller.js and
    // driverRequestTimeoutSweep.js's brokerSweep.
    await client.query(`
      ALTER TABLE driver_requests ADD COLUMN IF NOT EXISTS job_request_id UUID REFERENCES job_requests(id) ON DELETE CASCADE;

      CREATE INDEX IF NOT EXISTS idx_driver_requests_job_request ON driver_requests(job_request_id);
    `);

    // ── TRIP DELIVERED_AT (mirrors db/29trip_delivered_at.sql) ──
    // Set once, the first time a trip's status moves to 'delivered' — same one-time-write
    // pattern trips.started_at already uses. Lets "time taken" be computed as
    // delivered_at - started_at (see trip.controller.js's projectTrip).
    await client.query(`
      ALTER TABLE trips ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ;
    `);

    // ── TRIP STOPS (mirrors db/30trip_stops.sql) ──
    // Ordered sequence of every stop a trip visits — pickup, extra loading/unloading points,
    // final drop — built once at trip creation (driverRequest.controller.js's
    // finalizeDriverRequest). Defaults to '[]' for pre-existing trips.
    await client.query(`
      ALTER TABLE trips ADD COLUMN IF NOT EXISTS stops JSONB NOT NULL DEFAULT '[]'::jsonb;
    `);

    // ── TRACKING LAST KNOWN LOCATION (mirrors db/31tracking_last_known.sql) ──
    // Opportunistic cache of each Bolt GPS device's last known position, upserted on every
    // successful vendor fetch — lets the admin Tracking page show a "last seen" fallback
    // instead of nothing when the live vendor call fails or the device is briefly offline.
    await client.query(`
      CREATE TABLE IF NOT EXISTS tracking_last_known (
        device_imei   TEXT PRIMARY KEY,
        device_name   TEXT,
        latitude      NUMERIC(9,6),
        longitude     NUMERIC(9,6),
        speed         NUMERIC,
        course        NUMERIC,
        ignition      BOOLEAN,
        raw           JSONB,
        recorded_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // ── MUTUAL-CONFIRMATION NEGOTIATION (mirrors db/32negotiation_mutual_confirm.sql) ──
    // Either side accepting a negotiation now only commits their own side — the booking/trip
    // only finalizes once the OTHER side also explicitly confirms. pending_confirmation_by
    // records who committed first so the other party's UI knows it's their turn.
    await client.query(`
      ALTER TYPE driver_request_status ADD VALUE IF NOT EXISTS 'awaiting_confirmation';
      ALTER TABLE driver_requests ADD COLUMN IF NOT EXISTS pending_confirmation_by TEXT
        CHECK (pending_confirmation_by IN ('client', 'respondent'));

      ALTER TYPE job_status ADD VALUE IF NOT EXISTS 'awaiting_confirmation';
      ALTER TABLE job_requests ADD COLUMN IF NOT EXISTS pending_confirmation_by TEXT
        CHECK (pending_confirmation_by IN ('client', 'broker'));
    `);

    // ── DRIVER HEADING (compass bearing on driver_profiles, mirrors db/33driver_heading.sql) ──
    // Direction of travel in degrees (0-360), reported alongside current_lat/current_lng.
    // Nullable — the device omits it whenever GPS can't determine heading (e.g. stationary),
    // and the location-update handler leaves this column untouched on that fix rather than
    // overwriting a valid value with unknown.
    await client.query(`
      ALTER TABLE driver_profiles ADD COLUMN IF NOT EXISTS current_heading NUMERIC(5,1);
    `);

    // ── BOOKING PARTIAL PAYMENT (mirrors db/34booking_partial_payment.sql) ──
    // Bookings over the advance threshold can be confirmed with a 20% advance instead of full
    // payment — 'partial' sits between 'pending' and 'paid'; amount_paid tracks how much of
    // bookings.amount has actually been paid so far, so the driver app's collect-payment step
    // can show the true remaining balance instead of always the full booking amount.
    await client.query(`
      ALTER TYPE payment_status ADD VALUE IF NOT EXISTS 'partial';
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS amount_paid NUMERIC(12,2) NOT NULL DEFAULT 0;
    `);

    // ── CLIENT SAVED DATA (mirrors db/35client_saved_data.sql) ──
    // Saved addresses (named, with an optional floor/unit detail and Google-picked lat/lng) and
    // saved payment methods (non-sensitive display data only — no real gateway exists yet, see
    // PaymentSheet.jsx) for reuse across bookings.
    await client.query(`
      CREATE TABLE IF NOT EXISTS saved_addresses (
        id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        client_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        label          TEXT NOT NULL,
        address        TEXT NOT NULL,
        floor          TEXT,
        lat            NUMERIC(9,6),
        lng            NUMERIC(9,6),
        city           TEXT,
        address_type   TEXT NOT NULL DEFAULT 'pickup' CHECK (address_type IN ('pickup', 'dropoff')),
        contact_name   TEXT,
        contact_phone  TEXT,
        is_default     BOOLEAN NOT NULL DEFAULT FALSE,
        created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_saved_addresses_client ON saved_addresses(client_id);
      ALTER TABLE saved_addresses ADD COLUMN IF NOT EXISTS address_type TEXT NOT NULL DEFAULT 'pickup'
        CHECK (address_type IN ('pickup', 'dropoff'));
      ALTER TABLE saved_addresses ADD COLUMN IF NOT EXISTS contact_name TEXT;
      ALTER TABLE saved_addresses ADD COLUMN IF NOT EXISTS contact_phone TEXT;

      CREATE TABLE IF NOT EXISTS saved_payment_methods (
        id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        client_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        method_type  TEXT NOT NULL CHECK (method_type IN ('upi', 'card', 'netbanking', 'wallet')),
        label        TEXT NOT NULL,
        details      JSONB NOT NULL DEFAULT '{}'::jsonb,
        is_default   BOOLEAN NOT NULL DEFAULT FALSE,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_saved_payment_methods_client ON saved_payment_methods(client_id);
    `);

    // ── TRIP PICKUP OTP (mirrors db/36trip_pickup_otp.sql) ──
    // Separate from the login OTP system (otps table) — generated once per trip, shown
    // persistently to the client only, never expires on its own (only once verified). No
    // drop-off/delivery OTP.
    await client.query(`
      ALTER TABLE trips ADD COLUMN IF NOT EXISTS pickup_otp_code TEXT;
      ALTER TABLE trips ADD COLUMN IF NOT EXISTS pickup_otp_verified_at TIMESTAMPTZ;
    `);

    // ── USER LAST ACTIVE (mirrors db/37user_last_active.sql) ──
    // Touched on every authenticated driver request (auth.middleware.js) — lets
    // rejectIfActiveSession (auth.controller.js) tell an abandoned session apart from one
    // that's genuinely still in use.
    await client.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS last_active_at TIMESTAMPTZ;
    `);

    // ── CHAT BOT + LOCK (mirrors db/38chat_bot_and_lock.sql) ──
    // Own client.query() call — ALTER TYPE ... ADD VALUE cannot be used in the same
    // transaction as its first reference (the bot user INSERT right below, in the next call).
    await client.query(`
      ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'bot';
    `);

    await client.query(`
      INSERT INTO users (id, name, phone, role, status, is_phone_verified, is_email_verified)
      VALUES ('00000000-0000-0000-0000-000000000001', 'Gadidosti Assistant', NULL, 'bot', 'active', true, true)
      ON CONFLICT (id) DO NOTHING;

      ALTER TABLE chat_threads ADD COLUMN IF NOT EXISTS stage TEXT NOT NULL DEFAULT 'bot'
        CHECK (stage IN ('bot', 'human'));

      ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS meta JSONB;
    `);

    // ── RENAME CHAT BOT (mirrors db/39rename_chat_bot.sql) ──
    // The INSERT above uses ON CONFLICT DO NOTHING, so an environment that already ran it with
    // the old "SSK Assistant" name needs this explicit UPDATE too.
    await client.query(`
      UPDATE users SET name = 'Gadidosti Assistant' WHERE id = '00000000-0000-0000-0000-000000000001';
    `);

    // ── DRIVER UPI ID (mirrors db/40driver_upi_id.sql) ──
    // The driver's own UPI VPA, entered once — lets the app generate a fresh amount-included
    // UPI QR on the Payments step instead of a manually uploaded static QR image.
    await client.query(`
      ALTER TABLE driver_profiles ADD COLUMN IF NOT EXISTS upi_id TEXT;
    `);

    // ── SCHEDULED BOOKING & HALTING CHARGES (mirrors db/41scheduled_booking_and_halting.sql) ──
    // Book Later (deferred broadcast via scheduledBookingBroadcastSweep.js), the mutually-
    // exclusive Find Truck (radius broadcast) / Search for Broker (single-pick) search modes,
    // and automatic inter-city halting charges past a distance-tiered free grace period.
    await client.query(`
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS is_scheduled BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS broadcast_at TIMESTAMPTZ;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS broadcast_triggered_at TIMESTAMPTZ;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS search_mode TEXT CHECK (search_mode IN ('broker', 'truck'));
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS search_radius_km NUMERIC(6,2);
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS selected_broker_id UUID REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE trips ADD COLUMN IF NOT EXISTS halting_hours NUMERIC(6,2) NOT NULL DEFAULT 0;
      ALTER TABLE trips ADD COLUMN IF NOT EXISTS halting_charge NUMERIC(10,2) NOT NULL DEFAULT 0;
    `);

    // ── TRACKING SHARE / TO-BE-BILLED / COMPANY UPI (mirrors db/42tracking_billing_companyupi.sql) ──
    // Public shareable tracking links, a new "To Be Billed" payment stage, and a platform-wide
    // Company UPI ID a driver can show instead of their own at collection time.
    await client.query(`
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS tracking_share_token TEXT;
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_tracking_share_token ON bookings(tracking_share_token) WHERE tracking_share_token IS NOT NULL;
    `);
    await client.query(`
      ALTER TYPE payment_status ADD VALUE IF NOT EXISTS 'to_be_billed';
    `);
    await client.query(`
      ALTER TABLE admin_settings ADD COLUMN IF NOT EXISTS company_upi_id TEXT;
      ALTER TABLE admin_settings ADD COLUMN IF NOT EXISTS company_upi_name TEXT;
    `);

    // ── EXPRESS DELIVERY & DELIVERY SLA (mirrors db/43express_delivery_sla.sql) ──
    // Distance-tiered expected-delivery-time tracking (distinct from the existing inter-city
    // halting grace period) with an overage charge, plus an intra-city-only Express service
    // tier (+20% surcharge, tighter deadline, optional insurance — all admin-configurable).
    await client.query(`
      ALTER TABLE trips ADD COLUMN IF NOT EXISTS expected_delivery_hours NUMERIC(6,2);
      ALTER TABLE trips ADD COLUMN IF NOT EXISTS sla_overage_hours NUMERIC(6,2) NOT NULL DEFAULT 0;
      ALTER TABLE trips ADD COLUMN IF NOT EXISTS sla_overage_charge NUMERIC(10,2) NOT NULL DEFAULT 0;
    `);
    await client.query(`
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS is_express BOOLEAN NOT NULL DEFAULT FALSE;
    `);

    // ── POD VIDEO / DRIVER REASSIGNMENT HISTORY / BROKER-DRIVER DIRECT CHAT (mirrors db/44pod_video_reassignment_chat.sql) ──
    await client.query(`
      ALTER TABLE trip_pod_photos ADD COLUMN IF NOT EXISTS media_type TEXT NOT NULL DEFAULT 'image';
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS driver_reassignments (
          id              UUID            PRIMARY KEY DEFAULT uuid_generate_v4(),
          booking_id      UUID            NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
          trip_id         UUID            REFERENCES trips(id) ON DELETE SET NULL,
          from_driver_id  UUID            REFERENCES users(id) ON DELETE SET NULL,
          to_driver_id    UUID            NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          from_truck_id   UUID            REFERENCES trucks(id) ON DELETE SET NULL,
          to_truck_id     UUID            REFERENCES trucks(id) ON DELETE SET NULL,
          reason          TEXT,
          reassigned_by   UUID            NOT NULL REFERENCES users(id) ON DELETE SET NULL,
          created_at      TIMESTAMPTZ     NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_driver_reassignments_booking ON driver_reassignments(booking_id);
    `);
    await client.query(`
      ALTER TABLE chat_threads ALTER COLUMN booking_id DROP NOT NULL;
    `);
    await client.query(`
      ALTER TABLE chat_threads ADD COLUMN IF NOT EXISTS broker_id UUID REFERENCES users(id) ON DELETE CASCADE;
      ALTER TABLE chat_threads ADD COLUMN IF NOT EXISTS driver_id UUID REFERENCES users(id) ON DELETE CASCADE;
    `);
    await client.query(`
      ALTER TABLE chat_threads DROP CONSTRAINT IF EXISTS chat_threads_booking_id_key;
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_threads_booking_unique ON chat_threads(booking_id) WHERE booking_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_threads_direct_unique ON chat_threads(broker_id, driver_id) WHERE booking_id IS NULL;
    `);
    await client.query(`
      DO $$ BEGIN
          ALTER TABLE chat_threads ADD CONSTRAINT chat_threads_booking_or_direct_chk
            CHECK (
              (booking_id IS NOT NULL AND broker_id IS NULL AND driver_id IS NULL)
              OR (booking_id IS NULL AND broker_id IS NOT NULL AND driver_id IS NOT NULL)
            );
      EXCEPTION
          WHEN duplicate_object THEN NULL;
      END $$;
    `);

    // ── RAZORPAY QR PAYMENTS (mirrors db/45razorpay_qr_payments.sql) ──
    // Verified in-person collection via Razorpay's own QR Code API — an alternative to the
    // existing raw UPI-intent QR (Personal/Company), which is a free peer-to-peer transfer with
    // no independent proof of payment. One active QR per trip at a time.
    await client.query(`
      ALTER TABLE trips ADD COLUMN IF NOT EXISTS razorpay_qr_code_id TEXT;
      ALTER TABLE trips ADD COLUMN IF NOT EXISTS razorpay_qr_image_url TEXT;
      ALTER TABLE trips ADD COLUMN IF NOT EXISTS razorpay_qr_status TEXT;

      CREATE INDEX IF NOT EXISTS idx_trips_razorpay_qr_code_id ON trips(razorpay_qr_code_id) WHERE razorpay_qr_code_id IS NOT NULL;
    `);

    // ── FORCE-LOGOUT SESSION CHECK (mirrors db/47force_logout_session_check.sql) ──
    // force-logout used to only revoke refresh tokens — the already-issued access token stayed
    // valid (accepted on every request) until it naturally expired, up to 7 days
    // (JWT_EXPIRES_IN). This column, set to NOW() on every force-logout, lets auth.middleware.js
    // reject any access token issued before it, forcing a fresh login immediately instead.
    await client.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS sessions_valid_after TIMESTAMPTZ;
    `);

    // ── STAFF ROLE (mirrors db/48add_staff_role.sql) ──
    // A second admin-dashboard role alongside 'admin' — created the same way (POST
    // /api/auth/admin/register, admin-only), no permission differences from 'admin' yet.
    // Deliberately not wired into any authorize(...) checks beyond that: until real permission
    // boundaries are defined, a 'staff' account can log in but doesn't unlock anything an
    // existing authorize('admin') route wasn't already blocking.
    await client.query(`
      ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'staff';
    `);

    // ── POD VERIFICATION (mirrors db/49pod_verification.sql) ──
    // POD was previously "compulsory" only in the sense that a driver couldn't reach
    // 'completed' without uploading MIN_UPLOADS_PER_TRIP photos — nobody ever looked at them.
    // pod_status tracks the actual review: 'not_submitted' -> (upload) -> 'pending_verification'
    // -> (client approves) -> 'verified', or -> (client rejects) -> 'rejected', which routes the
    // driver back to re-upload (another upload while 'rejected' flips it back to
    // 'pending_verification' — see trip.controller.js's uploadPod). The driver's own
    // 'delivered' -> 'completed' transition now gates on pod_status === 'verified' instead of
    // just the raw photo count (see updateTripStatus) — broker/admin keep their existing manual
    // override, unaffected.
    await client.query(`
      ALTER TABLE trips ADD COLUMN IF NOT EXISTS pod_status TEXT NOT NULL DEFAULT 'not_submitted';
      ALTER TABLE trips ADD COLUMN IF NOT EXISTS pod_rejection_reason TEXT;
      ALTER TABLE trips ADD COLUMN IF NOT EXISTS pod_verified_at TIMESTAMPTZ;
      ALTER TABLE trips ADD COLUMN IF NOT EXISTS pod_verified_by UUID REFERENCES users(id);
    `);
    await client.query(`
      DO $$ BEGIN
          ALTER TABLE trips ADD CONSTRAINT trips_pod_status_chk
            CHECK (pod_status IN ('not_submitted', 'pending_verification', 'verified', 'rejected'));
      EXCEPTION
          WHEN duplicate_object THEN NULL;
      END $$;
    `);

    // ── MONTHLY VEHICLE HIRING — ENQUIRY ONLY (mirrors db/50monthly_hiring.sql) ──
    // Deliberately NOT wired into the booking/trip/negotiation system — this is a lead-capture
    // pair, not a real booking flow. Clients raise an enquiry (monthly_hiring_enquiries);
    // drivers/brokers separately list a truck they own as available (monthly_vehicle_listings,
    // FK'd to an existing trucks row rather than re-collecting truck details). Nothing here
    // auto-matches the two — admin sees both lists in full and follows up manually (see
    // updateMonthlyEnquiryStatus for the only state admin tracks: open/contacted/closed).
    await client.query(`
      CREATE TABLE IF NOT EXISTS monthly_hiring_enquiries (
        id               UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        client_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        location         TEXT NOT NULL,
        truck_category   truck_category,
        duration_months  INT,
        pricing_type     TEXT NOT NULL DEFAULT 'fixed',
        budget_amount    NUMERIC(12,2),
        description      TEXT,
        status           TEXT NOT NULL DEFAULT 'open',
        created_at       TIMESTAMPTZ DEFAULT NOW(),
        updated_at       TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_monthly_enquiries_client ON monthly_hiring_enquiries(client_id);
      CREATE INDEX IF NOT EXISTS idx_monthly_enquiries_status ON monthly_hiring_enquiries(status);

      CREATE TABLE IF NOT EXISTS monthly_vehicle_listings (
        id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        owner_id            UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        truck_id            UUID NOT NULL REFERENCES trucks(id) ON DELETE CASCADE,
        pricing_type        TEXT NOT NULL DEFAULT 'fixed',
        rate_amount         NUMERIC(12,2) NOT NULL,
        availability_notes  TEXT,
        status              TEXT NOT NULL DEFAULT 'active',
        created_at          TIMESTAMPTZ DEFAULT NOW(),
        updated_at          TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_monthly_listings_owner ON monthly_vehicle_listings(owner_id);
      CREATE INDEX IF NOT EXISTS idx_monthly_listings_status ON monthly_vehicle_listings(status);
    `);
    await client.query(`
      DO $$ BEGIN
          ALTER TABLE monthly_hiring_enquiries ADD CONSTRAINT monthly_enquiries_pricing_type_chk
            CHECK (pricing_type IN ('fixed', 'per_km'));
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN
          ALTER TABLE monthly_hiring_enquiries ADD CONSTRAINT monthly_enquiries_status_chk
            CHECK (status IN ('open', 'contacted', 'closed'));
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN
          ALTER TABLE monthly_vehicle_listings ADD CONSTRAINT monthly_listings_pricing_type_chk
            CHECK (pricing_type IN ('fixed', 'per_km'));
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN
          ALTER TABLE monthly_vehicle_listings ADD CONSTRAINT monthly_listings_status_chk
            CHECK (status IN ('active', 'inactive'));
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `);

    // ── VEHICLE PRICING RETAXONOMY (mirrors db/51vehicle_pricing.sql) ──
    // Replaces the old broad small/medium/large truck sizing with 8 specific types (3 Wheeler,
    // Tata Ace, Pickup 8ft/10ft, 14/17/19/22ft) — additive only, old values are NOT removed
    // (Postgres can't cheaply drop enum values anyway, and existing trucks/bookings keep working
    // under their old category rather than being force-migrated — see pricing.model.js's
    // LEGACY_CATEGORY_TO_VEHICLE_TYPE / VEHICLE_TYPE_TO_LEGACY_BUCKET for how fare/halting-rate
    // lookups still resolve a legacy category to something sensible). 'part' (part-load booking)
    // is untouched — it was never a truck size to begin with.
    await client.query(`
      ALTER TYPE truck_category ADD VALUE IF NOT EXISTS '3_wheeler';
      ALTER TYPE truck_category ADD VALUE IF NOT EXISTS 'tata_ace';
      ALTER TYPE truck_category ADD VALUE IF NOT EXISTS 'pickup_8ft';
      ALTER TYPE truck_category ADD VALUE IF NOT EXISTS 'pickup_10ft';
      ALTER TYPE truck_category ADD VALUE IF NOT EXISTS '14ft';
      ALTER TYPE truck_category ADD VALUE IF NOT EXISTS '17ft';
      ALTER TYPE truck_category ADD VALUE IF NOT EXISTS '19ft';
      ALTER TYPE truck_category ADD VALUE IF NOT EXISTS '22ft';
    `);

    // ── MONTHLY HIRING START/END DATE (mirrors db/52monthly_hiring_dates.sql) ──
    // duration_months (a vague "how many months") is replaced by exact start_date/end_date —
    // duration_months itself is kept (nullable, no longer collected on the form) for old rows,
    // and now computed server-side from the date range for display rather than user-entered
    // (see monthlyHiring.controller.js's createEnquiry).
    await client.query(`
      ALTER TABLE monthly_hiring_enquiries ADD COLUMN IF NOT EXISTS start_date DATE;
      ALTER TABLE monthly_hiring_enquiries ADD COLUMN IF NOT EXISTS end_date DATE;
    `);

    // ── DRIVER PAYMENT QR UPLOAD (mirrors db/53driver_qr_code.sql) ──
    // Lets a driver upload a photo of their own bank/UPI app's QR code as an alternative to (or
    // alongside) the generated UPI-intent QR — some drivers' banks don't support the intent
    // format cleanly, or they just prefer their own app's code. Same storage-provider pattern as
    // KYC documents (see kyc.controller.js's uploadKycDocument) — this column just holds the URL.
    await client.query(`
      ALTER TABLE driver_profiles ADD COLUMN IF NOT EXISTS qr_code_url TEXT;
    `);

    // ── CASHFREE KYC VERIFICATION (mirrors db/54kyc_verification.sql) ──
    // Automated PAN/Aadhaar/Driving-License checks via Cashfree's Verification Suite — stored in
    // its own column (not inside kyc_submissions.documents) because upsertSubmission REPLACES
    // `documents` wholesale on every resubmission; keeping verification results separate means a
    // resubmit never silently wipes an already-passed check. Purely assistive — it does not
    // auto-approve/auto-reject; the human reviewer (admin/broker) still makes that call, now with
    // these results visible alongside the documents.
    await client.query(`
      ALTER TABLE kyc_submissions ADD COLUMN IF NOT EXISTS verification_results JSONB NOT NULL DEFAULT '{}'::jsonb;
    `);

    // ── AUTOMATIC KYC APPROVAL (mirrors db/56kyc_auto_verified.sql) ──
    // Once PAN + Aadhaar (+ Driving License for drivers) all come back 'verified' in
    // verification_results, submitKyc flips kyc_status straight to 'verified' itself — no
    // admin/broker click required. This column just distinguishes that from a human-reviewed
    // verification (KycModel.review sets it back to false), so the admin/broker dashboards can
    // show "Auto-verified" vs "Reviewed by X" instead of guessing from reviewed_by being null.
    await client.query(`
      ALTER TABLE kyc_submissions ADD COLUMN IF NOT EXISTS auto_verified BOOLEAN NOT NULL DEFAULT false;
    `);

    // ── AADHAAR OTP REF_ID CACHE (mirrors db/57kyc_aadhaar_otp_cache.sql) ──
    // Cashfree rate-limits repeat OTP requests for the same Aadhaar within a cooldown window and,
    // in that response, omits ref_id entirely — even though the OTP it sent on the earlier,
    // successful call is still valid. Caching that ref_id here lets a rate-limited retry fall
    // back to it instead of stranding someone who already received the OTP but has no ref_id to
    // submit it with (see kyc.controller.js's sendAadhaarOtp).
    await client.query(`
      ALTER TABLE kyc_submissions ADD COLUMN IF NOT EXISTS aadhaar_otp_ref_id TEXT;
      ALTER TABLE kyc_submissions ADD COLUMN IF NOT EXISTS aadhaar_otp_sent_at TIMESTAMPTZ;
    `);

    // ── STAFF PER-PAGE ACCESS CONTROL (mirrors db/58staff_page_permissions.sql) ──
    // 'staff' (see 48add_staff_role.sql) has been creatable for a while but every admin route
    // still flatly requires role='admin', so a staff account could log in but nothing worked.
    // This column is what an admin grants: which admin-dashboard pages a given staff account can
    // use, by page key (e.g. 'bookings', 'drivers') — see auth.middleware.js's requireAdminPage.
    // Defaults to empty — a staff account has zero access until an admin explicitly grants pages,
    // deliberately, for both new AND already-existing staff rows. Meaningless for role='admin',
    // which stays full-access regardless (never checked).
    await client.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS page_permissions JSONB NOT NULL DEFAULT '[]'::jsonb;
    `);

    // ── 32FT SXL/MXL + OPEN/CLOSED TRUCK BODY TYPE (mirrors db/59truck_32ft_and_body_type.sql) ──
    // Two more truck sizes (see constants/truckTypes.js) added the same additive way as the
    // earlier retaxonomy above. body_type is a new, independent attribute — not a size — set
    // when a truck is registered and usable as a search filter on top of the size category
    // (GET /api/vehicles/trucks/nearby, the "Find Truck" broadcast). Plain TEXT + CHECK rather
    // than another enum (matches the monthly_hiring_enquiries pattern elsewhere in this file) —
    // nullable, since existing trucks/bookings were never asked for one.
    await client.query(`
      ALTER TYPE truck_category ADD VALUE IF NOT EXISTS '32ft_sxl';
      ALTER TYPE truck_category ADD VALUE IF NOT EXISTS '32ft_mxl';
    `);
    await client.query(`
      ALTER TABLE trucks ADD COLUMN IF NOT EXISTS body_type TEXT;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS truck_body_type TEXT;
    `);
    await client.query(`
      DO $$ BEGIN
          ALTER TABLE trucks ADD CONSTRAINT trucks_body_type_chk CHECK (body_type IN ('open', 'closed'));
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN
          ALTER TABLE bookings ADD CONSTRAINT bookings_truck_body_type_chk CHECK (truck_body_type IN ('open', 'closed'));
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `);

    // ── PART-LOAD / SHARED-TRUCK BOOKINGS (mirrors db/60trip_join_requests.sql) ──
    // Real load-sharing: a second client's smaller booking can now join a truck that's ALREADY
    // on_trip for a first client, instead of 'part' truck_category bookings matching nobody (no
    // truck is ever registered under that category, and findNearby/findNearbyForBroadcast only
    // ever matched status='available' trucks). trips.booking_id stays strictly 1:1/UNIQUE — a
    // joined booking gets its OWN, independent trips row (own POD/OTP/payment/stops, zero changes
    // needed to existing trip-lifecycle code) that just happens to share the same truck_id/
    // driver_id as the first trip's booking. capacity_tons is nullable with no backfill — a truck
    // is simply never a part-load match candidate until its broker/admin sets a real number
    // (the existing free-text `capacity` column, e.g. "18 Ton", isn't reliably parseable).
    await client.query(`
      ALTER TABLE trucks ADD COLUMN IF NOT EXISTS capacity_tons NUMERIC(6,2);
    `);
    await client.query(`
      DO $$ BEGIN
        CREATE TYPE trip_join_request_status AS ENUM ('pending', 'accepted', 'declined');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS trip_join_requests (
        id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        booking_id      UUID NOT NULL UNIQUE REFERENCES bookings(id) ON DELETE CASCADE,
        target_trip_id  UUID NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
        truck_id        UUID NOT NULL REFERENCES trucks(id) ON DELETE CASCADE,
        driver_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        broker_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        amount          NUMERIC(12,2),
        status          trip_join_request_status NOT NULL DEFAULT 'pending',
        driver_timeout_at TIMESTAMPTZ,
        created_at      TIMESTAMPTZ DEFAULT NOW(),
        updated_at      TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_trip_join_requests_target_trip ON trip_join_requests(target_trip_id);
      CREATE INDEX IF NOT EXISTS idx_trip_join_requests_driver ON trip_join_requests(driver_id);
    `);
    await client.query(`
      DROP TRIGGER IF EXISTS update_trip_join_requests_updated_at ON trip_join_requests;
      CREATE TRIGGER update_trip_join_requests_updated_at
        BEFORE UPDATE ON trip_join_requests
        FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
    `);
    // A part-load booking that's going to request a specific on-trip truck via
    // POST /api/trip-join-requests shouldn't ALSO get the normal broadcastBooking() fan-out
    // (truck broadcast matches nothing for category 'part' anyway; the legacy "every eligible
    // broker" branch would just be noise for a booking the client is targeting directly) — this
    // new search_mode value makes broadcastBooking() a deliberate no-op for it instead.
    await client.query(`
      ALTER TABLE bookings DROP CONSTRAINT IF EXISTS bookings_search_mode_check;
      ALTER TABLE bookings ADD CONSTRAINT bookings_search_mode_check CHECK (search_mode IN ('broker', 'truck', 'part_load'));
    `);

    // ── FULL TRUCK / PART TRUCK DRIVER TOGGLE (mirrors db/61part_truck_mode.sql) ──
    // Replaces the trip_join_requests design above: a driver now flips their own truck into
    // "Part Truck" mode (willing to share spare capacity, whether idle or already on a trip) or
    // back to "Full Truck" (exclusive). A part_load booking goes through the same broadcast +
    // negotiation pipeline (driver_requests) a normal Find Truck booking already uses, just
    // filtered to drivers currently toggled into Part Truck mode — see
    // TruckModel.findPartTruckCandidates. accepting_loads is a second switch, only meaningful
    // while part_truck_mode is true, letting a driver pause new part-load requests without
    // exiting Part Truck mode or affecting a booking already assigned to them.
    await client.query(`
      ALTER TABLE trucks ADD COLUMN IF NOT EXISTS part_truck_mode BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE trucks ADD COLUMN IF NOT EXISTS accepting_loads BOOLEAN NOT NULL DEFAULT true;
    `);

    // ── PART TRUCK SIZE FILTER (mirrors db/62part_truck_size_filter.sql) ──
    // A Part Truck booking can optionally narrow its match to one truck size instead of any size
    // — purely a matching filter (TruckModel.findPartTruckCandidates' optional category param),
    // independent of truck_category (which stays 'part' — the signal that this booking IS a Part
    // Truck one at all, used by pricing/validation). NULL means "any size".
    await client.query(`
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS part_truck_size_category VARCHAR(50);
    `);

    // ── LEGAL / COMPLIANCE PAGES (mirrors db/63legal_pages.sql) ──
    // Admin-editable static pages (Privacy Policy, Terms, Account Deletion Request,
    // Contact/Support, Refund Policy, Safety Policy), one set per audience (client/driver/
    // broker — src/constants/legalPages.js), served publicly with no auth for app-store listing
    // links. account_deletion also backs a public request form, logged in
    // account_deletion_requests for an admin to action manually — nothing here ever deletes
    // account data automatically.
    await client.query(`
      CREATE TABLE IF NOT EXISTS legal_pages (
        id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        audience    VARCHAR(20) NOT NULL,
        page_key    VARCHAR(50) NOT NULL,
        title       VARCHAR(200) NOT NULL,
        content     TEXT NOT NULL DEFAULT '',
        updated_by  UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at  TIMESTAMPTZ DEFAULT NOW(),
        updated_at  TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (audience, page_key)
      );
    `);
    await client.query(`
      DROP TRIGGER IF EXISTS update_legal_pages_updated_at ON legal_pages;
      CREATE TRIGGER update_legal_pages_updated_at
        BEFORE UPDATE ON legal_pages
        FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
    `);
    // One empty row per audience x page_key so the admin list always shows all 18 slots and the
    // public GET never 404s for a page that just hasn't been written yet.
    await client.query(`
      INSERT INTO legal_pages (audience, page_key, title)
      SELECT audience, page_key, title FROM (VALUES
        ('client',  'privacy_policy',    'Privacy Policy'),
        ('client',  'terms_conditions',  'Terms & Conditions'),
        ('client',  'account_deletion',  'Account Deletion Request'),
        ('client',  'contact_support',   'Contact / Support'),
        ('client',  'refund_policy',     'Cancellation & Refund Policy'),
        ('client',  'safety_policy',     'Safety Policy'),
        ('driver',  'privacy_policy',    'Privacy Policy'),
        ('driver',  'terms_conditions',  'Terms & Conditions'),
        ('driver',  'account_deletion',  'Account Deletion Request'),
        ('driver',  'contact_support',   'Contact / Support'),
        ('driver',  'refund_policy',     'Cancellation & Refund Policy'),
        ('driver',  'safety_policy',     'Safety Policy'),
        ('broker',  'privacy_policy',    'Privacy Policy'),
        ('broker',  'terms_conditions',  'Terms & Conditions'),
        ('broker',  'account_deletion',  'Account Deletion Request'),
        ('broker',  'contact_support',   'Contact / Support'),
        ('broker',  'refund_policy',     'Cancellation & Refund Policy'),
        ('broker',  'safety_policy',     'Safety Policy')
      ) AS seed(audience, page_key, title)
      ON CONFLICT (audience, page_key) DO NOTHING;
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS account_deletion_requests (
        id            UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        audience      VARCHAR(20) NOT NULL,
        name          VARCHAR(200),
        email         VARCHAR(200),
        phone         VARCHAR(20),
        reason        TEXT,
        status        VARCHAR(20) NOT NULL DEFAULT 'pending',
        admin_notes   TEXT,
        processed_by  UUID REFERENCES users(id) ON DELETE SET NULL,
        processed_at  TIMESTAMPTZ,
        created_at    TIMESTAMPTZ DEFAULT NOW(),
        updated_at    TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_account_deletion_requests_status ON account_deletion_requests(status);
    `);
    await client.query(`
      DROP TRIGGER IF EXISTS update_account_deletion_requests_updated_at ON account_deletion_requests;
      CREATE TRIGGER update_account_deletion_requests_updated_at
        BEFORE UPDATE ON account_deletion_requests
        FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
    `);

    // ── ACCOUNT DELETION REQUEST → REAL ACCOUNT LINK (mirrors db/64account_deletion_user_link.sql) ──
    // A logged-in client/driver/broker requesting deletion from inside the app links straight to
    // their real account, so an admin can actually action it (soft-delete via the existing
    // UserModel.delete) instead of manually matching free-text name/email/phone first. NULL still
    // means "no linked account" for a request submitted the old, anonymous/logged-out way.
    await client.query(`
      ALTER TABLE account_deletion_requests
        ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id) ON DELETE SET NULL;
    `);

    // ── GEOFENCING (mirrors db/65geofencing.sql) ──
    // Admin pincode whitelist. Empty table = no restriction yet (fail-open) so a fresh deploy
    // doesn't instantly block every booking before an admin populates it — see GeofenceModel.
    await client.query(`
      CREATE TABLE IF NOT EXISTS allowed_pincodes (
        id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        pincode     TEXT NOT NULL UNIQUE,
        label       TEXT,
        active      BOOLEAN NOT NULL DEFAULT TRUE,
        created_at  TIMESTAMPTZ DEFAULT NOW(),
        updated_at  TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_allowed_pincodes_active ON allowed_pincodes(active);
    `);
    await client.query(`
      DROP TRIGGER IF EXISTS update_allowed_pincodes_updated_at ON allowed_pincodes;
      CREATE TRIGGER update_allowed_pincodes_updated_at
        BEFORE UPDATE ON allowed_pincodes
        FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
    `);
    await client.query(`
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS pickup_pincode TEXT;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS drop_pincode TEXT;
    `);

    // ── WALLET (mirrors db/66wallet.sql) ──
    // Client-only rechargeable balance, usable as an alternative payment method at booking time.
    // pending_recharge_order_id/amount cache the most recent recharge order a user opened (same
    // caching pattern as kyc_submissions.aadhaar_otp_ref_id) so /recharge/verify credits the
    // amount the order was actually created for server-side, never a client-claimed amount.
    await client.query(`
      CREATE TABLE IF NOT EXISTS wallets (
        id                         UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        user_id                    UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        balance                    NUMERIC(12,2) NOT NULL DEFAULT 0,
        pending_recharge_order_id  TEXT,
        pending_recharge_amount    NUMERIC(12,2),
        created_at                 TIMESTAMPTZ DEFAULT NOW(),
        updated_at                 TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await client.query(`
      DROP TRIGGER IF EXISTS update_wallets_updated_at ON wallets;
      CREATE TRIGGER update_wallets_updated_at
        BEFORE UPDATE ON wallets
        FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS wallet_transactions (
        id                     UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        wallet_id              UUID NOT NULL REFERENCES wallets(id) ON DELETE CASCADE,
        type                   TEXT NOT NULL CHECK (type IN ('recharge', 'booking_payment', 'refund')),
        amount                 NUMERIC(12,2) NOT NULL,
        balance_after          NUMERIC(12,2) NOT NULL,
        reference_booking_id   UUID REFERENCES bookings(id) ON DELETE SET NULL,
        reference_order_id     TEXT,
        created_at             TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_wallet_transactions_wallet_id ON wallet_transactions(wallet_id);
    `);

    // ── CLIENT GST COLUMNS (mirrors db/67client_gst.sql) — SUPERSEDED, see that file's note ──
    // Client verification now goes through the same unified KYC flow drivers/brokers use
    // (REQUIRED_CHECKS_BY_ROLE.client, gated on users.kyc_status) — these columns are no
    // longer read or written anywhere, left in place since migrations here never DROP.
    await client.query(`
      DO $$ BEGIN
        CREATE TYPE gst_verification_status AS ENUM ('unverified', 'verified', 'failed');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `);
    await client.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS gst_number TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS gst_verification_status gst_verification_status NOT NULL DEFAULT 'unverified';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS gst_verified_at TIMESTAMPTZ;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS gst_verification_result JSONB;
    `);

    // ── KYC GST REQUIREMENT — REMOVED, see kyc.controller.js's isKycSatisfied ──
    // This used to force GST as a mandatory driver/broker check on every server boot (every
    // restart re-ran this UPDATE, since its WHERE clause keeps matching anyone who re-verified
    // since the last run) — but that rule was superseded by the later "either/or" KYC redesign:
    // driver needs aadhaar+pan+drivingLicense (no GST concept for an individual driver at all —
    // the app doesn't even collect one), and broker needs (aadhaar+pan) OR gst, not gst
    // unconditionally. Leaving this migration in place meant EVERY pm2 restart silently
    // re-downgraded every genuinely-verified driver/broker back to 'submitted' the moment the
    // server came back up, which is exactly the "KYC shows pending even though I'm verified" bug
    // reported in production — found by checking why several real driver accounts' kyc_status
    // kept reverting right after a deploy despite their verification_results already satisfying
    // the current (correct) rule. Deleted outright rather than re-guarded: the requirement itself
    // was wrong, not just the re-run safety around it.

    // ── SERVICE CHARGE (mirrors db/69service_charge.sql) ──
    // Replaces the old per-bucket platformFee percentage with one global tiered rule: 7% for
    // orders <= threshold, 5% above it. See computeServiceCharge in pricing.model.js. Old
    // platformFee keys are left in place (harmless, simply unread) rather than stripped.
    await client.query(`
      UPDATE pricing_config
      SET config = config || '{
        "serviceCharge": { "threshold": 10000, "lowRate": 0.07, "highRate": 0.05 }
      }'::jsonb
      WHERE id = '00000000-0000-0000-0000-000000000001'
        AND NOT (config ? 'serviceCharge');
    `);

    // ── COMMISSION + EARNINGS WALLET (mirrors db/70commission_and_earnings_wallet.sql) ──
    // Commission is the platform's cut of a driver/broker's own earnings — distinct from the
    // client-facing service charge above. users.commission_rate is a per-person override (NULL
    // = use admin_settings.commission_rate, the existing global default). The driver/broker
    // earnings wallet reuses the client wallet tables (two new transaction types: 'earning' on
    // trip completion, 'payout' when a superadmin logs having manually paid someone) rather than
    // a parallel table.
    await client.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS commission_rate NUMERIC(5,2);
    `);
    await client.query(`
      ALTER TABLE wallet_transactions ADD COLUMN IF NOT EXISTS note TEXT;
    `);
    await client.query(`
      ALTER TABLE wallet_transactions DROP CONSTRAINT IF EXISTS wallet_transactions_type_check;
      ALTER TABLE wallet_transactions ADD CONSTRAINT wallet_transactions_type_check
        CHECK (type IN ('recharge', 'booking_payment', 'refund', 'earning', 'payout'));
    `);

    // ── POSTPAID BILLING (mirrors db/71postpaid_billing.sql) ──
    // Admin can flip a client from 'prepaid' (unchanged Pay Now/Advance/Wallet/To Pay flow) to
    // 'postpaid' with a credit limit — their bookings then skip payment entirely
    // (payment_status='to_be_billed' automatically), accumulate against the limit, and get
    // bundled into a 'billed' bill either when the limit is hit or on the monthly cron.
    await client.query(`
      DO $$ BEGIN
        CREATE TYPE billing_type AS ENUM ('prepaid', 'postpaid');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `);
    await client.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS billing_type billing_type NOT NULL DEFAULT 'prepaid';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS credit_limit NUMERIC(12,2);
    `);
    await client.query(`
      DO $$ BEGIN
        ALTER TYPE payment_status ADD VALUE IF NOT EXISTS 'billed';
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS postpaid_bills (
        id            UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        client_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        period_start  TIMESTAMPTZ,
        period_end    TIMESTAMPTZ,
        total_amount  NUMERIC(12,2) NOT NULL,
        status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid')),
        trigger       TEXT NOT NULL DEFAULT 'monthly' CHECK (trigger IN ('monthly', 'credit_limit')),
        sent_at       TIMESTAMPTZ,
        paid_at       TIMESTAMPTZ,
        payment_mode  TEXT,
        note          TEXT,
        created_at    TIMESTAMPTZ DEFAULT NOW(),
        updated_at    TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_postpaid_bills_client ON postpaid_bills(client_id);
      CREATE INDEX IF NOT EXISTS idx_postpaid_bills_status ON postpaid_bills(status);
    `);
    await client.query(`
      DROP TRIGGER IF EXISTS update_postpaid_bills_updated_at ON postpaid_bills;
      CREATE TRIGGER update_postpaid_bills_updated_at
        BEFORE UPDATE ON postpaid_bills
        FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS postpaid_bill_items (
        id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        bill_id     UUID NOT NULL REFERENCES postpaid_bills(id) ON DELETE CASCADE,
        booking_id  UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
        amount      NUMERIC(12,2) NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_postpaid_bill_items_bill ON postpaid_bill_items(bill_id);
    `);

    // ── GST INVOICE (mirrors db/72gst_invoice.sql) ──
    // GadiDost's own GSTIN — printed on every invoice and used to decide CGST+SGST (same state
    // as the client) vs IGST (different state) on the platform fee. See invoicePdf.js /
    // gstCalculator.js for the actual computation; the freight portion is always reverse-charge
    // (no schema needed for that — it's a fixed invoice note, not a toggle).
    await client.query(`
      ALTER TABLE admin_settings ADD COLUMN IF NOT EXISTS company_gstin TEXT;
    `);

    // ── BILLING PARTY + E-WAY BILL (mirrors db/73billing_party_eway_bill.sql) ──
    // Step 1 of the booking wizard now asks who's liable for the freight's RCM GST — the client
    // ("self", default, unchanged) or a named receiver/consignee ("receiver"), whose name+GSTIN
    // gets saved to client_billing_parties for reuse on future bookings. Step 2 gains a mandatory
    // E-Way Bill number (required for every booking, not threshold-based — see
    // booking.validation.js).
    await client.query(`
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS billed_to TEXT NOT NULL DEFAULT 'self' CHECK (billed_to IN ('self', 'receiver'));
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS billing_party_name TEXT;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS billing_party_gstin TEXT;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS eway_bill_number TEXT;
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS client_billing_parties (
        id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        client_id   UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name        TEXT NOT NULL,
        gstin       TEXT NOT NULL,
        created_at  TIMESTAMPTZ DEFAULT NOW(),
        updated_at  TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (client_id, gstin)
      );
      CREATE INDEX IF NOT EXISTS idx_client_billing_parties_client ON client_billing_parties(client_id);
    `);

    // ── COMPANY GST VERIFICATION (mirrors db/74company_gst_verification.sql) ──
    // company_gstin (db/72gst_invoice.sql) was plain free-text — this adds a verified legal
    // name, fetched from Cashfree's GST check (the same one used for client/driver/broker KYC)
    // instead of hand-typed, printed on every invoice (see admin.controller.js's
    // verifyCompanyGstin and invoicePdf.js).
    await client.query(`
      ALTER TABLE admin_settings ADD COLUMN IF NOT EXISTS company_legal_name TEXT;
      ALTER TABLE admin_settings ADD COLUMN IF NOT EXISTS company_gst_verified_at TIMESTAMPTZ;
    `);

    // ── BILTY + COMPANY NAME (mirrors db/75bilty_and_company_name.sql) ──
    // A second, non-tax document (the Lorry Receipt) auto-emailed to the client on delivery and
    // re-sendable on demand (see biltyPdf.js / bilty.controller.js). company_display_name is a
    // plain admin-set fallback shown whenever the GST-verified legal name isn't available yet.
    await client.query(`
      ALTER TABLE admin_settings ADD COLUMN IF NOT EXISTS company_display_name TEXT;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS bilty_number TEXT UNIQUE;
    `);

    // ── trips.pod_verified_by: match its sibling columns' ON DELETE behavior ──
    // driver_id/broker_id on this same table already SET NULL when that user is deleted;
    // pod_verified_by was defined with no ON DELETE clause at all (defaults to NO ACTION), which
    // blocked admin's Delete User entirely for any account that had ever verified a trip's proof
    // of delivery — the whole DELETE statement failed outright rather than just losing this one
    // audit detail. Dropping/re-adding the FK is the only way to change its delete rule.
    await client.query(`
      ALTER TABLE trips DROP CONSTRAINT IF EXISTS trips_pod_verified_by_fkey;
      ALTER TABLE trips ADD CONSTRAINT trips_pod_verified_by_fkey
        FOREIGN KEY (pod_verified_by) REFERENCES users(id) ON DELETE SET NULL;
    `);

    // ── admin direct driver assignment — no negotiation ──
    // Marks a driver_requests row created by booking.controller.js's adminAssignDriver — treated
    // the same as the existing broker-assign origin (job_request_id set) everywhere that gates
    // negotiation: no counter-offers, driver's own accept finalizes the trip immediately, no
    // separate client confirmation step. Also doubles as an audit trail of which admin assigned it.
    await client.query(`
      ALTER TABLE driver_requests ADD COLUMN IF NOT EXISTS admin_assigned_by UUID REFERENCES users(id);
    `);

    // ── stuck-booking escalation (bookingSearchStuckSweep.js) ──
    // A booking still 'pending' 30+ minutes after creation, with nobody having responded, used
    // to sit silently forever — no admin alert, no automatic widening of the search, nothing but
    // the client's own manual "Search Again". Kept null until the one-time escalation fires so
    // the sweep (running every minute) never re-notifies/re-widens the same booking twice.
    await client.query(`
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS search_timeout_notified_at TIMESTAMPTZ;
    `);

    // ── GPS_OWNER ROLE ──
    // A third admin-dashboard role alongside 'admin'/'staff' — same page-permission mechanism as
    // 'staff' (see requireAdminPage, hasPageAccess), just a distinct label for an account meant
    // to only ever be granted the 'tracking' page, for whoever manages the GPS tracker fleet.
    // Own client.query() call — ALTER TYPE ... ADD VALUE cannot be used in the same transaction
    // as a statement that might reference the new value (same reasoning as 'staff'/'bot' above).
    await client.query(`
      ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'gps_owner';
    `);

    // ── GPS DEVICE <-> TRUCK LINK ──
    // Bolt's pull API only ever matches by tracker name or vehicle IMEI (BoltTrackingProvider) —
    // there was no stored link from a device back to one of our own trucks at all before this,
    // so "which of our trucks is this blip on the map" was unanswerable without manually cross-
    // referencing registration numbers by eye. Nullable (most trucks have no GPS unit yet); a
    // partial unique index (not a column-level UNIQUE) so multiple NULLs are allowed but two
    // trucks can never silently claim the same physical device.
    await client.query(`
      ALTER TABLE trucks ADD COLUMN IF NOT EXISTS gps_device_imei TEXT;
      ALTER TABLE trucks ADD COLUMN IF NOT EXISTS gps_device_name TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_trucks_gps_device_imei ON trucks(gps_device_imei) WHERE gps_device_imei IS NOT NULL;
    `);

    // ── GPS_OWNER <-> DEVICE VISIBILITY SCOPE (replaces the truck-keyed version below) ──
    // First cut scoped by trucks.id — required a device to already be linked to one of our own
    // truck records before it could be granted at all, via a separate admin step. In practice
    // most devices aren't linked yet (the vendor's own tracker name often already looks like a
    // registration number, e.g. "HR46G8875"), so that picker showed nothing even though Live
    // Tracking clearly has devices — confusing, and an unnecessary prerequisite. Scoped by the
    // device's own IMEI instead, granted straight from the same list Live Tracking already shows
    // (GET /api/tracking/devices) — no linking required first. gps_owner_trucks is dropped
    // outright rather than kept alongside it: it was never actually used (every grant on it was
    // empty right up to this change).
    await client.query(`DROP TABLE IF EXISTS gps_owner_trucks;`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS gps_owner_devices (
        gps_owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_imei  TEXT NOT NULL,
        created_at   TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (gps_owner_id, device_imei)
      );
      CREATE INDEX IF NOT EXISTS idx_gps_owner_devices_owner ON gps_owner_devices(gps_owner_id);
    `);

    // ── CONTACT ENQUIRIES (landing page contact form) ──
    // The landing page (gadidost_landing_page) contact form used to only save to the visitor's
    // own browser localStorage — nobody at GadiDost ever actually saw a submission. This is the
    // real backend for it: public, unauthenticated submit; admin/staff review in the new
    // "Enquiry" admin page (see contact.controller.js for the open/contacted/closed workflow,
    // same shape as monthly_hiring_enquiries' status).
    await client.query(`
      CREATE TABLE IF NOT EXISTS contact_enquiries (
        id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        full_name      TEXT NOT NULL,
        email          TEXT NOT NULL,
        phone          TEXT NOT NULL,
        company_name   TEXT,
        enquiry_type   TEXT NOT NULL,
        message        TEXT NOT NULL,
        status         TEXT NOT NULL DEFAULT 'open',
        created_at     TIMESTAMPTZ DEFAULT NOW(),
        updated_at     TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_contact_enquiries_status ON contact_enquiries(status);
      CREATE INDEX IF NOT EXISTS idx_contact_enquiries_created_at ON contact_enquiries(created_at);
    `);
    await client.query(`
      DO $$ BEGIN
          ALTER TABLE contact_enquiries ADD CONSTRAINT contact_enquiries_status_chk
            CHECK (status IN ('open', 'contacted', 'closed'));
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `);

    // ── TRIP "UNDER MAINTENANCE" OVERLAY FLAG ──
    // A driver-toggleable flag on an active trip — deliberately NOT a new value in the trips
    // status flow (confirmed/en_route_pickup/picked_up/in_transit stay exactly as they are).
    // Turning it on notifies the client + every admin; turning it back off just clears the
    // flag, so the trip's real status (never touched by this) is what shows again — there is no
    // "previous status" to restore because nothing about it ever changed. See
    // trip.controller.js's toggleMaintenance.
    await client.query(`
      ALTER TABLE trips ADD COLUMN IF NOT EXISTS under_maintenance BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE trips ADD COLUMN IF NOT EXISTS maintenance_since TIMESTAMPTZ;
    `);

    // ── LOCAL MARKET RATE CARD — Sampla/Rohtak/Jhajjar 2026 (mirrors pricing.model.js's
    // DEFAULT_LOCAL_MARKETS) ──
    // Seeds the new `config.localMarkets` key for production's existing pricing_config row,
    // same "merge in once, leave admin-editable after" pattern as serviceCharge above — only if
    // it isn't already there, so re-running this (every server restart) never clobbers whatever
    // an admin has since edited via the Pricing page's new Local Market card.
    await client.query(`
      UPDATE pricing_config
      SET config = config || '{
        "localMarkets": {
          "samplaRohtakJhajjar": {
            "label": "Sampla / Rohtak / Jhajjar",
            "cities": ["Sampla", "Rohtak", "Jhajjar"],
            "localRates": {
              "tata_ace":   {"baseFare": 250,  "baseKm": 5, "perKm": 14, "waitingPerMin": 2},
              "pickup_8ft": {"baseFare": 350,  "baseKm": 5, "perKm": 16, "waitingPerMin": 2},
              "14ft":       {"baseFare": 600,  "baseKm": 5, "perKm": 22, "waitingPerMin": 3},
              "17ft":       {"baseFare": 800,  "baseKm": 5, "perKm": 28, "waitingPerMin": 3},
              "19ft":       {"baseFare": 1000, "baseKm": 5, "perKm": 32, "waitingPerMin": 4},
              "22ft":       {"baseFare": 1000, "baseKm": 5, "perKm": 32, "waitingPerMin": 4}
            },
            "freeWaitMin": 30,
            "fixedRoutes": [
              {"towns": ["Sampla", "Rohtak"],      "distanceKm": 25, "prices": {"tata_ace": 650,  "pickup_8ft": 750,  "14ft": 1100}},
              {"towns": ["Sampla", "Jhajjar"],     "distanceKm": 22, "prices": {"tata_ace": 600,  "pickup_8ft": 700,  "14ft": 1050}},
              {"towns": ["Sampla", "Bahadurgarh"], "distanceKm": 30, "prices": {"tata_ace": 750,  "pickup_8ft": 850,  "14ft": 1250}},
              {"towns": ["Rohtak", "Jhajjar"],     "distanceKm": 35, "prices": {"tata_ace": 850,  "pickup_8ft": 950,  "14ft": 1400}},
              {"towns": ["Rohtak", "Delhi"],       "distanceKm": 75, "prices": {"tata_ace": 1600, "pickup_8ft": 1800, "14ft": 2500}},
              {"towns": ["Sampla", "Delhi"],       "distanceKm": 65, "prices": {"tata_ace": 1400, "pickup_8ft": 1600, "14ft": 2300}},
              {"towns": ["Jhajjar", "Gurugram"],   "distanceKm": 55, "prices": {"tata_ace": 1300, "pickup_8ft": 1500, "14ft": 2200}},
              {"towns": ["Rohtak", "Panipat"],     "distanceKm": 70, "prices": {"tata_ace": 1500, "pickup_8ft": 1700, "14ft": 2400}}
            ],
            "outstationRatePerKm": {"tata_ace": 15, "pickup_8ft": 17, "14ft": 24, "17ft": 30},
            "nightChargePct": 0.1
          }
        }
      }'::jsonb
      WHERE id = '00000000-0000-0000-0000-000000000001'
        AND NOT (config ? 'localMarkets');
    `);

    // ── WHATSAPP BOOKING BOT ──
    // Lets a customer in a geofence-blocked ("unserviceable") area complete a booking request by
    // chatting with the WhatsApp number instead — no app login, no KYC (a deliberate, scoped
    // exception for this one path only — see src/services/whatsappBookingBot.js). One row per
    // phone number tracks where that sender is mid-conversation between separate, stateless
    // webhook deliveries. `source` on bookings tags which ones came from here (defaults to 'app'
    // for every existing/normal booking — zero behavior change elsewhere).
    await client.query(`
      CREATE TABLE IF NOT EXISTS whatsapp_conversations (
        id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        phone       TEXT NOT NULL UNIQUE,
        step        TEXT NOT NULL DEFAULT 'awaiting_pickup',
        data        JSONB NOT NULL DEFAULT '{}',
        booking_id  UUID REFERENCES bookings(id),
        created_at  TIMESTAMPTZ DEFAULT NOW(),
        updated_at  TIMESTAMPTZ DEFAULT NOW()
      );
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'app';
    `);

    // ── WHATSAPP LIFECYCLE AUTOMATION (payment links) ──
    // Mirrors the existing razorpay_qr_code_id columns/index exactly — a Payment Link is how a
    // WhatsApp-only customer (no app, no login) pays: sent as a plain link in a WhatsApp message,
    // confirmed via the Razorpay payment_link.paid webhook event (webhook.controller.js), not
    // scoped to an authenticated driver/broker session the way the at-delivery QR flow is.
    await client.query(`
      ALTER TABLE trips ADD COLUMN IF NOT EXISTS razorpay_payment_link_id TEXT;
      ALTER TABLE trips ADD COLUMN IF NOT EXISTS razorpay_payment_link_url TEXT;
      ALTER TABLE trips ADD COLUMN IF NOT EXISTS razorpay_payment_link_status TEXT;

      CREATE INDEX IF NOT EXISTS idx_trips_razorpay_payment_link_id ON trips(razorpay_payment_link_id) WHERE razorpay_payment_link_id IS NOT NULL;
    `);

    // ── GPS TRACKING: POSITION HISTORY, ALERTS, REVERSE-GEOCODE CACHE ──
    // The vendor (Roadcast, via BoltTrackingProvider) is live-snapshot only — no history/trip/
    // alert endpoint exists on their side that this app calls, and tracking_last_known is a
    // single overwritten row per device, not a history log (see its own migration comment). This
    // is the actual time series, written by the new src/cron/gpsPollSweep.js poller, that powers
    // Trip Report, Playback, and Alerts for the GPS owner app.
    await client.query(`
      CREATE TABLE IF NOT EXISTS gps_position_history (
        id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        device_imei    TEXT NOT NULL,
        recorded_at    TIMESTAMPTZ NOT NULL,
        latitude       NUMERIC(9,6),
        longitude      NUMERIC(9,6),
        speed          NUMERIC(6,2),
        course         NUMERIC(6,2),
        ignition       BOOLEAN,
        odometer_km    NUMERIC(10,2),
        external_power BOOLEAN,
        battery_level  INT,
        created_at     TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_gps_position_history_imei_time ON gps_position_history(device_imei, recorded_at);

      CREATE TABLE IF NOT EXISTS gps_alerts (
        id            UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        device_imei   TEXT NOT NULL,
        type          TEXT NOT NULL,
        occurred_at   TIMESTAMPTZ NOT NULL,
        latitude      NUMERIC(9,6),
        longitude     NUMERIC(9,6),
        value         TEXT,
        created_at    TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_gps_alerts_imei_time ON gps_alerts(device_imei, occurred_at DESC);

      -- Rounded to 3 decimal places (~111m grid) — keeps Google Geocoding billing down for
      -- repeated/nearby positions, per the GPS spec's own suggestion.
      CREATE TABLE IF NOT EXISTS geocode_cache (
        lat_rounded   NUMERIC(6,3) NOT NULL,
        lng_rounded   NUMERIC(6,3) NOT NULL,
        address       TEXT,
        updated_at    TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (lat_rounded, lng_rounded)
      );
    `);

    // ── GPS TRACKING P2/P3: announcements, GPS expiry, immobilize commands ──
    await client.query(`
      CREATE TABLE IF NOT EXISTS announcements (
        id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        title       VARCHAR(150) NOT NULL,
        body        TEXT NOT NULL,
        created_by  UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at  TIMESTAMPTZ DEFAULT NOW()
      );

      -- Per-truck (trucks.gps_device_imei is already a 1:1 link to the device) — admin-set,
      -- since no vendor/subscription table exists for this (confirmed — entirely new).
      ALTER TABLE trucks ADD COLUMN IF NOT EXISTS gps_expiry_date DATE;

      -- Immobilize is safety-critical and, per the GPS API spec, cuts/restores the engine
      -- through the device relay — but BoltTrackingProvider only ever calls the vendor's
      -- read-only Pull API (getAllDevices/getDeviceByName/getDeviceByImei); no command/relay
      -- endpoint is integrated, and none is documented anywhere in this codebase. This table
      -- and its endpoints exist so the request/audit/history shape is ready, but every command
      -- is recorded status='failed' with a clear reason until a real vendor command API is
      -- wired in — never a false 'sent'/'confirmed' that could make someone believe a truck's
      -- engine was actually cut when it wasn't.
      CREATE TABLE IF NOT EXISTS gps_immobilize_commands (
        id            UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        device_imei   TEXT NOT NULL,
        action        TEXT NOT NULL,
        status        TEXT NOT NULL DEFAULT 'failed',
        note          TEXT,
        sent_by       UUID REFERENCES users(id) ON DELETE SET NULL,
        sent_at       TIMESTAMPTZ DEFAULT NOW(),
        confirmed_at  TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS idx_gps_immobilize_imei ON gps_immobilize_commands(device_imei, sent_at DESC);

      -- Roadcast's own command id (e.g. "1842"), needed to match a still-'sent' row against
      -- their /immobilize/history response for reconciliation — our own id (a UUID) is never
      -- known to the vendor, so without this the two can never be correlated.
      ALTER TABLE gps_immobilize_commands ADD COLUMN IF NOT EXISTS vendor_command_id TEXT;

      -- Admin-set odometer correction — an offset added to whatever the vendor currently
      -- reports (not an absolute value), so it keeps being correct as the vendor's own raw
      -- odometer keeps climbing. See src/models/gpsOdometerOverride.model.js.
      CREATE TABLE IF NOT EXISTS gps_odometer_overrides (
        device_imei   TEXT PRIMARY KEY,
        offset_km     NUMERIC(10,2) NOT NULL,
        set_by        UUID REFERENCES users(id) ON DELETE SET NULL,
        set_at        TIMESTAMPTZ DEFAULT NOW()
      );

      -- Admin-set display name/phone for a tracker device — replaces whatever the vendor sends
      -- for name/phone on every read (not merged/offset, unlike odometer — these are plain
      -- text labels, there's nothing to add an offset to). Either column can be null (admin may
      -- only want to correct one of the two). See src/models/gpsDeviceOverride.model.js.
      CREATE TABLE IF NOT EXISTS gps_device_overrides (
        device_imei   TEXT PRIMARY KEY,
        display_name  TEXT,
        display_phone TEXT,
        set_by        UUID REFERENCES users(id) ON DELETE SET NULL,
        set_at        TIMESTAMPTZ DEFAULT NOW()
      );

      -- Live-location share links (vehicle Share sheet, "Live location" with a chosen validity)
      -- — mirrors bookings.tracking_share_token's unguessable-token idea, but as its own table
      -- (not a column) since one device can have many links outstanding at once, each with its
      -- own independent expiry, whereas a booking lazily generates and reuses a single token.
      -- See src/models/gpsShareLink.model.js.
      CREATE TABLE IF NOT EXISTS gps_share_links (
        token         TEXT PRIMARY KEY,
        device_imei   TEXT NOT NULL,
        created_by    UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at    TIMESTAMPTZ DEFAULT NOW(),
        expires_at    TIMESTAMPTZ NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_gps_share_links_imei ON gps_share_links(device_imei);
    `);

    // ── WHATSAPP MESSAGE LOG ──
    // whatsapp_conversations only ever held in-progress booking DATA (merged/overwritten per
    // step), never a transcript — there was no way to see what a customer actually said. This is
    // the real message-by-message log, written on every inbound webhook delivery and every
    // outbound send (see providers/whatsapp/index.js's logging wrapper), powering the admin
    // "WhatsApp" page's conversation list + full chat history view.
    await client.query(`
      CREATE TABLE IF NOT EXISTS whatsapp_messages (
        id            UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        phone         TEXT NOT NULL,
        direction     TEXT NOT NULL,
        message_type  TEXT,
        body          TEXT,
        meta          JSONB,
        created_at    TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_phone_time ON whatsapp_messages(phone, created_at);
    `);

    // ── WHATSAPP ADMIN TAKEOVER ──
    // Without this, the bot processed every inbound message unconditionally, even while an
    // admin was actively replying to the same customer by hand — a customer's free-text reply
    // to the admin's own question could accidentally match a bot keyword (e.g. "booking id"
    // contains "book") and hijack the conversation into a fresh auto-flow mid-human-conversation.
    // handled_by_admin gates whatsappBookingBot.js's handleIncomingMessage entirely (checked
    // before anything else) until an admin explicitly releases it (or it's auto-set the moment
    // an admin sends a manual reply from the WhatsApp admin page, so this can't be forgotten).
    await client.query(`
      ALTER TABLE whatsapp_conversations ADD COLUMN IF NOT EXISTS handled_by_admin BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE whatsapp_conversations ADD COLUMN IF NOT EXISTS handled_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE whatsapp_conversations ADD COLUMN IF NOT EXISTS handled_at TIMESTAMPTZ;
    `);

    console.log('✅ Migrations complete!');
  } catch (err) {
    console.error('❌ Migration failed:', err.message);
    throw err;
  }
};

const migrate = async () => {
  const client = await pool.connect();
  try {
    await runMigrations(client);
  } finally {
    client.release();
    await pool.end();
  }
};

if (require.main === module) {
  migrate().catch(() => process.exit(1));
}

module.exports = { runMigrations };
