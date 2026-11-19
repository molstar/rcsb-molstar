/**
 * Copyright (c) 2020 mol* contributors, licensed under MIT, See LICENSE file for more info.
 *
 * @author Alexander Rose <alexander.rose@weirdbyte.de>
 */

import { PluginContext } from 'molstar/lib/mol-plugin/context';
import { ParamDefinition as PD } from 'molstar/lib/mol-util/param-definition';
import { TrajectoryHierarchyPresetProvider } from 'molstar/lib/mol-plugin-state/builder/structure/hierarchy-preset';
import { ValidationReportGeometryQualityPreset } from 'molstar/lib/extensions/rcsb/validation-report/behavior';
import { AssemblySymmetryPreset } from 'molstar/lib/extensions/assembly-symmetry/behavior';
import { PluginStateObject } from 'molstar/lib/mol-plugin-state/objects';
import { RootStructureDefinition } from 'molstar/lib/mol-plugin-state/helpers/root-structure';
import { StructureRepresentationPresetProvider } from 'molstar/lib/mol-plugin-state/builder/structure/representation-preset';
import { StructureElement } from 'molstar/lib/mol-model/structure';
import { ViewerState } from '../types';
import {
    StateSelection,
    StateObjectSelector,
    StateObject,
    StateTransformer
} from 'molstar/lib/mol-state';
import { Mat4 } from 'molstar/lib/mol-math/linear-algebra';
import { CustomStructureProperties } from 'molstar/lib/mol-plugin-state/transforms/model';
import { FlexibleStructureFromModel } from './superpose/flexible-structure';
import { PluginCommands } from 'molstar/lib/mol-plugin/commands';
import { InteractivityManager } from 'molstar/lib/mol-plugin-state/manager/interactivity';
import { MembraneOrientationPreset } from 'molstar/lib/extensions/anvil/behavior';
import { QScorePreset } from './qscore/behavior';
import { setSubtreeVisibility } from 'molstar/lib/mol-plugin/behavior/static/state';
import { StructureFocusRepresentationTags } from 'molstar/lib/mol-plugin/behavior/dynamic/selection/structure-focus-representation';
import { VolumeStreaming } from 'molstar/lib/mol-plugin/behavior/dynamic/volume-streaming/behavior';
import {
    InitVolumeStreaming,
    VolumeStreamingVisual
} from 'molstar/lib/mol-plugin/behavior/dynamic/volume-streaming/transformers';
import {
    createGlyGenSelectionExpressions,
    createSelectionExpressions,
    normalizeTarget,
    SelectionExpression,
    Target,
    targetToLoci,
    toRange
} from './selection';
import { RcsbSuperpositionRepresentationPreset } from './superpose/preset';
import {
    AssemblySymmetryDataProvider,
    AssemblySymmetryProvider
} from 'molstar/lib/extensions/assembly-symmetry/prop';
import { Task } from 'molstar/lib/mol-task';
import { QualityAssessment } from 'molstar/lib/extensions/model-archive/quality-assessment/prop';
import { firstMatchingAssemblyId } from './viewer';
import { ModelSymmetry } from 'molstar/lib/mol-model-formats/structure/property/symmetry';
import { CoordinationGeometryPreset, CoordinationTarget } from './coordination/preset';

type BaseProps = {
    assemblyId?: string
    modelIndex?: number
    plddt?: 'off' | 'single-chain' | 'on'
}

export { Mat4 } from 'molstar/lib/mol-math/linear-algebra';

export type AlignmentProps = {
    kind: 'alignment',
    targets?: (Target & {
        matrix?: Mat4
    })[],
    colors: {
        value: number,
        targets: Target[]
    }[]
} & BaseProps

type QScoreProps = {
    kind: 'qscore'
} & BaseProps

export type EmptyProps = {
    kind: 'empty'
} & BaseProps

type ValidationProps = {
    kind: 'validation'
    colorTheme?: string
    showClashes?: boolean
} & BaseProps

