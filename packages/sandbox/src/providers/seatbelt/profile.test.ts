import { describe, expect, it } from 'vitest';

import {
  buildSeatbeltProfile,
  validateSeatbeltProfileInput,
  type SeatbeltProfileInput,
} from './profile.js';

function profileInput(
  overrides: Partial<SeatbeltProfileInput> = {},
): SeatbeltProfileInput {
  return {
    runtimeRoot: '/synthetic/task/runtime',
    executablePaths: [
      '/synthetic/task/runtime/bin/node',
      '/synthetic/task/runtime/bin/codex',
    ],
    readOnlyFiles: ['/synthetic/task/workspace/login/auth.json'],
    taskWorkspace: '/synthetic/task/workspace',
    readAllow: ['/synthetic/shared/docs'],
    ownerHome: '/synthetic/owner',
    protectedPaths: [
      '/synthetic/owner/credentials',
      '/synthetic/run/docker.sock',
    ],
    gatewayPort: 43_123,
    ...overrides,
  };
}

describe('buildSeatbeltProfile', () => {
  it('snapshots a default-deny profile with only staged, task, allowlist and loopback grants', () => {
    const profile = buildSeatbeltProfile(profileInput());

    expect(profile.split('\n').slice(0, 2)).toEqual([
      '(version 1)',
      '(deny default)',
    ]);
    expect(
      profile
        .split('\n')
        .filter(
          (line) =>
            line.includes('/synthetic/') || line.includes('localhost:43123'),
        ),
    ).toMatchSnapshot();
    expect(profile).not.toContain('(allow default)');
    expect(profile).not.toContain('/synthetic/owner');
    expect(profile).not.toContain('/synthetic/run/docker.sock');
    expect(profile).not.toContain('(subpath "/Users")');
    expect(profile).not.toContain('(subpath "/private/var")');
  });

  it('escapes quotes and rejects rule injection, traversal and invalid ports', () => {
    expect(
      buildSeatbeltProfile(
        profileInput({ readAllow: ['/synthetic/shared/quoted"folder'] }),
      ),
    ).toContain('(subpath "/synthetic/shared/quoted\\"folder")');

    for (const readAllow of [
      ['/synthetic/shared/docs\n(allow default)'],
      ['/synthetic/shared/../owner'],
      ['/synthetic\\shared'],
    ]) {
      expect(() =>
        buildSeatbeltProfile(profileInput({ readAllow })),
      ).toThrow(/invalid Seatbelt path/u);
    }
    expect(() =>
      buildSeatbeltProfile(profileInput({ gatewayPort: 0 })),
    ).toThrow(/invalid Seatbelt port/u);
  });

  it('does not synthesize an allow mount when read_allow is empty', () => {
    const profile = buildSeatbeltProfile(profileInput({ readAllow: [] }));

    expect(profile).not.toContain('/allow');
    expect(profile).not.toContain('/synthetic/shared/docs');
  });

  it('allows a narrow home child without exposing its ancestors', () => {
    const profile = buildSeatbeltProfile(
      profileInput({ readAllow: ['/synthetic/owner/documents/project'] }),
    );

    expect(profile).toContain(
      '(literal "/synthetic/owner/documents/project")',
    );
    expect(profile).not.toContain(
      '(path-ancestors "/synthetic/owner/documents/project")',
    );
    expect(profile).not.toContain('(literal "/synthetic/owner")');
  });

  it('rejects owner-home roots, protected paths and executables outside the copied runtime', () => {
    expect(() =>
      buildSeatbeltProfile(
        profileInput({ readAllow: ['/synthetic/owner'] }),
      ),
    ).toThrow(/owner home/u);
    expect(() =>
      buildSeatbeltProfile(
        profileInput({ readAllow: ['/synthetic/owner/credentials'] }),
      ),
    ).toThrow(/protected path/u);
    expect(() =>
      buildSeatbeltProfile(
        profileInput({ executablePaths: ['/synthetic/bin/codex'] }),
      ),
    ).toThrow(/copied runtime/u);
  });
});

describe('validateSeatbeltProfileInput', () => {
  it('accepts canonical paths and rejects a read root whose realpath escapes through a symlink', async () => {
    await expect(
      validateSeatbeltProfileInput(profileInput(), async (path) => path),
    ).resolves.toEqual(profileInput());

    await expect(
      validateSeatbeltProfileInput(profileInput(), async (path) =>
        path === '/synthetic/shared/docs'
          ? '/synthetic/private/outside'
          : path,
      ),
    ).rejects.toThrow(/realpath escapes/u);
  });

  it('rejects missing paths and staged executable symlinks', async () => {
    await expect(
      validateSeatbeltProfileInput(profileInput(), async (path) =>
        path.endsWith('/auth.json') ? null : path,
      ),
    ).rejects.toThrow(/path does not exist/u);

    await expect(
      validateSeatbeltProfileInput(profileInput(), async (path) =>
        path.endsWith('/bin/codex') ? '/synthetic/outside/codex' : path,
      ),
    ).rejects.toThrow(/realpath escapes/u);
  });
});
