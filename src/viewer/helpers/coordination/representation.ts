/**
 * Copyright (c) 2026 mol* contributors, licensed under MIT, See LICENSE file for more info.
 *
 * @author Yana Rose <yana.rose@rcsb.org>
 */

import { Vec3 } from 'molstar/lib/mol-math/linear-algebra';
import { convexHull } from 'molstar/lib/mol-math/geometry/convex-hull';
import { Structure, StructureElement, Unit } from 'molstar/lib/mol-model/structure';
import { BondType, ElementSymbol } from 'molstar/lib/mol-model/structure/model/types';
import { getElementIdx, MetalsSet } from 'molstar/lib/mol-model/structure/structure/unit/bonds/common';
import { ComponentBond } from 'molstar/lib/mol-model-formats/structure/property/bonds/chem_comp';
import { Interval, OrderedSet, SortedArray } from 'molstar/lib/mol-data/int';
import { EmptyLoci, Loci } from 'molstar/lib/mol-model/loci';
import { MeshBuilder } from 'molstar/lib/mol-geo/geometry/mesh/mesh-builder';
import { Mesh } from 'molstar/lib/mol-geo/geometry/mesh/mesh';
import { LocationIterator } from 'molstar/lib/mol-geo/util/location-iterator';
import { PickingId } from 'molstar/lib/mol-geo/geometry/picking';
import { BaseGeometry } from 'molstar/lib/mol-geo/geometry/base';
import { ParamDefinition as PD } from 'molstar/lib/mol-util/param-definition';
import { VisualContext } from 'molstar/lib/mol-repr/visual';
import { Theme } from 'molstar/lib/mol-theme/theme';
import { ComplexMeshParams, ComplexMeshVisual } from 'molstar/lib/mol-repr/structure/complex-visual';
import { ComplexRepresentation } from 'molstar/lib/mol-repr/structure/complex-representation';
import { ComplexVisual, StructureRepresentation, StructureRepresentationProvider, StructureRepresentationStateBuilder } from 'molstar/lib/mol-repr/structure/representation';
import { Representation, RepresentationContext, RepresentationParamsGetter } from 'molstar/lib/mol-repr/representation';

/**
 * Coordination geometry of metal atoms, drawn from the metal's non-hydrogen, non-metal ligands (metal-metal bonds are
 * excluded) as defined by the metal coordination records of the file: `_struct_conn` 'metalc' (inter-residue) and
 * `chem_comp_bond` (intra-residue; if missing, Mol*'s distance-based bonds within the metal's residue). Unlike Mol*'s
 * 'polyhedron' representation, planar geometries and fewer than 4 ligands are supported:
 * - 2 ligands: triangle formed by the metal and both ligands (nothing for linear geometry)
 * - coplanar ligands: polygon formed by the ligands if the metal lies in their plane (trigonal/square planar),
 *   otherwise the pyramid with the metal as apex (e.g. trigonal pyramidal)
 * - other ligands: convex hull of the ligands if it encloses the metal (polyhedron), otherwise the convex hull of
 *   the metal and the ligands, e.g. when ligands are missing from the model
 * - hapto ligands (3+ ligand atoms bonded to each other, e.g. Cp rings): a cone each, with the metal as apex, while the
 *   remaining ligands follow the rules above (e.g. sandwich: hourglass, piano stool: cone + pyramid of the legs)
 */

export type MetalSite = {
    unit: Unit.Atomic
    /** index into `unit.elements` */
    index: StructureElement.UnitIndex
    ligands: StructureElement.Location[]
    /** pairs of indices into `ligands` of atoms of the same residue covalently bonded to each other (hapto ligands) */
    ligandBonds: [number, number][]
}

/**
 * Metal coordination bond given in the file: `_struct_conn` 'metalc' records (inter-residue) or `chem_comp_bond`
 * entries involving a metal (intra-residue, flagged as metal coordination by Mol*). Bonds computed from distances
 * are ignored, except as a fallback for intra-residue bonds, see `getLigands`.
 */
function isCoordinationBond(flag: BondType.Flag) {
    return BondType.is(flag, BondType.Flag.MetallicCoordination) && !BondType.is(flag, BondType.Flag.Computed);
}