type StandardProps = {
    kind: 'standard'
} & BaseProps

type SymmetryProps = {
    kind: 'symmetry'
    symmetryIndex?: number
} & BaseProps

type FeatureProps = {
    kind: 'feature'
    target: Target
} & BaseProps

type DensityProps = {
    kind: 'density'
} & BaseProps

type MembraneProps = {
    kind: 'membrane',
} & BaseProps

type FeatureDensityProps = {
    kind: 'feature-density',
    target: Target,
    radius?: number,
    hiddenChannels?: string[],
    wireframe?: boolean,
} & BaseProps

export type MotifProps = {
    kind: 'motif',
    label?: string,
    targets: Target[],
    color?: number
} & BaseProps

export type NakbProps = {
    kind: 'nakb'
} & BaseProps

export type GlyGenProps = {
    kind: 'glygen',
    label?: string,
    focus: Target,
    glycosylation: Target[],
} & BaseProps

/**
 * Coordination geometry (triangles, planar polygons, polyhedra) of metal atoms of ligands and ions.
 * - `target.labelAsymId`: geometry for all metals with exactly that label_asym_id
 * - `target.labelAsymId` + `target.labelAtomId`: geometry only for that metal atom
 * The target residue is focused and the first assembly containing `target.labelAsymId` is loaded.
 */
export type CoordinationGeometryProps = {
    kind: 'coordination-geometry',
    target?: CoordinationTarget,
    /** label metal atoms and their coordinating atoms (default: true) */
    showLabels?: boolean
    /** show the focus surroundings (default: false, i.e. '[Focus] Surroundings' is hidden) */
    showSurroundings?: boolean
} & BaseProps

export type DefaultAssembly = {
    kind: 'default-assembly'
} & BaseProps;

export type PresetProps = ValidationProps | StandardProps | SymmetryProps | FeatureProps | DensityProps | AlignmentProps |
MembraneProps | FeatureDensityProps | MotifProps | NakbProps | GlyGenProps | EmptyProps | DefaultAssembly | QScoreProps | CoordinationGeometryProps;

const RcsbParams = () => ({
    preset: PD.Value<PresetProps>({ kind: 'standard', assemblyId: '' }, { isHidden: true })
});

type StructureObject = StateObjectSelector<PluginStateObject.Molecule.Structure, StateTransformer<StateObject<any, StateObject.Type<any>>, StateObject<any, StateObject.Type<any>>, any>>

const CommonParams = StructureRepresentationPresetProvider.CommonParams;

