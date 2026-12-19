import { describe, it, expect } from 'vitest';
import { parsePostgresSQL } from './postgres.js';
import { tokenize } from './tokenizer.js';

const SCHEMA = `
CREATE TABLE users (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL,
  email VARCHAR(255),
  created_at TIMESTAMP WITH TIME ZONE NOT NULL
);
CREATE TABLE sales.orders (
  id integer PRIMARY KEY,
  user_id BIGINT REFERENCES users (id),
  total numeric(10,2),
  created_at timestamptz
);
`;

/**
 * Parse SQL and return the named relation plus the whole result.
 * @param {string} sql
 * @param {string} name
 */
function view(sql, name) {
	const result = parsePostgresSQL(sql);
	const relation = result.tables.find((t) => t.qualifiedName === name);
	return { relation, result };
}

/** @param {import('./types.js').Table | undefined} relation */
function columnsOf(relation) {
	return relation?.columns.map((c) => [c.name, c.type]);
}

/** @param {import('./types.js').ParseResult} result @param {string} name */
function sourcesOf(result, name) {
	return result.viewDependencies.filter((d) => d.view === name).map((d) => d.source);
}

describe('CREATE VIEW statements', () => {
	it('adds views to the relations, in source order, with their kind', () => {
		const result = parsePostgresSQL(`
			CREATE VIEW v1 AS SELECT 1 AS one;
			CREATE TABLE t (id int);
			CREATE MATERIALIZED VIEW reporting.m AS SELECT id FROM t;
		`);
		expect(result.errors).toEqual([]);
		expect(result.tables.map((t) => [t.qualifiedName, t.kind])).toEqual([
			['public.v1', 'view'],
			['public.t', 'table'],
			['reporting.m', 'materialized_view']
		]);
	});

	it('accepts OR REPLACE, TEMP, IF NOT EXISTS, options and trailing clauses', () => {
		const result = parsePostgresSQL(`
			CREATE OR REPLACE TEMPORARY VIEW a WITH (security_barrier = true) AS SELECT 1 AS x WITH LOCAL CHECK OPTION;
			CREATE MATERIALIZED VIEW IF NOT EXISTS b USING heap WITH (fillfactor = 70) TABLESPACE fast AS SELECT 2 AS y WITH NO DATA;
			CREATE VIEW c AS SELECT 3 AS z WITH CHECK OPTION;
		`);
		expect(result.errors).toEqual([]);
		expect(result.tables.map((t) => [t.qualifiedName, columnsOf(t)])).toEqual([
			['public.a', [['x', '']]],
			['public.b', [['y', '']]],
			['public.c', [['z', '']]]
		]);
	});

	it('does not mistake other CREATE statements for views', () => {
		const result = parsePostgresSQL(`
			CREATE OR REPLACE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;
			CREATE INDEX ix ON users (name);
			CREATE TABLE t (id int);
		`);
		expect(result.tables.map((t) => t.qualifiedName)).toEqual(['public.t']);
		expect(result.errors).toEqual([]);
	});

	it('records the source range of the whole statement', () => {
		const sql = `CREATE TABLE t (id int);\n\nCREATE VIEW v AS\n  SELECT id FROM t;\n-- after`;
		const { relation } = view(sql, 'public.v');
		const range = /** @type {{ start: number, end: number }} */ (relation?.sourceRange);
		expect(sql.slice(range.start, range.end)).toBe('CREATE VIEW v AS\n  SELECT id FROM t;');
	});

	it('lets a later CREATE OR REPLACE VIEW replace an earlier one', () => {
		const result = parsePostgresSQL(`
			CREATE VIEW v AS SELECT 1 AS a;
			CREATE TABLE t (id int);
			CREATE OR REPLACE VIEW v AS SELECT 1 AS a, 2 AS b;
		`);
		expect(result.tables.map((t) => t.qualifiedName)).toEqual(['public.v', 'public.t']);
		expect(columnsOf(result.tables[0])).toEqual([['a', ''], ['b', '']]);
	});

	it('applies a column alias list to the first columns', () => {
		const { relation } = view(`${SCHEMA} CREATE VIEW v (user_name, mail) AS SELECT name, email, id FROM users;`, 'public.v');
		expect(columnsOf(relation)).toEqual([
			['user_name', 'text'],
			['mail', 'varchar(255)'],
			['id', 'bigint']
		]);
	});

	it('reports an unreadable header and carries on', () => {
		const result = parsePostgresSQL(`CREATE VIEW v SELECT 1; CREATE TABLE t (id int);`);
		expect(result.errors).toHaveLength(1);
		expect(result.tables.map((t) => t.qualifiedName)).toEqual(['public.t']);
	});
});

