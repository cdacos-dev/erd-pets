/** @import { Token, Table, Column, ParseError, ViewDependency } from './types.js' */
/** @import { TokenStream } from './tokenizer.js' */

/**
 * CREATE [MATERIALIZED] VIEW support.
 *
 * A view is shown as a node like a table. Its columns are the output columns of its
 * query, named the way PostgreSQL names them (an alias, else FigureColname's rules:
 * a column reference's last field, a function's name, `case`, `exists`, `?column?`...).
 * A column's type is filled in only where it is certain: a plain column reference to
 * a relation defined in the same SQL, or an explicit cast. Everything else is ''.
 *
 * Its dependencies are the relations its query reads from (FROM and JOIN items at any
 * depth: CTEs, subqueries, EXISTS, scalar subqueries), so the diagram can draw them.
 */

/**
 * @typedef {Object} PendingView
 * @property {Table} table - The node; its columns are filled in by analyzeViews
 * @property {string[] | null} columnAliases - CREATE VIEW name (a, b, ...) list
 * @property {boolean} recursive
 * @property {Token[]} body - The query's tokens (after AS, without the trailing options)
 * @property {number} line
 */

/**
 * @typedef {Object} RangeEntry - A FROM item visible to column references
 * @property {string | null} alias
 * @property {string | null} qualifiedName - Set for a relation reference
 * @property {Column[] | null} columns - null when unknown (a function, an undefined relation)
 */

/**
 * @typedef {Object} Scope
 * @property {Scope | null} parent - The enclosing query level (correlated references)
 * @property {Map<string, Column[]>} ctes
 * @property {RangeEntry[]} entries
 * @property {{ label: string, columns: Column[] | null }[]} fromItems - Top-level FROM items, for `*`
 */

/**
 * @typedef {Object} Figure - What PostgreSQL would call an unaliased output column
 * @property {string | null} name
 * @property {number} strength - FigureColname's strength: 2 = a real name, 1 = a fallback, 0 = none
 * @property {string} type
 */

/** @type {Figure} */
const NO_NAME = { name: null, strength: 0, type: '' };