export const RcsbPreset = TrajectoryHierarchyPresetProvider({
    id: 'preset-trajectory-rcsb',
    display: { name: 'RCSB' },
    isApplicable: () => true,
    params: RcsbParams,
    async apply(trajectory, params, plugin) {
        const builder = plugin.builders.structure;
        const p = params.preset;

        const modelParams = { modelIndex: p.modelIndex || 0 };
        // jump through some hoops to determine the unknown assemblyId of query selections
        if (p.kind === 'motif') determineAssemblyId(trajectory, p);
        if (p.kind === 'coordination-geometry') determineCoordinationAssemblyId(trajectory, p);

        const model = await builder.createModel(trajectory, modelParams);
        const modelProperties = await builder.insertModelProperties(model);

        const structureParams: RootStructureDefinition.Params = { name: 'model', params: {} };
        if (p.kind === 'default-assembly') {
            const m = model.cell?.obj?.data;
            const symmetry = m ? ModelSymmetry.Provider.get(m) : undefined;
            const assemblyIds = Array.isArray(symmetry?.assemblies) && symmetry.assemblies.length > 0
                ? symmetry.assemblies.map(a => a.id)
                : [];
            if (assemblyIds.length > 0) {
                Object.assign(structureParams, {
                    name: 'assembly',
                    params: { id: assemblyIds[0] }
                } as RootStructureDefinition.Params);
            }
        } else {
            if (p.assemblyId && p.assemblyId !== '' && p.assemblyId !== '0') {
                Object.assign(structureParams, {
                    name: 'assembly',
                    params: { id: p.assemblyId }
                } as RootStructureDefinition.Params);
            }
        }

        let structure: StructureObject | undefined = undefined;
        let structureProperties: StructureObject | undefined = undefined;
        let unitcell: StateObjectSelector | undefined = undefined;
        // If flexible transformation is allowed, we may need to create a single structure component
        // from transformed substructures
        const allowsFlexTransform = p.kind === 'alignment';
        if (!allowsFlexTransform) {
            structure = await builder.createStructure(modelProperties || model, structureParams);
            structureProperties = await builder.insertStructureProperties(structure);

            // hide unit cell when dealing with motifs
            if (p.kind !== 'motif') {
                unitcell = await builder.tryCreateUnitcell(modelProperties, undefined, { isHidden: true });
            }
        }

        // default to pLDDT coloring when category present && single chain
        const presetParams = Object.create(null);
        if (checkPlddtColorTheme(structure, p.plddt ?? 'single-chain')) {
            Object.assign(presetParams, { theme: { globalName: 'plddt-confidence', focus: { name: 'plddt-confidence' } } });
        }
        let representation: StructureRepresentationPresetProvider.Result | undefined = undefined;

        if (p.kind === 'alignment') {
            // This creates a single structure from selections/transformations as specified
            const _structure = plugin.state.data.build().to(modelProperties)
                .apply(FlexibleStructureFromModel, { targets: p.targets });
            structure = await _structure.commit();

            const _structureProperties = plugin.state.data.build().to(structure)
                .apply(CustomStructureProperties);
            structureProperties = await _structureProperties.commit();

            // adding coloring lookup scheme
            structure.data!.inheritedPropertyData.colors = Object.create(null);
            for (const c of p.colors) {
                const colorValue = c.value;
                const targets = c.targets;
                for (const target of targets) {
                    if (!target.labelAsymId) continue;
                    if (!structure.data!.inheritedPropertyData.colors[target.labelAsymId])
                        structure.data!.inheritedPropertyData.colors[target.labelAsymId] = new Map();
                    const residues: number[] = (target.labelSeqRange) ? toRange(target.labelSeqRange.beg, target.labelSeqRange.end) : [];
                    for (const num of residues) {
                        structure.data!.inheritedPropertyData.colors[target.labelAsymId].set(num, colorValue);
                    }
                }
            }

            // At this we have a structure that contains only the transformed substructures,
            // creating structure selections to have multiple components per each flexible part
            const entryId = model.data!.entryId;
            let selectionExpressions: SelectionExpression[] = [];
            if (p.targets) {
                for (const target of p.targets) {
                    selectionExpressions = selectionExpressions.concat(createSelectionExpressions(entryId, target));
                }
            } else {
                selectionExpressions = selectionExpressions.concat(createSelectionExpressions(entryId));
            }

            const additions = {
                ignoreHydrogens: CommonParams.ignoreHydrogens.defaultValue,
                quality: CommonParams.quality.defaultValue,
                theme: { globalName: 'superpose', focus: { name: 'superpose' } },
                selectionExpressions: selectionExpressions
            };
            representation = await plugin.builders.structure.representation.applyPreset<any>(structureProperties!, RcsbSuperpositionRepresentationPreset, { ...presetParams, ...additions });
        } else if (p.kind === 'motif' && structure?.obj) {
            // let's force ASM_1 for motifs (as we use this contract in the rest of the stack)
            // TODO should ASM_1 be the default, seems like we'd run into problems when selecting ligands that are e.g. ambiguous with asym_id & seq_id alone?
            const targets = p.targets.map(t => normalizeTarget(t, structure!.obj!.data));
            let selectionExpressions = createSelectionExpressions(p.label || model.data!.entryId, targets);
            const globalExpressions = createSelectionExpressions(p.label || model.data!.entryId);
            selectionExpressions = selectionExpressions.concat(globalExpressions.map(e => { return { ...e, alpha: 0.21 }; }));

            if (p.color) {
                selectionExpressions = selectionExpressions.map(e => { return { ...e, color: p.color }; });
            }

            const additions = {
                ignoreHydrogens: true,
                quality: CommonParams.quality.defaultValue,
                selectionExpressions: selectionExpressions
            };
            representation = await plugin.builders.structure.representation.applyPreset<any>(structureProperties!, RcsbSuperpositionRepresentationPreset, { ...presetParams, ...additions });
        } else if (p.kind === 'glygen' && structure?.obj) {
            const selectionExpressions = createGlyGenSelectionExpressions(p, p.label || model.data!.entryId);

            const additions = {
                ignoreHydrogens: true,
                quality: CommonParams.quality.defaultValue,
                selectionExpressions: selectionExpressions
            };
            representation = await plugin.builders.structure.representation.applyPreset<any>(structureProperties!, RcsbSuperpositionRepresentationPreset, { ...presetParams, ...additions });
        } else if (p.kind === 'validation') {
            representation = await plugin.builders.structure.representation.applyPreset<any>(structureProperties!, ValidationReportGeometryQualityPreset, presetParams);
        } else if (p.kind === 'symmetry' && structure?.obj) {
            const data = structure!.obj.data;
            if (!AssemblySymmetryDataProvider.get(data).value) {
                await plugin.runTask(Task.create('Assembly Symmetry', async runtime => {
                    const propCtx = { runtime, assetManager: plugin.managers.asset };
                    await AssemblySymmetryDataProvider.attach(propCtx, data);
                    await AssemblySymmetryProvider.attach(propCtx, data, { symmetryIndex: p.symmetryIndex });
                }));
            }
            representation = await plugin.builders.structure.representation.applyPreset<any>(structureProperties!, AssemblySymmetryPreset, presetParams);

            ViewerState(plugin).collapsed.next({
                ...ViewerState(plugin).collapsed.value,
                assemblySymmetry: false
            });
        } else if (p.kind === 'empty') {
            console.warn('Using empty representation');
        } else if (p.kind === 'membrane') {
            try {
                representation = await plugin.builders.structure.representation.applyPreset<any>(structureProperties!, MembraneOrientationPreset, presetParams);

                // reset the camera because the membranes render 1st and the structure might not be fully visible
                requestAnimationFrame(() => plugin.canvas3d?.requestCameraReset());
            } catch (error) {
                const msg = 'Membrane calculation failed! - This can happen for tiny structures with only a dozen of residues.';
                plugin.log.error(msg);
                console.error(msg);
                console.error(error);

                // fall back to default representation to show something
                representation = await plugin.builders.structure.representation.applyPreset(structureProperties!, 'auto', presetParams);
            }
        } else if (p.kind === 'qscore') {
            try {
                representation = await plugin.builders.structure.representation.applyPreset<any>(structureProperties!, QScorePreset, presetParams);
            } catch (error) {
                // happens e.g. for pdb_00007a4m (no Q-scores available, they are only calculated for resolutions above 1.25 Å)
                const msg = `No Q-scores available for ${model?.obj?.data.entryId}.`;
                plugin.log.warn(msg);
                await PluginCommands.Toast.Show(plugin, { title: 'Q-score', message: msg, key: 'qscore-unavailable', timeoutMs: 5000 });

                // fall back to default representation to show something
                representation = await plugin.builders.structure.representation.applyPreset(structureProperties!, 'auto', presetParams);
            }
        } else if (p.kind === 'coordination-geometry') {
            // pick individual metal and coordinating atoms (Atom/Coarse Element)
            plugin.managers.interactivity.setProps({ granularity: 'element' });
            representation = await plugin.builders.structure.representation.applyPreset<any>(structureProperties!, CoordinationGeometryPreset, { ...presetParams, target: p.target, showLabels: p.showLabels ?? true });
        } else if (p.kind === 'nakb') {
            representation = await plugin.builders.structure.representation.applyPreset<any>(structureProperties!, 'auto', { ...presetParams, theme: { globalName: 'nakb', focus: { name: 'nakb' } } });
        } else {
            representation = await plugin.builders.structure.representation.applyPreset(structureProperties!, 'auto', presetParams);
        }

        // TODO align with 'motif'?
        const focusTarget = p.kind === 'feature' || p.kind === 'feature-density' || p.kind === 'coordination-geometry' ? p.target : undefined;
        if (focusTarget && structure?.obj) {
            let loci = targetToLoci(focusTarget, structure!.obj.data);
            // if requested: then don't force first residue
            const chainMode = !!focusTarget.extendToChain;
            // HELP-16678: check for rare case where ligand is not present in requested assembly
            if (loci.elements.length === 0 && !!p.assemblyId) {
                // switch to Model (a.k.a. show coordinates independent of assembly)
                const { selection } = plugin.managers.structure.hierarchy;
                const s = selection.structures[0];
                await plugin.managers.structure.hierarchy.updateStructure(s, { ...params, preset: { ...params.preset, assemblyId: void 0 } });
                // update loci
                loci = targetToLoci(focusTarget, structure!.obj.data);
            }
            const target = chainMode ? loci : StructureElement.Loci.firstResidue(loci);

            if (p.kind === 'feature-density') {
                await initVolumeStreaming(plugin, structure, { overrideRadius: p.radius ?? 5, hiddenChannels: p.hiddenChannels ?? [], wireframe: p.wireframe ?? true });
            }

            if (p.kind === 'coordination-geometry' && !p.showSurroundings && !StructureElement.Loci.isEmpty(target)) hideFocusSurroundings(plugin);

            plugin.managers.structure.focus.setFromLoci(target);
            plugin.managers.camera.focusLoci(target);
        }

        if (p.kind === 'density' && structure) {
            await initVolumeStreaming(plugin, structure);

            await PluginCommands.Toast.Show(plugin, {
                title: 'Electron Density',
                message: 'Click on a residue to display electron density, click background to reset.',
                key: 'toast-density',
                timeoutMs: 60000
            });

            plugin.behaviors.interaction.click.subscribe(async (e: InteractivityManager.ClickEvent) => {
                if (e.current && e.current.loci && e.current.loci.kind !== 'empty-loci') {
                    await PluginCommands.Toast.Hide(plugin, { key: 'toast-density' });
                }
            });
        }

        return {
            model,
            modelProperties,
            unitcell,
            structure,
            structureProperties,
            representation
        };
    }
});

