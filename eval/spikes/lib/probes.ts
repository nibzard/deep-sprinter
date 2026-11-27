import type { ChatBody, Message } from "./cerebras";
import { QWEN_MODEL, extractionBody, object } from "./workloads";

export type ProbeGroup = "Reasoning control" | "Structured output" | "Schema shape" | "Constraint enforcement" | "Limits and parameters" | "Completion limit omitted";

export interface Probe {
  group: ProbeGroup;
  name: string;
  body: ChatBody;
  control?: boolean;
}

const messages = (...turns: string[]): Message[] => turns.map((content, i) => ({ role: i === 0 ? "system" : "user", content }));

const ask = messages(
  "You are a helpful assistant that generates movie recommendations.",
  "Suggest a famous R-rated sci-fi movie from the 1990s",
);
const think = messages("You answer briefly.", "What is 17 multiplied by 23? Answer with the number only.");
const director = messages("Return JSON only.", "Name the director of The Matrix.");
const oneGenre = messages("Return JSON only.", "Name the single main genre of Starship Troopers (1997). One genre only.");
const threeGenres = messages("Return JSON only.", "List exactly three genres of The Matrix.");

const schema = (s: unknown, strict = true): unknown => ({ type: "json_schema", json_schema: { name: "probe", strict, schema: s } });
const movie = object({ title: { type: "string" }, director: { type: "string" }, year: { type: "integer" } });
const titleYear = object({ title: { type: "string" }, year: { type: "integer" } });
const deep = (levels: number): unknown => {
  let s: unknown = object({ leaf: { type: "string" } });
  for (let i = 1; i < levels; i++) s = object({ n: s });
  return s;
};
const discriminated = (tag: (v: string) => unknown): unknown =>
  object({
    visual: {
      anyOf: [object({ kind: tag("finding"), headline: { type: "string" } }), object({ kind: tag("metric"), value: { type: "number" }, unit: { type: "string" } })],
    },
  });
const withNameRemoved = (s: unknown): unknown => {
  const rf = schema(s) as { json_schema: Record<string, unknown> };
  delete rf.json_schema.name;
  return rf;
};

type Fields = Record<string, unknown> & Pick<ChatBody, "messages">;

type Entry = [ProbeGroup, string, Fields];

