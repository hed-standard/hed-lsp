# HED-LSP Documentation

This documentation describes the architecture and implementation of the HED Language Server Protocol (LSP) extension for VS Code.

## What is HED-LSP?

HED-LSP provides intelligent editing support for [HED (Hierarchical Event Descriptors)](https://www.hedtags.org) annotations in JSON sidecar files. It offers:

- **Validation** - Real-time error detection for invalid HED strings
- **Autocomplete** - Schema-aware tag suggestions with semantic search
- **Hover** - Tag descriptions and documentation on hover
- **Diagnostics** - Inline error messages with HED error codes

The user pages are also published in [HED resources](https://www.hedtags.org/hed-resources/).
Build it locally with `uv venv && uv pip install -r docs/requirements.txt && .venv/bin/sphinx-build -b html docs docs/_build/html`.

## Documentation Index

| Document | Description |
|----------|-------------|
| [Installation](./installation.md) | Install, update, and uninstall the extension |
| [Quickstart](./quickstart.md) | A five-minute walkthrough of a first sidecar |
| [Using the extension](./user_guide.md) | Every feature by task, and the settings |
| [Choosing an engine](./engines_and_semantic_search.md) | Public, local, or your own engine: privacy, speed, and setup |
| [Troubleshooting and FAQ](./troubleshooting.md) | Common problems and questions |
| [Command line and HTTP engine](./tools.md) | `hed-suggest` and the HTTP daemon |
| [Architecture](./architecture.md) | Overall system design and component interaction |
| [Completion System](./completion.md) | How autocomplete works, including trigger logic |
| [Semantic Search](./semantic-search.md) | Dual-embedding architecture for intelligent suggestions |
| [Engine Modes](./engine-modes.md) | Remote and local engine in the extension: what is sent, fallback to the local engine, privacy |
| [HTTP Daemon](./daemon.md) | The v1 API, limits and settings, logging, and the container image |
| [Deploying on hedtools](./deployment-hedtools.md) | Runbook for the container on the hedtools host: topology, steps with approval gates, the Apache route, measurement, monitoring, privacy, and rollback |
| [Extending](./extending.md) | How to add new keywords and customize behavior |

## Quick Start

```bash
# Install dependencies
bun install

# Build the project
bun run compile

# Run in VS Code
# Press F5 to launch Extension Development Host
```

## Architecture Overview

```mermaid
graph TB
    subgraph "VS Code Client"
        A[Extension] --> B[Language Client]
    end

    subgraph "LSP Server"
        B <--> C[Server Connection]
        C --> D[Document Manager]
        D --> E[Validation]
        D --> F[Completion]
        D --> G[Hover]

        E --> H[HED Validator]
        F --> I[Schema Manager]
        F --> J[Embeddings Manager]
        G --> I
    end

    subgraph "Data Sources"
        I --> K[(HED Schema)]
        J --> L[(Tag Embeddings)]
        J --> M[(Keyword Embeddings)]
    end
```

## Key Components

### Server (`server/src/`)

| File | Purpose |
|------|---------|
| `server.ts` | LSP connection, request routing |
| `completion.ts` | Autocomplete provider |
| `diagnostics.ts` | Document diagnostics, mapped from engine validation |
| `remoteEngine.ts` | Remote engine client for remote mode, with fallback to the local engine |
| `hover.ts` | Hover information provider |
| `documentParser.ts` | JSON parsing for HED strings |

### Engine (`server/src/engine/`)

| File | Purpose |
|------|---------|
| `index.ts` | Public surface: `validate`, suggestions, schema access |
| `validation.ts` | HED string validation, free of language-server types |
| `schemaManager.ts` | Schema loading and caching |
| `embeddings.ts` | Semantic search with dual-embedding |
| `embeddingWorker.ts` | The worker thread that runs the embedding model |
| `suggestionEngine.ts` | Suggestion cascade shared by the server, CLI, and eval tooling |
| `log.ts` | Engine logger, stderr by default |

### Daemon (`server/src/daemon/`)

| File | Purpose |
|------|---------|
| `server.ts` | HTTP routing, the v1 envelope, the endpoints, and the limits |
| `config.ts` | `HED_LSP_*` settings, validated at startup |
| `limits.ts` | Token buckets, the bounded client table, and in-flight slots |
| `schemas.ts` | Schema allowlist, load state, and backoff |
| `semantic.ts` | Semantic state machine, slot, and queue |
| `main.ts` | Entry point |
| `loadTest.ts` | Load harness |

### Client (`client/src/`)

| File | Purpose |
|------|---------|
| `extension.ts` | VS Code extension entry point |

### Data (`server/data/`)

| File | Purpose |
|------|---------|
| `tag-embeddings.compact.json` | Pre-computed embeddings for semantic search |

## Technology Stack

- **Language**: TypeScript
- **LSP**: `vscode-languageserver` / `vscode-languageclient`
- **Validation**: `hed-validator` (npm package)
- **Embeddings**: `@huggingface/transformers` with Qwen3-Embedding-0.6B