/**
 * Hides the '[Focus] Surroundings' component (selection + its representations); it can still be shown from the UI.
 * The component is created asynchronously by the StructureFocusRepresentation behavior once focus is set, so if
 * it doesn't exist yet, it is hidden right after the state update that creates it has finished.
 */
function hideFocusSurroundings(plugin: PluginContext) {
    const state = plugin.state.data;
    const hide = () => {
        const cells = state.select(StateSelection.Generators.root.subtree().withTag(StructureFocusRepresentationTags.SurrSel));
        for (const cell of cells) setSubtreeVisibility(state, cell.transform.ref, true);
        return cells.length > 0;
    };
    if (hide()) return;
    const sub = state.events.changed.subscribe(() => {
        if (hide()) sub.unsubscribe();
    });
}

function checkPlddtColorTheme(structure: StructureObject | undefined, plddt: 'on' | 'single-chain' | 'off') {
    if (!structure?.data) return false;
    if (plddt === 'off') return false;
    if (plddt === 'single-chain' && structure.data?.polymerUnitCount !== 1) return false;
    return structure.data.models.some(m => QualityAssessment.isApplicable(m, 'pLDDT'));
}

function determineAssemblyId(traj: any, p: MotifProps) {
    // nothing to do if assembly is known
    if (p.assemblyId && p.assemblyId !== '' && p.assemblyId !== '0') return;

    // set of provided [structOperId, labelAsymId] combinations
    const ids = p.targets.map(t => [t.structOperId || '1', t.labelAsymId!]).filter((x, i, a) => a.indexOf(x) === i);
    try {
        const pdbx_struct_assembly_gen = traj.obj.data.representative.sourceData.data.frame.categories.pdbx_struct_assembly_gen;
        // find first assembly that contains all requested structOperIds - if multiple, the first will be returned
        const assemblyId = firstMatchingAssemblyId(pdbx_struct_assembly_gen, ids);
        if (assemblyId) {
            Object.assign(p, { assemblyId: assemblyId });
            return;
        }
    } catch (error) {
        console.warn(error);
    }
    // default to model coordinates if error or legitimately not found
    console.warn(`Could not auto-detect assembly-of-interest. Defaulting to model coordinates and dropping "structOperId" values`);
    Object.assign(p, { assemblyId: undefined });
    Object.assign(p, { targets: p.targets.map(({ structOperId, ...rest }) => rest) });
}