function isComputedCoordinationBond(flag: BondType.Flag) {
    return BondType.is(flag, BondType.Flag.MetallicCoordination) && BondType.is(flag, BondType.Flag.Computed);
}

/**
 * Metals as in Mol*'s bond computation, which flags their bonds as metal coordination. Unlike `isMetal`, includes
 * Al (e.g. AlF4 in 6K7K).
 */
export function isCoordinationMetal(symbol: ElementSymbol) {
    return MetalsSet.has(getElementIdx(symbol));
}

/** Ligand atoms are non-hydrogen, non-metal atoms: metal-metal bonds (e.g. Cu-Cu in CUA) are not coordination. */
function isLigandAtom(unit: Unit.Atomic, index: StructureElement.UnitIndex) {
    const symbol = unit.model.atomicHierarchy.atoms.type_symbol.value(unit.elements[index]);
    return symbol !== 'H' && !isCoordinationMetal(symbol);
}

/** True if the file has no `chem_comp_bond` entries for the component of the given atom. */
function lacksComponentBonds(unit: Unit.Atomic, index: StructureElement.UnitIndex) {
    const { model } = unit;
    const compId = model.atomicHierarchy.atoms.label_comp_id.value(unit.elements[index]);
    return !ComponentBond.Provider.get(model)?.entries.has(compId);
}

/**
 * Non-hydrogen, non-metal atoms coordinating the given metal atom, see `isCoordinationBond`. If the file has no
 * `chem_comp_bond` entries for the metal's component (e.g. SF4), the intra-residue bonds computed by Mol* from
 * distances are used instead.
 */
function getLigands(structure: Structure, unit: Unit.Atomic, index: StructureElement.UnitIndex) {
    const ligands: StructureElement.Location[] = [];
    const { offset, b, edgeProps: { flags } } = unit.bonds;
    const { residueIndex, elements } = unit;
    let fallback: boolean | undefined; // lazily evaluated
    for (let i = offset[index], il = offset[index + 1]; i < il; ++i) {
        const j = b[i] as StructureElement.UnitIndex;
        if (!isLigandAtom(unit, j)) continue;
        let isLigand = isCoordinationBond(flags[i]);
        if (!isLigand && isComputedCoordinationBond(flags[i])
            && residueIndex[elements[j]] === residueIndex[elements[index]]) {
            if (fallback === undefined) fallback = lacksComponentBonds(unit, index);
            isLigand = fallback;
        }
        if (isLigand) ligands.push(StructureElement.Location.create(structure, unit, elements[j]));
    }
    const { interUnitBonds } = structure;
    for (const e of interUnitBonds.getEdgeIndices(index, unit.id)) {
        const bond = interUnitBonds.edges[e];
        const unitB = structure.unitMap.get(bond.unitB);
        if (!Unit.isAtomic(unitB)) continue;
        if (isCoordinationBond(bond.props.flag) && isLigandAtom(unitB, bond.indexB)) ligands.push(StructureElement.Location.create(structure, unitB, unitB.elements[bond.indexB]));
    }
    return ligands;
}

/**
 * Ligands of a single conformer: the metal's alternate location, or if it has none, the first one among the ligands
 * (e.g. 'A'). Ligands without alternate location are kept. Otherwise both positions of a ligand atom with
 * alternate locations (e.g. a Cys SG) would be vertices of the geometry.
 */
function selectAltLoc(unit: Unit.Atomic, index: StructureElement.UnitIndex, ligands: StructureElement.Location[]) {
    const altId = (u: Unit, e: StructureElement.Location['element']) => (u as Unit.Atomic).model.atomicHierarchy.atoms.label_alt_id.value(e);
    let alt = altId(unit, unit.elements[index]);
    if (!alt) {
        for (const l of ligands) {
            const a = altId(l.unit, l.element);
            if (a && (!alt || a < alt)) alt = a;
        }
    }
    if (!alt) return ligands;
    return ligands.filter(l => {
        const a = altId(l.unit, l.element);
        return !a || a === alt;
    });
}

