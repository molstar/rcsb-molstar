/**
 * Copyright (c) 2026 mol* contributors, licensed under MIT, See LICENSE file for more info.
 *
 * @author Yana Rose <yana.rose@rcsb.org>
 */

import { PluginStateTransform, PluginStateObject as SO } from 'molstar/lib/mol-plugin-state/objects';
import { PluginContext } from 'molstar/lib/mol-plugin/context';
import { StateTransformer } from 'molstar/lib/mol-state';
import { Task } from 'molstar/lib/mol-task';
import { OrderedSet } from 'molstar/lib/mol-data/int';
import { Structure, StructureElement, Unit } from 'molstar/lib/mol-model/structure';
import { DistanceData, DistanceParams, DistanceRepresentation } from 'molstar/lib/mol-repr/shape/loci/distance';
import { ParamDefinition as PD } from 'molstar/lib/mol-util/param-definition';
import { CoordinationGeometryParams, getMetalSites } from './representation';

function elementLoci(structure: Structure, unit: Unit, element: StructureElement.Location['element']) {
    const index = OrderedSet.indexOf(unit.elements, element) as StructureElement.UnitIndex;
    return StructureElement.Loci(structure, [{ unit, indices: OrderedSet.ofSingleton(index) }]);
}

/**
 * Metal bonds (metal - coordinating atom) of the metal atoms in `metals`, a substructure of `structure`, as used by
 * the 'coordination-geometry' representation, including metals with a single ligand.
 */
export function getMetalBondDistances(structure: Structure, metals: Structure): DistanceData {
    const pairs: DistanceData['pairs'] = [];
    for (const site of getMetalSites(structure, 1, CoordinationGeometryParams.maxCoordination.defaultValue, metals)) {
        const metal = elementLoci(structure, site.unit, site.unit.elements[site.index]);
        for (const l of site.ligands) {
            pairs.push({ loci: [metal, elementLoci(structure, l.unit, l.element)] });
        }
    }
    return { pairs };
}

function getData(plugin: PluginContext, metals: Structure) {
    const parent = plugin.helpers.substructureParent.get(metals)?.obj?.data ?? metals.root;
    return getMetalBondDistances(parent, metals);
}

/** Distance labels (and optionally dashed lines) of the metal bonds of the metal atoms in a structure component. */
export type CoordinationDistances3D = typeof CoordinationDistances3D
export const CoordinationDistances3D = PluginStateTransform.BuiltIn({
    name: 'rcsb-coordination-distances-3d',
    display: { name: 'Metal Bond Distances', description: 'Distances between metal atoms and their coordinating atoms.' },
    from: SO.Molecule.Structure,
    to: SO.Shape.Representation3D,
    params: () => ({
        ...DistanceParams,
        visuals: PD.MultiSelect(['text'], DistanceParams.visuals.options),
    })
})({
    canAutoUpdate() {
        return true;
    },
    apply({ a, params }, plugin: PluginContext) {
        return Task.create('Metal Bond Distances', async ctx => {
            const data = getData(plugin, a.data);
            const repr = DistanceRepresentation({ webgl: plugin.canvas3d?.webgl, ...plugin.representation.structure.themes }, () => DistanceParams);
            await repr.createOrUpdate(params, data).runInContext(ctx);
            return new SO.Shape.Representation3D({ repr, sourceData: data }, { label: 'Metal Bond Distances' });
        });
    },
    update({ a, b, newParams }, plugin: PluginContext) {
        return Task.create('Metal Bond Distances', async ctx => {
            const data = getData(plugin, a.data);
            await b.data.repr.createOrUpdate({ ...b.data.repr.props, ...newParams }, data).runInContext(ctx);
            b.data.sourceData = data;
            return StateTransformer.UpdateResult.Updated;
        });
    },
});