/** Load the first assembly that contains the target chain, or the model if there is none. */
function determineCoordinationAssemblyId(traj: any, p: CoordinationGeometryProps) {
    const labelAsymId = p.target?.labelAsymId;
    if (!labelAsymId) return;
    try {
        const pdbx_struct_assembly_gen = traj.obj.data.representative.sourceData.data.frame.categories.pdbx_struct_assembly_gen;
        p.assemblyId = firstMatchingAssemblyId(pdbx_struct_assembly_gen, [[p.target!.structOperId || '1', labelAsymId]]);
    } catch (error) {
        console.warn(error);
        p.assemblyId = undefined;
    }
}

async function initVolumeStreaming(plugin: PluginContext, structure: StructureObject, props?: { overrideRadius?: number, hiddenChannels: string[], wireframe?: boolean }) {
    if (!structure?.cell?.parent) return;

    const volumeRoot = StateSelection.findTagInSubtree(structure.cell.parent.tree, structure.cell.transform.ref, VolumeStreaming.RootTag);
    if (!volumeRoot) {
        const state = plugin.state.data;
        const params = PD.getDefaultValues(InitVolumeStreaming.definition.params!(structure.obj!, plugin));
        // RO-4085: allow switching to wireframe
        if (props?.wireframe) {
            params.options.channelParams['em'] = { wireframe: true };
            params.options.channelParams['2fo-fc'] = { wireframe: true };
            params.options.channelParams['fo-fc(+ve)'] = { wireframe: true };
            params.options.channelParams['fo-fc(-ve)'] = { wireframe: true };
        }
        await plugin.runTask(state.applyAction(InitVolumeStreaming, params, structure.ref));

        // RO-2751: allow to specify radius of shown density
        if (props?.overrideRadius !== void 0) {
            const { params, transform } = state.select(StateSelection.Generators.ofType(VolumeStreaming))[0];

            const p = params?.values;
            (p.entry.params.view.params as any).radius = props.overrideRadius;

            await state.build().to(transform.ref).update(p).commit();
        }
        // RO-2751: hide all but 2Fo-Fc map
        if (props?.hiddenChannels?.length) {
            const cells = state.select(StateSelection.Generators.ofTransformer(VolumeStreamingVisual));
            for (const cell of cells) {
                if (props.hiddenChannels.indexOf(cell.obj!.tags![0]) !== -1) {
                    setSubtreeVisibility(state, cell.transform.ref, true);
                }
            }
        }
    }

    ViewerState(plugin).collapsed.next({
        ...ViewerState(plugin).collapsed.value,
        volume: false
    });
}