const entries: Entry[] = [
  ["Reasoning control", "reasoning_effort omitted (provider default)", { messages: think, max_completion_tokens: 1024, reasoning_effort: undefined }],
  ["Reasoning control", "reasoning_effort none", { messages: think, reasoning_effort: "none", max_completion_tokens: 1024 }],
  ["Reasoning control", "reasoning_effort low", { messages: think, reasoning_effort: "low", max_completion_tokens: 1024 }],
  ["Reasoning control", "reasoning_effort medium", { messages: think, reasoning_effort: "medium", max_completion_tokens: 1024 }],
  ["Reasoning control", "reasoning_effort high", { messages: think, reasoning_effort: "high", max_completion_tokens: 1024 }],
  ["Reasoning control", "reasoning_effort xhigh", { messages: think, reasoning_effort: "xhigh", max_completion_tokens: 1024 }],
  ["Reasoning control", "reasoning_effort minimal", { messages: think, reasoning_effort: "minimal", max_completion_tokens: 1024 }],
  ["Reasoning control", "reasoning_effort max", { messages: think, reasoning_effort: "max", max_completion_tokens: 1024 }],
  ["Reasoning control", "reasoning_effort default", { messages: think, reasoning_effort: "default", max_completion_tokens: 1024 }],
  ["Reasoning control", "reasoning_effort auto", { messages: think, reasoning_effort: "auto", max_completion_tokens: 1024 }],
  ["Reasoning control", "reasoning_format parsed", { messages: think, reasoning_effort: "low", reasoning_format: "parsed", max_completion_tokens: 1024 }],
  ["Reasoning control", "reasoning_format none", { messages: think, reasoning_effort: "low", reasoning_format: "none", max_completion_tokens: 1024 }],
  ["Reasoning control", "reasoning_format raw", { messages: think, reasoning_effort: "low", reasoning_format: "raw", max_completion_tokens: 1024 }],
  ["Reasoning control", "reasoning_format raw, json_schema", { messages: ask, reasoning_effort: "low", reasoning_format: "raw", response_format: schema(movie), max_completion_tokens: 1200 }],
  ["Reasoning control", "reasoning_format raw, json_schema, stream", { messages: ask, reasoning_effort: "low", reasoning_format: "raw", response_format: schema(movie), max_completion_tokens: 1200, stream: true, stream_options: { include_usage: true } }],
  ["Reasoning control", "reasoning_format hidden", { messages: think, reasoning_effort: "low", reasoning_format: "hidden", max_completion_tokens: 1024 }],
  ["Reasoning control", "clear_thinking true", { messages: think, reasoning_effort: "low", clear_thinking: true, max_completion_tokens: 1024 }],
  ["Reasoning control", "disable_reasoning true", { messages: think, disable_reasoning: true, max_completion_tokens: 1024 }],
  ["Reasoning control", "disable_reasoning true, extraction prompt", { ...extractionBody(0, { maxTokens: 1536, stream: false }), disable_reasoning: true }],
  ["Reasoning control", "reasoning_effort omitted, extraction prompt", { ...extractionBody(0, { maxTokens: 1536, stream: false }), reasoning_effort: undefined }],
  ["Reasoning control", "disable_reasoning false, reasoning_effort none", { messages: think, disable_reasoning: false, reasoning_effort: "none", max_completion_tokens: 1024 }],
  ["Reasoning control", "disable_reasoning true, reasoning_effort high", { messages: think, disable_reasoning: true, reasoning_effort: "high", max_completion_tokens: 1024 }],
  ["Reasoning control", "enable_thinking false", { messages: think, enable_thinking: false, max_completion_tokens: 1024 }],
  ["Reasoning control", "reasoning_effort none, enable_thinking true", { messages: think, reasoning_effort: "none", enable_thinking: true, max_completion_tokens: 1024 }],
  ["Reasoning control", "thinking_budget 16", { messages: think, reasoning_effort: "low", thinking_budget: 16, max_completion_tokens: 1024 }],
  ["Reasoning control", "preserve_thinking true", { messages: think, reasoning_effort: "none", preserve_thinking: true, max_completion_tokens: 1024 }],

  ["Structured output", "response_format text", { messages: ask, response_format: { type: "text" }, max_completion_tokens: 128 }],
  ["Structured output", "response_format json_object", { messages: messages("You are a helpful assistant that generates movie recommendations. Respond with JSON.", ask[1].content), response_format: { type: "json_object" }, max_completion_tokens: 256 }],
  ["Structured output", "response_format json_object, stream", { messages: messages("You are a helpful assistant that generates movie recommendations. Respond with JSON.", ask[1].content), response_format: { type: "json_object" }, max_completion_tokens: 256, stream: true, stream_options: { include_usage: true } }],
  ["Structured output", "json_schema strict true", { messages: ask, response_format: schema(movie), max_completion_tokens: 256 }],
  ["Structured output", "json_schema strict false", { messages: ask, response_format: schema(movie, false), max_completion_tokens: 256 }],
  ["Structured output", "json_schema strict omitted", { messages: ask, response_format: { type: "json_schema", json_schema: { name: "probe", schema: movie } }, max_completion_tokens: 256 }],
  ["Structured output", "json_schema strict true, stream", { messages: ask, response_format: schema(movie), max_completion_tokens: 256, stream: true, stream_options: { include_usage: true } }],

  ["Schema shape", "root is an array", { messages: ask, response_format: schema({ type: "array", items: { type: "string" } }) }],
  ["Schema shape", "root is a string enum", { messages: ask, response_format: schema({ type: "string", enum: ["G", "PG"] }) }],
  ["Schema shape", "root without properties", { messages: ask, response_format: schema({ type: "object" }) }],
  ["Schema shape", "empty object", { messages: ask, response_format: schema(object({})) }],
  ["Schema shape", "boolean schema", { messages: ask, response_format: schema(true) }],
  ["Schema shape", "additionalProperties omitted", { messages: ask, response_format: schema({ type: "object", properties: movie.properties, required: movie.required }) }],
  ["Schema shape", "additionalProperties true", { messages: ask, response_format: schema({ ...movie, additionalProperties: true }) }],
  ["Schema shape", "additionalProperties is a schema (record)", { messages: ask, response_format: schema({ type: "object", properties: { byTitle: { type: "object", additionalProperties: { type: "integer" } } }, required: ["byTitle"] }) }],
  ["Schema shape", "nested object without additionalProperties", { messages: ask, response_format: schema(object({ cast: { type: "array", items: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } } })) }],
  ["Schema shape", "optional fields (required is a subset)", { messages: ask, response_format: schema({ ...object({ title: { type: "string" }, director: { type: "string" }, year: { type: "integer" } }), required: ["title", "year"] }) }],
  ["Schema shape", "enum", { messages: ask, response_format: schema(object({ rating: { type: "string", enum: ["G", "PG", "PG-13", "R"] } })) }],
  ["Schema shape", "const", { messages: ask, response_format: schema(object({ kind: { const: "movie" }, title: { type: "string" } })) }],
  ["Schema shape", "number minimum and maximum", { messages: ask, response_format: schema(object({ year: { type: "integer", minimum: 1900, maximum: 1999 } })) }],
  ["Schema shape", "number exclusiveMinimum and exclusiveMaximum", { messages: ask, response_format: schema(object({ score: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1 } })) }],
  ["Schema shape", "anyOf, nested", { messages: ask, response_format: schema(object({ id: { anyOf: [{ type: "string" }, { type: "integer" }] } })) }],
  ["Schema shape", "anyOf with null (nullable)", { messages: messages("Return JSON.", "Give a movie with title and an optional director"), response_format: schema(object({ title: { type: "string" }, director: { anyOf: [{ type: "string" }, { type: "null" }] } })) }],
  ["Schema shape", "type array [string, null]", { messages: ask, response_format: schema(object({ director: { type: ["string", "null"] } })) }],
  ["Schema shape", "oneOf", { messages: ask, response_format: schema(object({ id: { oneOf: [{ type: "string" }, { type: "integer" }] } })) }],
  ["Schema shape", "allOf", { messages: ask, response_format: schema(object({ title: { allOf: [{ type: "string" }] } })) }],
  ["Schema shape", "nullable true", { messages: ask, response_format: schema(object({ director: { type: "string", nullable: true } })) }],
  ["Schema shape", "string pattern", { messages: ask, response_format: schema(object({ title: { type: "string", pattern: "^[A-Z]" } })) }],
  ["Schema shape", "string format", { messages: ask, response_format: schema(object({ title: { type: "string", format: "date-time" } })) }],
  ["Schema shape", "string minLength and maxLength", { messages: ask, response_format: schema(object({ title: { type: "string", minLength: 1, maxLength: 80 } })) }],
  ["Schema shape", "array minItems and maxItems", { messages: ask, response_format: schema(object({ genres: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 3 } })) }],
  ["Schema shape", "array without items", { messages: ask, response_format: schema(object({ genres: { type: "array" } })) }],
  ["Schema shape", "array items true", { messages: ask, response_format: schema(object({ genres: { type: "array", items: true } })) }],
  ["Schema shape", "array prefixItems", { messages: ask, response_format: schema(object({ pair: { prefixItems: [{ type: "string" }, { type: "integer" }], items: false } })) }],
  ["Schema shape", "$defs with local $ref", { messages: ask, response_format: schema({ ...object({ director: { $ref: "#/$defs/person" } }), $defs: { person: object({ name: { type: "string" } }) } }) }],
  ["Schema shape", "recursive $ref", { messages: ask, response_format: schema({ ...object({ node: { $ref: "#/$defs/node" } }), $defs: { node: object({ child: { $ref: "#/$defs/node" } }) } }) }],
  ["Schema shape", "external $ref", { messages: ask, response_format: schema(object({ director: { $ref: "https://example.com/person.json" } })) }],
  ["Schema shape", "if and then", { messages: ask, response_format: schema({ ...object({ year: { type: "integer" } }), if: { properties: { year: { const: 1999 } } }, then: { properties: { note: { type: "string" } } } }) }],
  ["Schema shape", "patternProperties", { messages: ask, response_format: schema({ ...object({ year: { type: "integer" } }), patternProperties: { "^x-": { type: "string" } } }) }],
  ["Schema shape", "unevaluatedProperties false", { messages: ask, response_format: schema({ ...titleYear, unevaluatedProperties: false }) }],
  ["Schema shape", "dependentRequired", { messages: ask, response_format: schema({ ...titleYear, dependentRequired: { year: ["title"] } }) }],
  ["Schema shape", "minProperties and maxProperties", { messages: ask, response_format: schema({ ...titleYear, minProperties: 1, maxProperties: 2 }) }],
  ["Schema shape", "uniqueItems", { messages: ask, response_format: schema(object({ genres: { type: "array", items: { type: "string" }, uniqueItems: true } })) }],
  ["Schema shape", "nesting depth 10", { messages: ask, response_format: schema(deep(10)) }],
  ["Schema shape", "nesting depth 12", { messages: ask, response_format: schema(deep(12)) }],
  ["Schema shape", "json_schema.name missing", { messages: ask, response_format: withNameRemoved(movie) }],
  ["Schema shape", "json_schema.description", { messages: ask, response_format: { type: "json_schema", json_schema: { name: "probe", strict: true, description: "A movie", schema: movie } } }],
  ["Schema shape", "annotations: $schema, title, description, default", { messages: ask, response_format: schema({ ...object({ title: { type: "string", description: "Movie title" }, year: { type: "integer", title: "Year", default: 1999 } }), title: "Movie", $schema: "https://json-schema.org/draft/2020-12/schema" }) }],
  ["Schema shape", "discriminated union with enum", { messages: ask, response_format: schema(discriminated((v) => ({ type: "string", enum: [v] }))) }],
  ["Schema shape", "discriminated union with const", { messages: ask, response_format: schema(discriminated((v) => ({ const: v }))) }],

  ["Constraint enforcement", "minimum 2020 on year, prompt asks 1990s, strict", { messages: ask, response_format: schema(object({ title: { type: "string" }, year: { type: "integer", minimum: 2020, maximum: 2030 } })) }],
  ["Constraint enforcement", "minimum 2020 on year, prompt asks 1990s, strict false", { messages: ask, response_format: schema(object({ title: { type: "string" }, year: { type: "integer", minimum: 2020, maximum: 2030 } }), false) }],
  ["Constraint enforcement", "enum [G, PG] on rating, prompt asks R, strict", { messages: ask, response_format: schema(object({ title: { type: "string" }, rating: { type: "string", enum: ["G", "PG"] } })) }],
  ["Constraint enforcement", "enum [G, PG] on rating, prompt asks R, strict false", { messages: ask, response_format: schema(object({ title: { type: "string" }, rating: { type: "string", enum: ["G", "PG"] } }), false) }],
  ["Constraint enforcement", "pattern ^[0-9]{4}$ on title, strict", { messages: ask, response_format: schema(object({ title: { type: "string", pattern: "^[0-9]{4}$" } })) }],
  ["Constraint enforcement", "pattern ^[0-9]{4}$ on title, strict false", { messages: ask, response_format: schema(object({ title: { type: "string", pattern: "^[0-9]{4}$" } }), false) }],
  ["Constraint enforcement", "pattern ^[A-Z ]+$ on director, strict", { messages: director, response_format: schema(object({ director: { type: "string", pattern: "^[A-Z ]+$" } })) }],
  ["Constraint enforcement", "pattern ^[A-Z ]+$ on director, strict false", { messages: director, response_format: schema(object({ director: { type: "string", pattern: "^[A-Z ]+$" } }), false) }],
  ["Constraint enforcement", "format email on title, strict", { messages: ask, response_format: schema(object({ title: { type: "string", format: "email" } })) }],
  ["Constraint enforcement", "format email on title, strict false", { messages: ask, response_format: schema(object({ title: { type: "string", format: "email" } }), false) }],
  ["Constraint enforcement", "maxLength 3 on title, strict", { messages: ask, response_format: schema(object({ title: { type: "string", maxLength: 3 } })) }],
  ["Constraint enforcement", "maxLength 3 on title, strict false", { messages: ask, response_format: schema(object({ title: { type: "string", maxLength: 3 } }), false) }],
  ["Constraint enforcement", "minLength 200 on title, strict", { messages: ask, response_format: schema(object({ title: { type: "string", minLength: 200 } })) }],
  ["Constraint enforcement", "minItems 3 on genres, prompt says one, strict", { messages: oneGenre, response_format: schema(object({ genres: { type: "array", items: { type: "string" }, minItems: 3 } })) }],
  ["Constraint enforcement", "minItems 3 on genres, prompt says one, strict false", { messages: oneGenre, response_format: schema(object({ genres: { type: "array", items: { type: "string" }, minItems: 3 } }), false) }],
  ["Constraint enforcement", "maxItems 1 on genres, prompt asks three, strict", { messages: threeGenres, response_format: schema(object({ genres: { type: "array", items: { type: "string" }, maxItems: 1 } })) }],
  ["Constraint enforcement", "maxItems 1 on genres, prompt asks three, strict false", { messages: threeGenres, response_format: schema(object({ genres: { type: "array", items: { type: "string" }, maxItems: 1 } }), false) }],
  ["Constraint enforcement", "multipleOf 10 on year, strict", { messages: ask, response_format: schema(object({ year: { type: "integer", multipleOf: 10 } })) }],

  ["Limits and parameters", "max_tokens alias", { messages: think, max_tokens: 64 }],
  ["Limits and parameters", "max_tokens and max_completion_tokens together", { messages: think, max_tokens: 64, max_completion_tokens: 64 }],
  ["Limits and parameters", "max_completion_tokens 0", { messages: think, max_completion_tokens: 0 }],
  ["Limits and parameters", "max_completion_tokens -1", { messages: think, max_completion_tokens: -1 }],
  ["Limits and parameters", "max_completion_tokens 40961", { messages: think, max_completion_tokens: 40961 }],
  ["Limits and parameters", "temperature 0", { messages: think, temperature: 0, max_completion_tokens: 64 }],
  ["Limits and parameters", "temperature 2.1", { messages: think, temperature: 2.1, max_completion_tokens: 64 }],
  ["Limits and parameters", "seed 42", { messages: think, seed: 42, max_completion_tokens: 64 }],
  ["Limits and parameters", "unknown top-level field", { messages: think, fizz_buzz: 1, max_completion_tokens: 64 }],

  ["Completion limit omitted", "max_completion_tokens omitted, plain prompt", { messages: think, max_completion_tokens: undefined }],
  ["Completion limit omitted", "max_completion_tokens omitted, json_schema with bounded fields", { messages: ask, response_format: schema(object({ rating: { type: "string", enum: ["G", "PG", "PG-13", "R"] }, year: { type: "integer", minimum: 1900, maximum: 1999 } })) }],
  ["Completion limit omitted", "max_completion_tokens omitted, json_schema with string fields", { messages: ask, response_format: schema(movie) }],
];

const OMITTED_LIMIT = "Completion limit omitted";

export const PROBES: Probe[] = entries.map(([group, name, fields]) => {
  // A probe that sets no reasoning option sends `none`, so that its answer has no reasoning tokens. A probe that sets `disable_reasoning` sends no `reasoning_effort`, because the API rejects both fields together.
  const body: ChatBody = { model: QWEN_MODEL, ...fields };
  if (!("reasoning_effort" in fields) && !("disable_reasoning" in fields)) body.reasoning_effort = "none";
  // A request without a completion limit reserves a large number of tokens at the provider for a time after it completes. Only the probes of that group omit the limit, so that the other probes do not get 429 answers.
  if (group !== OMITTED_LIMIT && body.max_completion_tokens === undefined && body.max_tokens === undefined) body.max_completion_tokens = 256;
  return { group, name, body };
});
