# Semantic Search System

This document describes the dual-embedding architecture used for intelligent tag suggestions.

## The Problem

Users often search for HED tags using terms that don't exactly match tag names:

| User types | Expected tag | Challenge |
|------------|--------------|-----------|
| marmoset | Animal | "marmoset" isn't in schema |
| horse | Animal | Need domain knowledge |
| listening | Hear | Verb form vs. tag name |
| elephant | Animal | Common word, not in schema |

Standard embedding models (like Qwen3) understand general language but lack neuroscience domain knowledge. For example, the embedding for "marmoset" is not naturally close to "Animal" because the model doesn't know marmosets are primates.

## The Solution: Dual-Embedding Architecture

We use two complementary embedding sets:

```mermaid
graph TB
    subgraph "Keyword Embeddings"
        K1[dog] --> T1[Animal]
        K2[cat] --> T1
        K3[marmoset] --> T1
        K4[horse] --> T1
        K1 --> T2[Animal-agent]
        K2 --> T2
        K3 --> T2
        K4 --> T2
    end

    subgraph "Tag Embeddings"
        E1[Animal vector]
        E2[Building vector]
        E3[Event vector]
        E4[Sound vector]
    end

    Q[Query: bird] --> S1[Search keywords]
    Q --> S2[Search tags]

    S1 --> R1[dog: 0.75]
    S1 --> R2[cat: 0.72]
    S1 --> R3[horse: 0.70]

    S2 --> R4[Animal: 0.65]
    S2 --> R5[Sound: 0.40]

    R1 --> V[Votes for Animal: 3]
    R2 --> V
    R3 --> V

    V --> C[Combine Evidence]
    R4 --> C

    C --> F[Animal: HIGH confidence]
```

### Components

1. **Keyword Embeddings** (386 curated terms in `server/src/engine/anchorKeywords.ts`)
   - Each keyword points to one or more HED schema tags; extension words are not targets, because extensions are unbounded words rather than tags
   - Examples: "marmoset" → [Animal, Animal-agent]
   - Acts as "anchors" that vote for tags

2. **Tag Embeddings** (2,023 HED tags)
   - Direct embeddings of tag names
   - Used for similarity matching

3. **Deterministic Index** (fallback)
   - Exact keyword → tag mappings
   - Instant lookup, no embedding needed

## Search Algorithm

```mermaid
flowchart TD
    A[Query: bird] --> B{Exact keyword match?}

    B -->|Yes| C[Return keyword tags at 95%]
    B -->|No| D[Generate query embedding]

    D --> E[Search Keyword Embeddings]
    D --> F[Search Tag Embeddings]

    E --> G[Find similar keywords]
    G --> H[Collect votes for targets]

    F --> I[Find similar tags directly]

    H --> J[Combine Evidence]
    I --> J

    J --> K{Tag has both sources?}
    K -->|Yes| L[Boost score 1.5x]
    K -->|No| M[Use single score]

    L --> N[Rank results]
    M --> N

    N --> O[Return top matches]
```

### Step-by-Step Example

Query: **"bird"** (not in keyword index)

**Step 1: Generate query embedding**
```
embed("bird") → [0.12, -0.34, 0.56, ...]  # 1024 dimensions
```

**Step 2: Search keyword embeddings**
```
"bird" ↔ "dog":     0.75 → votes for [Animal, Animal-agent]
"bird" ↔ "cat":     0.72 → votes for [Animal, Animal-agent]
"bird" ↔ "horse":   0.70 → votes for [Animal, Animal-agent]
"bird" ↔ "fish":    0.68 → votes for [Animal, Animal-agent]

Keyword votes: {Animal: 4, Animal-agent: 4}
```

**Step 3: Search tag embeddings**
```
"bird" ↔ "Animal":   0.65
"bird" ↔ "Sound":    0.45
"bird" ↔ "See":      0.42

Direct matches: {Animal: 0.65, Sound: 0.45, See: 0.42}
```

**Step 4: Combine evidence**
```
Animal:
  - Keyword evidence: 4 votes, max similarity 0.75
  - Direct evidence: 0.65
  - BOTH sources → 1.5x boost
  - Combined score: 0.94

Sound:
  - Keyword evidence: none
  - Direct evidence: 0.45
  - Single source
  - Combined score: 0.45
```

**Result**: Animal ranks first with high confidence.

## Checking Matches Against the Requested Schema

