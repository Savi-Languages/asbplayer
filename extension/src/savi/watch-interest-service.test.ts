jest.mock('./account', () => ({ storedAccount: jest.fn() }));
jest.mock('./cloud-client', () => ({ resolveCloudBase: (url: string) => url }));
jest.mock('./target-service', () => ({ targetCloud: jest.fn() }));
import { storedAccount } from './account';
import { targetCloud } from './target-service';
import { queueWatchInterest, drainWatchInterest, watchInterestConfig } from './watch-interest-service';
const pending: Record<string, any> = {};
const request = jest.fn();
beforeEach(() => {
    Object.keys(pending).forEach((k) => delete pending[k]);
    jest.clearAllMocks();
    (globalThis as any).browser = {
        storage: {
            local: {
                get: jest.fn(async (key: string | null) => (key ? { [key]: pending[key] } : { ...pending })),
                set: jest.fn(async (values: any) => Object.assign(pending, values)),
                remove: jest.fn(async (key: string) => {
                    delete pending[key];
                }),
            },
        },
    };
    (storedAccount as jest.Mock).mockResolvedValue({ userId: 'a' });
    (targetCloud as jest.Mock).mockResolvedValue({ user: 'a', check: async () => {}, request });
    request.mockImplementation(async (path: string) => {
        if (path === '/v2/settings')
            return { settings: { saviSavePausedHovers: { value: true }, saviImmersionMode: { value: 'explore' } } };
        throw new Error('offline');
    });
});
test('queue survives offline and drains only to its account and backend', async () => {
    const item = {
        lang: 'ja',
        episodeId: 'netflix:1',
        kind: 'hover',
        dwellMs: 1500,
        lineText: '準備に手間取った',
        lineStartMs: 1000,
        lineEndMs: 2000,
    };
    expect(await queueWatchInterest('local', 'b', item)).toEqual({ ok: false });
    expect(await queueWatchInterest('local', 'a', item)).toEqual({ ok: true });
    await drainWatchInterest('local').catch(() => {});
    const keys = () => Object.keys(pending).filter((k) => k.startsWith('saviWatchInterest:'));
    expect(keys()).toHaveLength(1);
    await drainWatchInterest('production');
    expect(keys()).toHaveLength(1);
    request.mockImplementation(async (path: string) =>
        path === '/v2/settings'
            ? { settings: { saviSavePausedHovers: { value: true }, saviImmersionMode: { value: 'explore' } } }
            : {}
    );
    expect(pending[keys()[0]].retryAt).toBeGreaterThan(Date.now());
    pending[keys()[0]].retryAt = Date.now() - 1;
    await drainWatchInterest('local');
    expect(keys()).toHaveLength(0);
});

test("never caches a switched account's consent under the previous account", async () => {
    (storedAccount as jest.Mock).mockResolvedValueOnce({ userId: 'a' }).mockResolvedValueOnce({ userId: 'b' });
    (targetCloud as jest.Mock).mockResolvedValue({
        user: 'b',
        check: async () => {},
        request: async () => ({
            settings: { saviSavePausedHovers: { value: true }, saviImmersionMode: { value: 'explore' } },
        }),
    });

    await expect(watchInterestConfig('local')).resolves.toEqual({ account: 'b', mode: 'watch', enabled: false });
    expect(browser.storage.local.set).not.toHaveBeenCalled();
});

test('Watch blocks automatic hover mining but permits deliberate bookmarks', async () => {
    request.mockImplementation(async (path: string) =>
        path === '/v2/settings'
            ? { settings: { saviSavePausedHovers: { value: true }, saviImmersionMode: { value: 'watch' } } }
            : {}
    );
    const item = {
        lang: 'ja',
        episodeId: 'netflix:2',
        kind: 'hover',
        dwellMs: 1500,
        lineText: 'そうなんだ',
        lineStartMs: 1000,
        lineEndMs: 2000,
    };
    expect(await queueWatchInterest('local', 'a', item)).toEqual({ ok: false });
    expect(await queueWatchInterest('local', 'a', { ...item, kind: 'bookmark' })).toEqual({ ok: true });
});

