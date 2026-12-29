import { computePending, PendingResult } from './pending';
import {
  DEFAULT_CHANNEL,
  initBaseline,
  outcomeOf,
  readTemplateStamp,
  readUpgradeLog,
} from './baseline';
import { resolveFeed } from './feed';
import { Manifest } from './manifest';
import { applyRun, ApplyRunResult, StackSyncInfo } from './apply';
import { stackDrift, stackTargetRelease } from './stack';

interface ParsedArgs {
  command: string;
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const [command = 'help', ...rest] = argv;
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = rest[i + 1];
    if (next != null && !next.startsWith('--')) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return { command, flags };
}

function str(flags: ParsedArgs['flags'], key: string): string | undefined {
  return typeof flags[key] === 'string' ? (flags[key] as string) : undefined;
}

function projectDirFrom(flags: ParsedArgs['flags']): string {
  return str(flags, 'project') ?? process.cwd();
}

function feedOptions(flags: ParsedArgs['flags']) {
  return {
    manifestFile: str(flags, 'manifest'),
    remote: str(flags, 'remote'),
    ref: str(flags, 'ref'),
  };
}

function printPending(pending: PendingResult): void {
  if (pending.notes.length === 0) {
    console.log(
      `Up to date on channel "${pending.channel}" (baseline ${pending.baseline ?? 'unset'}` +
        `${pending.ceiling ? `, channel at ${pending.ceiling}` : ''}).`,
    );
    return;
  }
  console.log(
    `${pending.notes.length} pending note(s) on channel "${pending.channel}" ` +
      `(baseline ${pending.baseline ?? 'unset'} → ${pending.ceiling}):\n`,
  );
  for (const release of pending.releases) {
    const notes = pending.notes.filter((n) => n.releaseId === release.id);
    if (notes.length === 0) continue;
    console.log(`  ${release.id}${release.title ? ` — ${release.title}` : ''}`);
    for (const note of notes) {
      const flag = note.status ? ` [${note.status}]` : '';
      console.log(`    • ${note.id} (${note.delivery})${flag} — ${note.title}`);
      if (note.review) console.log(`        ⚠ review: ${note.review}`);
    }
  }
}

function cmdInit(flags: ParsedArgs['flags']): number {
  const projectDir = projectDirFrom(flags);
  const log = initBaseline(projectDir, {
    at: str(flags, 'at'),
    channel: str(flags, 'channel'),
    repo: str(flags, 'repo'),
    remote: str(flags, 'remote'),
    ref: str(flags, 'ref'),
  });
  console.log(
    `Initialised baseline: channel "${log.template.channel}", ` +
      `baseline release ${log.template.baselineRelease}` +
      `${log.template.remote ? `, feed ${log.template.remote}@${log.template.ref ?? 'develop'}` : ''}.`,
  );
  if (!readTemplateStamp(projectDir) && !flags.at) {
    console.log(
      'Note: no .nestled/template-version stamp found; baseline was taken from ' +
        'existing state. For a legacy clone, pass --at <release> to be explicit.',
    );
  }
  return 0;
}

function cmdCheck(flags: ParsedArgs['flags']): number {
  const projectDir = projectDirFrom(flags);
  const log = readUpgradeLog(projectDir);
  const feed = resolveFeed(projectDir, log, feedOptions(flags));
  printPending(computePending(feed.manifest, log));
  return 0;
}

function cmdStatus(flags: ParsedArgs['flags']): number {
  const projectDir = projectDirFrom(flags);
  const log = readUpgradeLog(projectDir);
  console.log(`channel:  ${log.template.channel ?? DEFAULT_CHANNEL} (default applied if unset)`);
  console.log(`baseline: ${log.template.baselineRelease ?? '(unset — run `nestled-update init`)'}`);
  console.log(`feed:     ${log.template.remote ? `${log.template.remote}@${log.template.ref ?? 'develop'}` : '(unset)'}`);
  console.log(`origin:   ${log.template.originCommit ?? '(unknown)'}`);
  const outcomes = Object.entries(log.upgrades ?? {});
  console.log(`applied history: ${outcomes.length} recorded`);
  for (const [id, entry] of outcomes) {
    console.log(`  ${id}: ${outcomeOf(entry) ?? '(no status)'}`);
  }
  if (log.stack) {
    console.log(`last stack sync: release ${log.stack.release} at ${log.stack.syncedAt}`);
  }
  // Drift needs the feed; status still works offline, it just says why drift is missing.
  let manifest: Manifest;
  try {
    manifest = resolveFeed(projectDir, log, feedOptions(flags)).manifest;
  } catch (error) {
    console.log(`stack:    (feed unavailable: ${(error as Error).message})`);
    return 0;
  }
  console.log('');
  printStackDrift(projectDir, manifest, log);
  return 0;
}