The index is built for one schema set (`EMBEDDING_SCHEMA_VERSION`, currently `8.5.0,sc:score_2.2.0,la:lang_1.2.0,mo:mouse_1.0.0`), but a request can name another.
`findSuggestions` in `server/src/engine/suggestionEngine.ts` therefore checks every candidate against the requested schema before suggesting it:

- A semantic match is mapped through its library: the index prefix `sc:` stands for SCORE, `la:` for LANG, and `mo:` for MOUSE.
  The match is suggested with the prefix the request gives that library, or bare when the request loads it without a prefix.
  A request for `8.5.0,sc:score_2.2.0` gets `sc:Sharp-wave`, a request for `8.5.0,xs:score_2.2.0` gets `xs:Sharp-wave`, and a request for `8.4.0` gets no SCORE tag.
- A match whose tag the requested schema lacks is dropped, so a tag added in 8.5.0 is not suggested under 8.4.0.
- Keyword-mapping targets are checked the same way, so targets that the schema lacks, such as `Button`, are not suggested.
- A value child (`Sharp-wave-#` in the index, `RGB-red-#` from the schema search) is suggested as its term (`Sharp-wave`), because `-#` is not valid HED.
  Some such terms need a value before they validate: `Duration`, `Delay`, and `sc:Episode-event-count` fail with `TAG_REQUIRES_CHILD` alone, so write `Term/<value>`.
- `Def`, `Def-expand`, and `Definition` are never suggested, because each needs the name of a definition.
- The prefixes of the index are read from `EMBEDDING_SCHEMA_VERSION`. A part of that spec that is neither a standard version nor a library is logged once as a warning, and its matches are dropped.
  A library loaded there without a prefix makes the unprefixed matches stand for that library as well as for the standard schema.

The check looks each tag up in the schema the request already loaded, which the schema manager caches, so it never loads a schema per request.
Editor completion of a partly typed tag works against the schema of the document (from its `dataset_description.json`, or the configured version).
Its schema-search matches and extension suggestions come from that schema, with the prefixes it gives its libraries, and its semantic and keyword matches get the same check as above.
When that schema cannot be loaded, completion uses the default schema instead and does not try the document's version again for 60 seconds.
Completion offers no `<term>-#` form, neither for a partly typed tag nor after `Term/`.
Completion at the top level and after `Term/` still lists tags of the configured schema, not the document's.
A dropped match is not replaced, so a request under another schema can get fewer than `top` semantic suggestions.

## Score Calculation

```typescript
// For tags with keyword votes
const keywordScore = maxSimilarity * (1 + Math.log(votes + 1) * 0.2);
const boostMultiplier = directSimilarity > 0 ? 1.5 : 1.0;
const combinedScore = keywordScore * boostMultiplier + directSimilarity * 0.3;

// For tags with only direct match
const combinedScore = directSimilarity;
```

## Similarity Thresholds

| Threshold | Value | Purpose |
|-----------|-------|---------|
| Keyword similarity | 0.6 | Minimum to consider keyword match |
| Tag similarity | 0.5 | Minimum for direct tag match |
| Top keywords | 10 | Number of similar keywords to use |
| Exact match score | 0.95 | Score for deterministic matches |
| Semantic cap | 0.94 | Maximum semantic match score |

