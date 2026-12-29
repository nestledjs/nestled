import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseManifest } from './manifest';
import { readUpgradeLog, StackException, writeUpgradeLog } from './baseline';
import {
  exceptionFor,
  findStackManifests,
  formatStackChanges,
  isAlignableSpecifier,
  planStackSync,
  compareVersions,
  specifierVersion,
  stackDrift,
  stackFileContents,
  stackTargetRelease,
} from './stack';
import { parse } from 'yaml';

let dir: string;

function writePkg(rel: string, pkg: Record<string, unknown>, indent: string | number = 2): void {
  const file = join(dir, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(pkg, null, indent)}\n`);
}

function readPkg(rel: string): Record<string, any> {
  return JSON.parse(readFileSync(join(dir, rel), 'utf8'));
}

/** Apply a plan's writes, as apply does. */
function writePlan(plan: ReturnType<typeof planStackSync>): void {
  for (const write of plan.writes) writeFileSync(write.path, write.contents);
}

const STACK = { react: '19.3.0', 'react-dom': '19.3.0', '@types/react': '19.3.1', mjml: '5.1.0' };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nestled-stack-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('manifest stack field', () => {
  const base = ['schemaVersion: 1', 'channels:', '  stable: "2026.02.0"', 'releases:', '  - id: "2026.02.0"'];

  it('parses a release stack as a map of exact versions', () => {
    const manifest = parseManifest([...base, '    stack:', '      react: 19.3.0', '      "@types/react": "19.3.1"'].join('\n'));
    expect(manifest.releases[0].stack).toEqual({ react: '19.3.0', '@types/react': '19.3.1' });
  });

  it('reads a manifest written before the stack existed, with no stack on its releases', () => {
    const manifest = parseManifest([...base, '    notes: []'].join('\n'));
    expect(manifest.releases[0]).not.toHaveProperty('stack');
  });

  it('refuses a range, a number, or a stack that is not a map', () => {
    expect(() => parseManifest([...base, '    stack:', '      react: ^19.3.0'].join('\n'))).toThrow(/not an exact version/);
    expect(() => parseManifest([...base, '    stack:', '      left-pad: 1.0'].join('\n'))).toThrow(/not an exact version/);
    expect(() => parseManifest([...base, '    stack: [react]'].join('\n'))).toThrow(/not a map/);
  });

  it('accepts prerelease versions', () => {
    const manifest = parseManifest([...base, '    stack:', '      nx: 24.2.0-beta.1'].join('\n'));
    expect(manifest.releases[0].stack).toEqual({ nx: '24.2.0-beta.1' });
  });
});

describe('isAlignableSpecifier', () => {
  it('leaves workspace, link, file and other non-registry specifiers alone', () => {
    for (const spec of ['workspace:*', 'workspace:^1.0.0', 'link:../lib', 'file:../lib', 'catalog:', 'npm:other@1.0.0', 'github:a/b', 'https://x/y.tgz', './local']) {
      expect(isAlignableSpecifier(spec)).toBe(false);
    }
    for (const spec of ['^19.0.0', '~19.0.0', '19.0.0', '>=18', 'latest', '*']) {
      expect(isAlignableSpecifier(spec)).toBe(true);
    }
  });
});

describe('planStackSync', () => {
  it('aligns a stack package where it is declared and never adds one where it is absent', () => {
    writePkg('package.json', { name: 'root', dependencies: { react: '^19.0.0', lodash: '^4.0.0' } });
    const plan = planStackSync(dir, STACK);
    writePlan(plan);
    const pkg = readPkg('package.json');
    expect(pkg.dependencies).toEqual({ react: '19.3.0', lodash: '^4.0.0' });
    expect(pkg.devDependencies).toBeUndefined();
    expect(pkg.dependencies['react-dom']).toBeUndefined();
    expect(pkg.dependencies.mjml).toBeUndefined();
  });

  it('writes the exact stack version, replacing a caret, a tilde or another exact version', () => {
    writePkg('package.json', {
      dependencies: { react: '^19.0.0', 'react-dom': '~19.2.0' },
      devDependencies: { '@types/react': '19.1.0' },
    });
    const plan = planStackSync(dir, STACK);
    expect(plan.changes.map((c) => [c.field, c.name, c.from, c.to])).toEqual([
      ['dependencies', 'react', '^19.0.0', '19.3.0'],
      ['dependencies', 'react-dom', '~19.2.0', '19.3.0'],
      ['devDependencies', '@types/react', '19.1.0', '19.3.1'],
    ]);
    writePlan(plan);
    expect(readPkg('package.json').dependencies).toEqual({ react: '19.3.0', 'react-dom': '19.3.0' });
    expect(readPkg('package.json').devDependencies).toEqual({ '@types/react': '19.3.1' });
  });

  it('leaves workspace:, link: and file: specifiers alone', () => {
    writePkg('package.json', {
      dependencies: { react: 'workspace:*', 'react-dom': 'link:../react-dom', mjml: 'file:../mjml' },
    });
    const plan = planStackSync(dir, STACK);
    expect(plan.writes).toEqual([]);
    expect(plan.changes).toEqual([]);
  });

  it('aligns bare-name overrides holding an exact version, in pnpm.overrides, overrides and resolutions', () => {
    writePkg('package.json', {
      dependencies: { react: '^19.0.0' },
      pnpm: { overrides: { react: '18.2.0', lodash: '4.17.21' } },
      resolutions: { 'react-dom': '18.2.0' },
      overrides: { '@types/react': '19.0.0' },
    });
    const plan = planStackSync(dir, STACK);
    writePlan(plan);
    const after = readPkg('package.json');
    expect(after.dependencies.react).toBe('19.3.0');
    expect(after.pnpm).toEqual({ overrides: { react: '19.3.0', lodash: '4.17.21' } });
    expect(after.resolutions).toEqual({ 'react-dom': '19.3.0' });
    expect(after.overrides).toEqual({ '@types/react': '19.3.1' });
    expect(plan.changes.filter((c) => c.field !== 'dependencies').map((c) => `${c.field} ${c.name}`)).toEqual([
      'pnpm.overrides react',
      'overrides @types/react',
      'resolutions react-dom',
    ]);
    expect(plan.overridesSkipped).toEqual([]);
  });

  it('never adds an override, and leaves selectors, ranges, aliases, references and nested objects alone', () => {
    const overrides = {
      'foo>react': '18.2.0',
      'react@<19': '19.0.0',
      'react-dom': '^19.0.0',
      mjml: 'npm:mjml-fork@5.0.0',
      '@types/react': '$@types/react',
      'lodash@<4.17.21': '4.17.21',
    };
    writePkg('package.json', { dependencies: { react: '^19.0.0' }, pnpm: { overrides }, overrides: { react: { '.': '18.2.0' } } });
    const plan = planStackSync(dir, STACK);
    writePlan(plan);
    const after = readPkg('package.json');
    expect(after.pnpm.overrides).toEqual(overrides);
    expect(after.overrides).toEqual({ react: { '.': '18.2.0' } });
    expect(plan.overridesSkipped.map((skip) => `${skip.name}: ${skip.reason}`)).toEqual([
      'foo>react: the key has a selector; left alone',
      'react@<19: the key has a selector; left alone',
      'react-dom: the value is not an exact version; left alone',
      'mjml: the value is not an exact version; left alone',
      '@types/react: the value is not an exact version; left alone',
      'react: the value is not an exact version; left alone',
    ]);
  });

  it('reads overrides from the root package.json only', () => {
    writePkg('package.json', { dependencies: {} });
    writePkg('apps/web/package.json', { dependencies: { react: '19.3.0' }, pnpm: { overrides: { react: '18.2.0' } } });
    expect(planStackSync(dir, STACK).writes).toEqual([]);
  });

  it('leaves an override alone under any exception for its package, path-scoped ones included', () => {
    writePkg('package.json', { dependencies: {}, pnpm: { overrides: { react: '18.2.0', 'react-dom': '18.2.0', mjml: '4.0.0' } } });
    const exceptions: Record<string, StackException> = {
      react: { reason: 'Held everywhere.' },
      'react-dom': { paths: ['.'], reason: 'Held at the root.' },
      mjml: { paths: ['apps/mail'], reason: 'The mail app pins it.' },
    };
    const plan = planStackSync(dir, STACK, exceptions);
    expect(plan.writes).toEqual([]);
    expect(plan.excepted.map((e) => `${e.manifest} ${e.name}`)).toEqual([
      'package.json pnpm.overrides react',
      'package.json pnpm.overrides react-dom',
    ]);
    expect(plan.overridesSkipped.map((skip) => skip.reason)).toEqual([
      'a stackExceptions entry covers apps/mail, and an override applies to the whole install',
    ]);
  });

  it('aligns overrides in pnpm-workspace.yaml, keeping its comments', () => {
    writePkg('package.json', { dependencies: {} });
    const yaml = ['packages:', '  - apps/*', '# security floors and pins', 'overrides:', '  react: 18.2.0 # pinned', "  'foo>react': 18.2.0", ''].join('\n');
    writeFileSync(join(dir, 'pnpm-workspace.yaml'), yaml);
    const plan = planStackSync(dir, STACK);
    writePlan(plan);
    expect(readFileSync(join(dir, 'pnpm-workspace.yaml'), 'utf8')).toBe(yaml.replace('react: 18.2.0 # pinned', 'react: 19.3.0 # pinned'));
    expect(plan.changes).toEqual([{ manifest: 'pnpm-workspace.yaml', field: 'overrides', name: 'react', from: '18.2.0', to: '19.3.0' }]);
    expect(plan.overridesSkipped.map((skip) => skip.name)).toEqual(['foo>react']);
  });

  it('aligns peerDependencies too', () => {
    writePkg('libs/ui/package.json', { name: 'ui', peerDependencies: { react: '>=18' } });
    writePlan(planStackSync(dir, STACK));
    expect(readPkg('libs/ui/package.json').peerDependencies).toEqual({ react: '19.3.0' });
  });

  it('covers the root and every package.json under apps, libs, packages and tools, at any depth, as check-stack does', () => {
    writePkg('package.json', { dependencies: { react: '^19.0.0' } });
    writePkg('apps/web/package.json', { dependencies: { react: '^19.0.0' } });
    writePkg('libs/ui/package.json', { devDependencies: { react: '^19.0.0' } });
    writePkg('libs/shared/apollo/package.json', { dependencies: { react: '^19.0.0' } });
    writePkg('packages/kit/package.json', { dependencies: { mjml: '^4.0.0' } });
    writePkg('tools/scripts/package.json', { dependencies: { react: '^19.0.0' } });
    // never package sources: installs, build output, caches, hidden directories
    writePkg('apps/web/node_modules/react/package.json', { name: 'react', dependencies: { react: '1.0.0' } });
    writePkg('node_modules/react/package.json', { name: 'react', dependencies: { react: '1.0.0' } });
    writePkg('apps/web/build/client/package.json', { dependencies: { react: '1.0.0' } });
    writePkg('libs/ui/dist/package.json', { dependencies: { react: '1.0.0' } });
    writePkg('libs/ui/.cache/package.json', { dependencies: { react: '1.0.0' } });
    writePkg('other/package.json', { dependencies: { react: '1.0.0' } });

    expect(findStackManifests(dir)).toEqual([
      'package.json',
      'apps/web/package.json',
      'libs/shared/apollo/package.json',
      'libs/ui/package.json',
      'packages/kit/package.json',
      'tools/scripts/package.json',
    ]);
    writePlan(planStackSync(dir, STACK));
    expect(readPkg('apps/web/package.json').dependencies.react).toBe('19.3.0');
    expect(readPkg('libs/ui/package.json').devDependencies.react).toBe('19.3.0');
    expect(readPkg('libs/shared/apollo/package.json').dependencies.react).toBe('19.3.0');
    expect(readPkg('packages/kit/package.json').dependencies.mjml).toBe('5.1.0');
    expect(readPkg('tools/scripts/package.json').dependencies.react).toBe('19.3.0');
    // outside the covered set: untouched
    expect(readPkg('apps/web/build/client/package.json').dependencies.react).toBe('1.0.0');
    expect(readPkg('libs/ui/dist/package.json').dependencies.react).toBe('1.0.0');
    expect(readPkg('other/package.json').dependencies.react).toBe('1.0.0');
    expect(readPkg('apps/web/node_modules/react/package.json').dependencies.react).toBe('1.0.0');
  });

  it("aligns only a published library's devDependencies, leaving the ranges it supports", () => {
    writePkg('libs/kit/package.json', {
      name: '@example/kit',
      version: '1.0.0',
      publishConfig: { access: 'public' },
      dependencies: { mjml: '^4.0.0' },
      peerDependencies: { react: '>=18' },
      devDependencies: { react: '^19.0.0' },
    });
    writePkg('libs/private/package.json', { private: true, publishConfig: {}, peerDependencies: { react: '>=18' } });
    writePlan(planStackSync(dir, STACK));
    const kit = readPkg('libs/kit/package.json');
    expect(kit.dependencies.mjml).toBe('^4.0.0');
    expect(kit.peerDependencies.react).toBe('>=18');
    expect(kit.devDependencies.react).toBe('19.3.0');
    expect(readPkg('libs/private/package.json').peerDependencies.react).toBe('19.3.0');
  });

  it('never aligns an Expo-managed package', () => {
    writePkg('apps/mobile/package.json', { dependencies: { expo: '~54.0.0', 'react-native': '0.81.0' } });
    const plan = planStackSync(dir, { ...STACK, expo: '54.0.1', 'react-native': '0.81.4' });
    expect(plan.changes).toEqual([]);
  });

  it('skips a symlinked package.json, which would change a file outside the project', () => {
    const outside = mkdtempSync(join(tmpdir(), 'nestled-outside-'));
    try {
      writeFileSync(join(outside, 'package.json'), JSON.stringify({ dependencies: { react: '^19.0.0' } }));
      mkdirSync(join(dir, 'apps'), { recursive: true });
      symlinkSync(outside, join(dir, 'apps', 'linked'));
      expect(findStackManifests(dir)).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('is a no-op when the project is already aligned', () => {
    writePkg('package.json', { dependencies: { react: '19.3.0', 'react-dom': '19.3.0' } });
    const plan = planStackSync(dir, STACK);
    expect(plan.writes).toEqual([]);
    expect(plan.changes).toEqual([]);
  });

  it('keeps the file indentation and trailing newline', () => {
    writePkg('package.json', { dependencies: { react: '^19.0.0' } }, '\t');
    writePlan(planStackSync(dir, STACK));
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe('{\n\t"dependencies": {\n\t\t"react": "19.3.0"\n\t}\n}\n');
  });

  it('skips a package covered by a whole-project exception everywhere', () => {
    writePkg('package.json', { dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' } });
    writePkg('apps/mobile/package.json', { dependencies: { react: '19.1.0' } });
    const exceptions: Record<string, StackException> = { react: { version: '19.1.0', reason: 'Held for a reason.' } };
    const plan = planStackSync(dir, STACK, exceptions);
    writePlan(plan);
    expect(readPkg('package.json').dependencies).toEqual({ react: '^19.0.0', 'react-dom': '19.3.0' });
    expect(readPkg('apps/mobile/package.json').dependencies.react).toBe('19.1.0');
    expect(plan.excepted.map((e) => e.manifest)).toEqual(['package.json', 'apps/mobile/package.json']);
  });

  it('applies a path-scoped exception only to package.json files under those paths', () => {
    writePkg('package.json', { dependencies: { react: '^19.0.0' } });
    writePkg('apps/mobile/package.json', { dependencies: { react: '19.1.0' } });
    writePkg('apps/mobile-admin/package.json', { dependencies: { react: '19.1.0' } });
    writePkg('apps/web/package.json', { dependencies: { react: '^19.0.0' } });
    const exceptions = { react: { version: '19.1.0', paths: ['apps/mobile/'], reason: 'Expo pins React.' } };
    writePlan(planStackSync(dir, STACK, exceptions));
    expect(readPkg('apps/mobile/package.json').dependencies.react).toBe('19.1.0');
    // a sibling whose name merely starts with the path is not under it
    expect(readPkg('apps/mobile-admin/package.json').dependencies.react).toBe('19.3.0');
    expect(readPkg('apps/web/package.json').dependencies.react).toBe('19.3.0');
    expect(readPkg('package.json').dependencies.react).toBe('19.3.0');
  });

  it('matches exception paths with or without ./ and trailing slashes', () => {
    const exceptions = { react: { paths: ['./apps/mobile'] } };
    expect(exceptionFor(exceptions, 'react', 'apps/mobile/package.json')).toBeDefined();
    expect(exceptionFor(exceptions, 'react', 'apps/web/package.json')).toBeUndefined();
    expect(exceptionFor(exceptions, 'react', 'package.json')).toBeUndefined();
    expect(exceptionFor(exceptions, 'react-dom', 'apps/mobile/package.json')).toBeUndefined();
    expect(exceptionFor({ react: { paths: [] } }, 'react', 'package.json')).toBeDefined();
  });

  it('reads an exception path ending in /** or / as the folder, and a null paths: as everywhere', () => {
    for (const path of ['apps/mobile/**', 'apps/mobile/', 'apps/mobile']) {
      const exceptions = { react: { paths: [path] } };
      expect(exceptionFor(exceptions, 'react', 'apps/mobile/package.json')).toBeDefined();
      expect(exceptionFor(exceptions, 'react', 'apps/mobile/screens/package.json')).toBeDefined();
      expect(exceptionFor(exceptions, 'react', 'apps/mobile-admin/package.json')).toBeUndefined();
      expect(exceptionFor(exceptions, 'react', 'package.json')).toBeUndefined();
    }
    const everywhere = { react: { paths: null } } as unknown as Record<string, StackException>;
    expect(exceptionFor(everywhere, 'react', 'libs/ui/package.json')).toBeDefined();
    expect(exceptionFor({ react: { paths: [''] } }, 'react', 'libs/ui/package.json')).toBeDefined();
  });

  it('honours a path-scoped exception in a nested manifest', () => {
    writePkg('libs/shared/apollo/package.json', { dependencies: { react: '19.1.0' } });
    writePkg('libs/ui/package.json', { dependencies: { react: '19.1.0' } });
    const exceptions = { react: { paths: ['libs/shared/**'], reason: 'Held.' } };
    writePlan(planStackSync(dir, STACK, exceptions));
    expect(readPkg('libs/shared/apollo/package.json').dependencies.react).toBe('19.1.0');
    expect(readPkg('libs/ui/package.json').dependencies.react).toBe('19.3.0');
  });
});

describe('planStackSync: a later release in the window', () => {
  const RELEASE = { stripe: '22.0.2', react: '19.3.0' };
  const ahead = { release: '2026.03.0', stack: { stripe: '22.6.2', react: '19.3.0' } };

  it('never moves a package down that the later release raises: holds it at the project version', () => {
    writePkg('package.json', { dependencies: { stripe: '22.1.1', react: '^19.0.0' } });
    writePkg('apps/api/package.json', { dependencies: { stripe: '^22.0.0' } });
    const plan = planStackSync(dir, RELEASE, undefined, { ahead });
    writePlan(plan);
    expect(readPkg('package.json').dependencies).toEqual({ stripe: '22.1.1', react: '19.3.0' });
    // a lower declaration is brought to the held version, not to the release's
    expect(readPkg('apps/api/package.json').dependencies.stripe).toBe('22.1.1');
    expect(plan.stack).toEqual({ stripe: '22.1.1', react: '19.3.0' });
    expect(plan.held).toEqual([
      { name: 'stripe', version: '22.1.1', stackVersion: '22.0.2', raisedBy: { release: '2026.03.0', version: '22.6.2' } },
    ]);
  });

  it('caps a hold at the later release version', () => {
    writePkg('package.json', { dependencies: { stripe: '23.0.0' } });
    const plan = planStackSync(dir, RELEASE, undefined, { ahead });
    expect(plan.stack.stripe).toBe('22.6.2');
  });

  it('moves a package down when the later release does not raise it, or with no later release', () => {
    writePkg('package.json', { dependencies: { stripe: '22.1.1' } });
    const notRaised = { release: '2026.03.0', stack: { stripe: '22.0.2' } };
    expect(planStackSync(dir, RELEASE, undefined, { ahead: notRaised }).changes.map((c) => c.to)).toEqual(['22.0.2']);
    expect(planStackSync(dir, RELEASE).changes.map((c) => c.to)).toEqual(['22.0.2']);
    expect(planStackSync(dir, RELEASE).held).toEqual([]);
  });

  it('raises a package that is behind the release as usual', () => {
    writePkg('package.json', { dependencies: { stripe: '21.0.0' } });
    const plan = planStackSync(dir, RELEASE, undefined, { ahead });
    expect(plan.changes.map((c) => c.to)).toEqual(['22.0.2']);
    expect(plan.held).toEqual([]);
  });

  it('notes a held package in the stack file', () => {
    const text = stackFileContents('2026.02.0', { stripe: '22.1.1' }, [
      { name: 'stripe', version: '22.1.1', stackVersion: '22.0.2', raisedBy: { release: '2026.03.0', version: '22.6.2' } },
    ]);
    expect(text).toContain('# stripe kept at 22.1.1, not moved down to 22.0.2 (release 2026.02.0): release 2026.03.0 raises it to 22.6.2.');
    expect(parse(text)).toEqual({ schemaVersion: 1, packages: { stripe: '22.1.1' } });
  });
});

describe('compareVersions and specifierVersion', () => {
  it('orders by semver precedence', () => {
    expect(compareVersions('22.1.1', '22.0.2')).toBe(1);
    expect(compareVersions('22.0.10', '22.0.9')).toBe(1);
    expect(compareVersions('1.0.0-rc.1', '1.0.0')).toBe(-1);
    expect(compareVersions('1.0.0-rc.2', '1.0.0-rc.10')).toBe(-1);
    expect(compareVersions('1.0.0+build', '1.0.0')).toBe(0);
  });

  it('reads the version of an exact, caret or tilde specifier only', () => {
    expect(specifierVersion('22.1.1')).toBe('22.1.1');
    expect(specifierVersion('^22.1.1')).toBe('22.1.1');
    expect(specifierVersion('~1.2.3-beta.1')).toBe('1.2.3-beta.1');
    expect(specifierVersion('>=18')).toBeUndefined();
    expect(specifierVersion('1.x')).toBeUndefined();
  });
});

describe('formatStackChanges', () => {
  it('lists each distinct change once as name@old→new', () => {
    const changes = [
      { manifest: 'package.json', field: 'dependencies' as const, name: 'react', from: '^19.0.0', to: '19.3.0' },
      { manifest: 'apps/web/package.json', field: 'dependencies' as const, name: 'react', from: '^19.0.0', to: '19.3.0' },
      { manifest: 'libs/ui/package.json', field: 'peerDependencies' as const, name: 'react', from: '>=18', to: '19.3.0' },
    ];
    expect(formatStackChanges(changes)).toEqual(['react@^19.0.0→19.3.0', 'react@>=18→19.3.0']);
  });
});

describe('stackDrift', () => {
  it('reports an entry whose declared specifier differs', () => {
    writePkg('package.json', { dependencies: { react: '^19.0.0', 'react-dom': '19.3.0' } });
    const report = stackDrift(dir, STACK);
    expect(report.lockfile).toBeUndefined();
    expect(report.entries.filter((e) => e.drift).map((e) => e.name)).toEqual(['react']);
  });

  it('reports a lockfile-resolved version that differs even when the specifier matches (pnpm v9)', () => {
    writePkg('package.json', { dependencies: { react: '19.3.0' } });
    writePkg('apps/web/package.json', { dependencies: { 'react-dom': '19.3.0' } });
    writeFileSync(
      join(dir, 'pnpm-lock.yaml'),
      [
        "lockfileVersion: '9.0'",
        'importers:',
        '  .:',
        '    dependencies:',
        '      react:',
        '        specifier: 19.3.0',
        '        version: 19.2.0',
        '  apps/web:',
        '    dependencies:',
        '      react-dom:',
        '        specifier: 19.3.0',
        '        version: 19.3.0(react@19.3.0)',
      ].join('\n'),
    );
    const report = stackDrift(dir, STACK);
    expect(report.lockfile).toBe('pnpm-lock.yaml');
    const react = report.entries.find((e) => e.name === 'react');
    expect(react).toMatchObject({ declared: '19.3.0', resolved: '19.2.0', drift: true });
    const reactDom = report.entries.find((e) => e.name === 'react-dom');
    expect(reactDom).toMatchObject({ manifest: 'apps/web/package.json', resolved: '19.3.0', drift: false });
  });

  it('reads a pnpm v5 lockfile and an npm lockfile', () => {
    writePkg('package.json', { dependencies: { react: '19.3.0' } });
    writeFileSync(join(dir, 'pnpm-lock.yaml'), ['lockfileVersion: 5.4', 'dependencies:', '  react: 19.0.0_abc'].join('\n'));
    expect(stackDrift(dir, STACK).entries[0]).toMatchObject({ resolved: '19.0.0', drift: true });
    rmSync(join(dir, 'pnpm-lock.yaml'));
    writeFileSync(
      join(dir, 'package-lock.json'),
      JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/react': { version: '19.3.0' } } }),
    );
    expect(stackDrift(dir, STACK).entries[0]).toMatchObject({ resolved: '19.3.0', drift: false });
  });

  it('compares an excepted entry with the exception version, and leaves non-registry specifiers out', () => {
    writePkg('package.json', { dependencies: { react: '19.3.0', mjml: 'workspace:*' } });
    writePkg('apps/mobile/package.json', { dependencies: { react: '19.1.0' } });
    writePkg('apps/legacy/package.json', { dependencies: { react: '18.3.0' } });
    const exceptions = {
      react: { version: '19.1.0', paths: ['apps/mobile', 'apps/legacy'], reason: 'Expo pins React.' },
    };
    const report = stackDrift(dir, STACK, exceptions);
    expect(report.entries.map((e) => [e.manifest, e.expected, e.drift, Boolean(e.exception)])).toEqual([
      ['package.json', '19.3.0', false, false],
      ['apps/legacy/package.json', '19.1.0', true, true],
      ['apps/mobile/package.json', '19.1.0', false, true],
    ]);
  });

  it('never counts an exception without a version as drift', () => {
    writePkg('package.json', { dependencies: { react: '18.0.0' } });
    expect(stackDrift(dir, STACK, { react: { reason: 'Kept.' } }).entries[0].drift).toBe(false);
  });
  it('compares exact-version root overrides the way sync aligns them', () => {
    writePkg('package.json', {
      dependencies: { react: '19.3.0' },
      pnpm: { overrides: { react: '19.0.0', 'react-dom': '^19.0.0', 'foo>react': '18.0.0' } },
      overrides: { mjml: '5.1.0' },
      resolutions: { '@types/react': '19.0.0' },
    });
    writeFileSync(join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\noverrides:\n  react-dom: 19.0.0 # pinned\n');
    const drifted = stackDrift(dir, STACK)
      .entries.filter((e) => e.drift)
      .map((e) => [e.manifest, e.name, e.declared, e.expected]);
    expect(drifted).toEqual([
      ['package.json pnpm.overrides', 'react', '19.0.0', '19.3.0'],
      ['package.json resolutions', '@types/react', '19.0.0', '19.3.1'],
      ['pnpm-workspace.yaml overrides', 'react-dom', '19.0.0', '19.3.0'],
    ]);
    // an aligned override is listed, not drift; a range or selector key, as sync leaves it, is not listed
    const entries = stackDrift(dir, STACK).entries;
    expect(entries.find((e) => e.manifest === 'package.json overrides')).toMatchObject({ name: 'mjml', drift: false });
    expect(entries.some((e) => e.name === 'foo>react' || e.declared === '^19.0.0')).toBe(false);
  });

  it('leaves out an override of a package with an exception', () => {
    writePkg('package.json', { pnpm: { overrides: { react: '19.0.0' } } });
    expect(stackDrift(dir, STACK, { react: { paths: ['apps/mobile'], reason: 'Expo.' } }).entries).toEqual([]);
  });
});

describe('stackTargetRelease', () => {
  it('is the newest release on the channel, or the baseline when that is further on', () => {
    const manifest = parseManifest(
      [
        'schemaVersion: 1',
        'channels:',
        '  stable: "2026.02.0"',
        'releases:',
        '  - id: "2026.01.0"',
        '  - id: "2026.02.0"',
        '  - id: "2026.03.0"',
      ].join('\n'),
    );
    const log = (baselineRelease: string) => ({ template: { channel: 'stable', baselineRelease }, upgrades: {} });
    expect(stackTargetRelease(manifest, log('2026.01.0'))?.id).toBe('2026.02.0');
    expect(stackTargetRelease(manifest, log('2026.03.0'))?.id).toBe('2026.03.0');
  });
});

describe('upgrade log stack fields', () => {
  const LEDGER = `template:
  channel: stable
  baselineRelease: 2026.02.0
upgrades:
  note-1: applied
# Kept by hand.
stackExceptions:
  react:
    version: 19.1.0 # what we keep
    paths: [apps/mobile]
    reason: "Expo pins React until the next SDK."
`;

  it('reads stackExceptions and writes the stack record without touching them', () => {
    mkdirSync(join(dir, '.nestled'));
    writeFileSync(join(dir, '.nestled', 'upgrade-log.yaml'), LEDGER);
    const log = readUpgradeLog(dir);
    expect(log.stackExceptions).toEqual({
      react: { version: '19.1.0', paths: ['apps/mobile'], reason: 'Expo pins React until the next SDK.' },
    });
    log.stack = { release: '2026.02.0', syncedAt: '2026-12-27T00:00:00.000Z', changed: ['react-dom@^19.0.0→19.3.0'] };
    writeUpgradeLog(dir, log);
    const text = readFileSync(join(dir, '.nestled', 'upgrade-log.yaml'), 'utf8');
    expect(text).toContain('# Kept by hand.');
    expect(text).toContain('version: 19.1.0 # what we keep');
    expect(readUpgradeLog(dir).stack).toEqual(log.stack);
  });

  it('omits both fields from a ledger that has neither', () => {
    writeUpgradeLog(dir, { template: { baselineRelease: '2026.01.0' }, upgrades: {} });
    const text = readFileSync(join(dir, '.nestled', 'upgrade-log.yaml'), 'utf8');
    expect(text).not.toContain('stack');
    expect(readUpgradeLog(dir)).not.toHaveProperty('stack');
  });
});

describe('stackFileContents', () => {
  it('writes the template stack file format: schemaVersion 1 and a packages map, names quoted where YAML needs it', () => {
    const text = stackFileContents('2026.02.0', { '@types/react': '19.3.1', react: '19.3.0' });
    expect(text).toContain('# The Nestled stack this project is aligned with: release 2026.02.0');
    expect(text).toContain('schemaVersion: 1\npackages:\n  "@types/react": 19.3.1\n  react: 19.3.0\n');
    expect(parse(text)).toEqual({ schemaVersion: 1, packages: { '@types/react': '19.3.1', react: '19.3.0' } });
  });
});
