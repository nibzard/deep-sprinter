type Schema = {
  $ref?: string;
  type?: string | string[];
  const?: string | number | boolean | null;
  enum?: (string | number | boolean | null)[];
  allOf?: Schema[];
  anyOf?: Schema[];
  oneOf?: Schema[];
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean | Schema;
  items?: Schema;
};

type Media = Record<string, { schema?: Schema }>;

export interface OpenApiDocument {
  components: { schemas: Record<string, Schema> };
  paths: Record<string, Record<string, {
    operationId?: string;
    requestBody?: { content: Media };
    responses: Record<string, { content?: Media }>;
  }>>;
}

function render(schema: Schema, indent = '', required = schema.required ?? []): string {
  if (schema.$ref !== undefined) {
    const name = /^#\/components\/schemas\/(\w+)$/.exec(schema.$ref)?.[1];
    if (name === undefined) throw new Error(`Unsupported schema reference ${schema.$ref}`);
    return name;
  }
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.enum !== undefined) return schema.enum.map((value) => JSON.stringify(value)).join(' | ');

  const parts: string[] = [];
  const memberIndent = `${indent}  `;
  if (schema.properties !== undefined) {
    const properties = Object.entries(schema.properties).map(([name, property]) =>
      `${memberIndent}${name}${required.includes(name) ? '' : '?'}: ${render(property, memberIndent)};`,
    );
    parts.push(`{\n${properties.join('\n')}\n${indent}}`);
  }
  if (typeof schema.additionalProperties === 'object') {
    parts.push(`Record<string, ${render(schema.additionalProperties, indent)}>`);
  } else if (schema.additionalProperties === true) {
    parts.push('Record<string, unknown>');
  }
  const union = schema.oneOf ?? schema.anyOf;
  if (union !== undefined) {
    const variants = union.map((variant) => render(variant, indent, variant.required ?? required)).join(' | ');
    parts.push(parts.length === 0 ? variants : `(${variants})`);
  }
  if (schema.allOf !== undefined) parts.push(...schema.allOf.map((member) => render(member, indent)));
  if (parts.length > 0) return parts.join(' & ');

  if (Array.isArray(schema.type)) return schema.type.map((type) => render({ type }, indent)).join(' | ');
  switch (schema.type) {
    case 'array': return `Array<${render(schema.items ?? {}, indent)}>`;
    case 'object': return 'object';
    case 'integer': return 'number';
    case 'number':
    case 'boolean':
    case 'string':
    case 'null': return schema.type;
    case undefined: return 'unknown';
    default: throw new Error(`Unsupported schema type ${schema.type}`);
  }
}

export function generateResearchContract(document: OpenApiDocument): string {
  const types = Object.entries(document.components.schemas).map(([name, schema]) =>
    `export type ${name} = ${render(schema)};`,
  );
  const operations: string[] = [];
  for (const [path, methods] of Object.entries(document.paths)) {
    if (!path.startsWith('/v1/') || path === '/v1/openapi.json') continue;
    for (const operation of Object.values(methods)) {
      if (operation.operationId === undefined) continue;
      const success = Object.entries(operation.responses).find(([status]) => status.startsWith('2'))?.[1];
      const content = success?.content;
      const response = content?.['application/json']?.schema ?? content?.['text/event-stream']?.schema;
      const request = operation.requestBody?.content['application/json']?.schema;
      operations.push(`  ${operation.operationId}: {${request === undefined ? '' : ` request: ${render(request, '  ')};`} response: ${response === undefined ? 'void' : render(response, '  ')} };`);
    }
  }
  const header = '// Generated from src/api/openapi.json. Run bun web/lib/generate-research-contract.ts from the repository root.';
  return `${header}\n\n${types.join('\n\n')}\n\nexport interface ResearchOperations {\n${operations.join('\n')}\n}\n`;
}

if (import.meta.main) {
  const source = Bun.file(new URL('../../src/api/openapi.json', import.meta.url));
  const target = new URL('./research-contract.ts', import.meta.url);
  await Bun.write(target, generateResearchContract(await source.json()));
}