/** Print the project's drift from the stack it should be aligned with. Returns the drifted count. */
function printStackDrift(projectDir: string, manifest: Manifest, log: ReturnType<typeof readUpgradeLog>): number {
  const release = stackTargetRelease(manifest, log);
  if (!release?.stack) {
    console.log(`stack: release ${release?.id ?? '(none)'} carries no stack; nothing to compare.`);
    return 0;
  }
  const report = stackDrift(projectDir, release.stack, log.stackExceptions);
  const drifted = report.entries.filter((entry) => entry.drift);
  const lockNote = report.lockfile ? `resolved from ${report.lockfile}` : 'no readable lockfile; declared specifiers only';
  console.log(`stack: release ${release.id} (${Object.keys(release.stack).length} packages; ${lockNote})`);
  if (drifted.length === 0) {
    console.log('  aligned: every declared stack package matches.');
  } else {
    console.log(`  ${drifted.length} ${drifted.length === 1 ? 'entry differs' : 'entries differ'}:`);
    for (const entry of drifted) {
      const resolved = entry.resolved && entry.resolved !== entry.declared ? `, resolved ${entry.resolved}` : '';
      const by = entry.exception ? ' (exception)' : '';
      console.log(`    ${entry.manifest} ${entry.name}: declared ${entry.declared}${resolved}; expected ${entry.expected}${by}`);
    }
  }
  const exceptions = Object.entries(log.stackExceptions ?? {});
  if (exceptions.length) {
    console.log('  exceptions:');
    for (const [name, exception] of exceptions) {
      const where = exception?.paths?.length ? ` in ${exception.paths.join(', ')}` : '';
      const version = exception?.version ? ` at ${exception.version}` : '';
      console.log(`    ${name}${version}${where}${exception?.reason ? ` — ${exception.reason}` : ''}`);
    }
  }
  return drifted.length;
}

function cmdStack(flags: ParsedArgs['flags']): number {
  const projectDir = projectDirFrom(flags);
  const log = readUpgradeLog(projectDir);
  const feed = resolveFeed(projectDir, log, feedOptions(flags));
  printStackDrift(projectDir, feed.manifest, log);
  return 0;
}

function printStackSync(stack: StackSyncInfo | undefined): void {
  if (!stack) return;
  if (stack.skipped) {
    console.log(`Stack not synced with release ${stack.release}: ${stack.skipped}. It would change:`);
    for (const change of stack.wouldChange ?? []) console.log(`  • ${change}`);
  } else if (stack.changed.length) {
    console.log(`Stack aligned with release ${stack.release}:`);
    for (const change of stack.changed) console.log(`  • ${change}`);
  } else {
    console.log(`Stack already aligned with release ${stack.release}.`);
  }
  if (stack.held?.length) {
    console.log('Not moved down, because a later release raises them:');
    for (const hold of stack.held) console.log(`  • ${hold}`);
  }
  if (stack.overridesSkipped?.length) {
    console.log('Overrides of stack packages left alone (align them by hand if they should follow the stack):');
    for (const skip of stack.overridesSkipped) console.log(`  • ${skip}`);
  }
  if (stack.stackFile) {
    console.log(`Wrote ${stack.stackFile} (release ${stack.release}); commit it with .nestled/upgrade-log.yaml.`);
  }
}

function printVerificationSkips(result: ApplyRunResult): void {
  for (const item of result.verification ?? []) {
    if (item.skipped) console.warn(`⚠ Verification skipped: ${item.command}: ${item.skipped}`);
  }
}

/** How a note went in, for listing: ` (3-way)`, ` (already present)`, or nothing. */
function viaLabel(note: ApplyRunResult['applied'][number]): string {
  if (note.via3way) return ' (3-way)';
  return note.alreadyApplied ? ' (already present)' : '';
}

function onBranch(result: ApplyRunResult): string {
  return result.branch ? `branch ${result.branch}` : 'the detached HEAD';
}

