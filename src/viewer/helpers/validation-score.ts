/**
 * Copyright (c) 2026 mol* contributors, licensed under MIT, See LICENSE file for more info.
 *
 * @author Sebastian Bittrich <sebastian.bittrich@rcsb.org>
 */

import {
    PresetStructureRepresentations,
    StructureRepresentationPresetProvider
} from 'molstar/lib/mol-plugin-state/builder/structure/representation-preset';
import { State, StateObjectRef } from 'molstar/lib/mol-state';
import { PluginBehavior } from 'molstar/lib/mol-plugin/behavior/behavior';
import { PluginContext } from 'molstar/lib/mol-plugin/context';
import { PluginCommands } from 'molstar/lib/mol-plugin/commands';
import { PluginStateObject } from 'molstar/lib/mol-plugin-state/objects';
import { CustomModelProperty } from 'molstar/lib/mol-model-props/common/custom-model-property';
import { Loci } from 'molstar/lib/mol-model/loci';
import { Model, StructureElement } from 'molstar/lib/mol-model/structure';
import { OrderedSet } from 'molstar/lib/mol-data/int';
import { ColorTheme } from 'molstar/lib/mol-theme/color';
import { ThemeDataContext } from 'molstar/lib/mol-theme/theme';
import { ParamDefinition as PD } from 'molstar/lib/mol-util/param-definition';
import { Task } from 'molstar/lib/mol-task';

/** Per-residue scores from the validation report (e.g., RSCC, Q-score), shown by a color theme */
export namespace ValidationScore {
    export interface Spec {
        /** e.g., 'rscc', used in behavior, preset, and notification ids */
        id: string,
        display: { name: string, description: string },
        preset: { name: string, description: string },
        /** e.g., 'RSCC values' */
        values: string,
        provider: CustomModelProperty.Provider<any, any>,
        colorTheme: ColorTheme.Provider<any, any>,
        isApplicableAndAvailable(ctx: ThemeDataContext): boolean,
        /** values were requested but none are available */
        isUnavailable(model: Model): boolean,
        /** tooltip of a residue */
        getLabel(location: StructureElement.Location): string,
        register?(ctx: PluginContext): void,
        unregister?(ctx: PluginContext): void
    }

    type Params = { autoAttach: boolean, showTooltip: boolean }

    export function create(spec: Spec) {
        const unavailableMessage = (model: Model) => `No ${spec.values} available for ${model.entryId}.`;

        const preset = StructureRepresentationPresetProvider({
            id: `preset-structure-representation-rcsb-validation-report-${spec.id}`,
            display: { name: spec.preset.name, group: 'Annotation', description: spec.preset.description },
            isApplicable(a) {
                return a.data.models.length === 1 && spec.isApplicableAndAvailable({ structure: a.data });
            },
            params: () => StructureRepresentationPresetProvider.CommonParams,
            async apply(ref, params, plugin) {
                const structure = StateObjectRef.resolveAndCheck(plugin.state.data, ref)?.obj?.data;
                if (!structure) return {};

                const model = structure.models[0];
                await plugin.runTask(Task.create(spec.colorTheme.label, runtime => spec.provider.attach({ runtime, assetManager: plugin.managers.asset }, model)));
                if (spec.isUnavailable(model)) throw new Error(unavailableMessage(model));

                const colorTheme = spec.colorTheme.name as any;
                return PresetStructureRepresentations.auto.apply(ref, { ...params, theme: { globalName: colorTheme, focus: { name: colorTheme } } }, plugin);
            }
        });

        const behavior = PluginBehavior.create<Params>({
            name: `${spec.id}-prop`,
            category: 'custom-props',
            display: spec.display,
            ctor: class extends PluginBehavior.Handler<Params> {
                private labelProvider = {
                    label: (loci: Loci): string | undefined => {
                        if (!this.params.showTooltip || loci.kind !== 'element-loci' || loci.elements.length === 0) return;

                        const { unit, indices } = loci.elements[0];
                        if (!unit.model.customProperties.hasReference(spec.provider.descriptor)) return;
                        return spec.getLabel(StructureElement.Location.create(loci.structure, unit, unit.elements[OrderedSet.getAt(indices, 0)]));
                    }
                };

                // representations that already triggered an 'unavailable' notification
                private notifiedRefs = new Set<string>();

                private notifyIfUnavailable = ({ state, ref }: State.ObjectEvent) => {
                    const cell = state.cells.get(ref);
                    if (!cell || !PluginStateObject.Molecule.Structure.Representation3D.is(cell.obj)) return;
                    if (cell.transform.params?.colorTheme?.name !== spec.colorTheme.name) {
                        this.notifiedRefs.delete(ref);
                        return;
                    }

                    const { sourceData } = cell.obj.data;
                    if (this.notifiedRefs.has(ref) || sourceData.models.length === 0 || !spec.isUnavailable(sourceData.models[0])) return;

                    this.notifiedRefs.add(ref);
                    PluginCommands.Toast.Show(this.ctx, {
                        title: spec.colorTheme.label,
                        message: unavailableMessage(sourceData.models[0]),
                        key: `${spec.id}-unavailable`,
                        timeoutMs: 5000
                    });
                };

                register(): void {
                    spec.register?.(this.ctx);
                    this.ctx.customModelProperties.register(spec.provider, this.params.autoAttach);
                    this.ctx.managers.lociLabels.addProvider(this.labelProvider);

                    const { events } = this.ctx.state.data;
                    this.subscribeObservable(events.object.created, this.notifyIfUnavailable);
                    this.subscribeObservable(events.object.updated, this.notifyIfUnavailable);
                    this.subscribeObservable(events.object.removed, ({ ref }) => this.notifiedRefs.delete(ref));

                    this.ctx.representation.structure.themes.colorThemeRegistry.add(spec.colorTheme);
                    this.ctx.builders.structure.representation.registerPreset(preset);
                }

                update(p: Params) {
                    const updated = this.params.autoAttach !== p.autoAttach;
                    this.params.autoAttach = p.autoAttach;
                    this.params.showTooltip = p.showTooltip;
                    this.ctx.customModelProperties.setDefaultAutoAttach(spec.provider.descriptor.name, this.params.autoAttach);
                    return updated;
                }

                unregister() {
                    spec.unregister?.(this.ctx);
                    this.ctx.customModelProperties.unregister(spec.provider.descriptor.name);
                    this.ctx.managers.lociLabels.removeProvider(this.labelProvider);
                    this.ctx.representation.structure.themes.colorThemeRegistry.remove(spec.colorTheme);
                    this.ctx.builders.structure.representation.unregisterPreset(preset);
                }
            },
            params: () => ({
                autoAttach: PD.Boolean(false),
                showTooltip: PD.Boolean(true)
            })
        });

        return { preset, behavior };
    }
}