test('keeps an explicit bookmark when the same line already has a hover job', async () => {
    const item = {
        lang: 'ja',
        episodeId: 'netflix:2',
        kind: 'hover',
        dwellMs: 1500,
        lineText: 'そうなんだ',
        lineStartMs: 1000,
        lineEndMs: 2000,
    };
    expect(await queueWatchInterest('local', 'a', item)).toEqual({ ok: true });
    expect(await queueWatchInterest('local', 'a', { ...item, kind: 'bookmark' })).toEqual({ ok: true });
    expect(Object.keys(pending).filter((key) => key.startsWith('saviWatchInterest:'))).toHaveLength(2);
});

test.each([400, 413, 422])('drops a permanently invalid watch-review job after HTTP %s', async (status) => {
    const item = {
        lang: 'ja',
        episodeId: 'netflix:3',
        kind: 'bookmark',
        lineText: 'invalid',
        lineStartMs: 1000,
        lineEndMs: 2000,
    };
    expect(await queueWatchInterest('local', 'a', item)).toEqual({ ok: true });
    request.mockImplementation(async (path: string) => {
        if (path === '/v2/settings') return { settings: { saviSavePausedHovers: { value: true } } };
        throw Object.assign(new Error(`HTTP ${status}`), { status });
    });
    await drainWatchInterest('local');
    expect(Object.keys(pending).filter((key) => key.startsWith('saviWatchInterest:'))).toHaveLength(0);
});

test.each([401, 403, 408, 429, 500])('retains a retryable watch-review job after HTTP %s', async (status) => {
    const item = {
        lang: 'ja',
        episodeId: 'netflix:4',
        kind: 'bookmark',
        lineText: 'retry',
        lineStartMs: 1000,
        lineEndMs: 2000,
    };
    expect(await queueWatchInterest('local', 'a', item)).toEqual({ ok: true });
    request.mockImplementation(async (path: string) => {
        if (path === '/v2/settings') return { settings: { saviSavePausedHovers: { value: true } } };
        throw Object.assign(new Error(`HTTP ${status}`), { status });
    });
    await drainWatchInterest('local');
    const jobs = Object.entries(pending).filter(([key]) => key.startsWith('saviWatchInterest:'));
    expect(jobs).toHaveLength(1);
    expect((jobs[0][1] as any).retryAt).toBeGreaterThan(Date.now());
});

test('honors bookmark retry backoff even when automatic hover saving is disabled', async () => {
    const item = {
        lang: 'ja',
        episodeId: 'netflix:5',
        kind: 'bookmark',
        lineText: 'retry later',
        lineStartMs: 1000,
        lineEndMs: 2000,
    };
    expect(await queueWatchInterest('local', 'a', item)).toEqual({ ok: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const key = Object.keys(pending).find((candidate) => candidate.startsWith('saviWatchInterest:'))!;
    pending[key].retryAt = Date.now() + 60_000;
    request.mockClear();
    request.mockImplementation(async (path: string) => {
        if (path === '/v2/settings') return { settings: { saviSavePausedHovers: { value: false } } };
        throw new Error('must not retry during backoff');
    });

    await drainWatchInterest('local');

    expect(request).toHaveBeenCalledTimes(1);
    expect(pending[key]).toBeDefined();
});

test('an empty or unrelated watch-interest outbox performs no cloud request', async () => {
    pending['saviWatchInterest:other'] = { account: 'b', base: 'local', item: { kind: 'bookmark' } };
    await drainWatchInterest('local');
    expect(targetCloud).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
});

it.each([undefined, null, NaN, '1500', 1499, 1500.5])(
    'rejects an invalid hover duration %s before queueing',
    async (dwellMs) => {
        const item = {
            lang: 'ja',
            episodeId: 'spotify:track:123',
            kind: 'hover',
            dwellMs,
            lineText: '今日',
            lineStartMs: 1000,
            lineEndMs: 2500,
        };
        expect(await queueWatchInterest('local', 'a', item)).toEqual({ ok: false });
        expect(Object.keys(pending).filter((k) => k.startsWith('saviWatchInterest:'))).toHaveLength(0);
    }
);