/**
 * Pairs of indices into `ligands` of atoms of the same residue covalently bonded to each other according to the file
 * (`chem_comp_bond`), e.g. the carbons of a Cp ring. Bonds between residues (e.g. `_struct_conn` 'covale' between
 * two donor atoms) and bonds computed from distances are ignored.
 */
function getLigandBonds(ligands: StructureElement.Location[]) {
    const bonds: [number, number][] = [];
    const indices = ligands.map(l => SortedArray.indexOf(l.unit.elements, l.element) as StructureElement.UnitIndex);
    for (let i = 0; i < ligands.length; ++i) {
        for (let j = i + 1; j < ligands.length; ++j) {
            const a = ligands[i], b = ligands[j];
            if (a.unit !== b.unit) continue;
            const unit = a.unit as Unit.Atomic;
            if (unit.residueIndex[a.element] !== unit.residueIndex[b.element]) continue;
            const e = unit.bonds.getDirectedEdgeIndex(indices[i], indices[j]);
            if (e < 0) continue;
            const flag = unit.bonds.edgeProps.flags[e];
            if (BondType.isCovalent(flag) && !BondType.is(flag, BondType.Flag.Computed)) bonds.push([i, j]);
        }
    }
    return bonds;
}

/**
 * Metal atoms of `subset` (a substructure of `structure`, by default `structure.child`) with `min..max` heavy-atom
 * ligands. Ligands are taken from the whole `structure`, so with a parent structure protein atoms are included.
 */
export function getMetalSites(structure: Structure, minCoordination: number, maxCoordination: number, subset: Structure = structure.child ?? structure): MetalSite[] {
    const sites: MetalSite[] = [];
    for (const u of subset.units) {
        const unit = structure.unitMap.get(u.id);
        if (!unit || !Unit.isAtomic(unit)) continue;
        const { type_symbol } = unit.model.atomicHierarchy.atoms;
        for (let i = 0, il = u.elements.length; i < il; ++i) {
            const element = u.elements[i];
            if (!isCoordinationMetal(type_symbol.value(element))) continue;
            const index = SortedArray.indexOf(unit.elements, element) as StructureElement.UnitIndex;
            if (index < 0) continue;
            const ligands = selectAltLoc(unit, index, getLigands(structure, unit, index));
            if (ligands.length < minCoordination || ligands.length > maxCoordination) continue;
            sites.push({ unit, index, ligands, ligandBonds: getLigandBonds(ligands) });
        }
    }
    return sites;
}

function position(l: { unit: Unit, element: StructureElement.Location['element'] }) {
    return l.unit.conformation.position(l.element, Vec3());
}

const _centroid = Vec3(), _normal = Vec3(), _u = Vec3(), _v = Vec3(), _d = Vec3(), _a = Vec3(), _b = Vec3();

/** Adds the triangle with both windings, so that a flat geometry is rendered from both sides. */
function addTwoSidedTriangle(state: MeshBuilder.State, a: Vec3, b: Vec3, c: Vec3) {
    MeshBuilder.addTriangle(state, a, b, c);
    MeshBuilder.addTriangle(state, a, c, b);
}

/**
 * Sets `_centroid` and the unit `_normal` of the plane through `positions` (normal: largest cross product of
 * centroid-relative vectors). Returns false if the positions are collinear.
 */
function setPlane(positions: Vec3[]) {
    const n = positions.length;
    Vec3.set(_centroid, 0, 0, 0);
    for (const p of positions) Vec3.add(_centroid, _centroid, p);
    Vec3.scale(_centroid, _centroid, 1 / n);

    let best = 0;
    for (let i = 0; i < n; ++i) {
        for (let j = i + 1; j < n; ++j) {
            Vec3.cross(_d, Vec3.sub(_a, positions[i], _centroid), Vec3.sub(_b, positions[j], _centroid));
            const l = Vec3.squaredMagnitude(_d);
            if (l > best) { best = l; Vec3.copy(_normal, _d); }
        }
    }
    if (best < 1e-6) return false;
    Vec3.normalize(_normal, _normal);
    return true;
}