function reportApply(result: ApplyRunResult): number {
  printVerificationSkips(result);
  switch (result.status) {
    case 'up-to-date':
      console.log(`Up to date on channel "${result.channel}" (baseline ${result.baselineRelease ?? 'unset'}).`);
      printStackSync(result.stack);
      return 0;
    case 'applied':
      if (result.applied.length || !result.stack?.changed.length) {
        console.log(`Applied ${result.applied.length} note(s) on ${onBranch(result)}:`);
        for (const note of result.applied) {
          const via = note.via3way ? ' (3-way)' : note.alreadyApplied ? ' (already present)' : '';
          console.log(`  • ${note.id} — ${note.title}${via}`);
        }
      } else {
        console.log(`No pending notes; committed a stack sync on ${onBranch(result)}.`);
      }
      printStackSync(result.stack);
      console.log(`Baseline ${result.applied.length ? 'advanced to' : 'at'} ${result.baselineRelease ?? 'unset'}.`);
      if (result.pr?.status === 'created') console.log(`PR: ${result.pr.url}`);
      if (result.pr?.status === 'blocked') console.log(`PR not created: ${result.pr.reason}`);
      return 0;
    case 'needs-review': {
      const clean = result.applied.filter((note) => !note.review);
      const needsReview = result.applied.filter((note) => note.review);
      console.log(`Applied ${clean.length} note(s) on ${onBranch(result)}:`);
      for (const note of clean) {
        const via = note.via3way ? ' (3-way)' : note.alreadyApplied ? ' (already present)' : '';
        console.log(`  • ${note.id} — ${note.title}${via}`);
      }
      console.log(`\n⚠️  Needs review before this is done — a human/agent must apply intent below:`);
      for (const note of needsReview) {
        console.log(`  • ${note.id} — ${note.title}`);
        console.log(`      ${note.review}`);
      }
      printStackSync(result.stack);
      console.log(
        `\nBaseline advanced to ${result.baselineRelease ?? 'unset'} (held just below the release with ` +
          `unreviewed work — it stays pending on every future check/apply until you resolve it by ` +
          `hand-editing .nestled/upgrade-log.yaml to a terminal outcome, same as a blocked note).`,
      );
      if (result.pr?.status === 'created') console.log(`PR: ${result.pr.url}`);
      if (result.pr?.status === 'blocked') console.log(`PR not created: ${result.pr.reason}`);
      return 0;
    }
    case 'blocked':
      if (result.blocked?.needsAdaptation) {
        console.error(`Needs adaptation: ${result.blocked.id}: ${result.blocked.reason}`);
      } else {
        console.error(`Held at ${result.blocked?.id}: ${result.blocked?.reason}`);
      }
      if (result.blocked?.output) console.error(result.blocked.output);
      if (result.blocked?.keptEarlier) {
        console.error(`Kept ${result.applied.length} note(s) that applied cleanly, committed and verified on ${onBranch(result)}:`);
        for (const note of result.applied) {
          console.error(`  • ${note.id} — ${note.title}${viaLabel(note)}`);
        }
        printStackSync(result.stack);
        console.error(`Nothing of ${result.blocked.id} was left in the working tree.`);
      } else if (!result.blocked?.notRolledBack) {
        console.error("Nothing was applied; this run's commits were rolled back.");
      }
      if (result.blocked?.needsAdaptation) {
        console.error(
          'The note was left pending in .nestled/upgrade-log.yaml. Adapt it by intent, record its outcome ' +
            '(adapted, skipped, superseded, not-applicable, or blocked) there, then re-run.',
        );
      }
      console.error(`Baseline: ${result.baselineRelease ?? 'unset'}.`);
      return 1;
    case 'verification-failed':
      console.error(`Verification failed: ${result.blocked?.reason}`);
      console.error(
        result.blocked?.notRolledBack
          ? "This run's changes were NOT rolled back (see above); its notes were left pending."
          : "This run's commits were rolled back and its notes left pending in .nestled/upgrade-log.yaml. Fix and re-run.",
      );
      return 1;
    default:
      return 1;
  }
}

function cmdApply(flags: ParsedArgs['flags']): number {
  const projectDir = projectDirFrom(flags);
  const verify = str(flags, 'verify');
  const result = applyRun(projectDir, {
    ...feedOptions(flags),
    branch: flags.branch === true ? true : str(flags, 'branch'),
    allowDirty: flags['allow-dirty'] === true,
    autoPR: flags.pr === true ? true : undefined,
    verification: verify != null ? verify.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
    defaultBranch: str(flags, 'base'),
  });
  return reportApply(result);
}