describe('view columns', () => {
	it('types plain column references from the tables they come from', () => {
		const { relation, result } = view(
			`${SCHEMA}
			CREATE VIEW order_summary AS
			SELECT o.id, u.name AS customer, o.total, sales.orders.created_at
			FROM sales.orders o JOIN users u ON u.id = o.user_id;`,
			'public.order_summary'
		);
		expect(result.errors).toEqual([]);
		expect(columnsOf(relation)).toEqual([
			['id', 'integer'],
			['customer', 'text'],
			['total', 'numeric(10,2)'],
			['created_at', 'timestamptz']
		]);
	});

	it('resolves unqualified columns only when exactly one FROM item has them', () => {
		const { relation } = view(
			`${SCHEMA} CREATE VIEW v AS SELECT name, total, created_at FROM users u JOIN sales.orders o ON o.user_id = u.id;`,
			'public.v'
		);
		expect(columnsOf(relation)).toEqual([
			['name', 'text'],
			['total', 'numeric(10,2)'],
			['created_at', '']
		]);
	});

	it('takes bare labels as aliases', () => {
		const { relation } = view(
			`${SCHEMA} CREATE VIEW v AS SELECT u.name customer, count(*) n, u.id::text "Key", u.email::character varying(20) FROM users u;`,
			'public.v'
		);
		expect(columnsOf(relation)).toEqual([
			['customer', 'text'],
			['n', ''],
			['Key', 'text'],
			['email', 'character varying(20)']
		]);
	});

	it('does not take the tail of an expression for a label', () => {
		const { relation } = view(
			`${SCHEMA}
			CREATE VIEW v AS SELECT
			  CASE WHEN u.id > 1 THEN 'a' END,
			  u.created_at::timestamp with time zone,
			  u.id::double precision,
			  u.name IS NULL,
			  u.created_at AT TIME ZONE u.name,
			  NOT u.id
			FROM users u;`,
			'public.v'
		);
		expect(columnsOf(relation)).toEqual([
			['case', ''],
			['created_at', 'timestamp with time zone'],
			['id', 'double precision'],
			['?column?', ''],
			['timezone', ''],
			['?column?', '']
		]);
	});

	it('names unaliased expressions as PostgreSQL does', () => {
		const { relation } = view(
			`${SCHEMA}
			CREATE VIEW v AS SELECT
			  lower(u.name),
			  public.my_func(u.id),
			  u.id + 1,
			  1,
			  'x'::text,
			  1::integer,
			  NULL::bigint,
			  '2024-01-01'::timestamp with time zone,
			  CAST(u.id AS bigint),
			  CAST('1' AS varchar(3)),
			  COALESCE(u.email, u.name),
			  NULLIF(u.email, ''),
			  EXISTS (SELECT 1 FROM sales.orders),
			  ARRAY[1, 2],
			  ARRAY(SELECT id FROM sales.orders),
			  CASE WHEN true THEN 1 ELSE u.id END,
			  CASE WHEN true THEN 1 ELSE 2 END,
			  date '2024-01-01',
			  interval '1' day,
			  trim(u.name),
			  trim(leading 'x' from u.name),
			  count(*) FILTER (WHERE u.id > 1),
			  row_number() OVER (ORDER BY u.id),
			  percentile_cont(0.5) WITHIN GROUP (ORDER BY u.id),
			  (u.name),
			  current_date,
			  u.name COLLATE "C"
			FROM users u;`,
			'public.v'
		);
		expect(columnsOf(relation)).toEqual([
			['lower', ''],
			['my_func', ''],
			['?column?', ''],
			['?column?', ''],
			['text', 'text'],
			['int4', 'integer'],
			['int8', 'bigint'],
			['timestamptz', 'timestamp with time zone'],
			['id', 'bigint'],
			['varchar', 'varchar(3)'],
			['coalesce', ''],
			['nullif', ''],
			['exists', ''],
			['array', ''],
			['array', ''],
			['id', ''],
			['case', ''],
			['date', 'date'],
			['interval', 'interval'],
			['btrim', ''],
			['ltrim', ''],
			['count', ''],
			['row_number', ''],
			['percentile_cont', ''],
			['name', 'text'],
			['current_date', ''],
			['name', 'text']
		]);
	});

	it('names and types a scalar subquery after its column', () => {
		const { relation, result } = view(
			`${SCHEMA}
			CREATE VIEW v AS SELECT u.id,
			  (SELECT o.total FROM sales.orders o WHERE o.user_id = u.id ORDER BY o.id LIMIT 1),
			  (SELECT max(o.id) AS last_order FROM sales.orders o WHERE o.user_id = u.id)
			FROM users u;`,
			'public.v'
		);
		expect(columnsOf(relation)).toEqual([
			['id', 'bigint'],
			['total', 'numeric(10,2)'],
			['last_order', '']
		]);
		expect(sourcesOf(result, 'public.v')).toEqual(['public.users', 'sales.orders']);
	});

	it('expands * and alias.* over known relations', () => {
		const { relation, result } = view(
			`${SCHEMA} CREATE VIEW v AS SELECT u.*, o.id AS order_id FROM users u, sales.orders o;`,
			'public.v'
		);
		expect(result.errors).toEqual([]);
		expect(columnsOf(relation)).toEqual([
			['id', 'bigint'],
			['name', 'text'],
			['email', 'varchar(255)'],
			['created_at', 'timestamp with time zone'],
			['order_id', 'integer']
		]);
		const all = view(`${SCHEMA} CREATE VIEW w AS SELECT * FROM users JOIN sales.orders ON true;`, 'public.w');
		expect(all.relation?.columns.map((c) => c.name)).toEqual(['id', 'name', 'email', 'created_at', 'id', 'user_id', 'total', 'created_at']);
	});

	it('merges USING and NATURAL join columns in *', () => {
		const sql = `
			CREATE TABLE a (id int, x text, shared int);
			CREATE TABLE b (id int, y text, shared int);
			CREATE VIEW u AS SELECT * FROM a JOIN b USING (id);
			CREATE VIEW n AS SELECT * FROM a NATURAL LEFT JOIN b;
		`;
		expect(view(sql, 'public.u').relation?.columns.map((c) => c.name)).toEqual(['id', 'x', 'shared', 'y', 'shared']);
		expect(view(sql, 'public.n').relation?.columns.map((c) => c.name)).toEqual(['id', 'shared', 'x', 'y']);
	});

	it('warns when * covers a relation whose columns are unknown', () => {
		const { relation, result } = view(`CREATE VIEW v AS SELECT * FROM somewhere_else;`, 'public.v');
		expect(relation?.columns).toEqual([]);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0].message).toContain('public.somewhere_else');
		expect(result.errors[0].line).toBe(1);
	});

	it('names set operation columns after the first operand, typed only where all operands agree', () => {
		const { relation, result } = view(
			`${SCHEMA} CREATE VIEW v AS SELECT id, name, created_at FROM users UNION ALL SELECT id, 'order', o.created_at FROM sales.orders o ORDER BY 1;`,
			'public.v'
		);
		// bigint vs integer and text vs a literal resolve to a common type we do not compute
		expect(columnsOf(relation)).toEqual([['id', ''], ['name', ''], ['created_at', '']]);
		expect(sourcesOf(result, 'public.v')).toEqual(['public.users', 'sales.orders']);
		const same = view(`${SCHEMA} CREATE VIEW w AS SELECT name FROM users UNION SELECT name FROM users u2;`, 'public.w');
		expect(columnsOf(same.relation)).toEqual([['name', 'text']]);
	});

	it('reads columns through CTEs and subqueries in FROM', () => {
		const { relation, result } = view(
			`${SCHEMA}
			CREATE VIEW v AS
			WITH recent (oid, amount) AS MATERIALIZED (SELECT id, total FROM sales.orders WHERE created_at > now() - interval '7 days')
			SELECT r.oid, r.amount, s.n, s.uname
			FROM recent r
			CROSS JOIN LATERAL (SELECT count(*) AS n, max(u.name) uname FROM users u) AS s;`,
			'public.v'
		);
		expect(result.errors).toEqual([]);
		expect(columnsOf(relation)).toEqual([
			['oid', 'integer'],
			['amount', 'numeric(10,2)'],
			['n', ''],
			['uname', '']
		]);
		expect(sourcesOf(result, 'public.v')).toEqual(['sales.orders', 'public.users']);
	});

	it('names VALUES columns column1..n and reads function column definitions', () => {
		const values = view(`CREATE VIEW v AS VALUES (1, 'a'), (2, 'b');`, 'public.v');
		expect(columnsOf(values.relation)).toEqual([['column1', ''], ['column2', '']]);
		const fn = view(`CREATE VIEW f AS SELECT * FROM jsonb_to_recordset('[]') AS x(a int, b text);`, 'public.f');
		expect(columnsOf(fn.relation)).toEqual([['a', 'int'], ['b', 'text']]);
	});

	it('handles a recursive view', () => {
		const { relation, result } = view(
			`CREATE TABLE node (id int, parent_id int);
			CREATE RECURSIVE VIEW tree (id, depth) AS
			  SELECT id, 0 FROM node WHERE parent_id IS NULL
			  UNION ALL
			  SELECT n.id, t.depth + 1 FROM node n JOIN tree t ON n.parent_id = t.id;`,
			'public.tree'
		);
		expect(result.errors).toEqual([]);
		expect(columnsOf(relation)).toEqual([['id', 'int'], ['depth', '']]);
		expect(sourcesOf(result, 'public.tree')).toEqual(['public.node']);
	});

	it('is not confused by IS DISTINCT FROM or WITHIN GROUP in the select list', () => {
		const { relation, result } = view(
			`${SCHEMA} CREATE VIEW v AS SELECT u.name IS DISTINCT FROM u.email AS changed, u.id FROM users u;`,
			'public.v'
		);
		expect(columnsOf(relation)).toEqual([['changed', ''], ['id', 'bigint']]);
		expect(sourcesOf(result, 'public.v')).toEqual(['public.users']);
	});
});

