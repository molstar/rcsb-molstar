/**
 * Copyright (c) 2022-2026 mol* contributors, licensed under MIT, See LICENSE file for more info.
 *
 * @author Sebastian Bittrich <sebastian.bittrich@rcsb.org>
 */

import { PluginConfigItem } from 'molstar/lib/mol-plugin/config';
import { ValidationScore } from '../validation-score';
import { RSCCColorThemeProvider } from './color';
import { RSCC, RSCCProvider } from './prop';
import { RSCCThresholds } from './thresholds';

export const RSCCConfig = {
    /** URL of the archive-wide RSCC statistics (JSON) used to categorize RSCC values */
    ThresholdsUrl: new PluginConfigItem<string>('rcsb.rscc.thresholds-url', RSCCThresholds.DefaultUrl),
};

export const { preset: RSCCPreset, behavior: RSCCBehavior } = ValidationScore.create({
    id: 'rscc',
    display: {
        name: 'Real-Space Correlation Coefficient',
        description: 'Real-Space Correlation Coefficient.'
    },
    preset: {
        name: 'Validation Report (Experimental Support)',
        description: 'Color structure based on real-space correlation coefficients. Data from wwPDB Validation Report, obtained via RCSB PDB.'
    },
    values: 'RSCC values',
    provider: RSCCProvider,
    colorTheme: RSCCColorThemeProvider,
    isApplicableAndAvailable: RSCC.isApplicableAndAvailable,
    isUnavailable: RSCC.isUnavailable,
    getLabel: location => {
        const score = RSCC.getScore(location);
        return score !== undefined ? `RSCC value: ${score} <small>( ${RSCC.getCategory(location)} )</small>` : 'No RSCC value';
    },
    register: ctx => RSCCThresholds.setUrlProvider(ctx.managers.asset, () => ctx.config.get(RSCCConfig.ThresholdsUrl)),
    unregister: ctx => RSCCThresholds.setUrlProvider(ctx.managers.asset, undefined)
});
