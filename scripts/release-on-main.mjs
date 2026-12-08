#!/usr/bin/env node
// Is the commit a release is built from on main? packages.yml and android.yml
// build and publish what a tag v* names, and a tag can point at any commit,
// also at the head of a branch that was never merged. main, by contrast,
// takes changes only through pull requests with green checks (the ruleset
// "main"; only an admin can bypass it). So this script lets through only
// commits on main: the head of main or one of its ancestors.
//
// It checks the checked-out commit (HEAD), which is exactly what the job
// builds, with git itself: fetch the repository's main, then
// `git merge-base --is-ancestor HEAD <main>`. The repository is public, so the
// fetch needs no token; actions/checkout with persist-credentials: false
// leaves none behind either. The workflows' checkout is shallow (one commit).
// That does no harm: a fetch without --depth gets the history of main down to
// what is there already, and the shallow boundary lies only at the
// checked-out commit itself. If that commit is on main, main reaches it in the
// fetched graph; if it is not, it does not occur in the full history of main.
// The test covers both cases on shallow clones.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * @param {string} cwd
 * @param {string[]} args
 */
function git(cwd, args) {
  // Never wait for input: if the server asks for credentials after all, the
  // fetch fails instead of hanging until the job's time limit.
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 180000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  // Not started (no git) or killed after three minutes.
  if (result.error) throw new Error(`git ${args.find(arg => /^[a-z][a-z-]*$/.test(arg)) ?? ''} failed: ${result.error.message}`);
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

// Whether HEAD of the checkout `cwd` is on the branch `branch` of `remote`.
// `remote` is a URL or the name of a remote. Throws when that cannot be
// determined (no commit, failed fetch); then nothing may be published.
/**
 * @param {{ cwd: string, remote: string, branch?: string }} options
 * @returns {{ onMain: boolean, head: string, main: string }}
 */
export function commitOnMain({ cwd, remote, branch = 'main' }) {
  const head = git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (head.status !== 0 || !/^[0-9a-f]{40,64}$/.test(head.stdout)) throw new Error(`No checked-out commit in ${cwd}`);
  // Without stored credentials and without tags; only the one branch, into
  // FETCH_HEAD.
  const fetch = git(cwd, ['-c', 'credential.helper=', 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', remote, `refs/heads/${branch}`]);
  if (fetch.status !== 0) throw new Error(`Could not fetch ${branch} from ${remote}: ${fetch.stderr || `git fetch exited with ${fetch.status}`}`);
  const main = git(cwd, ['rev-parse', '--verify', '--quiet', 'FETCH_HEAD^{commit}']);
  if (main.status !== 0 || !/^[0-9a-f]{40,64}$/.test(main.stdout)) throw new Error(`The fetch from ${remote} left no commit of ${branch}`);
  // Exit 0: HEAD is main or an ancestor; 1: it is not; anything else is an
  // error.
  const ancestor = git(cwd, ['merge-base', '--is-ancestor', head.stdout, main.stdout]);
  if (ancestor.status !== 0 && ancestor.status !== 1) throw new Error(`git merge-base failed: ${ancestor.stderr || `exit ${ancestor.status}`}`);
  return { onMain: ancestor.status === 0, head: head.stdout, main: main.stdout };
}

// The repository main is fetched from: in a workflow the run's own, through
// the variables every runner sets; elsewhere the remote origin.
/** @param {NodeJS.ProcessEnv} env */
export function defaultRemote(env) {
  return env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}.git` : 'origin';
}

// Started as a program? The real paths are compared: started through a path
// with a symlink or junction, import.meta.url names the real path and
// process.argv[1] the one given. Comparing the two as text would then skip the
// check with no output and exit 0, and the workflow would take it as passed.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const usage = 'Usage: node scripts/release-on-main.mjs [--remote <URL or remote name>] [--branch <name>]';
    const args = process.argv.slice(2);
    /** @type {Record<string, string>} */
    const options = {};
    for (let i = 0; i < args.length; i += 2) {
      if (!['--remote', '--branch'].includes(args[i]) || !args[i + 1] || options[args[i]]) throw new Error(usage);
      options[args[i]] = args[i + 1];
    }
    const remote = options['--remote'] ?? defaultRemote(process.env), branch = options['--branch'] ?? 'main';
    const { onMain, head, main } = commitOnMain({ cwd: ROOT, remote, branch });
    const what = process.env.PUBLISH_TAG ? `${process.env.PUBLISH_TAG} (commit ${head})` : `Commit ${head}`;
    if (onMain) {
      console.log(`${what} is on ${branch} (${branch} is at ${main}).`);
    } else {
      console.log(`::error::${what} is not on ${branch} (${branch} is at ${main}). A release is built and published only from a commit of ${branch}: put the tag on the merge commit of the release pull request.`);
      process.exitCode = 1;
    }
  } catch (error) {
    console.log(`::error::Could not check whether the commit to publish is on main: ${/** @type {Error} */ (error).message}`);
    process.exitCode = 1;
  }
}
