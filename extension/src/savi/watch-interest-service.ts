import { storedAccount } from './account';
import { resolveCloudBase } from './cloud-client';
import { targetCloud } from './target-service';
const PREFIX = 'saviWatchInterest:';
const cacheKey = (base: string, user: string) => `saviWatchInterestPreference:${base}:${user}`;
export async function watchInterestConfig(url: string) {
    const account = await storedAccount();
    if (!account) return { enabled: false };
    const base = resolveCloudBase(url);
    const key = cacheKey(base, account.userId);
    try {
        const cloud = await targetCloud(url);
        if (cloud.user !== account.userId) throw new Error('Account changed');
        const settings = (await cloud.request('/v2/settings')).settings;
        const mode = ['watch', 'explore', 'listen'].includes(settings?.saviImmersionMode?.value)
            ? settings.saviImmersionMode.value
            : 'watch';
        const enabled = settings?.saviSavePausedHovers?.value === true;
        await cloud.check();
        await browser.storage.local.set({ [key]: { enabled, mode, at: Date.now() } });
        return { account: cloud.user, enabled, mode };
    } catch {
        const current = await storedAccount();
        if (current?.userId !== account.userId) {
            return { account: current?.userId, mode: 'watch', enabled: false };
        }
        // Offline continuation is allowed only after explicit opt-in on this backend/account.
        const cached = (await browser.storage.local.get(key))[key] as
            | { enabled?: boolean; mode?: string; at: number }
            | undefined;
        return {
            account: account.userId,
            mode: cached?.mode ?? 'watch',
            enabled: cached?.enabled === true && Date.now() - (cached?.at ?? 0) < 86400000,
        };
    }
}
export async function queueWatchInterest(url: string, account: string, item: any) {
    const config = await watchInterestConfig(url);
    if (
        (item?.kind === 'hover' && (!config.enabled || config.mode !== 'explore')) ||
        config.account !== account ||
        (await storedAccount())?.userId !== account
    )
        return { ok: false };
    if (
        !['hover', 'bookmark'].includes(item?.kind) ||
        (item.kind === 'hover' && (!Number.isSafeInteger(item.dwellMs) || item.dwellMs < 1500)) ||
        typeof item.lineText !== 'string' ||
        item.lineText.length > 16000 ||
        !Number.isSafeInteger(item.lineStartMs) ||
        !Number.isSafeInteger(item.lineEndMs) ||
        item.lineEndMs <= item.lineStartMs ||
        typeof item.episodeId !== 'string' ||
        typeof item.lang !== 'string' ||
        (item.screenshotDataUrl !== undefined &&
            (typeof item.screenshotDataUrl !== 'string' ||
                item.screenshotDataUrl.length > 240000 ||
                !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(item.screenshotDataUrl)))
    )
        return { ok: false };
    const base = resolveCloudBase(url);
    const key = PREFIX + JSON.stringify([base, account, item.lang, item.episodeId, item.lineStartMs, item.kind]);
    if (!(await browser.storage.local.get(key))[key])
        await browser.storage.local.set({ [key]: { base, account, item } });
    void drainWatchInterest(url).catch(() => {});
    return { ok: true };
}
let draining: Promise<void> | undefined;
export function drainWatchInterest(url: string): Promise<void> {
    if (draining) return draining;
    draining = (async () => {
        const account = (await storedAccount())?.userId;
        if (!account) return;
        const base = resolveCloudBase(url);
        const entries = Object.entries(await browser.storage.local.get(null)).filter(
            ([key, raw]) => key.startsWith(PREFIX) && (raw as any)?.account === account && (raw as any)?.base === base
        );
        if (!entries.length) return;
        const cloud = await targetCloud(url);
        if (cloud.user !== account) return;
        const settings = (await cloud.request('/v2/settings')).settings;
        const enabled = settings?.saviSavePausedHovers?.value === true;
        for (const [key, raw] of entries) {
            const row = raw as any;
            if (!key.startsWith(PREFIX) || row.account !== cloud.user || row.base !== base) continue;
            await cloud.check();
            if (row.retryAt && row.retryAt > Date.now() && (enabled || row.item.kind === 'bookmark')) continue;
            try {
                if (enabled || row.item.kind === 'bookmark') await cloud.request('/v2/watch-review', 'POST', row.item);
                await browser.storage.local.remove(key);
            } catch (error) {
                const status = (error as { status?: unknown })?.status;
                if (status === 400 || status === 413 || status === 422) {
                    // These are validation-shaped permanent failures: retrying
                    // the same immutable outbox row can never make it valid.
                    await browser.storage.local.remove(key);
                } else {
                    // Auth expiry, throttling, timeouts, server faults, and
                    // network uncertainty may all recover; keep the evidence.
                    await browser.storage.local.set({ [key]: { ...row, retryAt: Date.now() + 15 * 60000 } });
                }
            }
        }
    })().finally(() => {
        draining = undefined;
    });
    return draining;
}
export function bindWatchInterestDrain(url: () => Promise<string>) {
    const drain = () => {
        void url()
            .then(drainWatchInterest)
            .catch(() => {});
    };
    browser.alarms.onAlarm.addListener((alarm) => {
        if (alarm.name === 'savi-watch-interest') drain();
    });
    void browser.alarms.create('savi-watch-interest', { periodInMinutes: 1 });
    drain();
}

export async function setImmersionMode(url: string, mode: string) {
    if (!['watch', 'explore', 'listen'].includes(mode)) return { ok: false };
    const cloud = await targetCloud(url);
    await cloud.check();
    await cloud.request('/v2/settings/saviImmersionMode', 'PUT', { value: mode, updatedAtMs: Date.now() });
    return { ok: true, ...(await watchInterestConfig(url)) };
}
