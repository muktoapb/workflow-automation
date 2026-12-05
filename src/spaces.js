// Premium plugin and theme zips in a private S3-compatible bucket (DO Spaces, R2, S3).
// Files are named <slug>-<version>.zip; the zip's root folder is the slug.
// Theme zips go in a folder named themes/ (e.g. themes/astra-pro-4.8.zip); everything else is a plugin.
import { S3Client, ListObjectsV2Command, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { loadConfig } from './config.js';

export function spacesConfigured(cfg = loadConfig()) {
  const s = cfg.spaces;
  return !!(s.bucket && s.key && s.secret && (s.endpoint || s.region));
}

function client(cfg = loadConfig()) {
  const s = cfg.spaces;
  const endpoint = s.endpoint || `https://${s.region}.digitaloceanspaces.com`;
  return new S3Client({
    region: s.region || 'us-east-1',
    endpoint,
    forcePathStyle: !/digitaloceanspaces\.com/.test(endpoint),
    credentials: { accessKeyId: s.key, secretAccessKey: s.secret },
  });
}

export function compareVersions(a, b) {
  const pa = String(a).split(/[.\-+]/), pb = String(b).split(/[.\-+]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? '0', y = pb[i] ?? '0';
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    const c = nx && ny ? Number(x) - Number(y) : x.localeCompare(y);
    if (c) return Math.sign(c);
  }
  return 0;
}

const ZIP_RE = /^(.+)-(\d+(?:\.\d+)*(?:[-.][0-9A-Za-z]+)*)\.zip$/;

export function parseZipName(key) {
  const m = key.split('/').pop().match(ZIP_RE);
  return m ? { slug: m[1], version: m[2], key } : null;
}

// Returns { plugins: Map<slug, zip>, themes: Map<slug, zip> } with the newest zip per slug.
export async function listZips() {
  const cfg = loadConfig();
  const out = { plugins: new Map(), themes: new Map() };
  if (!spacesConfigured(cfg)) return out;
  const c = client(cfg);
  let ContinuationToken;
  do {
    const res = await c.send(new ListObjectsV2Command({
      Bucket: cfg.spaces.bucket, Prefix: cfg.spaces.prefix || undefined, ContinuationToken,
    }));
    for (const o of res.Contents || []) {
      const z = parseZipName(o.Key);
      if (!z) continue;
      const map = /(^|\/)themes\//.test(o.Key) ? out.themes : out.plugins;
      const cur = map.get(z.slug);
      if (!cur || compareVersions(z.version, cur.version) > 0) map.set(z.slug, z);
    }
    ContinuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (ContinuationToken);
  return out;
}

// 15-minute link; the bucket stays private and keys never reach the site.
export async function signedUrl(key) {
  const cfg = loadConfig();
  return getSignedUrl(client(cfg), new GetObjectCommand({ Bucket: cfg.spaces.bucket, Key: key }), { expiresIn: 900 });
}

export const redactUrls = (s) => String(s).replace(/(https?:\/\/[^\s'"?]+)\?[^\s'"]*/g, '$1?…');
