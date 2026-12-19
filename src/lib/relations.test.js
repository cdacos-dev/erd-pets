import { describe, it, expect } from 'vitest';
import { isView, relationNoun, describeRelationCounts } from './relations.js';
import { buildViewDependencyEdges, getCenterHandles } from './viewEdges.js';

describe('relations', () => {
	it('tells views from tables, a missing kind being a table', () => {
		expect([{}, { kind: 'table' }, { kind: 'view' }, { kind: 'materialized_view' }].map(isView)).toEqual([false, false, true, true]);
		expect([undefined, { kind: 'view' }, { kind: 'materialized_view' }].map(relationNoun)).toEqual(['table', 'view', 'materialized view']);
	});

	it('counts tables and views', () => {
		expect(describeRelationCounts([{}, {}])).toBe('2 tables');
		expect(describeRelationCounts([{}, { kind: 'view' }])).toBe('1 table and 1 view');
		expect(describeRelationCounts([{ kind: 'view' }, { kind: 'materialized_view' }])).toBe('0 tables and 2 views');
	});
});

describe('view dependency edges', () => {
	const positions = new Map([
		['public.v', { x: 500, y: 0 }],
		['public.t', { x: 0, y: 0 }]
	]);

	it('draws an edge only when both ends are on the canvas', () => {
		const edges = buildViewDependencyEdges(
			[
				{ view: 'public.v', source: 'public.t' },
				{ view: 'public.v', source: 'public.hidden' }
			],
			positions,
			{ markerColor: undefined, edgeStyle: 'smoothstep' }
		);
		expect(edges.map((e) => [e.id, e.source, e.target, e.sourceHandle, e.targetHandle])).toEqual([
			['view-dependency:public.v->public.t', 'public.v', 'public.t', 'left-center-source', 'right-center-target']
		]);
		expect(edges[0].data).toMatchObject({ isViewDependency: true, centerHandles: true, edgeStyle: 'smoothstep' });
	});

	it('picks the facing sides', () => {
		expect(getCenterHandles({ x: 0, y: 0 }, { x: 10, y: 0 })).toEqual({ sourceHandle: 'right-center-source', targetHandle: 'left-center-target' });
		expect(getCenterHandles({ x: 10, y: 0 }, { x: 0, y: 0 })).toEqual({ sourceHandle: 'left-center-source', targetHandle: 'right-center-target' });
	});
});
