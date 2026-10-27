import { describe, expect, it, vi } from 'vitest';

import { main } from './main.js';

describe('production main entrypoint', () => {
  it('constructs the real worker but rejects invalid CLI input without side effects', async () => {
    const output: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((value) => {
      output.push(String(value));
      return true;
    });
    try {
      await expect(main(['invalid-command'])).resolves.toBe(2);
    } finally {
      write.mockRestore();
    }
    expect(output).toEqual(['{"ok":false,"error":"usage"}\n']);
  });
});
