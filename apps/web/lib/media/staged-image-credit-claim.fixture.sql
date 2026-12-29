-- DISPOSABLE FIXTURE ONLY. Not in app migration registry.
-- No mutation of existing 0108/0110 schemas or fingerprint indexes.
CREATE TABLE public.staged_image_credit_claims (
  operation_id text PRIMARY KEY CHECK (operation_id ~ '^[a-f0-9]{64}$'),
  owner text NOT NULL,
  session_id text NOT NULL,
  chat_id text NOT NULL,
  workflow_run_id text NOT NULL,
  message_id text NOT NULL,
  model_id text NOT NULL,
  provider text NOT NULL,
  size text NOT NULL,
  quality text NOT NULL,
  quote_version text NOT NULL CHECK (quote_version ~ '^[a-f0-9]{64}$'),
  retail_micros integer NOT NULL CHECK (retail_micros > 0 AND retail_micros <= 100000000),
  policy_revision integer NOT NULL CHECK (policy_revision >= 0),
  prompt_digest text NOT NULL CHECK (prompt_digest ~ '^[a-f0-9]{64}$'),
  tariff_digest text NOT NULL CHECK (tariff_digest ~ '^[a-f0-9]{64}$'),
  created_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT staged_image_credit_exact_hold_fk FOREIGN KEY (owner, operation_id)
    REFERENCES public.credit_operation_holds(owner, attempt) ON DELETE NO ACTION,
  CONSTRAINT staged_image_credit_one_message UNIQUE (owner, chat_id, message_id)
);