describe('view dependencies', () => {
	it('lists every relation read, at any depth, once', () => {
		const { result } = view(
			`${SCHEMA}
			CREATE TABLE audit (user_id bigint);
			CREATE VIEW v AS
			SELECT u.id FROM users u
			WHERE EXISTS (SELECT 1 FROM sales.orders o WHERE o.user_id = u.id)
			  AND u.id IN (SELECT user_id FROM audit)
			  AND u.id <> ALL (SELECT o2.user_id FROM sales.orders o2);`,
			'public.v'
		);
		expect(sourcesOf(result, 'public.v')).toEqual(['public.users', 'sales.orders', 'public.audit']);
	});

	it('reads pg_dump style parenthesised joins', () => {
		const { relation, result } = view(
			`${SCHEMA}
			CREATE TABLE audit (id int, user_id bigint);
			CREATE VIEW v AS
			 SELECT o.id AS order_id,
			    u.name
			   FROM ((sales.orders o
			     JOIN users u ON ((u.id = o.user_id)))
			     LEFT JOIN audit a ON ((a.user_id = u.id)));`,
			'public.v'
		);
		expect(result.errors).toEqual([]);
		expect(columnsOf(relation)).toEqual([['order_id', 'integer'], ['name', 'text']]);
		expect(sourcesOf(result, 'public.v')).toEqual(['sales.orders', 'public.users', 'public.audit']);
	});

	it('keeps only relations defined in the SQL, and never a CTE or the view itself', () => {
		const { result } = view(
			`${SCHEMA}
			CREATE VIEW v AS
			WITH users AS (SELECT 1 AS id)
			SELECT * FROM users, pg_catalog.pg_class, generate_series(1, 3) g;`,
			'public.v'
		);
		expect(sourcesOf(result, 'public.v')).toEqual([]);
	});

	it('resolves views that read from views, whatever their order in the file', () => {
		const { relation, result } = view(
			`CREATE VIEW top AS SELECT b.name FROM base b;
			CREATE VIEW base AS SELECT id, name FROM people;
			CREATE TABLE people (id int, name text);`,
			'public.top'
		);
		expect(result.errors).toEqual([]);
		expect(columnsOf(relation)).toEqual([['name', 'text']]);
		expect(result.viewDependencies).toEqual([
			{ view: 'public.top', source: 'public.base' },
			{ view: 'public.base', source: 'public.people' }
		]);
	});

	it('survives views that read from each other', () => {
		const result = parsePostgresSQL(`CREATE VIEW a AS SELECT x FROM b; CREATE VIEW b AS SELECT x FROM a;`);
		expect(result.tables.map((t) => t.qualifiedName)).toEqual(['public.a', 'public.b']);
		expect(result.viewDependencies).toEqual([
			{ view: 'public.a', source: 'public.b' },
			{ view: 'public.b', source: 'public.a' }
		]);
	});
});

