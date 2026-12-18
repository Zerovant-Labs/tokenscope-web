// The backup and restore drill (RPO 1 h, RTO 4 h, internal objectives), on this machine, against REAL PostgreSQL (TLS),
// MinIO and OpenBao, all on loopback with throwaway credentials. Run with `npm run drill`; it is skipped otherwise because it
// takes minutes and measures rather than asserts. The numbers are LOCAL: one laptop-class host, no network distance, no
// production data volume, no human steps. They say how long the software's own steps take, nothing about a production RTO.
//
// Disaster modelled: the database host is lost with its data (killed, data directory deleted); the service host and its
// data directory (audit trail, files) survive. The last database backup in MinIO is all there is of the database.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { arch, cpus, platform, totalmem } from 'node:os';
import { performance } from 'node:perf_hooks';
import { after, test } from 'node:test';
import { openDatabaseBackup, restoreDatabase, shipDatabaseBackup } from '../../src/db-backup.mjs';
import { openBaoTransit } from '../../src/key-service.mjs';
import { RPO_MS, RTO_MS } from '../../src/production.mjs';
import { postgresRecordStore } from '../../src/record-store.mjs';
import { openBackup } from '../../src/recovery.mjs';
import { s3Sink } from '../../src/s3-sink.mjs';
import { world } from '../helpers.mjs';
import { consistent } from './consistency.mjs';
import { createHarness, find } from './services-harness.mjs';
import { execFileSync } from 'node:child_process';

const missing = ['postgres', 'initdb', 'bao', 'minio'].filter(n => !find(n));
const skip = !process.env.DRILL ? 'set DRILL=1 (npm run drill)' : missing.length ? `${missing.join(', ')} not installed` : false;
const ENGAGEMENTS = Number(process.env.DRILL_ENGAGEMENTS ?? 300); // per tenant, through the API
const BULK = Number(process.env.DRILL_BULK_ROWS ?? 20_000); // more rows, written straight to the store
const AFTER = Number(process.env.DRILL_WRITES_AFTER_BACKUP ?? 25);
const harness = createHarness();
after(() => harness.stopAll());
const KEY = Buffer.alloc(32, 7);
const AUDIT = { key: Buffer.alloc(32, 1) };
const ms = n => Math.round(n);
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
const version = (bin, args) => { try { return execFileSync(find(bin), args, { encoding: 'utf8' }).trim().split('\n')[0]; } catch { return 'unknown'; } };

