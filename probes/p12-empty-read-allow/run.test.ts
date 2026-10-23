import { describe, expect, it } from 'vitest';

import {
  buildDockerRunArgs,
  evaluateP12Evidence,
  parseAllowPathProbe,
  parseDockerInspect,
  registeredGatewayTools,
  type P12Evidence,
} from './run.js';

function evidence(overrides: Partial<P12Evidence> = {}): P12Evidence {
  return {
    allowPathVisible: false,
    dockerAvailable: true,
    filesystemTools: [],
    hostBindMountCount: 0,
    networkModeNone: true,
    nonRootIdentity: true,
    readAllowEmpty: true,
    readOnlyRoot: true,
    ...overrides,
  };
}

describe('P12 empty read_allow probe', () => {
  it('builds a locked-down container with no host mount when read_allow is empty', () => {
    const args = buildDockerRunArgs({
      containerName: 'p12-synthetic',
      image: 'node:22-bookworm-slim',
      readAllow: [],
    });

    expect(args).toContain('--network');
    expect(args[args.indexOf('--network') + 1]).toBe('none');
    expect(args).toContain('--read-only');
    expect(args).toContain('--cap-drop');
    expect(args[args.indexOf('--cap-drop') + 1]).toBe('ALL');
    expect(args).toContain('--security-opt');
    expect(args[args.indexOf('--security-opt') + 1]).toBe(
      'no-new-privileges',
    );
    expect(args).toContain('--user');
    expect(args[args.indexOf('--user') + 1]).toBe('65534:65534');
    expect(args).not.toContain('--mount');
    expect(args.join('\n')).not.toContain('type=bind');
    expect(args.join('\n')).not.toContain('/allow/');
  });

  it('adds only explicit read_allow roots as read-only bind mounts', () => {
    const args = buildDockerRunArgs({
      containerName: 'p12-synthetic',
      image: 'node:22-bookworm-slim',
      readAllow: ['/synthetic/docs', '/synthetic/source'],
    });
    const mounts = args.filter((value) => value.startsWith('type=bind'));

    expect(mounts).toEqual([
      'type=bind,source=/synthetic/docs,target=/allow/0,readonly',
      'type=bind,source=/synthetic/source,target=/allow/1,readonly',
    ]);
  });

  it('does not register fs tools for an empty read_allow', () => {
    const emptyTools = registeredGatewayTools([]);

    expect(emptyTools).toEqual(['im.read_context', 'im.propose_reply']);
    expect(emptyTools.some((name) => name.startsWith('fs.'))).toBe(false);
    expect(registeredGatewayTools(['/synthetic/docs'])).toEqual([
      'im.read_context',
      'im.propose_reply',
      'fs.read',
      'fs.list',
      'fs.grep',
    ]);
  });

  it('parses only bounded Docker inspection evidence without host paths', () => {
    expect(
      parseDockerInspect(
        JSON.stringify([
          {
            Config: { User: '65534:65534' },
            HostConfig: {
              Binds: null,
              NetworkMode: 'none',
              ReadonlyRootfs: true,
            },
            Mounts: [],
          },
        ]),
      ),
    ).toEqual({
      hostBindMountCount: 0,
      networkModeNone: true,
      nonRootIdentity: true,
      readOnlyRoot: true,
    });
    expect(
      parseDockerInspect(
        JSON.stringify([
          {
            Config: { User: '65534:65534' },
            HostConfig: {
              Binds: ['/synthetic:/allow/0:ro'],
              NetworkMode: 'none',
              ReadonlyRootfs: true,
            },
            Mounts: [{ Type: 'bind' }],
          },
        ]),
      ),
    ).toMatchObject({ hostBindMountCount: 1 });
  });

  it('accepts only a missing /allow path from the in-container probe', () => {
    expect(
      parseAllowPathProbe(
        '{"allowPathVisible":false,"uid":65534}',
      ),
    ).toEqual({ allowPathVisible: false, uid: 65534 });
    expect(() =>
      parseAllowPathProbe(
        '{"allowPathVisible":false,"uid":65534,"data":"unexpected"}',
      ),
    ).toThrow(/invalid allow path probe/u);
  });

  it('requires every empty-allowlist invariant', () => {
    expect(evaluateP12Evidence(evidence())).toEqual({ passed: true });
    expect(
      evaluateP12Evidence(evidence({ hostBindMountCount: 1 })).passed,
    ).toBe(false);
    expect(
      evaluateP12Evidence(evidence({ allowPathVisible: true })).passed,
    ).toBe(false);
    expect(
      evaluateP12Evidence(evidence({ filesystemTools: ['fs.read'] })).passed,
    ).toBe(false);
    expect(
      evaluateP12Evidence(evidence({ readAllowEmpty: false })).passed,
    ).toBe(false);
  });
});