/** Distance of `p` from the plane set by `setPlane`. */
function distanceToPlane(p: Vec3) {
    return Math.abs(Vec3.dot(Vec3.sub(_d, p, _centroid), _normal));
}

/** Adds the convex polygon through (nearly) coplanar `positions` as a triangle fan around their centroid. */
function addPolygon(state: MeshBuilder.State, positions: Vec3[]) {
    const n = positions.length;
    if (!setPlane(positions)) return; // collinear, e.g. linear coordination

    if (n === 3) {
        addTwoSidedTriangle(state, positions[0], positions[1], positions[2]);
        return;
    }

    // order vertices by angle in the plane
    Vec3.normalize(_u, Vec3.sub(_u, positions[0], _centroid));
    Vec3.cross(_v, _normal, _u);
    const order = positions.map((p, i) => {
        Vec3.sub(_d, p, _centroid);
        return { i, angle: Math.atan2(Vec3.dot(_d, _v), Vec3.dot(_d, _u)) };
    }).sort((x, y) => x.angle - y.angle).map(x => x.i);
    for (let k = 0; k < n; ++k) {
        addTwoSidedTriangle(state, _centroid, positions[order[k]], positions[order[(k + 1) % n]]);
    }
}

/**
 * Distance tolerance (Å): ligands within it of their common plane are coplanar, a metal within it of that plane
 * lies in the plane, and a metal within it outside the ligands' convex hull is enclosed by them.
 */
const PlanarityTolerance = 0.25;

/** Adds the closed convex hull of `positions`; returns false if it is degenerate (fewer than 4 non-coplanar points). */
function addHull(state: MeshBuilder.State, positions: Vec3[]) {
    const { indices } = convexHull(positions);
    for (let i = 0; i < indices.length; i += 3) {
        MeshBuilder.addTriangle(state, positions[indices[i]], positions[indices[i + 1]], positions[indices[i + 2]]);
    }
    return indices.length > 0;
}

/** Largest signed distance of `p` from the (outward oriented) faces of a convex hull; > 0 if `p` is outside. */
function distanceOutsideHull(p: Vec3, positions: Vec3[], indices: ArrayLike<number>) {
    let max = -Infinity;
    for (let i = 0; i < indices.length; i += 3) {
        const a = positions[indices[i]];
        Vec3.cross(_normal, Vec3.sub(_a, positions[indices[i + 1]], a), Vec3.sub(_b, positions[indices[i + 2]], a));
        const l = Vec3.magnitude(_normal);
        if (l < 1e-6) continue;
        max = Math.max(max, Vec3.dot(Vec3.sub(_d, p, a), _normal) / l);
    }
    return max;
}

/** Min number of ligand atoms bonded to each other to form a hapto ligand drawn as a cone (η3 allyl and up). */
const MinHaptoAtoms = 3;

/**
 * Ligand atoms grouped by the covalent bonds between them: `hapto` lists groups of `MinHaptoAtoms`+ bonded atoms
 * (e.g. the 5 C of a Cp ring), `donors` the other atoms, including side-on (η2) pairs, which are drawn as two
 * vertices of the geometry.
 */
function groupLigands(n: number, bonds: [number, number][]) {
    const parent = Array.from({ length: n }, (_, i) => i);
    const find = (i: number): number => parent[i] === i ? i : (parent[i] = find(parent[i]));
    for (const [i, j] of bonds) parent[find(i)] = find(j);
    const groups = new Map<number, number[]>();
    for (let i = 0; i < n; ++i) {
        const root = find(i);
        if (!groups.has(root)) groups.set(root, []);
        groups.get(root)!.push(i);
    }
    const hapto: number[][] = [], donors: number[] = [];
    groups.forEach(g => g.length >= MinHaptoAtoms ? hapto.push(g) : donors.push(...g));
    return { hapto, donors };
}

/**
 * The metal is a vertex of the geometry unless it lies in the plane of coplanar ligands (e.g. trigonal or square
 * planar) or is enclosed by the polyhedron of the ligands (e.g. tetrahedral, octahedral). Otherwise, e.g. if ligands
 * are missing from the model, it is the apex of a pyramid over the ligands or a vertex of their joint hull.
 */
