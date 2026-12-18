// Synthetic fixtures for an O09 reviewer: two organizations of the same shape, on loopback.
// Run: node verification/o09/fixtures.mjs   (stops with Ctrl-C; everything is in memory or a temporary directory)
import { once } from 'node:events';
import { createHttpServer, LOOPBACK } from '../../src/server.mjs';
import { world } from '../../tests/helpers.mjs';

const w = world({ monitoring: true });
const { a, b, admin, reviewer, otherReviewer } = await w.twoTenants();
const server = createHttpServer(w.service);
server.listen(0, LOOPBACK);
await once(server, 'listening');
const person = user => ({ account_id: user.id, token: user.token });
const tenant = t => ({ organization_id: t.id, base: t.base, owner: person(t.owner), member: person(t.writer), viewer: person(t.viewer),
  engagement_id: t.records.engagements.id, evidence_id: t.records.evidence.id, review_id: t.records.reviews.id, remediation_id: t.records.remediations.id,
  download_token: t.downloadToken });
console.log(JSON.stringify({ synthetic: true, origin: `http://${LOOPBACK}:${server.address().port}`, staff_admin: person(admin),
  reviewer_of_a: person(reviewer), reviewer_of_b: person(otherReviewer), a: tenant(a), b: tenant(b) }, null, 2));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { server.closeAllConnections(); server.close(); w.service.close(); process.exit(0); });