describe('tokenizer additions', () => {
	it('reads dollar-quoted bodies as one string, so their DDL is not parsed', () => {
		const sql = `CREATE FUNCTION f() RETURNS void AS $body$ CREATE TABLE inner_t (id int); $body$ LANGUAGE sql;
CREATE TABLE outer_t (id int);`;
		const tokens = tokenize(sql);
		const body = tokens.find((t) => t.type === 'STRING');
		expect(body?.value).toBe(' CREATE TABLE inner_t (id int); ');
		expect(parsePostgresSQL(sql).tables.map((t) => t.qualifiedName)).toEqual(['public.outer_t']);
		// Positional parameters are not quotes
		expect(tokenize('SELECT $1').map((t) => t.type)).toEqual(['KEYWORD', 'NUMBER', 'EOF']);
	});

	it('reads E-strings with backslash escapes', () => {
		const tokens = tokenize(`SELECT E'it\\'s', x`);
		expect(tokens.map((t) => t.type)).toEqual(['KEYWORD', 'STRING', 'PUNCTUATION', 'IDENTIFIER', 'EOF']);
	});

	it('records source offsets', () => {
		const sql = 'SELECT "a b", 12';
		expect(tokenize(sql).map((t) => sql.slice(t.start, t.end))).toEqual(['SELECT', '"a b"', ',', '12', '']);
	});
});