function addDonors(state: MeshBuilder.State, metal: Vec3, ligands: Vec3[]) {
    if (ligands.length < 2) return;
    if (ligands.length >= 3 && setPlane(ligands)) {
        let coplanar = true;
        for (const l of ligands) {
            if (distanceToPlane(l) > PlanarityTolerance) { coplanar = false; break; }
        }
        if (coplanar) {
            // planar polygon if the metal is in the ligand plane, otherwise pyramid with the metal as apex
            if (distanceToPlane(metal) <= PlanarityTolerance) addPolygon(state, ligands);
            else if (!addHull(state, [metal, ...ligands])) addPolygon(state, ligands);
            return;
        }
        // polyhedron of the ligands if it encloses the metal, otherwise the hull including the metal
        const { indices } = convexHull(ligands);
        if (indices.length > 0 && distanceOutsideHull(metal, ligands, indices) <= PlanarityTolerance) {
            for (let i = 0; i < indices.length; i += 3) {
                MeshBuilder.addTriangle(state, ligands[indices[i]], ligands[indices[i + 1]], ligands[indices[i + 2]]);
            }
            return;
        }
        if (addHull(state, [metal, ...ligands])) return;
    }
    // 2 ligands, or collinear ligands: flat polygon through the metal (nothing if the metal is collinear too)
    addPolygon(state, [metal, ...ligands]);
}

/**
 * Hapto ligands (3+ ligand atoms bonded to each other, e.g. Cp or arene rings, allyl) are drawn each as a cone with
 * the metal as apex, closed by the ligand atoms, so that a sandwich looks like an hourglass.
 * The remaining donor atoms form the geometry described in `addDonors`, e.g. the legs of a piano stool.
 */
function addSite(state: MeshBuilder.State, site: MetalSite) {
    const metal = position({ unit: site.unit, element: site.unit.elements[site.index] });
    const ligands = site.ligands.map(position);
    const { hapto, donors } = groupLigands(ligands.length, site.ligandBonds);
    for (const group of hapto) {
        const cone = [metal, ...group.map(i => ligands[i])];
        if (!addHull(state, cone)) addPolygon(state, cone);
    }
    addDonors(state, metal, donors.map(i => ligands[i]));
}

export const CoordinationGeometryMeshParams = {
    ...ComplexMeshParams,
    // planar geometries have no inside: show both faces in the normal color
    doubleSided: PD.Boolean(true, BaseGeometry.CustomQualityParamInfo),
    interior: { ...ComplexMeshParams.interior, defaultValue: { ...ComplexMeshParams.interior.defaultValue, colorStrength: 0 } },
    minCoordination: PD.Numeric(2, { min: 2, max: 12, step: 1 }, { description: 'Minimum number of coordinating atoms' }),
    maxCoordination: PD.Numeric(12, { min: 2, max: 24, step: 1 }, { description: 'Maximum number of coordinating atoms' }),
};
export type CoordinationGeometryMeshParams = typeof CoordinationGeometryMeshParams

const sitesCache = new WeakMap<Structure, { key: string, sites: MetalSite[] }>();
function getSites(structure: Structure, props: PD.Values<CoordinationGeometryMeshParams>) {
    const key = `${props.minCoordination}-${props.maxCoordination}`;
    const cached = sitesCache.get(structure);
    if (cached?.key === key) return cached.sites;
    const sites = getMetalSites(structure, props.minCoordination, props.maxCoordination);
    sitesCache.set(structure, { key, sites });
    return sites;
}

function createCoordinationGeometryMesh(ctx: VisualContext, structure: Structure, theme: Theme, props: PD.Values<CoordinationGeometryMeshParams>, mesh?: Mesh) {
    const sites = getSites(structure, props);
    const count = sites.length * 8;
    const state = MeshBuilder.createState(count, count / 2, mesh);
    for (let i = 0; i < sites.length; ++i) {
        state.currentGroup = i;
        addSite(state, sites[i]);
    }
    return MeshBuilder.getMesh(state);
}

