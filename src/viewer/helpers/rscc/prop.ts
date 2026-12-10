/**
 * Copyright (c) 2022-2026 mol* contributors, licensed under MIT, See LICENSE file for more info.
 *
 * @author Sebastian Bittrich <sebastian.bittrich@rcsb.org>
 */

import { ThemeDataContext } from 'molstar/lib/mol-theme/theme';
import { ParamDefinition as PD } from 'molstar/lib/mol-util/param-definition';
import { CustomModelProperty } from 'molstar/lib/mol-model-props/common/custom-model-property';
import { CustomPropertyDescriptor } from 'molstar/lib/mol-model/custom-property';
import { Model, ResidueIndex } from 'molstar/lib/mol-model/structure/model';
import { CustomProperty } from 'molstar/lib/mol-model-props/common/custom-property';
import { PropertyWrapper } from 'molstar/lib/mol-model-props/common/wrapper';
import { IndexedCustomProperty } from 'molstar/lib/mol-model/structure/model/properties/custom/indexed';
import { Structure, StructureElement, Unit } from 'molstar/lib/mol-model/structure/structure';
import { MmcifFormat } from 'molstar/lib/mol-model-formats/structure/mmcif';
import { ValidationReport, ValidationReportProvider } from 'molstar/lib/extensions/rcsb/validation-report/prop';
import { RSCCThresholds } from './thresholds';

export const RSCCCategories = ['Very well resolved', 'Well resolved', 'Low confidence', 'Very low confidence'] as const;
export type RSCCCategory = typeof RSCCCategories[number]

/** `data` is `undefined` if no RSCC values are available for the entry */
export type RSCC = PropertyWrapper<{
    score: IndexedCustomProperty.Residue<number>,
    category: IndexedCustomProperty.Residue<RSCCCategory>,
    /** categories that occur in the entry */
    categories: readonly RSCCCategory[]
} | undefined>

export namespace RSCC {
    /** @returns the RSCC value of the residue or `undefined` if there is none */
    export function getScore(e: StructureElement.Location): number | undefined {
        if (!Unit.isAtomic(e.unit)) return;
        return RSCCProvider.get(e.unit.model).value?.data?.score.get(e.unit.residueIndex[e.element]);
    }

    /** @returns the RSCC category of the residue or `undefined` if there is none */
    export function getCategory(e: StructureElement.Location): RSCCCategory | undefined {
        if (!Unit.isAtomic(e.unit)) return;
        return RSCCProvider.get(e.unit.model).value?.data?.category.get(e.unit.residueIndex[e.element]);
    }

    export function getCategories(structure?: Structure): readonly RSCCCategory[] {
        if (!structure || structure.isEmpty) return [];
        return RSCCProvider.get(structure.models[0]).value?.data?.categories ?? [];
    }

    export function isApplicable(ctx: ThemeDataContext) {
        return !!ctx.structure && !ctx.structure.isEmpty && isApplicableModel(ctx.structure.models[0]);
    }

    export function isApplicableModel(model: Model) {
        return ValidationReport.isApplicable(model) && Model.isFromXray(model) && Model.probablyHasDensityMap(model);
    }

    /** RSCC values were requested but none are available (e.g., no validation report or no structure factors deposited) */
    export function isUnavailable(model: Model) {
        const prop = RSCCProvider.get(model).value;
        if (prop) return !prop.data;
        const validationReport = ValidationReportProvider.get(model).value;
        return !!validationReport && (!validationReport.rscc || validationReport.rscc.size === 0);
    }

    /** Like `isApplicable` but also `false` if RSCC values are known to be unavailable */
    export function isApplicableAndAvailable(ctx: ThemeDataContext) {
        return isApplicable(ctx) && !isUnavailable(ctx.structure!.models[0]);
    }

    export function hasData(structure?: Structure) {
        if (!structure || structure.isEmpty) return false;
        return !!RSCCProvider.get(structure.models[0]).value?.data;
    }

    /**
     * High-resolution limit of the X-ray refinement (`refine.ls_d_res_high`) of the loaded mmCIF.
     */
    export function getResolution(model: Model): number | undefined {
        if (!MmcifFormat.is(model.sourceData)) return;
        const refine = model.sourceData.data.frame.categories['refine'];
        const resolution = refine?.getField('ls_d_res_high');
        if (!refine || !resolution) return;

        let row = 0;
        const refineId = refine.getField('pdbx_refine_id');
        if (refineId) {
            for (let i = 0, il = refine.rowCount; i < il; ++i) {
                if (refineId.str(i).toUpperCase() === 'X-RAY DIFFRACTION') {
                    row = i;
                    break;
                }
            }
        }

        const value = resolution.float(row);
        return value > 0 ? value : undefined;
    }

    export async function obtain(ctx: CustomProperty.Context, model: Model, _props: RSCCProps): Promise<CustomProperty.Data<RSCC>> {
        await ValidationReportProvider.attach(ctx, model);
        return { value: { info: PropertyWrapper.createInfo(), data: await createData(ctx, model) } };
    }

    async function createData(ctx: CustomProperty.Context, model: Model): Promise<RSCC['data']> {
        const rscc = ValidationReportProvider.get(model).value?.rscc;
        if (!rscc || rscc.size === 0) return;

        const resolution = getResolution(model);
        if (resolution === undefined) return;

        // only downloaded once RSCC values are known to exist, `undefined` if they couldn't be obtained
        const thresholds = await RSCCThresholds.obtain(ctx);
        if (!thresholds) return;

        const scores = new Map<ResidueIndex, number>();
        const categories = new Map<ResidueIndex, RSCCCategory>();
        const { label_comp_id } = model.atomicHierarchy.atoms;
        const { offsets } = model.atomicHierarchy.residueAtomSegments;
        rscc.forEach((score, rI) => {
            const t = RSCCThresholds.get(thresholds, label_comp_id.value(offsets[rI]), resolution);
            if (!t) return;
            scores.set(rI, score);
            categories.set(rI, toCategory(score, t));
        });
        if (scores.size === 0) return;

        const present = new Set(categories.values());
        return {
            score: IndexedCustomProperty.fromResidueMap(scores),
            category: IndexedCustomProperty.fromResidueMap(categories),
            categories: RSCCCategories.filter(c => present.has(c))
        };
    }

    function toCategory(score: number, t: readonly [number, number, number]): RSCCCategory {
        if (score > t[0]) return 'Very well resolved';
        if (score > t[1]) return 'Well resolved';
        if (score > t[2]) return 'Low confidence';
        return 'Very low confidence';
    }
}

export const RSCCParams = {};
export type RSCCParams = typeof RSCCParams
export type RSCCProps = PD.Values<RSCCParams>

export const RSCCProvider: CustomModelProperty.Provider<RSCCParams, RSCC> = CustomModelProperty.createProvider({
    label: 'RSCC',
    descriptor: CustomPropertyDescriptor({
        name: 'rcsb_rscc'
    }),
    type: 'static',
    defaultParams: RSCCParams,
    getParams: () => RSCCParams,
    isApplicable: (data: Model) => RSCC.isApplicableModel(data),
    obtain: async (ctx: CustomProperty.Context, data: Model, props: Partial<RSCCProps>) => {
        const p = { ...PD.getDefaultValues(RSCCParams), ...props };
        try {
            return await RSCC.obtain(ctx, data, p);
        } catch (e) {
            console.warn(`Failed to obtain RSCC values for ${data.entryId}`, e);
            return { value: { info: PropertyWrapper.createInfo(), data: undefined } };
        }
    }
});