The keyword and tag thresholds are fixed, while the level of the similarities changes with the query: a short word such as `arm` scores about 0.8 against many unrelated tags, so its matches are close to arbitrary.
A cut computed for each query was tried and did not clear its gate; see [the experiment](#pre-registered-experiment-relative-similarity-cut).

## Embedding Model

- **Model**: Qwen3-Embedding-0.6B, `neuromechanist/Qwen3-Embedding-0.6B-ONNX-Q8` at `uint8`. The file is byte-identical to `onnx-community/Qwen3-Embedding-0.6B-ONNX` at `q8` (same SHA-256), so the shipped vectors and runtime queries use the same weights. Settings live in `server/src/engine/embeddingConfig.ts`.
- **Dimensions**: 1024
- **Size**: ~600MB (downloaded on first use)
- **Pooling**: Last token
- **Normalization**: L2 normalized (cosine = dot product)
- **Query format**: raw (the query, lowercased, with no instruction). Documents are embedded bare. See [Evaluation](#evaluation) for the query-instruction experiment.

## Pre-computed Embeddings

Embeddings are pre-generated to avoid runtime model loading:

```
server/data/tag-embeddings.compact.json (~22MB, 2,023 tags and 386 keywords)
├── version: "3.0"
├── modelId: "neuromechanist/Qwen3-Embedding-0.6B-ONNX-Q8"
├── schemaVersion: "8.5.0,sc:score_2.2.0,la:lang_1.2.0,mo:mouse_1.0.0"
├── dimensions: 1024
├── tags: [
│   { tag: "Animal", longForm: "Item/...", vector: [...] },
│   ...
│ ]
└── keywords: [
    { keyword: "marmoset", targets: ["Animal", "Animal-agent"], vector: [...] },
    ...
  ]
```

## Keyword Categories

The keyword index covers neuroscience-relevant terms:

| Category | Examples | Target Tags |
|----------|----------|-------------|
| Lab Animals | marmoset, macaque, mouse, rat | Animal, Animal-agent |
| Human Participants | subject, participant, patient | Human-agent, Experiment-participant |
| Stimuli | stimulus, target, distractor | Experimental-stimulus, Sensory-event |
| Timing | onset, offset, duration | Onset, Offset, Duration |
| Cognitive States | attention, focus, alert | Attentive, Alert |
| Emotions | happy, sad, fearful | Happy, Sad, Fearful |
| Sensory | visual, auditory, touch | See, Hear, Touch |
| Motor | press, click, saccade | Press, Move-eyes |
| Equipment | screen, headphones, keyboard | Computer-screen, Headphones |
| Neuroimaging | EEG, fMRI, spike | Measurement-event, Data-feature |

See [Extending](./extending.md) for how to add new keywords.

## Fallback Behavior

The system degrades gracefully:

```mermaid
flowchart TD
    A[Query] --> B{Embeddings loaded?}

    B -->|No| C{Can load file?}
    C -->|Yes| D[Load embeddings]
    C -->|No| E[Use prefix match only]

    B -->|Yes| F{Exact keyword?}
    D --> F

    F -->|Yes| G[Return keyword matches]
    F -->|No| H{Model available?}

    H -->|Yes| I[Full dual-embedding search]
    H -->|No| J[Return empty semantic results]

    G --> K[Results]
    I --> K
    J --> K
    E --> K
```

## Performance

| Operation | Time | Notes |
|-----------|------|-------|
| Exact keyword lookup | <1ms | Hash table lookup |
| Embedding search | ~50ms | Pre-computed vectors |
| Model inference | ~200ms | Only when needed |
| File loading | ~500ms | Once at startup |

## Evaluation

The eval set (`server/eval/hed-examples-pairs.json`, format version 2) pairs 206 BIDS sidecar level descriptions with their HED strings, taken from `hed-examples` at commit `336a4fc`. The expected tags are the leaf tags of each string, resolved with the default HED schema (8.5.0). Dev and test are split by dataset.

The builder skips 56 pairs whose HED string does not validate under that schema, and 57 pairs with no leaf tags, such as definition-only or label-only strings. Most validation failures come from sidecar context that a standalone string cannot resolve, such as definition references and `{column}` placeholders, rather than from invalid annotations. The file records both counts.

Known limits of the set:

- 3 dev and 22 test pairs repeat another pair's query and expected tags. They are kept, because the set was frozen before the dev run.
- One dataset supplies 48 of the 96 dev pairs and 58 of the 110 test pairs, so pair-level intervals are optimistic.
- One study (`eeg_ds003645s`) appears in both splits as separate directories. Query text does not overlap between the splits.

Run the dev split with `bun run compile`, then:

```bash
node server/out/eval/evalSemantic.js --split dev
```

### Pre-registered experiment: query instruction

Three query formats were compared on the dev split (96 pairs): E0 raw, E1 Qwen's retrieval instruction, and E2 an HED-specific instruction. The gate required a variant to raise dev recall@10 by at least 2.0 points over E0; on the test split, the gate requires recall@10 and hit@10 not to drop below E0. The test split was not read, because no variant cleared the dev gate.

Semantic-only results (`findSimilar`, top 10) on the default schema, with paired bootstrap 95% intervals against E0:

| Config | Query format | hit@10 | recall@10 | MRR | Recall@10 vs E0, points (95% CI) |
|--------|--------------|--------|-----------|-----|----------------------------------|
| E0 | raw | 32.3% | 16.3% | 0.198 | baseline |
| E1 | Qwen instruction | 16.7% | 8.7% | 0.126 | -7.6 [-13.2, -1.9] |
| E2 | HED instruction | 10.4% | 3.0% | 0.050 | -13.4 [-19.2, -8.1] |

Queries with no semantic candidate at all (dev, 96 queries): E0 1, E1 33, E2 45. Mean candidates per query: E0 9.8, E1 2.8, E2 2.3.

**Verdict:** neither instruction cleared the gate, so the runtime keeps the raw format. This release does change search results (a regenerated index and cut anchor targets); see the limits below.

An earlier run on schema 8.4.0 (before the extension cleanup and the regeneration) gave the same verdict: E1 -11.2 points and E2 -13.7 points of recall against a 32.3% E0 hit rate. Its numbers are not comparable with the table above.

**Confound 1, thresholds:** the similarity thresholds (0.6 for keyword votes, 0.5 for direct tag matches) were calibrated on raw queries. Instruction formats shift the similarity scale down, so most candidates fall below the thresholds. This experiment therefore measures the instructions together with the fixed thresholds. A fair comparison needs per-format thresholds calibrated on dev, which is a separate pre-registered experiment.

**Confound 2, batch composition:** the stored document vectors come from padded batches of 32, while runtime queries are embedded one at a time. A single-text embedding of a tag name differs from its stored vector by cosine 0.94 to 0.97 on sampled tags. Re-embedding the first 32 tags as a padded batch reproduces the stored vectors exactly, so the stored values depend on batch composition. Regenerating the index for schema 8.5.0 added 14 tags, which regrouped the batches: 1,962 of the 1,994 previously shipped tag vectors moved (mean cosine 0.950 to the old vector). The instruction comparison therefore also depends on how the documents were batched. Embedding each document alone would remove this dependence; that change is not made here.

### Pre-registered experiment: relative similarity cut

The fixed thresholds were compared with cuts computed from the query's own similarities to all tags, on the dev split (96 pairs), the raw query format, and 2000 paired bootstrap resamples.
The gate was fixed before any tuning.
Semantic precision@5 (expected tags among the first five, always divided by 5) had to rise by at least 5.0 points with an interval above 0.
Semantic recall@10, end-to-end recall@10, and end-to-end mean reciprocal rank (MRR) each had to keep the lower bound of their interval at or above -1.0 point.

Two families of rules were swept over saved dev scores, with two parameters each, one for the keyword cut and one for the tag cut.
The scoring was varied as well: each family was tried with the combined score computed from the cosine similarities, as in production, and from the excess over the cut.
The best rule of each family was:

| Family | Best rule for precision@5 | Precision@5, points (95% CI) |
|--------|---------------------------|------------------------------|
| z-score | keywords 1.5 and tags 2.6 standard deviations above the mean | +4.2 [2.3, 6.3] |
| Margin above a percentile | keywords 0.03 below and tags 0.035 above the 95th percentile, scored by the excess over the cut | +4.6 [2.7, 6.9] |

Both fall short of the 5.0 points, so the best rule of the whole sweep, at +4.6 [2.7, 6.9], also failed.
The sweep ran in a script that is not in the repository, so its figures cannot be reproduced from here; the harness figures below can.

The harness keeps one rule of the second family, which lies on a plateau of the sweep instead of at a single high point: keywords above the 95th percentile, and tags 0.04 above it, with the cosine scoring.

```bash
node server/out/eval/evalSemantic.js --split dev --configs E0 --cut relative
```

| Metric | Absolute | Relative | Difference, points (95% CI) |
|--------|----------|----------|-----------------------------|
| Semantic precision@5 | 6.5% | 10.6% | +4.2 [2.3, 6.3] |
| Semantic recall@10 | 16.3% | 24.3% | +8.0 [3.5, 13.1] |
| End-to-end recall@10 | 50.7% | 51.3% | +0.6 [-0.4, 1.9] |
| End-to-end MRR | 0.646 | 0.646 | 0.0 [-0.3, 0.4] |
| End-to-end precision@5 | 17.9% | 17.3% | -0.6 (no interval computed) |

What users would see did not get more precise: the end-to-end list, which puts keyword and schema matches first, has slightly lower precision@5 with the relative cut.

**Verdict:** no rule cleared the gate, so production keeps the fixed thresholds, and the test split was not read.
The gains come from better order, not from shorter lists: the rules with the best precision still return ten matches for nearly every query, and `arm` still gets `Animal`, `Move`, and `Sweet`.
The rules that remove those from `arm` raise precision@5 by at most 2.7 points, and what they leave is no better (`Action`, `Race`, `Angle`, `Star`, `Road`).
The best values were picked from thousands of settings on the same 96 pairs, so they are optimistic.
The harness output and the best rules are in the file of 2026-12-23 in `server/eval/results/`.

## Future Improvements

1. **More keywords**: Add clinical, pharmacology, VR terms
2. **Learned weights**: Train keyword→tag weights from usage
3. **Contextual search**: Consider surrounding tags
4. **Typo tolerance**: Fuzzy matching for keywords
