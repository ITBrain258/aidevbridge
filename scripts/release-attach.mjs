#!/usr/bin/env node
// Which packages the publish job attaches to the GitHub release of its tag. A
// file already published is never replaced by other bytes; when in doubt the
// run stops instead of uploading anything.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isUploadedAsset } from './release-latest.mjs';

const ensure = (condition, message) => { if (!condition) throw new Error(message); };
const SHA256 = /^[a-f0-9]{64}$/;
const sha256Of = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

// groups: for each platform the files of the new build, { name, sha256, path }.
// assets: the files on the release, { name, state, digest }, with digest
// "sha256:<hex>" or null (GitHub does not keep a digest for every asset).
//
// The decision is made per group, because the release text names the hashes
// of a platform as one block:
// - All files are there: the group stays as it is, even if the new build has
//   other hashes. A rebuild of the same tag is rarely bit for bit the same,
//   and a manual run that names the tag must still be able to attach the
//   missing other platform. If all of them have exactly the bytes of the new
//   build, the run writes their section of the text again: if an earlier run
//   stopped after the upload and before the text, a re-run of the publish job
//   with the same artifacts would otherwise leave their hashes out.
// - No file is there: the whole group is uploaded.
// - Some are there: the missing ones are added only if every file present has
//   exactly the bytes of the new build. A different or missing digest is a
//   conflict, because otherwise the release would mix two builds and the new
//   text would name a wrong hash for the old file. There is no fallback that
//   downloads the file.
// A conflict anywhere empties the whole plan.
export function attachPlan({ groups, assets }) {
  ensure(Array.isArray(groups) && groups.length > 0, 'No platform group to attach');
  ensure(Array.isArray(assets), 'The release assets are missing');
  const seen = new Set();
  for (const group of groups) {
    ensure(typeof group?.name === 'string' && group.name !== '' && Array.isArray(group.files) && group.files.length > 0, `Platform group without files: ${group?.name}`);
    for (const file of group.files) {
      ensure(typeof file?.name === 'string' && file.name !== '' && path.posix.basename(file.name) === file.name && !file.name.includes('\\'), `Invalid file name: ${file?.name}`);
      ensure(!seen.has(file.name), `Duplicate file name: ${file.name}`);
      ensure(SHA256.test(file.sha256 ?? ''), `Invalid SHA-256 for ${file.name}`);
      ensure(typeof file.path === 'string' && file.path !== '', `No local path for ${file.name}`);
      seen.add(file.name);
    }
  }
  const published = new Map();
  for (const item of assets) {
    if (!seen.has(item.name)) continue;
    // An unfinished asset occupies the name but cannot complete the release.
    // Do not skip its whole platform or try to overwrite the file.
    ensure(isUploadedAsset(item), `${item.name} upload is incomplete. Check the release, remove the unfinished upload if it has stopped and rerun the publish job.`);
    published.set(item.name, typeof item.digest === 'string' ? item.digest : null);
  }
  const upload = [], notes = [], skipped = [], conflicts = [];
  const sameBytes = file => published.get(file.name)?.toLowerCase() === `sha256:${file.sha256}`;
  for (const { name: group, files } of groups) {
    const missing = files.filter(file => !published.has(file.name));
    if (missing.length === 0) {
      skipped.push(group);
      if (files.every(sameBytes)) notes.push(group);
      continue;
    }
    for (const file of files) {
      if (published.has(file.name) && !sameBytes(file)) conflicts.push({ group, name: file.name, sha256: file.sha256, digest: published.get(file.name) });
    }
    upload.push(...missing.map(file => file.path));
    notes.push(group);
  }
  return conflicts.length > 0 ? { upload: [], notes: [], skipped, conflicts } : { upload, notes, skipped, conflicts };
}

// The files of one platform from its release-manifest.json. Every local file
// must have the bytes the manifest names, or the plan would compare something
// other than what is uploaded. The disk image comes with the file
// <dmg>.sha256, which holds the hash from the manifest; it is in no manifest
// and is hashed here.
function manifestGroup(name, manifestFile) {
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  ensure(Array.isArray(manifest.artifacts) && manifest.artifacts.length > 0, `${manifestFile} names no artifacts`);
  const dir = path.dirname(manifestFile);
  const files = manifest.artifacts.map(item => ({ name: item.path, sha256: item.sha256, path: path.join(dir, item.path) }));
  if (name === 'macos') {
    for (const item of manifest.artifacts.filter(a => a.kind === 'dmg')) {
      const sidecar = { name: `${item.path}.sha256`, path: path.join(dir, `${item.path}.sha256`) };
      const bytes = fs.readFileSync(sidecar.path);
      ensure(bytes.toString('utf8') === `${item.sha256}  ${item.path}\n`, `${sidecar.path} does not state the hash of the manifest`);
      files.push({ ...sidecar, sha256: sha256Of(bytes) });
    }
  }
  for (const file of files) ensure(sha256Of(fs.readFileSync(file.path)) === file.sha256, `Changed file: ${file.path}`);
  return { name, files, manifest: manifestFile };
}

const ALREADY = { windows: 'The Windows packages are attached already.', macos: 'The macOS disk image is attached already.' };

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const usage = 'Usage: node scripts/release-attach.mjs --release <release.json> [--windows <release-manifest.json>] [--macos <release-manifest.json>] --upload-list <file> --notes-args <file>';
    const args = process.argv.slice(2), options = {};
    const known = ['--release', '--windows', '--macos', '--upload-list', '--notes-args'];
    for (let i = 0; i < args.length; i += 2) {
      ensure(known.includes(args[i]) && args[i + 1] && !options[args[i]], usage);
      options[args[i]] = args[i + 1];
    }
    ensure(options['--release'] && options['--upload-list'] && options['--notes-args'] && (options['--windows'] || options['--macos']), usage);
    const release = JSON.parse(fs.readFileSync(options['--release'], 'utf8'));
    ensure(Array.isArray(release.assets) && release.assets.every(a => typeof a?.name === 'string'), `${options['--release']} lists no release assets`);
    const groups = ['windows', 'macos'].filter(name => options[`--${name}`]).map(name => manifestGroup(name, options[`--${name}`]));
    const plan = attachPlan({ groups, assets: release.assets });
    if (plan.conflicts.length > 0) {
      for (const { name, sha256, digest } of plan.conflicts) {
        console.log(`::error::${name} is attached to the release with ${digest ?? 'no digest'}, this build has sha256:${sha256}`);
      }
      const names = plan.conflicts.map(c => c.name).join(', ');
      console.log(`::error::Nothing was attached. The workflow never replaces a published file. If a rebuild is intended, delete ${names} from the release by hand and run it again.`);
      process.exitCode = 1;
    } else {
      for (const group of plan.skipped) console.log(ALREADY[group]);
      const manifests = Object.fromEntries(groups.map(group => [group.name, group.manifest]));
      fs.writeFileSync(options['--upload-list'], plan.upload.map(file => `${file}\n`).join(''));
      fs.writeFileSync(options['--notes-args'], plan.notes.flatMap(group => [`--${group}`, manifests[group]]).map(line => `${line}\n`).join(''));
    }
  } catch (error) { process.stderr.write(`release-attach: ${error.message}\n`); process.exitCode = 1; }
}
