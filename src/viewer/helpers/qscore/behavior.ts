/**
 * Copyright (c) 2026 mol* contributors, licensed under MIT, See LICENSE file for more info.
 *
 * @author Sebastian Bittrich <sebastian.bittrich@rcsb.org>
 */

import { ValidationScore } from '../validation-score';
import { QScoreColorThemeProvider } from './color';
import { QScore, QScoreProvider } from './prop';

export const { preset: QScorePreset, behavior: QScoreBehavior } = ValidationScore.create({
    id: 'qscore',
    display: {
        name: 'Q-score',
        description: 'Q-score (atom resolvability in cryo-EM maps).'
    },
    preset: {
        name: 'Q-score (Experimental Support)',
        description: 'Color structure based on Q-scores (atom resolvability in the cryo-EM map). Data from wwPDB Validation Report, obtained via RCSB PDB.'
    },
    values: 'Q-scores',
    provider: QScoreProvider,
    colorTheme: QScoreColorThemeProvider,
    isApplicableAndAvailable: QScore.isApplicableAndAvailable,
    isUnavailable: QScore.isUnavailable,
    getLabel: location => {
        const score = QScore.getScore(location);
        return score !== undefined ? `Q-score: ${score}` : 'No Q-score';
    }
});