test('backup and restore drill', { skip, timeout: 3_600_000 }, async () => {
  const report = { when: new Date().toISOString(), machine: { platform: platform(), arch: arch(), cpus: cpus().length, cpu: cpus()[0]?.model, memory_gib: Math.round(totalmem() / 2 ** 30), node: process.version },
    objectives_ms: { rpo: RPO_MS, rto: RTO_MS }, parameters: { engagements_per_tenant: ENGAGEMENTS, bulk_rows: BULK, writes_after_backup: AFTER } };
  const bao = await harness.startBao();
  const minio = await harness.startMinio();
  let pg = await harness.startPostgres({ tls: true });
  report.versions = { postgresql: pg.version, bao: version('bao', ['version']), minio: version('minio', ['--version']) };
  const transit = () => openBaoTransit({ address: bao.address, token: bao.token, development: true, keyName: bao.transitKey });
  const sink = () => s3Sink({ endpoint: minio.endpoint, bucket: minio.bucket, prefix: 'database/', accessKeyId: minio.user, secretAccessKey: minio.password, development: true });
  const dataDir = harness.tmp('service-data-');

  // --- 1. A service on the first database, with a dataset ---
  const store = postgresRecordStore({ connect: () => pg.connection(), keyService: transit() });
  const w = world({ dataDir, audit: AUDIT, recordStore: store });
  await w.service.loadRecords();
  const all = await w.twoTenants();
  const body = i => ({ title: `drill engagement ${i}`, authorization_reference: `synthetic-auth-${i}`, target_program_id: '55555555555555555555555555555555',
    not_before: w.now() - 1000, not_after: w.now() + 30 * 86_400_000 });
  const writes = { early: [], late: [] };
  for (const tenant of [all.a, all.b]) {
    for (let i = 0; i < ENGAGEMENTS; i += 1) {
      const t0 = performance.now();
      await w.ok('POST', `${tenant.base}/engagements`, tenant.owner.token, body(i));
      const took = performance.now() - t0;
      if (tenant === all.a && i < 25) writes.early.push(took);
      if (tenant === all.a && i >= ENGAGEMENTS - 25) writes.late.push(took);
    }
  }
  const raw = await pg.connection();
  const ledger = (await raw.query('SELECT ledger_position FROM store_state')).rows[0].ledger_position;
  // The bulk: sealed rows straight through the store (its own writer), as more records of the first tenant.
  const bulkStart = performance.now();
  for (let from = 0; from < BULK; from += 1000) {
    const upserts = Array.from({ length: Math.min(1000, BULK - from) }, (_, k) => ({ organization_id: all.a.id, kind: 'monitorevent', id: `mev_${String(from + k).padStart(16, '0')}`,
      value: { id: `mev_${String(from + k).padStart(16, '0')}`, organization_id: all.a.id, engagement_id: all.a.records.engagements.id, created_at: w.now(), event: { synthetic: true, n: from + k, note: 'x'.repeat(300) } } }));
    await store.save({ upserts, ledger_position: ledger, saved_at: w.now() });
  }
  report.dataset_build = { bulk_ms: ms(performance.now() - bulkStart) };
  report.write_latency_ms = { early_p50: ms(pct(writes.early, 0.5)), early_p95: ms(pct(writes.early, 0.95)), late_p50: ms(pct(writes.late, 0.5)), late_p95: ms(pct(writes.late, 0.95),),
    note: 'one write-through request, tenant a, first 25 vs last 25 of its engagements (before the bulk rows)' };
  const rows = (await raw.query('SELECT count(*)::int AS n, pg_total_relation_size($1)::bigint AS bytes FROM records', ['records'])).rows[0];
  report.dataset = { rows: rows.n, table_bytes: rows.bytes, organizations: 2 };

  // --- 2. The backup ---
  const b0 = performance.now();
  const shipped = await shipDatabaseBackup({ connect: () => pg.connection(), key: KEY, sink: sink(), at: Date.now() });
  report.backup = { ms: ms(performance.now() - b0), bytes: shipped.bytes, records: shipped.records, name: shipped.name,
    covers: 'consistent snapshot, seal under the backup key, write to MinIO, read back and open' };
  const takenAt = Number(shipped.name.slice(7, -4));

  // --- 3. Writes after the backup: these are what a loss now would cost ---
  const newer = [];
  for (let i = 0; i < AFTER; i += 1) newer.push((await w.ok('POST', `${all.a.base}/engagements`, all.a.owner.token, body(`later-${i}`))).id);
  await w.ok('PATCH', `${all.a.base}/consents/${all.a.records.consents.id}`, all.a.owner.token, { status: 'revoked' });
  await raw.close();

  // --- 4. The disaster ---
  const lastAcknowledged = Date.now();
  const t0 = performance.now();
  await pg.stop();
  harness.rmCluster?.(pg);
  const phases = {};
  const mark = (name, since) => { phases[name] = ms(performance.now() - since); return performance.now(); };
  let t = t0;
  pg = await harness.startPostgres({ tls: true });
  t = mark('provision_empty_database_ms', t);
  const fetched = await sink().get(shipped.name);
  t = mark('download_backup_ms', t);
  const snapshot = openDatabaseBackup(fetched, KEY);
  t = mark('open_backup_ms', t);
  const database = await (async () => { const admin = await pg.connection(); const name = `restored_${harness.hex(3)}`; await admin.exec(`CREATE DATABASE ${name}`); await admin.close(); return () => import('../../src/postgres.mjs').then(m => m.connect({ ...pg.options, database: name })); })();
  await restoreDatabase({ connect: database, snapshot });
  t = mark('restore_into_database_ms', t);
  const second = world({ dataDir, audit: AUDIT, recordStore: postgresRecordStore({ connect: database, keyService: transit() }), startAt: w.now() + 1000 });
  const loaded = await second.service.loadRecords();
  t = mark('service_start_load_records_ms', t);
  await second.signIn(all.b.owner);
  const read = await second.ok('GET', `${all.b.base}/engagements`, all.b.owner.token);
  t = mark('first_authenticated_read_ms', t);
  phases.total_ms = ms(performance.now() - t0);

  // --- 5. What came back ---
  const after = openBackup(second.service.backup(KEY), KEY);
  const alpha = after.organizations.find(o => o.organization.id === all.a.id);
  const lostIds = newer.filter(id => !alpha.records.engagement.some(e => e.id === id));
  const revoked = alpha.records.consent.find(c => c.id === all.a.records.consents.id).status === 'revoked';
  report.restore = { phases_ms: phases, rows_restored: loaded.rows, withdrawals_replayed: loaded.replayed, quarantined: loaded.quarantined,
    engagements_read_by_tenant_b: read.items.length, consistency_problems: consistent(after),
    writes_after_backup: AFTER, writes_after_backup_missing: lostIds.length, consent_revoked_after_backup_still_revoked: revoked };
  // The recovery point is a property of the backup interval, not of this run: the disaster here came right after a backup, so the
  // writes it lost (writes_after_backup_missing) are few. Had it come just before the next backup they would be an interval's worth.
  report.objectives = { backup_interval_ms_allowed_by_production_profile: RPO_MS, worst_case_loss_window_ms: 'the backup interval plus the time a backup takes',
    backup_age_at_loss_ms: lastAcknowledged - takenAt, rto_measured_ms: phases.total_ms, rto_objective_ms: RTO_MS, within_rto: phases.total_ms <= RTO_MS,
    caveat: 'local numbers, software steps only; no detection, decision, provisioning of a real host, DNS or human time; not a production claim' };
  console.log(JSON.stringify(report, null, 2));
  if (process.env.DRILL_OUT) writeFileSync(process.env.DRILL_OUT, JSON.stringify(report, null, 2));
  assert.deepEqual(report.restore.consistency_problems, []);
  assert.equal(lostIds.length, AFTER, 'the writes made after the last backup are exactly what a database-only restore loses');
  assert.equal(revoked, true, 'the withdrawal made after the backup was applied again from the surviving ledger');
  assert.equal(loaded.quarantined, false);
});