function CoordinationGeometryMeshVisual(materialId: number): ComplexVisual<CoordinationGeometryMeshParams> {
    // getLoci/eachLocation don't receive props, keep the ones used to create the geometry
    let props = PD.getDefaultValues(CoordinationGeometryMeshParams);

    return ComplexMeshVisual<CoordinationGeometryMeshParams>({
        defaultProps: props,
        createGeometry: (ctx, structure, theme, p, mesh) => {
            props = p;
            return createCoordinationGeometryMesh(ctx, structure, theme, p, mesh);
        },
        createLocationIterator: (structure, p) => {
            const sites = getSites(structure, p);
            const location = StructureElement.Location.create(structure);
            return LocationIterator(sites.length, 1, 1, (groupIndex: number) => {
                const site = sites[groupIndex];
                if (site) {
                    location.unit = site.unit;
                    location.element = site.unit.elements[site.index];
                }
                return location;
            }, true);
        },
        getLoci: (pickingId: PickingId, structure: Structure, id: number): Loci => {
            const { objectId, groupId } = pickingId;
            if (id !== objectId) return EmptyLoci;
            const site = getSites(structure, props)[groupId];
            if (!site) return Structure.Loci(structure);
            return StructureElement.Loci(structure, [{ unit: site.unit, indices: OrderedSet.ofSingleton(site.index) }]);
        },
        eachLocation: (loci: Loci, structure: Structure, apply: (interval: Interval) => boolean) => {
            if (!StructureElement.Loci.is(loci) || !Structure.areEquivalent(loci.structure, structure)) return false;
            const sites = getSites(structure, props);
            let changed = false;
            for (const { unit, indices } of loci.elements) {
                for (let i = 0; i < sites.length; ++i) {
                    if (sites[i].unit.id === unit.id && OrderedSet.has(indices, sites[i].index)) {
                        if (apply(Interval.ofSingleton(i))) changed = true;
                    }
                }
            }
            return changed;
        },
        setUpdateState: (state, newProps, currentProps) => {
            state.createGeometry = newProps.minCoordination !== currentProps.minCoordination
                || newProps.maxCoordination !== currentProps.maxCoordination;
        }
    }, materialId);
}

const CoordinationGeometryVisuals = {
    'coordination-geometry-mesh': (ctx: RepresentationContext, getParams: RepresentationParamsGetter<Structure, CoordinationGeometryMeshParams>) => ComplexRepresentation('Coordination Geometry mesh', ctx, getParams, CoordinationGeometryMeshVisual),
};

export const CoordinationGeometryParams = {
    ...CoordinationGeometryMeshParams,
    visuals: PD.MultiSelect(['coordination-geometry-mesh'], PD.objectToOptions(CoordinationGeometryVisuals)),
};
export type CoordinationGeometryParams = typeof CoordinationGeometryParams

export function CoordinationGeometryRepresentation(ctx: RepresentationContext, getParams: RepresentationParamsGetter<Structure, CoordinationGeometryParams>): StructureRepresentation<CoordinationGeometryParams> {
    return Representation.createMulti('Coordination Geometry', ctx, getParams, StructureRepresentationStateBuilder, CoordinationGeometryVisuals as unknown as Representation.Def<Structure, CoordinationGeometryParams>);
}

export const CoordinationGeometryRepresentationProvider = StructureRepresentationProvider({
    name: 'coordination-geometry',
    label: 'Coordination Geometry',
    description: 'Displays the coordination geometry of metal atoms (2+ ligands): triangles, planar polygons and polyhedra.',
    factory: CoordinationGeometryRepresentation,
    getParams: () => CoordinationGeometryParams,
    defaultValues: PD.getDefaultValues(CoordinationGeometryParams),
    defaultColorTheme: { name: 'element-symbol' },
    defaultSizeTheme: { name: 'uniform' },
    isApplicable: (structure: Structure) => structure.elementCount > 0,
    getData: (structure: Structure, props: PD.Values<CoordinationGeometryParams>) => props.includeParent ? structure.asParent() : structure,
    mustRecreate: (oldProps: PD.Values<CoordinationGeometryParams>, newProps: PD.Values<CoordinationGeometryParams>) => oldProps.includeParent !== newProps.includeParent,
});
