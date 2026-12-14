jest.mock('node:dns', () => ({
  promises: {
    lookup: jest.fn(async (hostname) => {
      if (hostname === 'rebind.example.com') return [{ address: '127.0.0.1', family: 4 }];
      if (hostname === 'mixed.example.com') {
        return [
          { address: '93.184.216.34', family: 4 },
          { address: '10.0.0.5', family: 4 },
        ];
      }
      return [{ address: '93.184.216.34', family: 4 }];
    }),
  },
}));

const {
  AUDIO_ALLOW_SUFFIXES,
  assertPublicUrl,
  fetchGuarded,
  hostMatchesSuffixes,
  isBlockedIp,
} = require('../api/_ssrf-guard');

describe('isBlockedIp', () => {
  test.each([
    '127.0.0.1', '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1',
    '169.254.169.254', '100.64.0.1', '100.127.255.255', '0.0.0.0', '0.1.2.3',
    '192.0.0.1', '192.0.2.1', '198.18.0.1', '198.51.100.1', '203.0.113.1',
    '224.0.0.1', '240.0.0.1', '255.255.255.255',
    '::', '::1', 'fc00::1', 'fd12::1', 'fe80::1', 'fe80::1%eth0', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '64:ff9b::a9fe:a9fe',
    '100::1', '2001:db8::1', '2001::1', '2002:7f00:1::1',
  ])('blocks %s', (ip) => {
    expect(isBlockedIp(ip)).toBe(true);
  });

  test.each(['8.8.8.8', '93.184.216.34', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8'])(
    'allows public %s',
    (ip) => {
      expect(isBlockedIp(ip)).toBe(false);
    },
  );
});

describe('hostMatchesSuffixes (dot boundary)', () => {
  test('matches exact and subdomain, not lookalikes', () => {
    expect(hostMatchesSuffixes('suno.ai', AUDIO_ALLOW_SUFFIXES)).toBe(true);
    expect(hostMatchesSuffixes('cdn1.suno.ai', AUDIO_ALLOW_SUFFIXES)).toBe(true);
    expect(hostMatchesSuffixes('evilsuno.ai', AUDIO_ALLOW_SUFFIXES)).toBe(false);
    expect(hostMatchesSuffixes('suno.ai.evil.com', AUDIO_ALLOW_SUFFIXES)).toBe(false);
    expect(hostMatchesSuffixes('evilgithubusercontent.com', AUDIO_ALLOW_SUFFIXES)).toBe(false);
  });
});

describe('assertPublicUrl', () => {
  test('rejects private IP literals, localhost, bad protocol', async () => {
    await expect(assertPublicUrl(new URL('http://127.0.0.1/x'))).rejects.toThrow('Blocked host');
    await expect(assertPublicUrl(new URL('http://[::ffff:7f00:1]/x'))).rejects.toThrow('Blocked host');
    await expect(assertPublicUrl(new URL('http://localhost/x'))).rejects.toThrow('Blocked host');
    await expect(assertPublicUrl(new URL('file:///etc/passwd'))).rejects.toThrow('Invalid protocol');
  });

  test('rejects names resolving to private/mixed addresses', async () => {
    await expect(assertPublicUrl(new URL('https://rebind.example.com/x'))).rejects.toThrow('Blocked host');
    await expect(assertPublicUrl(new URL('https://mixed.example.com/x'))).rejects.toThrow('Blocked host');
  });

  test('allowlist mode rejects off-list public hosts', async () => {
    await expect(
      assertPublicUrl(new URL('https://example.com/x'), { allowSuffixes: AUDIO_ALLOW_SUFFIXES }),
    ).rejects.toThrow('Host not allowed');
    await expect(
      assertPublicUrl(new URL('https://cdn1.suno.ai/x'), { allowSuffixes: AUDIO_ALLOW_SUFFIXES }),
    ).resolves.toBeUndefined();
  });
});

describe('fetchGuarded redirects', () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  function redirectTo(location) {
    return {
      status: 302,
      headers: { get: (k) => (k === 'location' ? location : null) },
      body: { cancel: () => Promise.resolve() },
    };
  }

  test('blocks redirect to metadata IP', async () => {
    global.fetch = jest.fn().mockResolvedValueOnce(redirectTo('http://169.254.169.254/latest/meta-data/'));
    await expect(fetchGuarded(new URL('https://stream.example.com/x'))).rejects.toThrow('Blocked host');
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('blocks redirect off the allowlist', async () => {
    global.fetch = jest.fn().mockResolvedValueOnce(redirectTo('https://evil.example.com/x'));
    await expect(
      fetchGuarded(new URL('https://cdn1.suno.ai/x'), { allowSuffixes: AUDIO_ALLOW_SUFFIXES }),
    ).rejects.toThrow('Host not allowed');
  });

  test('follows redirect to another public host', async () => {
    const ok = { status: 200, ok: true, headers: { get: () => null }, body: null };
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(redirectTo('https://other.example.com/stream'))
      .mockResolvedValueOnce(ok);
    await expect(fetchGuarded(new URL('https://stream.example.com/x'))).resolves.toBe(ok);
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(global.fetch.mock.calls[0][1].redirect).toBe('manual');
  });
});
