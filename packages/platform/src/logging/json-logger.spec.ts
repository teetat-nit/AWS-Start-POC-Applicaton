import { JsonLogger } from './json-logger';

describe('JsonLogger', () => {
  function capture(fn: (logger: JsonLogger) => void): Record<string, unknown> {
    const lines: string[] = [];
    const spy = jest.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      fn(new JsonLogger('sales'));
    } finally {
      spy.mockRestore();
    }
    expect(lines).toHaveLength(1);
    return JSON.parse(lines[0]) as Record<string, unknown>;
  }

  it('writes one JSON object per line with level, service and context', () => {
    const entry = capture((l) => l.log('started', 'Bootstrap'));
    expect(entry).toMatchObject({ level: 'info', service: 'sales', context: 'Bootstrap', message: 'started' });
    expect(typeof entry.timestamp).toBe('string');
  });

  it('spreads structured messages and keeps the stack for errors', () => {
    expect(capture((l) => l.log({ msg: 'request', status: 200 }, 'HTTP'))).toMatchObject({ msg: 'request', status: 200 });
    expect(capture((l) => l.error('boom', 'Error: boom\n    at x', 'OrdersService'))).toMatchObject({
      level: 'error',
      message: 'boom',
      stack: 'Error: boom\n    at x',
      context: 'OrdersService',
    });
  });
});
