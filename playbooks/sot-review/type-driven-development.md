# Type-Driven Development Reference

Use the type system to make invalid values, states, and transitions difficult or impossible to express while keeping code idiomatic and proportional.

## Core Principles

1. **Parse, don't scatter validation:** Treat external inputs (CLI, env, config, files, network, DB rows, third-party responses) as untrusted. Parse once at the boundary into refined domain types and return structured errors (`Result`/`Either`/parse outcome).
2. **Make illegal states unrepresentable:** Replace mutually exclusive boolean flags and bags of optional fields with closed sum types (discriminated unions, enums with payloads, sealed records) and typestate/lifecycle transitions.
3. **Preserve semantic identity:** Use newtypes/branded types/value objects when same-shaped primitives (e.g., `userId` vs `tenantId`) can be swapped or carry a real invariant.
4. **Preserve proof in return types:** Return refined values instead of `void` or the original loose type.
5. **Consume exhaustively:** Match over closed variants with compiler-checked exhaustiveness (`match`, `never` checks, sealed switches). Keep an explicit unknown case only at independently evolving external protocol boundaries.
6. **Single source of schema truth:** Derive static types from authoritative schemas (Zod/JSON Schema, Serde, OpenAPI/Protobuf) rather than maintaining parallel handwritten shapes.
7. **Eliminate or confine escape hatches:** Treat `any`, unchecked casts, non-null assertions, force unwraps, and suppression directives as proof gaps.
8. **Stay proportional:** Strengthen types only when the prevented failure class justifies the ceremony. Do not introduce type-level puzzles or wrap every primitive.

## Language Pattern Quick-Map

| Intent | TypeScript | Rust | C# / .NET |
|---|---|---|---|
| Sum / ADT | Discriminated union + `satisfies` | `enum` with payloads | `sealed record` hierarchy |
| Refined value | Branded type + schema parser | Newtype with private field | `readonly record struct` + `TryCreate` |
| Boundary failure | Discriminated result / Zod | `Result<T, E>` | Result type / `TryParse` |
| Exhaustiveness | `never` check in `default` | `match` without wildcard | Exhaustive `switch` expression |