const HELP = `nestled-update — apply Nestled template upgrades to this project

Usage: nestled-update <command> [options]

Commands:
  init      Establish the baseline for this clone (from .nestled/template-version or --at)
  check     Show pending upgrades for this project's channel (no changes)
  status    Show current channel, baseline, feed, applied history, and drift from the stack
  stack     Show drift from the Nestled stack: each declared stack package whose specifier or
            lockfile-resolved version differs, and the project's stackExceptions (no changes)
  apply     Apply pending upgrades on the current branch, one commit per note, and move the
            baseline past every release whose notes are all terminal. Then align every
            package.json that already declares a stack package, and any root override of one
            that holds an exact version, with the stack of the release the project is on (never
            adds one; skips stackExceptions; never moves a package down that a later release
            raises), install, commit, write that stack to .nestled/stack.yaml, and verify.
            Stops at the first note that cannot go in, reports it as needing adaptation and
            leaves it pending, keeping the notes before it and the stack sync; failed
            verification rolls the whole run back, ledger and stack file included. Never switches branches unless
            --branch is given, never overwrites an outcome already in .nestled/upgrade-log.yaml,
            and never records a note as blocked.
  help      Show this help

Options:
  --project <dir>    Target project directory (default: cwd)
  --manifest <path>  Read the feed from a local manifest file (dev/testing/offline)
  --remote <url>     Template git URL for the feed (init records it; overrides the log)
  --ref <branch>     Feed branch on the template (default: develop)
  --channel <name>   Channel to follow: stable | canary (init only; default: stable)
  --at <release>     Explicit baseline release id (init only)
  --repo <name>      Template repo name to record (init only)
  --verify <cmds>    Comma-separated verification commands (apply; else inferred)
  --branch [name]    Apply on a dedicated branch, created if missing and checked out (default
                     name: nestled-update/<channel>-<ceiling>). Without it, apply stays on the
                     checked-out branch.
  --pr               Push the branch and open a PR after a successful apply. Refused up front on
                     a long-lived branch (the base, main, master, develop, staging, origin's
                     default) unless --branch is given; apply also refuses a detached HEAD
                     without --branch.
  --base <branch>    Base branch for the PR (default: develop)
  --allow-dirty      Allow apply when the working tree has uncommitted changes
`;

const COMMON_FLAGS = ['project', 'manifest', 'remote', 'ref', 'help', 'h'];
const COMMAND_FLAGS: Record<string, string[]> = {
  init: [...COMMON_FLAGS, 'at', 'channel', 'repo'],
  check: COMMON_FLAGS,
  status: COMMON_FLAGS,
  stack: COMMON_FLAGS,
  apply: [...COMMON_FLAGS, 'verify', 'branch', 'pr', 'base', 'allow-dirty'],
};

/**
 * An option the command does not know is refused before anything runs. Silently ignoring it
 * turned `apply --dry-run` (there is no such option) into a real apply.
 */
function unknownFlags(command: string, flags: ParsedArgs['flags']): string[] {
  const known = COMMAND_FLAGS[command];
  if (!known) return [];
  return Object.keys(flags).filter((key) => !known.includes(key));
}

export function run(argv: string[]): number {
  const { command, flags } = parseArgs(argv);
  if (flags.help || flags.h) {
    console.log(HELP);
    return 0;
  }
  const unknown = unknownFlags(command, flags);
  if (unknown.length > 0) {
    const list = unknown.map((key) => `--${key}`).join(', ');
    const hint = unknown.includes('dry-run')
      ? ' There is no --dry-run: use `check` to see what apply would do without changing anything.'
      : '';
    console.error(`Unknown option for ${command}: ${list}. Nothing was changed.${hint}\n`);
    console.log(HELP);
    return 1;
  }
  try {
    switch (command) {
      case 'init':
        return cmdInit(flags);
      case 'check':
        return cmdCheck(flags);
      case 'status':
        return cmdStatus(flags);
      case 'stack':
        return cmdStack(flags);
      case 'apply':
        return cmdApply(flags);
      case 'help':
      case '--help':
      case '-h':
        console.log(HELP);
        return 0;
      default:
        console.error(`Unknown command: ${command}\n`);
        console.log(HELP);
        return 1;
    }
  } catch (error) {
    console.error(`Error: ${(error as Error).message}`);
    return 1;
  }
}