const QUERY_START_WORDS = new Set(['SELECT', 'WITH', 'VALUES', 'TABLE']);
const SET_OPERATION_WORDS = new Set(['UNION', 'INTERSECT', 'EXCEPT']);
const SELECT_CLAUSE_WORDS = new Set(['FROM', 'INTO', 'WHERE', 'GROUP', 'HAVING', 'WINDOW', 'ORDER', 'LIMIT', 'OFFSET', 'FETCH', 'FOR']);
const JOIN_START_WORDS = new Set(['JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'NATURAL']);
const FROM_ALIAS_STOP_WORDS = new Set([
	...JOIN_START_WORDS,
	...SELECT_CLAUSE_WORDS,
	...SET_OPERATION_WORDS,
	'ON',
	'USING',
	'TABLESAMPLE',
	'WITH',
	'LATERAL'
]);

/** Keyword operators: an expression containing one at the top level has no column name. */
const OPERATOR_WORDS = new Set(['AND', 'OR', 'NOT', 'IS', 'IN', 'LIKE', 'ILIKE', 'SIMILAR', 'BETWEEN', 'OVERLAPS', 'ISNULL', 'NOTNULL', 'OPERATOR']);

/** Words after which the next token is an operand, never a bare column label. */
const OPERAND_PREFIX_WORDS = new Set([
	...OPERATOR_WORDS,
	'TO', 'SYMMETRIC', 'ASYMMETRIC', 'ESCAPE', 'AT', 'ZONE', 'FROM', 'COLLATE', 'DISTINCT',
	'ALL', 'ANY', 'SOME', 'CASE', 'WHEN', 'THEN', 'ELSE', 'INTERVAL', 'OPERATOR', 'UESCAPE', 'ARRAY', 'EXISTS', 'UNIQUE', 'OVER'
]);

/** Words that end an expression, so they cannot be a bare column label. */
const NON_LABEL_WORDS = new Set([
	'END', 'NULL', 'TRUE', 'FALSE', 'UNKNOWN', 'ISNULL', 'NOTNULL', 'PRECISION', 'VARYING', 'LOCAL',
	'YEAR', 'MONTH', 'DAY', 'HOUR', 'MINUTE', 'SECOND', 'NORMALIZED', 'DOCUMENT',
	// Tails of type names and clauses the tokenizer reads as keywords
	'TIME', 'ZONE', 'WITH', 'WITHOUT', 'NOT', 'AND', 'AS', 'FROM', 'EXISTS', 'SELECT', 'DEFAULT'
]);

/**
 * Statements that cannot occur inside a view's query: when one starts before the
 * view's `;`, the `;` is missing and the view ends there. CREATE and GRANT are
 * reserved words; the others need their second word to be unambiguous.
 */
const STATEMENT_STARTS = {
	CREATE: null,
	GRANT: null,
	ALTER: new Set(['TABLE', 'VIEW', 'MATERIALIZED', 'INDEX', 'SEQUENCE', 'SCHEMA', 'FUNCTION', 'PROCEDURE', 'TYPE', 'TRIGGER', 'EXTENSION', 'DOMAIN', 'POLICY', 'ROLE', 'DEFAULT']),
	DROP: new Set(['TABLE', 'VIEW', 'MATERIALIZED', 'INDEX', 'SEQUENCE', 'SCHEMA', 'FUNCTION', 'PROCEDURE', 'TYPE', 'TRIGGER', 'EXTENSION', 'DOMAIN', 'POLICY', 'ROLE']),
	COMMENT: new Set(['ON']),
	INSERT: new Set(['INTO'])
};

/** Column types as written that a view column reports differently. */
const VIEW_COLUMN_TYPE = {
	serial: 'integer',
	serial4: 'integer',
	bigserial: 'bigint',
	serial8: 'bigint',
	smallserial: 'smallint',
	serial2: 'smallint',
	unknown: ''
};

const INTERVAL_FIELD_WORDS = new Set(['YEAR', 'MONTH', 'DAY', 'HOUR', 'MINUTE', 'SECOND', 'TO']);

// ============================================================================
// Statement header: CREATE ... VIEW name [(columns)] ... AS query [WITH ... OPTION | DATA];
// ============================================================================

/**
 * Upper-case word of an unquoted identifier or keyword token, else null.
 * @param {Token | undefined} token
 * @returns {string | null}
 */
function wordOf(token) {
	if (!token) return null;
	if (token.type === 'KEYWORD') return token.value;
	if (token.type === 'IDENTIFIER') return token.value.toUpperCase();
	return null;
}

/**
 * Identifier value of a token (quoted kept as is, unquoted already folded), else null.
 * @param {Token | undefined} token
 * @returns {string | null}
 */
function identOf(token) {
	if (!token) return null;
	if (token.type === 'IDENTIFIER' || token.type === 'QUOTED_IDENTIFIER') return token.value;
	if (token.type === 'KEYWORD') return token.value.toLowerCase();
	return null;
}

/**
 * Try to read a CREATE VIEW statement. The stream must be just past CREATE.
 * Returns null, having possibly consumed tokens, when the statement is not a view:
 * the caller restores the stream position.
 * Throws when it is a view but the header cannot be read.
 * @param {TokenStream} stream
 * @param {Token} createToken
 * @param {ParseError[]} errors
 * @returns {PendingView | null}
 */
export function tryParseCreateView(stream, createToken, errors) {
	if (wordOf(stream.peek()) === 'OR' && wordOf(stream.lookAhead(1)) === 'REPLACE') {
		stream.next();
		stream.next();
	}
	const temp = wordOf(stream.peek());
	if (temp === 'TEMP' || temp === 'TEMPORARY') stream.next();
	let recursive = false;
	if (wordOf(stream.peek()) === 'RECURSIVE') {
		recursive = true;
		stream.next();
	}
	let materialized = false;
	if (wordOf(stream.peek()) === 'MATERIALIZED') {
		materialized = true;
		stream.next();
	}
	if (wordOf(stream.peek()) !== 'VIEW') return null;
	stream.next();

	if (wordOf(stream.peek()) === 'IF' && wordOf(stream.lookAhead(1)) === 'NOT' && wordOf(stream.lookAhead(2)) === 'EXISTS') {
		stream.next();
		stream.next();
		stream.next();
	}

	// [schema.]name
	const first = identOf(stream.peek());
	if (first === null) throw new Error('Expected view name');
	stream.next();
	let schema = 'public';
	let name = first;
	if (stream.is('PUNCTUATION', '.')) {
		stream.next();
		const second = identOf(stream.peek());
		if (second === null) throw new Error('Expected view name after schema');
		stream.next();
		schema = first;
		name = second;
	}

	/** @type {string[] | null} */
	let columnAliases = null;
	while (!stream.isEOF() && wordOf(stream.peek()) !== 'AS') {
		if (stream.is('PUNCTUATION', '(') && columnAliases === null) {
			columnAliases = readParenthesisedIdentifiers(stream);
		} else if (wordOf(stream.peek()) === 'WITH' && stream.lookAhead(1).type === 'PUNCTUATION' && stream.lookAhead(1).value === '(') {
			stream.next();
			skipParenthesised(stream);
		} else if (wordOf(stream.peek()) === 'USING' || wordOf(stream.peek()) === 'TABLESPACE') {
			stream.next();
			if (!stream.isEOF()) stream.next();
		} else {
			throw new Error(`Unexpected "${stream.peek().value}" in CREATE VIEW ${schema}.${name}`);
		}
	}
	if (wordOf(stream.peek()) !== 'AS') throw new Error(`Expected AS in CREATE VIEW ${schema}.${name}`);
	stream.next();

	// The query runs to the `;`. A query can hold no `;` outside a string, so an unclosed
	// parenthesis does not extend it; a missing `;` ends it where the next statement starts.
	/** @type {Token[]} */
	const body = [];
	let endOffset = stream.peek().start;
	while (!stream.isEOF() && !stream.is('PUNCTUATION', ';')) {
		if (body.length > 0 && startsStatement(stream)) {
			errors.push({ message: `View ${schema}.${name}: missing ';' at the end of its statement`, line: createToken.line });
			break;
		}
		const token = stream.next();
		body.push(token);
		endOffset = token.end;
	}
	if (stream.is('PUNCTUATION', ';')) {
		endOffset = stream.next().end;
	}
	stripTrailingViewOptions(body);

	return {
		table: {
			schema,
			name,
			qualifiedName: `${schema}.${name}`,
			columns: [],
			kind: materialized ? 'materialized_view' : 'view',
			sourceRange: { start: createToken.start, end: endOffset }
		},
		columnAliases,
		recursive,
		body,
		line: createToken.line
	};
}

/**
 * Whether the stream is at the start of a statement that cannot be part of a query.
 * @param {TokenStream} stream
 */
function startsStatement(stream) {
	const word = wordOf(stream.peek());
	if (!word || !(word in STATEMENT_STARTS)) return false;
	const second = STATEMENT_STARTS[/** @type {keyof typeof STATEMENT_STARTS} */ (word)];
	return second === null || second.has(wordOf(stream.lookAhead(1)) ?? '');
}

/**
 * Read `( ident, ident, ... )`, consuming the parentheses.
 * @param {TokenStream} stream
 * @returns {string[]}
 */
function readParenthesisedIdentifiers(stream) {
	stream.next(); // (
	/** @type {string[]} */
	const names = [];
	while (!stream.isEOF() && !stream.is('PUNCTUATION', ')')) {
		const id = identOf(stream.peek());
		if (id !== null) names.push(id);
		stream.next();
		stream.match('PUNCTUATION', ',');
	}
	stream.match('PUNCTUATION', ')');
	return names;
}

/**
 * Skip a balanced parenthesised group, the stream being at its `(`.
 * @param {TokenStream} stream
 */
function skipParenthesised(stream) {
	let depth = 0;
	while (!stream.isEOF()) {
		const token = stream.next();
		if (token.type === 'PUNCTUATION' && token.value === '(') depth++;
		if (token.type === 'PUNCTUATION' && token.value === ')') {
			depth--;
			if (depth <= 0) return;
		}
	}
}

/**
 * Remove a trailing `WITH [CASCADED | LOCAL] CHECK OPTION` or `WITH [NO] DATA`.
 * Only that exact tail: `x::timestamp with time zone` also contains WITH.
 * @param {Token[]} body
 */
function stripTrailingViewOptions(body) {
	const words = body.map(wordOf);
	const n = words.length;
	const endsWith = (/** @type {string[]} */ tail) =>
		n >= tail.length && tail.every((w, i) => words[n - tail.length + i] === w);
	for (const tail of [
		['WITH', 'CASCADED', 'CHECK', 'OPTION'],
		['WITH', 'LOCAL', 'CHECK', 'OPTION'],
		['WITH', 'CHECK', 'OPTION'],
		['WITH', 'NO', 'DATA'],
		['WITH', 'DATA']
	]) {
		if (endsWith(tail)) {
			body.length = n - tail.length;
			return;
		}
	}
}

// ============================================================================
// Analysis: output columns and dependencies
// ============================================================================

/**
 * Derive each view's columns and the relations it reads from. Views may read from
 * views defined later in the file, so they are analysed on demand.
 * @param {PendingView[]} views
 * @param {Map<string, Table>} tableMap - Tables by qualified name
 * @param {ParseError[]} errors
 * @returns {ViewDependency[]}
 */
export function analyzeViews(views, tableMap, errors) {
	/** @type {Map<string, PendingView>} */
	const viewMap = new Map(views.map((v) => [v.table.qualifiedName, v]));
	/** @type {Map<string, 'analyzing' | 'done'>} */
	const state = new Map();
	/** @type {Map<string, ViewDependency[]>} */
	const dependenciesByView = new Map();

	/**
	 * @param {string} qualifiedName
	 * @returns {Column[] | null | undefined} undefined when no such relation is defined
	 */
	const resolve = (qualifiedName) => {
		const table = tableMap.get(qualifiedName);
		if (table) return table.columns.map((c) => column(c.name, viewColumnType(c.type)));
		const view = viewMap.get(qualifiedName);
		if (!view) return undefined;
		analyze(view);
		return state.get(qualifiedName) === 'done' ? view.table.columns : null;
	};

	/** @param {PendingView} view */
	const analyze = (view) => {
		const qualifiedName = view.table.qualifiedName;
		if (state.has(qualifiedName)) return;
		state.set(qualifiedName, 'analyzing');

		/** @type {Set<string>} */
		const warned = new Set();
		const warn = (/** @type {string} */ message) => {
			if (warned.has(message)) return;
			warned.add(message);
			errors.push({ message: `View ${qualifiedName}: ${message}`, line: view.line });
		};

		const analyzer = new QueryAnalyzer(view.body, resolve, warn);
		/** @type {Map<string, Column[]>} */
		const ctes = new Map();
		if (view.recursive) {
			// CREATE RECURSIVE VIEW v (cols) AS q  ==  WITH RECURSIVE v (cols) AS (q) SELECT cols FROM v
			ctes.set(view.table.name, (view.columnAliases ?? []).map((name) => column(name, '')));
		}
		let columns = [];
		try {
			columns = analyzer.analyzeQuery(0, view.body.length, null, ctes);
		} catch (e) {
			warn(`could not read its query (${e instanceof Error ? e.message : String(e)})`);
		}
		view.table.columns = renameColumns(columns, view.columnAliases);

		dependenciesByView.set(
			qualifiedName,
			[...analyzer.dependencies]
				.filter((source) => source !== qualifiedName && (tableMap.has(source) || viewMap.has(source)))
				.map((source) => ({ view: qualifiedName, source }))
		);
		state.set(qualifiedName, 'done');
	};

	for (const view of views) analyze(view);
	// In source order, whatever order the views were analysed in
	return views.flatMap((view) => dependenciesByView.get(view.table.qualifiedName) ?? []);
}

/**
 * The type a view reports for a table column declared with `type`: serial types are
 * integers with a default, and the table parser's 'unknown' placeholder is not a type.
 * @param {string} type
 */
function viewColumnType(type) {
	return VIEW_COLUMN_TYPE[/** @type {keyof typeof VIEW_COLUMN_TYPE} */ (type.toLowerCase())] ?? type;
}

/**
 * A type is asserted only where every source agrees on it.
 * @param {string} a
 * @param {string} b
 */
function commonType(a, b) {
	return a === b ? a : '';
}

/**
 * @param {string} name
 * @param {string} type
 * @returns {Column}
 */
function column(name, type) {
	return { name, type, isPrimaryKey: false };
}

/**
 * Apply a column alias list: it renames the first N columns. Names beyond the known
 * columns (the query's columns could not all be derived) are kept as untyped columns.
 * @param {Column[] | null} columns
 * @param {string[] | null} aliases
 * @returns {Column[]}
 */
function renameColumns(columns, aliases) {
	const result = (columns ?? []).map((c) => column(c.name, c.type));
	if (!aliases) return result;
	aliases.forEach((name, i) => {
		if (i < result.length) result[i].name = name;
		else result.push(column(name, ''));
	});
	return result;
}

/**
 * Columns of `left JOIN right [USING (...)]`: merged USING columns first, then the
 * rest of each side, as `SELECT *` returns them.
 * @param {Column[] | null} left
 * @param {Column[] | null} right
 * @param {string[] | null} using
 * @returns {Column[] | null}
 */
function joinColumns(left, right, using) {
	if (!left || !right) return null;
	if (!using || using.length === 0) return [...left, ...right];
	// The merged column has the two sides' common type: certain only when they are the same
	const merged = using.map((name) => {
		const l = left.find((c) => c.name === name);
		const r = right.find((c) => c.name === name);
		return column(name, l && r ? commonType(l.type, r.type) : '');
	});
	return [
		...merged,
		...left.filter((c) => !using.includes(c.name)),
		...right.filter((c) => !using.includes(c.name))
	];
}

class QueryAnalyzer {
	/** @type {Token[]} */
	#t;
	/** @type {number[]} - For an opener (`(`, `[`, CASE), the index of its closer, and vice versa */
	#match;
	/** @type {(qualifiedName: string) => Column[] | null | undefined} */
	#resolve;
	/** @type {(message: string) => void} */
	#warn;
	/** @type {Map<string, Column[]>} */
	#memo = new Map();

	/** @type {Set<string>} - Qualified names of every relation the query reads from */
	dependencies = new Set();

	/**
	 * @param {Token[]} tokens
	 * @param {(qualifiedName: string) => Column[] | null | undefined} resolve
	 * @param {(message: string) => void} warn
	 */
	constructor(tokens, resolve, warn) {
		this.#t = tokens;
		this.#resolve = resolve;
		this.#warn = warn;
		this.#match = this.#computeMatches();
	}

	#computeMatches() {
		const match = new Array(this.#t.length).fill(-1);
		/** @type {number[]} */
		const stack = [];
		for (let i = 0; i < this.#t.length; i++) {
			const token = this.#t[i];
			const word = wordOf(token);
			if (token.type === 'PUNCTUATION' && (token.value === '(' || token.value === '[')) {
				stack.push(i);
			} else if (word === 'CASE') {
				stack.push(i);
			} else if (token.type === 'PUNCTUATION' && (token.value === ')' || token.value === ']')) {
				// Close the nearest bracket; CASEs left open inside it are unbalanced
				while (stack.length > 0 && wordOf(this.#t[stack[stack.length - 1]]) === 'CASE') stack.pop();
				const open = stack.pop();
				if (open !== undefined) {
					match[open] = i;
					match[i] = open;
				}
			} else if (word === 'END' && stack.length > 0 && wordOf(this.#t[stack[stack.length - 1]]) === 'CASE') {
				const open = /** @type {number} */ (stack.pop());
				match[open] = i;
				match[i] = open;
			}
		}
		for (const open of stack) match[open] = this.#t.length;
		return match;
	}

	// --- token helpers -------------------------------------------------------

	/** @param {number} p */
	#word(p) {
		return wordOf(this.#t[p]);
	}

	/** @param {number} p */
	#ident(p) {
		return identOf(this.#t[p]);
	}

	/** @param {number} p @param {string} value */
	#isPunct(p, value) {
		const token = this.#t[p];
		return !!token && token.type === 'PUNCTUATION' && token.value === value;
	}

	/** @param {number} p @param {string} [value] */
	#isOp(p, value) {
		const token = this.#t[p];
		return !!token && token.type === 'OPERATOR' && (value === undefined || token.value === value);
	}

	/** Index just past the token at p, or past its group if it opens one. @param {number} p */
	#skip(p) {
		const m = this.#match[p];
		return m > p ? m + 1 : p + 1;
	}

	/**
	 * Split [s, e) at top-level occurrences of a punctuation mark.
	 * @param {number} s @param {number} e @param {string} separator
	 * @returns {[number, number][]}
	 */
	#split(s, e, separator) {
		/** @type {[number, number][]} */
		const parts = [];
		let start = s;
		for (let p = s; p < e; p = this.#skip(p)) {
			if (this.#isPunct(p, separator)) {
				parts.push([start, p]);
				start = p + 1;
			}
		}
		parts.push([start, e]);
		return parts;
	}

	/** Index of the last top-level `word` in [s, e), or -1. @param {number} s @param {number} e @param {string} word */
	#lastTopLevelWord(s, e, word) {
		let found = -1;
		for (let p = s; p < e; p = this.#skip(p)) {
			if (this.#word(p) === word) found = p;
		}
		return found;
	}

	/** @param {number} s @param {number} e */
	#identList(s, e) {
		return this.#split(s, e, ',')
			.map(([a]) => this.#ident(a))
			.filter((id) => id !== null);
	}

	/**
	 * Read `ident(.ident)*` from p.
	 * @param {number} p @param {number} e
	 * @returns {{ parts: string[], p: number }}
	 */
	#identChain(p, e) {
		/** @type {string[]} */
		const parts = [];
		while (p < e) {
			const id = this.#ident(p);
			if (id === null) break;
			parts.push(id);
			p++;
			if (this.#isPunct(p, '.') && p + 1 < e && this.#ident(p + 1) !== null) {
				p++;
			} else {
				break;
			}
		}
		return { parts, p };
	}

	/** @param {number} s @param {number} e */
	#isQueryStart(s, e) {
		if (s >= e) return false;
		if (this.#isPunct(s, '(')) return this.#isQueryStart(s + 1, this.#match[s]);
		return QUERY_START_WORDS.has(this.#word(s) ?? '');
	}

	// --- queries -------------------------------------------------------------

	/**
	 * Output columns of the query in [s, e); records the relations it reads.
	 * @param {number} s @param {number} e
	 * @param {Scope | null} outer - Enclosing query level
	 * @param {Map<string, Column[]>} [ctes]
	 * @returns {Column[]}
	 */
	analyzeQuery(s, e, outer, ctes = outer?.ctes ?? new Map()) {
		const key = `${s}:${e}`;
		const cached = this.#memo.get(key);
		if (cached) return cached;
		const columns = this.#analyzeQuery(s, e, outer, ctes);
		this.#memo.set(key, columns);
		return columns;
	}

	/**
	 * @param {number} s @param {number} e @param {Scope | null} outer @param {Map<string, Column[]>} ctes
	 * @returns {Column[]}
	 */
	#analyzeQuery(s, e, outer, ctes) {
		while (this.#isPunct(s, '(') && this.#match[s] === e - 1) {
			s++;
			e--;
		}
		if (this.#word(s) === 'WITH') {
			({ p: s, ctes } = this.#parseWith(s + 1, e, outer, ctes));
		}

		// Set operations: the first operand names the columns
		/** @type {[number, number][]} */
		const operands = [];
		let start = s;
		let p = s;
		while (p < e) {
			if (SET_OPERATION_WORDS.has(this.#word(p) ?? '')) {
				operands.push([start, p]);
				p++;
				if (this.#word(p) === 'ALL' || this.#word(p) === 'DISTINCT') p++;
				start = p;
			} else {
				p = this.#skip(p);
			}
		}
		operands.push([start, e]);

		// Names come from the first operand; a type stands only if every operand agrees on it
		/** @type {Column[]} */
		let columns = [];
		operands.forEach(([os, oe], i) => {
			const operandColumns = this.#analyzeOperand(os, oe, outer, ctes);
			if (i === 0) {
				columns = operandColumns.map((c) => column(c.name, c.type));
			} else {
				columns.forEach((c, j) => {
					c.type = commonType(c.type, operandColumns[j]?.type ?? '');
				});
			}
		});
		return columns;
	}

	/**
	 * WITH [RECURSIVE] name [(cols)] AS [[NOT] MATERIALIZED] (query) [, ...]
	 * @param {number} p - Just past WITH
	 * @param {number} e @param {Scope | null} outer @param {Map<string, Column[]>} outerCtes
	 * @returns {{ p: number, ctes: Map<string, Column[]> }}
	 */
	#parseWith(p, e, outer, outerCtes) {
		const ctes = new Map(outerCtes);
		const recursive = this.#word(p) === 'RECURSIVE';
		if (recursive) p++;
		while (p < e) {
			const name = this.#ident(p);
			if (name === null) break;
			p++;
			/** @type {string[] | null} */
			let aliases = null;
			if (this.#isPunct(p, '(')) {
				aliases = this.#identList(p + 1, this.#match[p]);
				p = this.#match[p] + 1;
			}
			if (this.#word(p) !== 'AS') break;
			p++;
			if (this.#word(p) === 'NOT') p++;
			if (this.#word(p) === 'MATERIALIZED') p++;
			if (!this.#isPunct(p, '(')) break;
			const close = this.#match[p];
			// Only WITH RECURSIVE lets a CTE read itself; otherwise its name means the outer relation
			const bodyCtes = recursive ? new Map(ctes).set(name, (aliases ?? []).map((n) => column(n, ''))) : ctes;
			const columns = this.analyzeQuery(p + 1, close, outer, bodyCtes);
			ctes.set(name, renameColumns(columns, aliases));
			p = close + 1;
			// SEARCH ... / CYCLE ... clauses
			while (p < e && !this.#isPunct(p, ',') && !this.#isQueryStart(p, e)) p = this.#skip(p);
			if (!this.#isPunct(p, ',')) break;
			p++;
		}
		return { p, ctes };
	}

	/**
	 * @param {number} s @param {number} e @param {Scope | null} outer @param {Map<string, Column[]>} ctes
	 * @returns {Column[]}
	 */
	#analyzeOperand(s, e, outer, ctes) {
		if (this.#isPunct(s, '(')) {
			const close = this.#match[s];
			const columns = this.analyzeQuery(s + 1, close, outer, ctes);
			// A trailing ORDER BY / LIMIT after the last parenthesised operand
			this.#collectSubqueries(close + 1, e, outer, ctes);
			return columns;
		}
		switch (this.#word(s)) {
			case 'SELECT':
				return this.#analyzeSelect(s + 1, e, outer, ctes);
			case 'VALUES':
				return this.#analyzeValues(s + 1, e, outer, ctes);
			case 'TABLE': {
				const { parts } = this.#identChain(s + 1, e);
				const ref = this.#relationRef(parts, ctes);
				return ref.columns ?? [];
			}
			case 'WITH':
				return this.analyzeQuery(s, e, outer, ctes);
			default:
				this.#warn('could not read its query');
				return [];
		}
	}

	/**
	 * VALUES (a, b), (c, d): columns column1, column2, ...
	 * @param {number} s @param {number} e @param {Scope | null} outer @param {Map<string, Column[]>} ctes
	 * @returns {Column[]}
	 */
	#analyzeValues(s, e, outer, ctes) {
		this.#collectSubqueries(s, e, outer, ctes);
		if (!this.#isPunct(s, '(')) return [];
		const count = this.#split(s + 1, this.#match[s], ',').length;
		return Array.from({ length: count }, (_, i) => column(`column${i + 1}`, ''));
	}

	/**
	 * A SELECT core, s being just past SELECT.
	 * @param {number} s @param {number} e @param {Scope | null} outer @param {Map<string, Column[]>} ctes
	 * @returns {Column[]}
	 */
	#analyzeSelect(s, e, outer, ctes) {
		let p = s;
		if (this.#word(p) === 'ALL') {
			p++;
		} else if (this.#word(p) === 'DISTINCT') {
			p++;
			if (this.#word(p) === 'ON' && this.#isPunct(p + 1, '(')) {
				this.#collectSubqueries(p + 2, this.#match[p + 1], outer, ctes);
				p = this.#match[p + 1] + 1;
			}
		}

		/** @type {{ word: string, at: number }[]} */
		const clauses = [];
		for (let q = p; q < e; q = this.#skip(q)) {
			const word = this.#word(q);
			if (!word || !SELECT_CLAUSE_WORDS.has(word)) continue;
			if (word === 'FROM' && this.#word(q - 1) === 'DISTINCT') continue; // IS [NOT] DISTINCT FROM
			if (word === 'FROM' && this.#word(q - 1) === 'ROWS') continue; // FROM ROWS FROM (...)
			if (word === 'GROUP' && this.#word(q - 1) === 'WITHIN') continue; // WITHIN GROUP (ORDER BY ...)
			clauses.push({ word, at: q });
		}
		const targetEnd = clauses.length > 0 ? clauses[0].at : e;

		/** @type {Scope} */
		const scope = { parent: outer, ctes, entries: [], fromItems: [] };
		clauses.forEach((clause, i) => {
			const clauseEnd = i + 1 < clauses.length ? clauses[i + 1].at : e;
			if (clause.word === 'FROM') {
				for (const [is, ie] of this.#split(clause.at + 1, clauseEnd, ',')) {
					if (is < ie) scope.fromItems.push(this.#parseFromItem(is, ie, scope));
				}
			}
		});
		clauses.forEach((clause, i) => {
			const clauseEnd = i + 1 < clauses.length ? clauses[i + 1].at : e;
			if (clause.word !== 'FROM') this.#collectSubqueries(clause.at + 1, clauseEnd, scope, ctes);
		});

		/** @type {Column[]} */
		const columns = [];
		for (const [is, ie] of this.#split(p, targetEnd, ',')) {
			if (is >= ie) continue;
			this.#collectSubqueries(is, ie, scope, ctes);
			columns.push(...this.#analyzeTarget(is, ie, scope));
		}
		return columns;
	}

	/**
	 * Analyse every subquery inside [s, e) for its dependencies.
	 * @param {number} s @param {number} e @param {Scope | null} scope @param {Map<string, Column[]>} ctes
	 */
	#collectSubqueries(s, e, scope, ctes) {
		for (let p = s; p < e; p++) {
			if (this.#isPunct(p, '(') && this.#isQueryStart(p + 1, this.#match[p])) {
				this.analyzeQuery(p + 1, this.#match[p], scope, ctes);
				p = this.#match[p];
			}
		}
	}

	// --- FROM ----------------------------------------------------------------

	/**
	 * A FROM item: a table reference followed by any joins.
	 * @param {number} s @param {number} e @param {Scope} scope
	 * @returns {{ label: string, columns: Column[] | null }}
	 */
	#parseFromItem(s, e, scope) {
		let { item, p } = this.#parseTableRef(s, e, scope);
		while (p < e) {
			let q = p;
			let natural = false;
			if (this.#word(q) === 'NATURAL') {
				natural = true;
				q++;
			}
			const kind = this.#word(q);
			if (kind === 'INNER' || kind === 'CROSS') {
				q++;
			} else if (kind === 'LEFT' || kind === 'RIGHT' || kind === 'FULL') {
				q++;
				if (this.#word(q) === 'OUTER') q++;
			}
			if (this.#word(q) !== 'JOIN') {
				// Something unexpected: keep its subqueries and carry on at the next join
				const next = this.#findJoinEnd(p + 1, e);
				this.#collectSubqueries(p, next, scope, scope.ctes);
				p = next;
				continue;
			}
			const right = this.#parseTableRef(q + 1, e, scope);
			p = right.p;
			/** @type {string[] | null} */
			let using = null;
			if (this.#word(p) === 'ON') {
				const onEnd = this.#findJoinEnd(p + 1, e);
				this.#collectSubqueries(p + 1, onEnd, scope, scope.ctes);
				p = onEnd;
			} else if (this.#word(p) === 'USING' && this.#isPunct(p + 1, '(')) {
				using = this.#identList(p + 2, this.#match[p + 1]);
				p = this.#match[p + 1] + 1;
				if (this.#word(p) === 'AS') p += 2; // USING (...) AS join_alias
			}
			if (natural && item.columns && right.item.columns) {
				const rightNames = new Set(right.item.columns.map((c) => c.name));
				using = item.columns.map((c) => c.name).filter((n) => rightNames.has(n));
			}
			item = { label: `${item.label} JOIN ${right.item.label}`, columns: joinColumns(item.columns, right.item.columns, using) };
		}
		return item;
	}

	/** End of an ON condition: the next top-level join keyword. @param {number} s @param {number} e */
	#findJoinEnd(s, e) {
		for (let p = s; p < e; p = this.#skip(p)) {
			const word = this.#word(p);
			if (!word || !JOIN_START_WORDS.has(word)) continue;
			// left(x, 2) and right(x, 2) are functions; JOIN (...) is a join
			if ((word === 'LEFT' || word === 'RIGHT') && this.#isPunct(p + 1, '(')) continue;
			return p;
		}
		return e;
	}

	/**
	 * A single table reference with its alias; registers it in scope.entries.
	 * @param {number} s @param {number} e @param {Scope} scope
	 * @returns {{ item: { label: string, columns: Column[] | null }, p: number }}
	 */
	#parseTableRef(s, e, scope) {
		let p = s;
		if (this.#word(p) === 'LATERAL') p++;
		if (this.#word(p) === 'ONLY') p++;

		/** @type {Column[] | null} */
		let columns = null;
		/** @type {string | null} */
		let qualifiedName = null;
		/** @type {string | null} */
		let defaultAlias = null;
		let label = '?';

		if (this.#isPunct(p, '(')) {
			const close = this.#match[p];
			if (this.#isQueryStart(p + 1, close)) {
				columns = this.analyzeQuery(p + 1, close, scope, scope.ctes);
				label = '(subquery)';
			} else {
				// A parenthesised join: (a JOIN b ON ...)
				const inner = this.#parseFromItem(p + 1, close, scope);
				columns = inner.columns;
				label = `(${inner.label})`;
			}
			p = close + 1;
		} else if (this.#word(p) === 'ROWS' && this.#word(p + 1) === 'FROM' && this.#isPunct(p + 2, '(')) {
			this.#collectSubqueries(p + 3, this.#match[p + 2], scope, scope.ctes);
			p = this.#match[p + 2] + 1;
			label = 'ROWS FROM';
		} else {
			const chain = this.#identChain(p, e);
			if (chain.parts.length === 0) {
				this.#collectSubqueries(p, e, scope, scope.ctes);
				return { item: { label, columns: null }, p: e };
			}
			p = chain.p;
			const last = chain.parts[chain.parts.length - 1];
			defaultAlias = last;
			if (this.#isPunct(p, '(')) {
				// A function in FROM: generate_series(...), unnest(...), jsonb_to_recordset(...)
				this.#collectSubqueries(p + 1, this.#match[p], scope, scope.ctes);
				p = this.#match[p] + 1;
				if (this.#word(p) === 'WITH' && this.#word(p + 1) === 'ORDINALITY') p += 2;
				label = `${last}()`;
			} else {
				const ref = this.#relationRef(chain.parts, scope.ctes);
				columns = ref.columns;
				qualifiedName = ref.qualifiedName;
				label = ref.qualifiedName ?? last;
				if (this.#isOp(p, '*')) p++; // legacy "and descendants"
			}
		}

		// [AS] alias [(column aliases | column definitions)]
		let alias = defaultAlias;
		let aliased = false;
		if (this.#word(p) === 'AS' && this.#ident(p + 1) !== null) {
			alias = this.#ident(p + 1);
			aliased = true;
			p += 2;
		} else if (this.#isBareFromAlias(p)) {
			alias = this.#ident(p);
			aliased = true;
			p++;
		}
		if (aliased && this.#isPunct(p, '(')) {
			const close = this.#match[p];
			const definitions = this.#split(p + 1, close, ',').map(([a, b]) => ({
				name: this.#ident(a),
				type: b - a > 1 ? this.#typeText(a + 1, b) : ''
			}));
			p = close + 1;
			if (columns) {
				columns = renameColumns(columns, definitions.map((d) => d.name ?? '?column?'));
			} else {
				// A column definition list (or aliases over unknown columns)
				columns = definitions.map((d) => column(d.name ?? '?column?', d.type));
			}
		}

		// relation [AS alias] TABLESAMPLE method (args) [REPEATABLE (seed)]
		if (this.#word(p) === 'TABLESAMPLE') {
			p += 2;
			if (this.#isPunct(p, '(')) p = this.#match[p] + 1;
			if (this.#word(p) === 'REPEATABLE' && this.#isPunct(p + 1, '(')) p = this.#match[p + 1] + 1;
		}

		scope.entries.push({ alias, qualifiedName, columns });
		return { item: { label, columns }, p };
	}

	/** @param {number} p */
	#isBareFromAlias(p) {
		const token = this.#t[p];
		if (!token) return false;
		if (token.type === 'QUOTED_IDENTIFIER') return true;
		const word = wordOf(token);
		return !!word && !FROM_ALIAS_STOP_WORDS.has(word) && !NON_LABEL_WORDS.has(word);
	}

	/**
	 * Resolve a relation name: a CTE in scope, else a relation, recorded as a dependency.
	 * @param {string[]} parts
	 * @param {Map<string, Column[]>} ctes
	 * @returns {{ qualifiedName: string | null, columns: Column[] | null }}
	 */
	#relationRef(parts, ctes) {
		if (parts.length === 1 && ctes.has(parts[0])) {
			return { qualifiedName: null, columns: ctes.get(parts[0]) ?? null };
		}
		if (parts.length === 0) return { qualifiedName: null, columns: null };
		const name = parts[parts.length - 1];
		const schema = parts.length >= 2 ? parts[parts.length - 2] : 'public';
		const qualifiedName = `${schema}.${name}`;
		this.dependencies.add(qualifiedName);
		return { qualifiedName, columns: this.#resolve(qualifiedName) ?? null };
	}

	// --- target list ---------------------------------------------------------

	/**
	 * One select-list item: its output column(s).
	 * @param {number} s @param {number} e @param {Scope} scope
	 * @returns {Column[]}
	 */
	#analyzeTarget(s, e, scope) {
		/** @type {string | null} */
		let alias = null;
		let exprEnd = e;
		if (e - s >= 3 && this.#word(e - 2) === 'AS' && this.#ident(e - 1) !== null) {
			alias = this.#ident(e - 1);
			exprEnd = e - 2;
		} else if (this.#isBareLabel(s, e)) {
			alias = this.#ident(e - 1);
			exprEnd = e - 1;
		}

		if (alias === null) {
			const star = this.#starColumns(s, exprEnd, scope);
			if (star) return star;
		}
		const figure = this.#figure(s, exprEnd, scope);
		return [column(alias ?? figure.name ?? '?column?', figure.type)];
	}

	/**
	 * `expr label` without AS. Conservative: the label must be an identifier that cannot
	 * end an expression, after a token that can.
	 * @param {number} s @param {number} e
	 */
	#isBareLabel(s, e) {
		if (e - s < 2) return false;
		const last = this.#t[e - 1];
		if (last.type !== 'QUOTED_IDENTIFIER') {
			const lastWord = wordOf(last);
			if (!lastWord || NON_LABEL_WORDS.has(lastWord)) return false;
		}
		const previous = this.#t[e - 2];
		if (previous.type === 'OPERATOR') return false;
		if (previous.type === 'PUNCTUATION' && previous.value !== ')' && previous.value !== ']') return false;
		// x OPERATOR(pg_catalog.+) y: y is an operand
		if (this.#isPunct(e - 2, ')') && this.#word(this.#match[e - 2] - 1) === 'OPERATOR') return false;
		const previousWord = wordOf(previous);
		return !(previousWord && OPERAND_PREFIX_WORDS.has(previousWord));
	}

	/**
	 * `*` or `qualifier.*`, expanded; null when the item is not a star.
	 * @param {number} s @param {number} e @param {Scope} scope
	 * @returns {Column[] | null}
	 */
	#starColumns(s, e, scope) {
		if (e - s === 1 && this.#isOp(s, '*')) {
			if (scope.fromItems.length === 0) {
				this.#warn('SELECT * without FROM');
				return [];
			}
			return scope.fromItems.flatMap((item) => {
				if (item.columns) return item.columns.map((c) => column(c.name, c.type));
				this.#warn(`cannot expand * over ${item.label}: its columns are unknown`);
				return [];
			});
		}
		if (e - s >= 3 && this.#isOp(e - 1, '*') && this.#isPunct(e - 2, '.')) {
			const { parts, p } = this.#identChain(s, e - 2);
			if (p !== e - 2 || parts.length === 0) return null;
			const entry = this.#lookupEntry(parts, scope);
			if (entry?.columns) return entry.columns.map((c) => column(c.name, c.type));
			this.#warn(`cannot expand ${parts.join('.')}.*: its columns are unknown`);
			return [];
		}
		return null;
	}

	/**
	 * The FROM entry a qualifier names: an alias, or schema.table.
	 * @param {string[]} parts @param {Scope | null} scope
	 * @returns {RangeEntry | null}
	 */
	#lookupEntry(parts, scope) {
		for (let sc = scope; sc; sc = sc.parent) {
			const entry =
				parts.length === 1
					? sc.entries.find((en) => en.alias === parts[0])
					: sc.entries.find((en) => en.qualifiedName === `${parts[parts.length - 2]}.${parts[parts.length - 1]}`);
			if (entry) return entry;
		}
		return null;
	}

	/**
	 * Type of a column reference, '' when not certain.
	 * @param {string[]} parts @param {Scope | null} scope
	 */
	#columnType(parts, scope) {
		const name = parts[parts.length - 1];
		if (parts.length > 1) {
			const entry = this.#lookupEntry(parts.slice(0, -1), scope);
			return entry?.columns?.find((c) => c.name === name)?.type ?? '';
		}
		for (let sc = scope; sc; sc = sc.parent) {
			const hits = sc.entries.filter((en) => en.columns?.some((c) => c.name === name));
			if (hits.length === 1) return hits[0].columns?.find((c) => c.name === name)?.type ?? '';
			// Ambiguous, or possibly a column of an entry whose columns are unknown
			if (hits.length > 1 || sc.entries.some((en) => en.columns === null)) return '';
		}
		return '';
	}

	/**
	 * Name and type PostgreSQL gives an unaliased expression (FigureColname).
	 * @param {number} s @param {number} e @param {Scope} scope
	 * @returns {Figure}
	 */
	#figure(s, e, scope) {
		if (s >= e) return NO_NAME;
		if (this.#isPunct(s, '(') && this.#match[s] === e - 1) {
			if (this.#isQueryStart(s + 1, e - 1)) {
				// Scalar subquery: named and typed after its single column
				const first = this.analyzeQuery(s + 1, e - 1, scope, scope.ctes)[0];
				return first ? { name: first.name, strength: 2, type: first.type } : NO_NAME;
			}
			// (a, b) is an implicit ROW constructor
			if (this.#split(s + 1, e - 1, ',').length > 1) return { name: 'row', strength: 2, type: '' };
			return this.#figure(s + 1, e - 1, scope);
		}

		// Top-level operators make an unnamed expression, but AT TIME ZONE is timezone()
		let atTimeZone = false;
		for (let p = s; p < e; p = this.#skip(p)) {
			if (this.#word(p) === 'AT' && (this.#word(p + 1) === 'TIME' || this.#word(p + 1) === 'LOCAL')) {
				atTimeZone = true;
				continue;
			}
			if ((this.#isOp(p) && !this.#isOp(p, '::')) || OPERATOR_WORDS.has(this.#word(p) ?? '')) return NO_NAME;
		}
		if (atTimeZone) return { name: 'timezone', strength: 2, type: '' };

		let { figure, p } = this.#primary(s, e, scope);
		while (p < e) {
			if (this.#isOp(p, '::')) {
				const typeEnd = this.#typeEnd(p + 1, e);
				figure = castFigure(figure, this.#typeText(p + 1, typeEnd), this.#typeColumnName(p + 1, typeEnd));
				p = typeEnd;
			} else if (this.#isPunct(p, '[')) {
				figure = { ...figure, type: '' };
				p = this.#match[p] + 1;
			} else if (this.#isPunct(p, '.') && this.#ident(p + 1) !== null) {
				figure = { name: this.#ident(p + 1), strength: 2, type: '' };
				p += 2;
			} else if (this.#word(p) === 'COLLATE') {
				p = this.#identChain(p + 1, e).p;
			} else {
				return NO_NAME;
			}
		}
		return figure;
	}

	/**
	 * A primary expression at s, and the index past it.
	 * @param {number} s @param {number} e @param {Scope} scope
	 * @returns {{ figure: Figure, p: number }}
	 */
	#primary(s, e, scope) {
		const token = this.#t[s];
		const word = this.#word(s);

		if (this.#isPunct(s, '(')) {
			const close = this.#match[s];
			return { figure: this.#figure(s, close + 1, scope), p: close + 1 };
		}
		if (token.type === 'NUMBER' || token.type === 'STRING') return { figure: NO_NAME, p: s + 1 };
		if (word === 'NULL' || word === 'TRUE' || word === 'FALSE') return { figure: NO_NAME, p: s + 1 };

		if (word === 'CASE') {
			const end = this.#match[s];
			const elseAt = this.#lastTopLevelWord(s + 1, end, 'ELSE');
			const fallback = elseAt === -1 ? NO_NAME : this.#figure(elseAt + 1, end, scope);
			const figure = fallback.strength > 1 ? { name: fallback.name, strength: fallback.strength, type: '' } : { name: 'case', strength: 1, type: '' };
			return { figure, p: Math.min(end + 1, e) };
		}
		if (this.#isPunct(s + 1, '(') || this.#isPunct(s + 1, '[')) {
			const close = this.#match[s + 1];
			if (word === 'EXISTS') return { figure: { name: 'exists', strength: 2, type: '' }, p: close + 1 };
			if (word === 'ARRAY') return { figure: { name: 'array', strength: 2, type: '' }, p: close + 1 };
			if (word === 'CAST') {
				const asAt = this.#lastTopLevelWord(s + 2, close, 'AS');
				if (asAt === -1) return { figure: NO_NAME, p: close + 1 };
				const arg = this.#figure(s + 2, asAt, scope);
				return { figure: castFigure(arg, this.#typeText(asAt + 1, close), this.#typeColumnName(asAt + 1, close)), p: close + 1 };
			}
			if (word === 'TRIM') {
				const how = this.#word(s + 2);
				const name = how === 'LEADING' ? 'ltrim' : how === 'TRAILING' ? 'rtrim' : 'btrim';
				return { figure: { name, strength: 2, type: '' }, p: close + 1 };
			}
		}

		// Typed literal: date '2024-01-01', interval '1 day', timestamp with time zone '...'
		const typeEnd = this.#typeEnd(s, e);
		if (typeEnd > s && this.#t[typeEnd]?.type === 'STRING') {
			let p = typeEnd + 1;
			if (this.#word(s) === 'INTERVAL') {
				while (p < e && INTERVAL_FIELD_WORDS.has(this.#word(p) ?? '')) p++;
				if (this.#isPunct(p, '(')) p = this.#match[p] + 1;
			}
			return { figure: { name: this.#typeColumnName(s, typeEnd), strength: 1, type: this.#typeText(s, typeEnd) }, p };
		}

		// Column reference or function call
		const { parts, p: afterChain } = this.#identChain(s, e);
		if (parts.length === 0) return { figure: NO_NAME, p: e };
		const name = parts[parts.length - 1];
		let p = afterChain;
		if (this.#isPunct(p, '(')) {
			p = this.#match[p] + 1;
			// Aggregate and window decorations keep the function's name
			for (;;) {
				if (this.#word(p) === 'WITHIN' && this.#word(p + 1) === 'GROUP' && this.#isPunct(p + 2, '(')) {
					p = this.#match[p + 2] + 1;
				} else if (this.#word(p) === 'FILTER' && this.#isPunct(p + 1, '(')) {
					p = this.#match[p + 1] + 1;
				} else if (this.#word(p) === 'OVER') {
					p = this.#isPunct(p + 1, '(') ? this.#match[p + 1] + 1 : p + 2;
				} else {
					break;
				}
			}
			return { figure: { name, strength: 2, type: '' }, p };
		}
		return { figure: { name, strength: 2, type: this.#columnType(parts, scope) }, p };
	}

	// --- types ---------------------------------------------------------------

	/**
	 * End of a type name starting at s: words, qualification, modifiers, array bounds,
	 * and the multi-word forms (character varying, double precision, with time zone).
	 * @param {number} s @param {number} e
	 */
	#typeEnd(s, e) {
		if (s >= e || this.#ident(s) === null) return s;
		const isInterval = this.#word(s) === 'INTERVAL';
		let p = s + 1;
		while (this.#isPunct(p, '.') && this.#ident(p + 1) !== null) p += 2;
		while (p < e) {
			const word = this.#word(p);
			if (word === 'VARYING' || word === 'PRECISION') {
				p++;
			} else if ((word === 'WITH' || word === 'WITHOUT') && this.#word(p + 1) === 'TIME' && this.#word(p + 2) === 'ZONE') {
				p += 3;
			} else if (this.#isPunct(p, '(') || this.#isPunct(p, '[')) {
				p = this.#match[p] + 1;
			} else if (word === 'ARRAY') {
				p++;
			} else if (isInterval && word && INTERVAL_FIELD_WORDS.has(word)) {
				p++;
			} else {
				break;
			}
		}
		return Math.min(p, e);
	}

	/**
	 * A type as written, formatted like table column types: "character varying(255)".
	 * @param {number} s @param {number} e
	 */
	#typeText(s, e) {
		let text = '';
		for (let p = s; p < e; p++) {
			const token = this.#t[p];
			if (token.type === 'PUNCTUATION' || token.type === 'NUMBER') {
				text += token.value;
			} else {
				const value = token.type === 'QUOTED_IDENTIFIER' ? token.value : token.value.toLowerCase();
				const previous = text[text.length - 1];
				text += text.length > 0 && previous !== '(' && previous !== '.' && previous !== ',' ? ` ${value}` : value;
			}
		}
		return text;
	}

	/**
	 * The name PostgreSQL gives a cast column whose argument has no name: the last part
	 * of the type's internal name, which for SQL-standard spellings comes from the grammar.
	 * @param {number} s @param {number} e
	 */
	#typeColumnName(s, e) {
		const { parts } = this.#identChain(s, e);
		if (parts.length !== 1 || this.#t[s].type === 'QUOTED_IDENTIFIER') {
			return parts[parts.length - 1] ?? '?column?';
		}
		/** @type {string[]} */
		const words = [];
		for (let p = s; p < e; p++) {
			if (this.#isPunct(p, '(') || this.#isPunct(p, '[')) {
				p = this.#match[p];
				continue;
			}
			const word = this.#word(p);
			if (word) words.push(word);
		}
		const spelled = words.join(' ');
		const withTimeZone = spelled.includes('WITH TIME ZONE');
		switch (words[0]) {
			case 'INT':
			case 'INTEGER':
				return 'int4';
			case 'SMALLINT':
				return 'int2';
			case 'BIGINT':
				return 'int8';
			case 'REAL':
				return 'float4';
			case 'FLOAT': {
				const precision = this.#isPunct(s + 1, '(') ? Number(this.#t[s + 2]?.value) : NaN;
				return precision >= 1 && precision <= 24 ? 'float4' : 'float8';
			}
			case 'DOUBLE':
				return 'float8';
			case 'DECIMAL':
			case 'DEC':
			case 'NUMERIC':
				return 'numeric';
			case 'BOOLEAN':
				return 'bool';
			case 'CHARACTER':
			case 'CHAR':
			case 'NCHAR':
			case 'NATIONAL':
				return words.includes('VARYING') ? 'varchar' : 'bpchar';
			case 'VARCHAR':
				return 'varchar';
			case 'BIT':
				return words.includes('VARYING') ? 'varbit' : 'bit';
			case 'TIMESTAMP':
				return withTimeZone ? 'timestamptz' : 'timestamp';
			case 'TIME':
				return withTimeZone ? 'timetz' : 'time';
			default:
				return parts[0];
		}
	}
}

/**
 * FigureColname for a TypeCast: the argument's name when it has a real one, else the type's.
 * @param {Figure} arg @param {string} typeText @param {string} typeName
 * @returns {Figure}
 */
function castFigure(arg, typeText, typeName) {
	if (arg.strength <= 1) return { name: typeName, strength: 1, type: typeText };
	return { name: arg.name, strength: arg.strength, type: typeText };
}
