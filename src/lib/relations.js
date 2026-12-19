/** @import { Table } from './parser/types.js' */

/**
 * Whether a relation is a view (plain or materialized).
 * @param {Pick<Table, 'kind'> | undefined | null} relation
 * @returns {boolean}
 */
export function isView(relation) {
	return relation?.kind === 'view' || relation?.kind === 'materialized_view';
}

/**
 * Lower-case noun for a relation's kind: "table", "view" or "materialized view".
 * @param {Pick<Table, 'kind'> | undefined | null} relation
 * @returns {string}
 */
export function relationNoun(relation) {
	if (relation?.kind === 'materialized_view') return 'materialized view';
	if (relation?.kind === 'view') return 'view';
	return 'table';
}

/**
 * Count phrase for a set of relations: "12 tables", "12 tables and 3 views".
 * Materialized views count as views.
 * @param {Pick<Table, 'kind'>[]} relations
 * @returns {string}
 */
export function describeRelationCounts(relations) {
	const views = relations.filter(isView).length;
	const tables = relations.length - views;
	const phrase = (/** @type {number} */ n, /** @type {string} */ noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;
	return views === 0 ? phrase(tables, 'table') : `${phrase(tables, 'table')} and ${phrase(views, 'view')}`;
}
