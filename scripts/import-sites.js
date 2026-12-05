// Bulk import from a file or stdin: node scripts/import-sites.js sites.csv
// Lines: domain,hostname,username[,port][,tags]. Uses the local config's database.
import fs from 'node:fs';
import { parseImport, upsertSites } from '../src/sites.js';
import { closePool } from '../src/db.js';

const text = fs.readFileSync(process.argv[2] || 0, 'utf8');
const { sites, errors } = parseImport(text);
for (const e of errors) console.error(e);
try {
  const r = sites.length ? await upsertSites(sites) : { added: 0, updated: 0 };
  console.log(`${r.added} added, ${r.updated} updated, ${errors.length} errors`);
} finally {
  await closePool();
}
process.exitCode = errors.length ? 1 : 0;
