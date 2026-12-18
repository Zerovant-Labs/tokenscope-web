// The staging configuration: one environment (and the small files it points at) wiring Keycloak/OIDC, OpenBao, an
// S3-compatible store and PostgreSQL to the customer API, all on one host over loopback. Written to a directory that is
// kept apart from the data directory; secrets are owner-only files, never environment values. The same function builds
// the rehearsal's environment and is what staging/staging.md describes. Nothing here is a production profile.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function stagingFiles({ dir, dataDir, port, bao, minio, pg, keycloak = null, bootstrap = [], links = [] }) {
  const file = (name, text, mode = 0o600) => { const path = join(dir, name); writeFileSync(path, text, { mode }); return path; };
  const env = {
    CUSTOMER_API_PROFILE: 'development',
    CUSTOMER_API_PORT: String(port),
    CUSTOMER_API_DATA_DIR: dataDir,
    // OpenBao: audit and backup keys from KV v2, and the Transit key that wraps file keys and the record data key.
    CUSTOMER_API_OPENBAO_ADDR: bao.address,
    CUSTOMER_API_OPENBAO_TOKEN_FILE: file('bao.token', bao.token),
    CUSTOMER_API_OPENBAO_KV_PATH: 'tokenscope/keys',
    CUSTOMER_API_OPENBAO_TRANSIT_KEY: bao.transitKey,
    CUSTOMER_API_KEYSERVICE_DEV: '1', // http to a loopback OpenBao; the production profile refuses this
    // S3-compatible store: service backups under staging/, database backups under staging/database/.
    CUSTOMER_API_BACKUP_S3_ENDPOINT: minio.endpoint,
    CUSTOMER_API_BACKUP_S3_BUCKET: minio.bucket,
    CUSTOMER_API_BACKUP_S3_PREFIX: 'staging/',
    CUSTOMER_API_BACKUP_S3_CREDENTIALS: file('s3.json', JSON.stringify({ access_key_id: minio.user, secret_access_key: minio.password })),
    CUSTOMER_API_BACKUP_S3_DEV: '1', // http to a loopback MinIO; the production profile refuses this
    CUSTOMER_API_BACKUP_MS: '3600000', // the internal recovery point objective
    // PostgreSQL over TLS, password from a file, certificate verified against its CA.
    CUSTOMER_API_POSTGRES_HOST: '127.0.0.1',
    CUSTOMER_API_POSTGRES_PORT: String(pg.port),
    CUSTOMER_API_POSTGRES_DATABASE: pg.database,
    CUSTOMER_API_POSTGRES_USER: pg.user,
    CUSTOMER_API_POSTGRES_PASSWORD_FILE: file('pg.password', pg.password),
    CUSTOMER_API_POSTGRES_CA_FILE: file('pg-ca.pem', pg.options.tls.ca),
    CUSTOMER_API_POSTGRES_SERVERNAME: 'localhost',
    // Development and staging operator paths (no HTTP route; refused under the production profile).
    CUSTOMER_API_OUTBOX_FILE: join(dir, 'outbox.jsonl'),
    CUSTOMER_API_METRICS_TOKEN_FILE: file('metrics.token', 'staging-metrics-token-0123456789'),
    CUSTOMER_API_BOOTSTRAP_STAFF: file('bootstrap.json', JSON.stringify({ staff: bootstrap })),
  };
  if (keycloak) {
    env.CUSTOMER_API_OIDC_CONFIG = file('oidc.json', JSON.stringify({ issuers: { [keycloak.issuer]: { audience: keycloak.client, discover: true, development: true,
      realms: ['customer', 'staff'], mfaAcr: ['2'] } } }));
    env.CUSTOMER_API_OIDC_LINKS = file('links.json', JSON.stringify({ links }));
  }
  return env;
}
