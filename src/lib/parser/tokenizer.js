/** @import { Token, TokenType } from './types.js' */

const KEYWORDS = new Set([
	'ADD',
	'ALTER',
	'ALWAYS',
	'AND',
	'AS',
	'BIGINT',
	'BOOLEAN',
	'CHAR',
	'CHARACTER',
	'CONSTRAINT',
	'CREATE',
	'DATABASE',
	'DEFAULT',
	'EXISTS',
	'FOREIGN',
	'FROM',
	'GENERATED',
	'IDENTITY',
	'IF',
	'INTEGER',
	'JSONB',
	'KEY',
	'NOT',
	'NULL',
	'ONLY',
	'PRIMARY',
	'REFERENCES',
	'SCHEMA',
	'SELECT',
	'SET',
	'SYSTEM',
	'TABLE',
	'TEXT',
	'TIME',
	'TIMESTAMP',
	'TIMESTAMPTZ',
	'UNIQUE',
	'VARCHAR',
	'VARYING',
	'WITH',
	'WITHOUT',
	'ZONE'
]);

/**
 * Tokenizes SQL text into an array of tokens
 * @param {string} sql - The SQL text to tokenize
 * @returns {Token[]} Array of tokens
 */
export function tokenize(sql) {
	/** @type {Token[]} */
	const tokens = [];
	let pos = 0;
	let line = 1;
	let column = 1;

	while (pos < sql.length) {
		const char = sql[pos];

		// Newline
		if (char === '\n') {
			pos++;
			line++;
			column = 1;
			continue;
		}

		// Whitespace (not newline)
		if (/\s/.test(char)) {
			pos++;
			column++;
			continue;
		}

		// Line comment
		if (char === '-' && sql[pos + 1] === '-') {
			const start = pos;
			pos += 2;
			while (pos < sql.length && sql[pos] !== '\n') {
				pos++;
			}
			column += pos - start;
			continue;
		}

		// Block comment
		if (char === '/' && sql[pos + 1] === '*') {
			pos += 2;
			column += 2;
			while (pos < sql.length - 1) {
				if (sql[pos] === '*' && sql[pos + 1] === '/') {
					pos += 2;
					column += 2;
					break;
				}
				if (sql[pos] === '\n') {
					line++;
					column = 1;
				} else {
					column++;
				}
				pos++;
			}
			continue;
		}

		// Dollar-quoted string: $$...$$ or $tag$...$tag$ (function bodies, DO blocks).
		// A `$` followed by a digit is a positional parameter, not a quote.
		if (char === '$') {
			const tagMatch = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(pos, pos + 64));
			if (tagMatch) {
				const tag = tagMatch[0];
				const start = pos;
				const startLine = line;
				const startColumn = column;
				const bodyStart = pos + tag.length;
				const close = sql.indexOf(tag, bodyStart);
				const bodyEnd = close === -1 ? sql.length : close;
				const end = close === -1 ? sql.length : close + tag.length;
				for (let i = pos; i < end; i++) {
					if (sql[i] === '\n') {
						line++;
						column = 1;
					} else {
						column++;
					}
				}
				pos = end;
				tokens.push({
					type: 'STRING',
					value: sql.slice(bodyStart, bodyEnd),
					line: startLine,
					column: startColumn,
					start,
					end
				});
				continue;
			}
		}

		// Prefixed string constants: E'...' (backslash escapes), B'...', X'...', N'...'
		if (/[eEbBxXnN]/.test(char) && sql[pos + 1] === "'" && !/[A-Za-z0-9_$]/.test(sql[pos - 1] ?? '')) {
			const escapes = char === 'e' || char === 'E';
			const start = pos;
			const startLine = line;
			const startColumn = column;
			pos += 2;
			column += 2;
			let value = '';
			while (pos < sql.length) {
				const c = sql[pos];
				if (escapes && c === '\\' && pos + 1 < sql.length) {
					value += c + sql[pos + 1];
					if (sql[pos + 1] === '\n') {
						line++;
						column = 1;
					} else {
						column += 2;
					}
					pos += 2;
					continue;
				}
				if (c === "'") {
					if (sql[pos + 1] === "'") {
						value += "'";
						pos += 2;
						column += 2;
						continue;
					}
					pos++;
					column++;
					break;
				}
				if (c === '\n') {
					line++;
					column = 1;
				} else {
					column++;
				}
				value += c;
				pos++;
			}
			tokens.push({ type: 'STRING', value, line: startLine, column: startColumn, start, end: pos });
			continue;
		}

		// Quoted identifier
		if (char === '"') {
			const start = pos;
			const startLine = line;
			const startColumn = column;
			pos++;
			column++;
			let value = '';
			while (pos < sql.length) {
				if (sql[pos] === '"') {
					if (sql[pos + 1] === '"') {
						// Escaped quote
						value += '"';
						pos += 2;
						column += 2;
					} else {
						pos++;
						column++;
						break;
					}
				} else {
					value += sql[pos];
					pos++;
					column++;
				}
			}
			tokens.push({
				type: 'QUOTED_IDENTIFIER',
				value,
				line: startLine,
				column: startColumn,
				start,
				end: pos
			});
			continue;
		}

		// String literal
		if (char === "'") {
			const start = pos;
			const startLine = line;
			const startColumn = column;
			pos++;
			column++;
			let value = '';
			while (pos < sql.length) {
				if (sql[pos] === "'") {
					if (sql[pos + 1] === "'") {
						// Escaped quote
						value += "'";
						pos += 2;
						column += 2;
					} else {
						pos++;
						column++;
						break;
					}
				} else {
					value += sql[pos];
					pos++;
					column++;
				}
			}
			tokens.push({
				type: 'STRING',
				value,
				line: startLine,
				column: startColumn,
				start,
				end: pos
			});
			continue;
		}

		// Number
		if (/[0-9]/.test(char)) {
			const start = pos;
			const startLine = line;
			const startColumn = column;
			let value = '';
			while (pos < sql.length && /[0-9.]/.test(sql[pos])) {
				value += sql[pos];
				pos++;
				column++;
			}
			tokens.push({
				type: 'NUMBER',
				value,
				line: startLine,
				column: startColumn,
				start,
				end: pos
			});
			continue;
		}

		// Identifier or keyword
		if (/[a-zA-Z_]/.test(char)) {
			const start = pos;
			const startLine = line;
			const startColumn = column;
			let value = '';
			// PostgreSQL allows $ after the first character of an identifier
			while (pos < sql.length && /[a-zA-Z0-9_$]/.test(sql[pos])) {
				value += sql[pos];
				pos++;
				column++;
			}
			const upperValue = value.toUpperCase();
			if (KEYWORDS.has(upperValue)) {
				tokens.push({
					type: 'KEYWORD',
					value: upperValue,
					line: startLine,
					column: startColumn,
					start,
					end: pos
				});
			} else {
				// Unquoted identifiers fold to lowercase
				tokens.push({
					type: 'IDENTIFIER',
					value: value.toLowerCase(),
					line: startLine,
					column: startColumn,
					start,
					end: pos
				});
			}
			continue;
		}

		// Punctuation
		if ('(),;.[]'.includes(char)) {
			tokens.push({
				type: 'PUNCTUATION',
				value: char,
				line,
				column,
				start: pos,
				end: pos + 1
			});
			pos++;
			column++;
			continue;
		}

		// Operators (single characters, plus the common two-character forms)
		if ('<>=!+-*/:|~@#%^&?'.includes(char)) {
			const start = pos;
			const startLine = line;
			const startColumn = column;
			let value = char;
			pos++;
			column++;
			// Handle two-character operators
			if (pos < sql.length) {
				const next = sql[pos];
				if (
					(char === '<' && (next === '>' || next === '=')) ||
					(char === '>' && next === '=') ||
					(char === '!' && next === '=') ||
					(char === ':' && next === ':')
				) {
					value += next;
					pos++;
					column++;
				}
			}
			tokens.push({
				type: 'OPERATOR',
				value,
				line: startLine,
				column: startColumn,
				start,
				end: pos
			});
			continue;
		}

		// Unknown character - skip
		pos++;
		column++;
	}

	tokens.push({
		type: 'EOF',
		value: '',
		line,
		column,
		start: sql.length,
		end: sql.length
	});

	return tokens;
}

