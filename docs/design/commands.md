# Commands, pipelines, JSON and MCP

This note records how the v0.3 command registry prepares the typed pipelines of v0.4 and the MCP adapter of v0.7. The code it describes is in [src/command.ts](../../src/command.ts), [src/render.ts](../../src/render.ts), [src/shell.ts](../../src/shell.ts) and [src/adapters/mcp.ts](../../src/adapters/mcp.ts).

## One contract, several adapters

A command is data plus an Effect. It declares:

- a literal name and a description;
- input, output and error schemas;
- how a text adapter maps positional words to input fields;
- the capabilities it needs;
- `execute`, which returns `Effect.Effect<Output, Error, R>`.

Its schemas must decode and encode without services (`CommandSchema`). Every adapter can then decode input and encode output for any command, without knowing the command and without new requirements in its own type.

Adapters own everything that depends on where a call comes from: parsing, formatting, transport and which commands are exposed. Commands never print, never read the terminal and never check who calls them.

| Concern | Command | Adapter |
| --- | --- | --- |
| Input validation | Input schema | Decodes words or JSON with it |
| Result | Typed value | Renders text, encodes JSON |
| Errors | Error schema | Shows the message, or returns it to the client |
| Permissions | Declares capabilities | Exposes only allowed capabilities |
| State | Session service | Provides one session per client |

## Streaming commands

`Command.stream` defines a command whose result is a sequence. It declares an element schema and returns `Stream.Stream<A, E, R>`. Its output schema is the array of its elements, and its `execute` collects the stream, so adapters that need one value still work unchanged. `ls` and `ps` stream.

`registry.stream(name, input)` keeps the element, error and service types of the named command. Only streaming commands are accepted; the compiler rejects `registry.stream("free", {})`.

## Pipelines in v0.4

A pipeline will be one source command followed by stages:

```text
ps | filter threads > 4 | sort residentBytes desc | select pid name residentBytes | json
```

- The source must be a streaming command, or a command whose output is an array.
- Each stage maps a `Stream.Stream<A, E, R>` to a `Stream.Stream<B, E | E2, R | R2>`, and knows the schema of its input elements. `filter`, `sort` and `select` look up fields in the element schema before the stream starts, so an unknown field or a comparison with the wrong type is an input error that names the field.
- Literals such as `100MB` or `5m` decode through the field's schema, never through text matching.
- A renderer ends the pipeline. Without one, the shell renders a table. No stage formats or reparses text.

v0.3 already parses unquoted `|` into segments and accepts exactly one stage, `json`. Any other stage is rejected before the command runs.

## JSON

`renderJson` encodes a result with `Schema.toCodecJson(command.output)`. The schema decides the representation: a `DateTimeUtcFromString` field becomes an ISO string, and a command without output becomes `null`. The same encoding will serve JSON over MCP and any later HTTP adapter.

Streams render as one JSON array today. NDJSON for long or unbounded streams is a v0.4 option, and it needs only the element schema.

## MCP

`tools(registry, { allow })` turns registry commands into `effect/ai` `Tool` definitions:

- parameters, success and failure schemas are the command's schemas;
- commands without arguments use `Command.NoInput`, whose JSON Schema is an object as MCP requires (`Schema.Struct({})` produces `{"not":{"type":"null"}}`);
- `Tool.Readonly` is set when every capability is read-only, and `Tool.Destructive` for `power` and `spawn-processes`;
- typed command errors use failure mode `"return"`, so the client receives them as results.

A command is exposed only if all of its capabilities are allowed. The default allows `read-files` and `read-system`, which leaves out `mount`, `run` and `poweroff`. `mount` is not exposed for listing alone because the same command can also mount.

The adapter is not part of the guest image: `src/init.ts` does not import it, and the compiled `/init` contains no `effect/ai` code. v0.7 adds handlers that call `registry.invoke`, a session per client, the transport and the allowlist from Config, on top of Effect's `McpServer`. Two points remain to check then: MCP structured results must be objects, so array and scalar outputs may need a wrapper field, and `cd` changes only the client's session.

## Decisions

- **The shell allows every capability.** It is the console of the machine. Remote adapters start from read-only.
- **No services in command schemas.** Decoding and encoding stay pure, and an adapter's type does not depend on which commands are registered.
- **Streams collect into arrays for `execute`.** One code path serves the shell, JSON and MCP until a consumer needs incremental output.
- **`poweroff` asks init.** Shutdown goes through the `Power` service that only PID 1 provides, so adapters cannot bypass init's shutdown order.
