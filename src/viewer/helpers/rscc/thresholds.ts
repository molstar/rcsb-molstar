/**
 * Copyright (c) 2026 mol* contributors, licensed under MIT, See LICENSE file for more info.
 *
 * @author Sebastian Bittrich <sebastian.bittrich@rcsb.org>
 */

import { CustomProperty } from 'molstar/lib/mol-model-props/common/custom-property';
import { Asset, AssetManager } from 'molstar/lib/mol-util/assets';

/** RSCC thresholds (very well resolved, well resolved, low confidence) per residue name and resolution bin (resolution in 0.1 Å, rounded down) */
export type RSCCThresholds = {
    readonly [compId: string]: { readonly [resolutionBin: string]: readonly [number, number, number] } | undefined
}

/**
 * Archive-wide RSCC statistics are loaded at runtime
 */
export namespace RSCCThresholds {
    /** Updated weekly by the RCSB PDB update pipeline */
    export const DefaultUrl = 'https://cdn.rcsb.org/resources/rscc-reference/rscc-thresholds.json';

    // custom property providers only get the plugin's asset manager, so the configured URL is registered for it
    const urlProviders = new WeakMap<AssetManager, () => string | undefined>();

    /** Registers where the plugin owning `assetManager` loads thresholds from, `undefined` removes the registration */
    export function setUrlProvider(assetManager: AssetManager, getUrl: (() => string | undefined) | undefined) {
        if (getUrl) urlProviders.set(assetManager, getUrl);
        else urlProviders.delete(assetManager);
    }

    export function getUrl(assetManager: AssetManager): string {
        return urlProviders.get(assetManager)?.() || DefaultUrl;
    }

    // thresholds are shared by all entries, so each URL is only downloaded once
    const cache = new Map<string, Promise<RSCCThresholds>>();

    /** @returns thresholds from the configured URL, or `undefined` if they couldn't be obtained (download is retried on the next call) */
    export async function obtain(ctx: CustomProperty.Context): Promise<RSCCThresholds | undefined> {
        const url = getUrl(ctx.assetManager);
        let thresholds = cache.get(url);
        if (!thresholds) {
            thresholds = download(ctx, url);
            cache.set(url, thresholds);
        }

        try {
            return await thresholds;
        } catch (e) {
            if (cache.get(url) === thresholds) cache.delete(url);
            console.warn(`Failed to obtain RSCC thresholds from '${url}'`, e);
            return;
        }
    }

    async function download(ctx: CustomProperty.Context, url: string): Promise<RSCCThresholds> {
        const asset = Asset.getUrlAsset(ctx.assetManager, url);
        const json = await ctx.assetManager.resolve(asset, 'json', false).runInContext(ctx.runtime);
        return validate(json.data);
    }

    /** @throws if `json` isn't a well-formed thresholds object, e.g., a truncated upload */
    export function validate(json: unknown): RSCCThresholds {
        if (!isObject(json) || Object.keys(json).length === 0) throw new Error('Expected an object with residue names as keys');

        for (const compId of Object.keys(json)) {
            const bins = json[compId];
            if (!isObject(bins) || Object.keys(bins).length === 0) throw new Error(`No resolution bins for '${compId}'`);

            for (const bin of Object.keys(bins)) {
                const t = bins[bin];
                if (!/^\d+$/.test(bin)
                    || !Array.isArray(t) || t.length !== 3
                    || !t.every(v => typeof v === 'number' && isFinite(v))
                    || !(t[0] >= t[1] && t[1] >= t[2])) {
                    throw new Error(`Invalid thresholds for '${compId}' in resolution bin '${bin}'`);
                }
            }
        }

        return json as RSCCThresholds;
    }

    /** @returns thresholds of a residue at a resolution (in Å), resolutions outside the covered range use the closest bin */
    export function get(thresholds: RSCCThresholds, compId: string, resolution: number): readonly [number, number, number] | undefined {
        const bins = thresholds[compId];
        if (!bins) return;

        const bin = Math.floor(resolution * 10);
        if (bins[bin]) return bins[bin];

        // integer-like keys are iterated in ascending order
        const keys = Object.keys(bins);
        if (bin < +keys[0]) return bins[keys[0]];
        if (bin > +keys[keys.length - 1]) return bins[keys[keys.length - 1]];
    }
}

function isObject(x: unknown): x is { [k: string]: unknown } {
    return typeof x === 'object' && x !== null && !Array.isArray(x);
}
