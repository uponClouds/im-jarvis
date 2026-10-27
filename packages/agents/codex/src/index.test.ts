import { describe, expect, it } from 'vitest';

import * as codex from './index.js';

describe('Codex agent package exports', () => {
  it('exposes the adapter, login, process and configuration boundaries', () => {
    expect(codex).toMatchObject({
      AppServerProtocolClient: expect.any(Function),
      CodexAppServerAdapter: expect.any(Function),
      CodexLoginManager: expect.any(Function),
      buildCodexAppServerArgs: expect.any(Function),
      buildCodexEnvironment: expect.any(Function),
      buildSeatbeltAppServerLaunch: expect.any(Function),
      createNodeAppServerConnection: expect.any(Function),
      runCodexWithSeatbeltGate: expect.any(Function),
    });
  });
});
