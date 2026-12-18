-- Durable customer records. Everything a customer wrote is in records.sealed, which is AES-256-GCM under a data key
-- that exists on this host only wrapped by the key service (OpenBao Transit); the other columns are identifiers
-- and bookkeeping and hold no customer content.
CREATE TABLE records (
  position        bigint GENERATED ALWAYS AS IDENTITY,  -- first-insert order, so a load restores the order records were made in
  organization_id text    NOT NULL,                      -- '' for rows that belong to the whole service
  kind            text    NOT NULL,                      -- organization, engagement, evidence, consent, ... accounts, deletions
  id              text    NOT NULL,
  revision        bigint  NOT NULL CHECK (revision >= 1),
  key_version     integer NOT NULL,
  sealed          bytea   NOT NULL,                      -- iv (12) | tag (16) | ciphertext, bound to its own coordinates
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, kind, id)
);
CREATE INDEX records_by_position ON records (position);

-- The data keys, wrapped. A new version is added on rotation; every row names the version that sealed it.
CREATE TABLE data_keys (
  version    integer PRIMARY KEY,
  wrapped    text    NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- One row. generation is how a second writer is noticed; ledger_position is how far the service's
-- withdrawal ledger had gone when these records were written, so a restore knows which withdrawals to apply again.
CREATE TABLE store_state (
  singleton       boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  generation      bigint  NOT NULL,
  save_token      text    NOT NULL,
  ledger_position bigint  NOT NULL,
  saved_at        bigint  NOT NULL
);
INSERT INTO store_state (generation, save_token, ledger_position, saved_at) VALUES (0, '', 0, 0);