describe('review regressions', () => {
	it('survives a header truncated after USING or TABLESPACE', () => {
		for (const tail of ['CREATE MATERIALIZED VIEW mv USING', 'CREATE VIEW v TABLESPACE']) {
			const result = parsePostgresSQL(`CREATE TABLE a (id int); ${tail}`);
			expect(result.tables.map((t) => t.qualifiedName)).toEqual(['public.a']);
			expect(result.errors.length).toBeGreaterThan(0);
		}
	});

	it('ends a view missing its ; where the next statement starts', () => {
		const sql = `CREATE TABLE a (id int, PRIMARY KEY (id));
CREATE VIEW v AS SELECT id FROM a
CREATE TABLE b (id int, a_id int REFERENCES a);`;
		const result = parsePostgresSQL(sql);
		expect(result.tables.map((t) => t.qualifiedName)).toEqual(['public.a', 'public.v', 'public.b']);
		expect(result.foreignKeys).toHaveLength(1);
		expect(result.errors.map((e) => e.message)).toEqual(["View public.v: missing ';' at the end of its statement"]);
		const v = result.tables[1];
		expect(sql.slice(v.sourceRange?.start, v.sourceRange?.end)).toBe('CREATE VIEW v AS SELECT id FROM a');
	});

	it('ends a view with an unclosed parenthesis at its ;', () => {
		const sql = `CREATE TABLE a (id int, PRIMARY KEY (id));
CREATE VIEW v AS SELECT coalesce(id, 0 FROM a;
CREATE TABLE b (id int, a_id int REFERENCES a);`;
		const result = parsePostgresSQL(sql);
		expect(result.tables.map((t) => t.qualifiedName)).toEqual(['public.a', 'public.v', 'public.b']);
		expect(result.foreignKeys).toHaveLength(1);
		const v = result.tables[1];
		expect(sql.slice(v.sourceRange?.start, v.sourceRange?.end)).toBe('CREATE VIEW v AS SELECT coalesce(id, 0 FROM a;');
	});

	it('keeps $ inside identifiers', () => {
		const result = parsePostgresSQL('CREATE TABLE t (a$b$c int, x int); CREATE TABLE u (id int PRIMARY KEY, t_id int REFERENCES t(x));');
		expect(result.tables.map((t) => [t.qualifiedName, t.columns.map((c) => c.name)])).toEqual([
			['public.t', ['a$b$c', 'x']],
			['public.u', ['id', 't_id']]
		]);
		expect(result.foreignKeys).toHaveLength(1);
	});

	it('reads a bare JOIN followed by a parenthesised subquery or join', () => {
		const sql = `CREATE TABLE a (id int); CREATE TABLE b (id int, a_id int); CREATE TABLE c (id int, b_id int, z text); CREATE TABLE d (id int);
			CREATE VIEW v AS SELECT a.id, s.* FROM a JOIN b ON b.a_id = a.id JOIN (SELECT b_id, z FROM c) s ON s.b_id = b.id;
			CREATE VIEW w AS SELECT a.id FROM a JOIN b ON b.a_id = a.id JOIN (c JOIN d ON d.id = c.id) ON c.b_id = b.id;`;
		const v = view(sql, 'public.v');
		expect(columnsOf(v.relation)).toEqual([['id', 'int'], ['b_id', 'int'], ['z', 'text']]);
		expect(v.result.errors).toEqual([]);
		expect(sourcesOf(v.result, 'public.w')).toEqual(['public.a', 'public.b', 'public.c', 'public.d']);
	});

	it('does not let a non-recursive CTE read itself', () => {
		const { relation, result } = view(
			`${SCHEMA} CREATE VIEW v AS WITH users AS (SELECT * FROM users WHERE id > 0) SELECT * FROM users;`,
			'public.v'
		);
		expect(relation?.columns.map((c) => c.name)).toEqual(['id', 'name', 'email', 'created_at']);
		expect(sourcesOf(result, 'public.v')).toEqual(['public.users']);
	});

	it('types a USING column only when both sides agree', () => {
		const sql = `CREATE TABLE a (id int, x int); CREATE TABLE b (id bigint, x int);
			CREATE VIEW u AS SELECT * FROM a JOIN b USING (id, x);`;
		expect(columnsOf(view(sql, 'public.u').relation)).toEqual([['id', ''], ['x', 'int']]);
	});

	it('names window calls, OPERATOR() expressions, keyword labels and row constructors correctly', () => {
		const { relation } = view(
			`CREATE TABLE t (x int, id int);
			CREATE VIEW v AS SELECT sum(x) OVER w, row_number() OVER w2, x OPERATOR(pg_catalog.+) id, x key, (1, 2)
			FROM t WINDOW w AS (), w2 AS ();`,
			'public.v'
		);
		expect(relation?.columns.map((c) => c.name)).toEqual(['sum', 'row_number', '?column?', 'key', 'row']);
	});

	it('does not take ROWS FROM for a second FROM clause', () => {
		const { relation } = view(`CREATE VIEW v AS SELECT * FROM ROWS FROM (generate_series(1, 2), unnest(ARRAY[1])) AS r(p, q);`, 'public.v');
		expect(relation?.columns.map((c) => c.name)).toEqual(['p', 'q']);
	});

	it('reports serial columns as integers and drops the unknown placeholder', () => {
		const { relation } = view(`CREATE TABLE t (a serial, b bigserial, c smallserial); CREATE VIEW v AS SELECT * FROM t;`, 'public.v');
		expect(columnsOf(relation)).toEqual([['a', 'integer'], ['b', 'bigint'], ['c', 'smallint']]);
	});

	it('keeps later joins after a keyword alias or TABLESAMPLE, and scans DISTINCT ON', () => {
		const sql = `CREATE TABLE a (id int); CREATE TABLE b (id int); CREATE TABLE c (id int);
			CREATE VIEW v1 AS SELECT 1 AS one FROM a key JOIN b ON b.id = key.id;
			CREATE VIEW v2 AS SELECT 1 AS one FROM a t TABLESAMPLE SYSTEM (10) JOIN b ON b.id = t.id;
			CREATE VIEW v3 AS SELECT DISTINCT ON ((SELECT max(id) FROM c)) a.id FROM a;`;
		const result = parsePostgresSQL(sql);
		expect(sourcesOf(result, 'public.v1')).toEqual(['public.a', 'public.b']);
		expect(sourcesOf(result, 'public.v2')).toEqual(['public.a', 'public.b']);
		expect(sourcesOf(result, 'public.v3')).toEqual(['public.c', 'public.a']);
	});

	it('counts lines through backslash-newlines in E-strings', () => {
		const tokens = tokenize("SELECT E'a\\\nb'\nFROM t");
		expect(tokens.find((t) => t.value === 'FROM')?.line).toBe(3);
	});
});
