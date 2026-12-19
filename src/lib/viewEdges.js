/** @import { ViewDependency } from './parser/types.js' */
import { MarkerType } from '@xyflow/svelte';

/** Stroke for view dependency edges: dotted, unlike FK edges (solid) and dashed relation rules. */
export const VIEW_DEPENDENCY_STYLE = 'stroke-dasharray: 2 4';

/**
 * Handles for an edge drawn between node centres (arrows, view dependencies):
 * out of the side facing the target, into the side facing the source.
 * @param {{ x: number, y: number } | undefined} sourcePos
 * @param {{ x: number, y: number } | undefined} targetPos
 * @returns {{ sourceHandle: string, targetHandle: string }}
 */
export function getCenterHandles(sourcePos, targetPos) {
	const dx = (targetPos?.x ?? 0) - (sourcePos?.x ?? 0);
	return dx >= 0
		? { sourceHandle: 'right-center-source', targetHandle: 'left-center-target' }
		: { sourceHandle: 'left-center-source', targetHandle: 'right-center-target' };
}

/**
 * One edge per view dependency whose view and source are both on the canvas,
 * from the view to the relation it reads.
 * @param {ViewDependency[]} dependencies
 * @param {Map<string, { x: number, y: number }>} positionMap - Positions of the nodes on the canvas
 * @param {{ markerColor: string | undefined, edgeStyle: string }} options
 */
export function buildViewDependencyEdges(dependencies, positionMap, { markerColor, edgeStyle }) {
	return dependencies
		.filter((dep) => positionMap.has(dep.view) && positionMap.has(dep.source))
		.map((dep) => ({
			id: `view-dependency:${dep.view}->${dep.source}`,
			source: dep.view,
			target: dep.source,
			...getCenterHandles(positionMap.get(dep.view), positionMap.get(dep.source)),
			type: 'tooltip',
			style: VIEW_DEPENDENCY_STYLE,
			markerEnd: { type: MarkerType.ArrowClosed, width: 50, height: 50, color: markerColor },
			data: { edgeStyle, customMarkerColor: undefined, isViewDependency: true, centerHandles: true }
		}));
}
