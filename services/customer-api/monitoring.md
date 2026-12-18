# Health, readiness and metrics

Off unless `CUSTOMER_API_METRICS_TOKEN_FILE` is set (absolute path, owner-only, outside the data directory, 16 to 128 characters of letters, digits, `-` and `_`; trailing newline ignored). Without it all three paths behave as before (401, as any unknown unauthenticated route).
The monitoring token is separate from every session token and opens nothing else; a session token opens none of these. Present it as `Authorization: Bearer <token>`. Plain http on loopback, like the rest of the service: TLS is for whatever fronts it.

| Endpoint | Auth | Answer |
| --- | --- | --- |
| `GET /v1/health/live` | none | `200 {"status":"ok"}`. The process is up and serving; no other detail. |
| `GET /v1/health/ready` | monitoring token | `200` or `503`, `{"status":"ready"\|"not_ready","checks":{"store","key_service","audit","records_loaded"},"backups":{"service":{…},"database":{…}}}`. Each check is `ok`, `failed` or `off` (not configured). `store`: the record database answers and accepts writes (not a replica, not read-only). `key_service`: the OpenBao Transit key is readable. `audit`: the audit trail can be written. `records_loaded`: records were loaded from the store at start. Results are cached for 2 seconds; each check is bounded to 3 seconds. Backups report `last_success_at`, `last_failure_at` (Unix ms or null), `failures`, `age_ms`; a stale or failed backup does **not** make the service not ready (it is a metric to alert on). |
| `GET /v1/metrics` | monitoring token | Prometheus text exposition 0.0.4 (`text/plain; version=0.0.4`). |

## Metrics

Labels come only from fixed sets, never from a request: `route_class` ∈ health, metrics, oidc, session, enrollment, recovery, data_access, organization, operator, other; `status_class` ∈ 2xx, 3xx, 4xx, 5xx; `kind` ∈ service, database; `le` (histogram buckets). No organization, engagement, account or subject identifier appears in any label or value; a test seeds organizations and scans the output and the readiness body for every identifier, name, email and token it created.

| Name | Type | Meaning |
| --- | --- | --- |
| `tokenscope_requests_total{route_class,status_class}` | counter | Requests answered, by class. |
| `tokenscope_auth_failures_total` | counter | Requests refused with 401. |
| `tokenscope_record_store_write_failures_total` | counter | Record store writes that failed (the caller got 503). |
| `tokenscope_record_store_write_seconds{le}` (`_bucket`, `_sum`, `_count`) | histogram | Time to save changed records; buckets 0.005 … 5 s and `+Inf`. |
| `tokenscope_backup_last_success_timestamp_seconds{kind}` | gauge | Unix time of the last successful backup, 0 if none yet. |
| `tokenscope_backup_last_failure_timestamp_seconds{kind}` | gauge | Unix time of the last failed backup, 0 if none. |
| `tokenscope_backup_failures_total{kind}` | counter | Backups that failed. |
| `tokenscope_ledger_replayed_entries` | gauge | Withdrawals applied again from the ledger at start; -1 if records were not loaded from a store. |
| `tokenscope_records_quarantined` | gauge | 1 if the audit trail did not continue the record store at start, so every account waits for reauthorization. |
| `tokenscope_audit_writable` | gauge | 1 while the audit trail can be written. |
| `tokenscope_process_start_time_seconds` | gauge | Unix time the service started. |

Counters restart from zero with the process (use `rate`/`increase`). Backup gauges are set by the backup that main schedules; a backup that has not run yet reads 0, so alert on `time() - tokenscope_backup_last_success_timestamp_seconds` only after the first interval.
Exercised against a real PostgreSQL, OpenBao and MinIO in `tests/real/staging.real.mjs` (ready goes 503 when the database is stopped and returns when it is back; the write failure is counted). Not exercised: a Prometheus server, alert rules, TLS in front.