/**
 * Creates a token stream for easier parsing
 */
export class TokenStream {
	/** @type {Token[]} */
	#tokens;
	/** @type {number} */
	#pos = 0;

	/**
	 * @param {Token[]} tokens
	 */
	constructor(tokens) {
		this.#tokens = tokens;
	}

	/**
	 * Returns the current token without advancing
	 * @returns {Token}
	 */
	peek() {
		// Past the end (a caller consumed EOF) keep answering EOF rather than undefined
		return this.#tokens[Math.min(this.#pos, this.#tokens.length - 1)];
	}

	/**
	 * Look ahead n tokens
	 * @param {number} n
	 * @returns {Token}
	 */
	lookAhead(n) {
		const idx = this.#pos + n;
		if (idx >= this.#tokens.length) {
			return this.#tokens[this.#tokens.length - 1]; // EOF
		}
		return this.#tokens[idx];
	}

	/**
	 * Returns current token and advances
	 * @returns {Token}
	 */
	next() {
		const token = this.peek();
		this.#pos++;
		return token;
	}

	/**
	 * Check if current token matches type and optionally value
	 * @param {TokenType} type
	 * @param {string} [value]
	 * @returns {boolean}
	 */
	is(type, value) {
		const token = this.peek();
		if (token.type !== type) return false;
		if (value !== undefined && token.value !== value) return false;
		return true;
	}

	/**
	 * Consume a token if it matches, otherwise throw
	 * @param {TokenType} type
	 * @param {string} [value]
	 * @returns {Token}
	 */
	expect(type, value) {
		const token = this.next();
		if (token.type !== type) {
			throw new Error(`Expected ${type} but got ${token.type} at line ${token.line}`);
		}
		if (value !== undefined && token.value !== value) {
			throw new Error(`Expected "${value}" but got "${token.value}" at line ${token.line}`);
		}
		return token;
	}

	/**
	 * Consume a token if it matches, otherwise return null
	 * @param {TokenType} type
	 * @param {string} [value]
	 * @returns {Token | null}
	 */
	match(type, value) {
		if (this.is(type, value)) {
			return this.next();
		}
		return null;
	}

	/**
	 * Check if at end of tokens
	 * @returns {boolean}
	 */
	isEOF() {
		return this.peek().type === 'EOF';
	}

	/**
	 * Get current line number
	 * @returns {number}
	 */
	line() {
		return this.peek().line;
	}

	/**
	 * Save current position for backtracking
	 * @returns {number}
	 */
	save() {
		return this.#pos;
	}

	/**
	 * Restore to saved position
	 * @param {number} pos
	 */
	restore(pos) {
		this.#pos = pos;
	}
}
