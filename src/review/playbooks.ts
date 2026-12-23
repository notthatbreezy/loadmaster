import { existsSync, readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";

export const ALL_SPECIALIST_IDS = [
  "type-safety",
  "correctness",
  "edge-cases",
  "security",
  "architecture",
  "assumptions",
  "performance",
  "testing",
  "maintainability",
  "release-manager",
  "scope-creep",
  "ponytail",
  "angry-reviewer",
] as const;

export type SpecialistId = (typeof ALL_SPECIALIST_IDS)[number];

export const PLAN_CORE_SPECIALISTS: readonly SpecialistId[] = [
  "type-safety",
  "correctness",
  "security",
  "architecture",
  "ponytail",
] as const;

export const IMPL_CORE_SPECIALISTS: readonly SpecialistId[] = [
  "type-safety",
  "correctness",
  "security",
  "testing",
  "ponytail",
  "angry-reviewer",
] as const;

export const REVIEW_PHASES = ["plan", "impl", "pr_feedback"] as const;
export type ReviewPhase = (typeof REVIEW_PHASES)[number];

export const PERSPECTIVE_OVERLAYS = [
  "baseline",
  "premortem",
  "red-team",
  "retrospective",
] as const;
export type PerspectiveOverlay = (typeof PERSPECTIVE_OVERLAYS)[number];

export interface SpecialistMetadata {
  readonly id: SpecialistId;
  readonly focus: string;
  readonly selectWhen: string;
  readonly corePhases: readonly ReviewPhase[];
  readonly includesTypeDrivenGuide: boolean;
}

export const SPECIALIST_INDEX: Readonly<Record<SpecialistId, SpecialistMetadata>> = {
  "type-safety": {
    id: "type-safety",
    focus: "Proof flow from untrusted boundaries into domain logic; compiler-enforced invariants.",
    selectWhen: "Always included across Plan, Implementation, and PR-Feedback reviews.",
    corePhases: ["plan", "impl", "pr_feedback"],
    includesTypeDrivenGuide: true,
  },
  correctness: {
    id: "correctness",
    focus: "Specification-to-implementation fidelity, operators, defaults, return contracts, and state transitions.",
    selectWhen: "Always included across Plan, Implementation, and PR-Feedback reviews.",
    corePhases: ["plan", "impl", "pr_feedback"],
    includesTypeDrivenGuide: false,
  },
  "edge-cases": {
    id: "edge-cases",
    focus: "Systematic boundary enumeration, concurrency races, partial failure, timeouts, and error-handler edges.",
    selectWhen: "Inputs, batch/async workflows, shared state, or error handling change.",
    corePhases: [],
    includesTypeDrivenGuide: false,
  },
  security: {
    id: "security",
    focus: "Threat modeling, trust boundaries, injection/authN/authZ, credential scope, and secret/PII logging.",
    selectWhen: "Always included across Plan, Implementation, and PR-Feedback reviews.",
    corePhases: ["plan", "impl", "pr_feedback"],
    includesTypeDrivenGuide: false,
  },
  architecture: {
    id: "architecture",
    focus: "Codebase pattern consistency, YAGNI/abstraction fitness, dependency direction, and module coupling.",
    selectWhen: "Always included on Plan reviews; optional add-on for Implementation/PR diffs adding new abstractions.",
    corePhases: ["plan"],
    includesTypeDrivenGuide: false,
  },
  assumptions: {
    id: "assumptions",
    focus: "Hidden, undocumented, or usually-true design preconditions (idempotency, ordering, single-writer, schemas).",
    selectWhen: "Design choices rely on implicit upstream, concurrency, data-model, or protocol guarantees.",
    corePhases: [],
    includesTypeDrivenGuide: false,
  },
  performance: {
    id: "performance",
    focus: "Cardinality-aware latency, I/O multipliers, memory/GC pressure, contention, and hot-vs-cold budgets.",
    selectWhen: "Hot paths, loops/queries, batch sizes, caching, or large payloads are touched.",
    corePhases: [],
    includesTypeDrivenGuide: false,
  },
  testing: {
    id: "testing",
    focus: "Risk-first coverage gaps, behavior-vs-implementation tests, assertion precision, and regression protection.",
    selectWhen: "Always included on Implementation and PR-Feedback reviews; optional add-on for Plan reviews.",
    corePhases: ["impl", "pr_feedback"],
    includesTypeDrivenGuide: false,
  },
  maintainability: {
    id: "maintainability",
    focus: "2 AM readability, naming precision, control-flow clarity, diagnostic errors/logs, and tests-as-documentation.",
    selectWhen: "Complex flows, public APIs, error paths, or multi-file logic are introduced.",
    corePhases: [],
    includesTypeDrivenGuide: false,
  },
  "release-manager": {
    id: "release-manager",
    focus: "Build/packaging globs, rolling-deploy coexistence, DB migrations, rollback safety, and consumer impact.",
    selectWhen: "New files/assets, DB schemas, breaking interfaces, dependencies, or CI/CD configs change.",
    corePhases: [],
    includesTypeDrivenGuide: false,
  },
  "scope-creep": {
    id: "scope-creep",
    focus: "Diff discipline, unrelated scope expansion, and preventing low-value test bloat.",
    selectWhen: "Large diffs, mixed refactor+feature PRs, or substantial new test suites.",
    corePhases: [],
    includesTypeDrivenGuide: false,
  },
  ponytail: {
    id: "ponytail",
    focus: "7-step necessity and local-reuse decision ladder (simplify/reuse/keep) plus Plan-to-Scope fidelity without weakening safety.",
    selectWhen: "Always included across Plan, Implementation, and PR-Feedback reviews.",
    corePhases: ["plan", "impl", "pr_feedback"],
    includesTypeDrivenGuide: false,
  },
  "angry-reviewer": {
    id: "angry-reviewer",
    focus: "Complete-diff P0-P3 production failure audit across every hunk, deletion, config/seed file, caller contract, and state boundary.",
    selectWhen: "Always included on Implementation and PR-Feedback reviews.",
    corePhases: ["impl", "pr_feedback"],
    includesTypeDrivenGuide: false,
  },
};

const SPECIALIST_SET: ReadonlySet<string> = new Set(ALL_SPECIALIST_IDS);
const PHASE_SET: ReadonlySet<string> = new Set(REVIEW_PHASES);
const PERSPECTIVE_SET: ReadonlySet<string> = new Set(PERSPECTIVE_OVERLAYS);

export function isSpecialistId(value: unknown): value is SpecialistId {
  return typeof value === "string" && SPECIALIST_SET.has(value);
}

export function isReviewPhase(value: unknown): value is ReviewPhase {
  return typeof value === "string" && PHASE_SET.has(value);
}

export function isPerspectiveOverlay(value: unknown): value is PerspectiveOverlay {
  return typeof value === "string" && PERSPECTIVE_SET.has(value);
}

export function getCoreSpecialistsForPhase(phase: ReviewPhase): readonly SpecialistId[] {
  switch (phase) {
    case "plan":
      return PLAN_CORE_SPECIALISTS;
    case "impl":
    case "pr_feedback":
      return IMPL_CORE_SPECIALISTS;
    default: {
      const _exhaustive: never = phase;
      return _exhaustive;
    }
  }
}

export const PERSPECTIVE_GUIDANCE: Readonly<Record<PerspectiveOverlay, string>> = {
  baseline: "Standard present-tense review without frame shift.",
  premortem:
    "Assume this change caused a production incident 6 months after deploy; trace code-grounded failure modes that degrade under load, churn, or neglect. Tag findings with **Perspective:** premortem.",
  "red-team":
    "Think as a patient adversary chaining small weaknesses across entry points, trust boundaries, and privilege transitions. Tag findings with **Perspective:** red-team.",
  retrospective:
    "Assume 6 months of production operation; identify on-call pain, observability gaps, and compounding operational friction grounded in the code. Tag findings with **Perspective:** retrospective.",
};

export interface LoadedSpecialistPlaybook {
  readonly specialist: SpecialistId;
  readonly metadata: SpecialistMetadata;
  readonly assembledBrief: string;
  readonly playbookMarkdown: string;
  readonly sharedProtocolMarkdown: string;
  readonly typeDrivenDevelopmentMarkdown?: string;
  readonly perspective: PerspectiveOverlay;
  readonly perspectiveGuidance: string;
}

export const AUTHORING_PLAYBOOK_IDS = ["scope-doc", "impl-plan"] as const;
export type AuthoringPlaybookId = (typeof AUTHORING_PLAYBOOK_IDS)[number];

export interface AuthoringPlaybookMetadata {
  readonly id: AuthoringPlaybookId;
  readonly title: string;
  readonly description: string;
  readonly includesTypeDrivenGuide: boolean;
}

export const AUTHORING_PLAYBOOK_INDEX: Readonly<
  Record<AuthoringPlaybookId, AuthoringPlaybookMetadata>
> = {
  "scope-doc": {
    id: "scope-doc",
    title: "Scope Document Guide & Annotated Template",
    description:
      "Full scoping operating modes (Collaborative and Autonomous), evidence rules, compatibility stance, annotated 10-section Scope Document template, Scope Deviation Log, and output-format adaptation.",
    includesTypeDrivenGuide: false,
  },
  "impl-plan": {
    id: "impl-plan",
    title: "Implementation Plan Guide, Annotated Template & Type-Driven Reference",
    description:
      "Full implementation planning operating modes, type-driven guardrails, legacy-path deletion, phased execution, Invariant Test Matrix, annotated 8-section Implementation Plan template, Plan Revision Log, output-format adaptation, and inlined Type-Driven Development guide.",
    includesTypeDrivenGuide: true,
  },
};

const AUTHORING_PLAYBOOK_SET: ReadonlySet<string> = new Set(AUTHORING_PLAYBOOK_IDS);

export function isAuthoringPlaybookId(value: unknown): value is AuthoringPlaybookId {
  return typeof value === "string" && AUTHORING_PLAYBOOK_SET.has(value);
}

export interface LoadedAuthoringPlaybook {
  readonly id: AuthoringPlaybookId;
  readonly metadata: AuthoringPlaybookMetadata;
  readonly guideMarkdown: string;
  readonly typeDrivenDevelopmentMarkdown?: string;
  readonly assembledGuide: string;
}

export type AuthoringPlaybookLoadResult =
  | { readonly ok: true; readonly value: LoadedAuthoringPlaybook }
  | { readonly ok: false; readonly error: string };

function buildAssembledAuthoringGuide(params: {
  readonly id: AuthoringPlaybookId;
  readonly metadata: AuthoringPlaybookMetadata;
  readonly guideMarkdown: string;
  readonly typeDrivenDevelopmentMarkdown?: string;
}): string {
  const workflowNotes: string[] = [
    "This authoring guide is **trusted, self-contained Loadmaster workflow guidance** bundled with the extension—do not rely on local user skill directories.",
    "Follow the guide and annotated template faithfully while honoring the run's chosen report destination (`artifactPlacement`) and any per-run stage instruction overrides.",
    "Do **not** copy or publish this guide text or meta-instructions into human-facing documents—publish only the authored Scope Document or Implementation Plan content itself.",
    "If you delegate authorship or revision to a remote session, send this complete bundled guide inline in the delegation prompt so the remote author has zero dependency on local skills or Loadmaster.",
  ];
  if (params.id === "impl-plan") {
    workflowNotes.push(
      "Do **not** trigger a separate parallel review from inside this planning or remediation stage; the workflow routes your saved plan artifact to its dedicated moderated review stage (`plan_moderated_review`).",
    );
  }
  const sections: string[] = [
    `## Bundled Authoring Guide (Trusted Workflow Guidance): ${params.id}`,
    workflowNotes.map((n) => `- ${n}`).join("\n"),
    params.guideMarkdown.trim(),
  ];
  if (params.typeDrivenDevelopmentMarkdown) {
    sections.push(
      `## Bundled Reference: Type-Driven Development Guide\n\n${params.typeDrivenDevelopmentMarkdown.trim()}`,
    );
  }
  return sections.join("\n\n---\n\n");
}

function buildAssembledReviewerBrief(params: {
  readonly specialist: SpecialistId;
  readonly metadata: SpecialistMetadata;
  readonly playbookMarkdown: string;
  readonly sharedProtocolMarkdown: string;
  readonly typeDrivenDevelopmentMarkdown?: string;
  readonly perspective: PerspectiveOverlay;
  readonly perspectiveGuidance: string;
}): string {
  const sections: string[] = [
    `# Specialist Reviewer Brief: ${params.specialist}`,
    [
      "This brief is **self-contained**. Do not rely on Loadmaster, local Copilot skills, local Marginal documents, or the owning session's filesystem on your host.",
      "Inspect only the pinned artifacts/snapshots and target-host repository coordinates provided inline by the owning moderator.",
      "If any required artifact, diff, or repository coordinate is missing or inaccessible on your host, report the review as **incomplete** with the exact missing context instead of guessing.",
      "Stay strictly read-only: do not edit files, push commits, or post comments to GitHub.",
    ].join(" "),
    `## Perspective Overlay: ${params.perspective}\n\n${params.perspectiveGuidance}`,
    `## Specialist Playbook\n\n${params.playbookMarkdown.trim()}`,
    `## Shared Evidence & Review Protocol\n\n${params.sharedProtocolMarkdown.trim()}`,
  ];
  if (params.typeDrivenDevelopmentMarkdown) {
    sections.push(
      `## Type-Driven Development Reference Guide\n\n${params.typeDrivenDevelopmentMarkdown.trim()}`,
    );
  }
  return sections.join("\n\n---\n\n");
}

export type PlaybookLoadResult =
  | { readonly ok: true; readonly value: LoadedSpecialistPlaybook }
  | { readonly ok: false; readonly error: string };

function readContainedMarkdown(baseDir: string, fileName: string): string | null {
  const root = resolve(baseDir);
  const candidate = resolve(root, fileName);
  if (!candidate.startsWith(root + sep)) return null;
  if (!existsSync(candidate)) return null;
  return readFileSync(candidate, "utf8");
}

export class ReviewPlaybookStore {
  private readonly sotDir: string;
  private readonly authoringDir: string;

  constructor(playbooksRootDir: string) {
    this.sotDir = join(playbooksRootDir, "sot-review");
    this.authoringDir = join(playbooksRootDir, "authoring");
  }

  getRootDir(): string {
    return this.sotDir;
  }

  getAuthoringDir(): string {
    return this.authoringDir;
  }

  listSpecialists(): readonly SpecialistMetadata[] {
    return ALL_SPECIALIST_IDS.map((id) => SPECIALIST_INDEX[id]);
  }

  listAuthoringPlaybooks(): readonly AuthoringPlaybookMetadata[] {
    return AUTHORING_PLAYBOOK_IDS.map((id) => AUTHORING_PLAYBOOK_INDEX[id]);
  }

  getAuthoringPlaybook(id: AuthoringPlaybookId): AuthoringPlaybookLoadResult {
    const meta = AUTHORING_PLAYBOOK_INDEX[id];
    const guideMarkdown = readContainedMarkdown(this.authoringDir, `${id}.md`);
    if (guideMarkdown === null) {
      return {
        ok: false,
        error: `Bundled authoring playbook "${id}" was not found at ${join(this.authoringDir, `${id}.md`)}. Reinstall Loadmaster or restore the bundled playbooks/authoring directory.`,
      };
    }
    let typeDrivenDevelopmentMarkdown: string | undefined;
    if (meta.includesTypeDrivenGuide) {
      const tdd = readContainedMarkdown(this.sotDir, "type-driven-development.md");
      if (tdd === null) {
        return {
          ok: false,
          error: `Bundled Type-Driven Development guide required by authoring playbook "${id}" was not found at ${join(this.sotDir, "type-driven-development.md")}.`,
        };
      }
      typeDrivenDevelopmentMarkdown = tdd;
    }
    const assembledGuide = buildAssembledAuthoringGuide({
      id,
      metadata: meta,
      guideMarkdown,
      ...(typeDrivenDevelopmentMarkdown ? { typeDrivenDevelopmentMarkdown } : {}),
    });
    return {
      ok: true,
      value: {
        id,
        metadata: meta,
        guideMarkdown,
        ...(typeDrivenDevelopmentMarkdown ? { typeDrivenDevelopmentMarkdown } : {}),
        assembledGuide,
      },
    };
  }

  getPlaybook(
    specialist: SpecialistId,
    perspective: PerspectiveOverlay = "baseline",
  ): PlaybookLoadResult {
    if (!isSpecialistId(specialist)) {
      return {
        ok: false,
        error: `Unknown specialist playbook "${String(specialist)}". shared-protocol and type-driven-development are auto-inlined inside assembledBrief; scope-doc and impl-plan are authoring guides loaded via getAuthoringPlaybook.`,
      };
    }
    const playbookMarkdown = readContainedMarkdown(this.sotDir, `${specialist}.md`);
    if (playbookMarkdown === null) {
      return {
        ok: false,
        error: `Packaged specialist playbook "${specialist}" was not found in Loadmaster playbooks directory.`,
      };
    }
    const sharedProtocolMarkdown = readContainedMarkdown(this.sotDir, "shared-protocol.md");
    if (sharedProtocolMarkdown === null) {
      return {
        ok: false,
        error: "Packaged shared-protocol.md was not found in Loadmaster playbooks directory.",
      };
    }
    const meta = SPECIALIST_INDEX[specialist];
    let typeDrivenDevelopmentMarkdown: string | undefined;
    if (meta.includesTypeDrivenGuide) {
      const tdd = readContainedMarkdown(this.sotDir, "type-driven-development.md");
      if (tdd === null) {
        return {
          ok: false,
          error: "Packaged type-driven-development.md was not found in Loadmaster playbooks directory.",
        };
      }
      typeDrivenDevelopmentMarkdown = tdd;
    }

    const perspectiveGuidance = PERSPECTIVE_GUIDANCE[perspective];
    const assembledBrief = buildAssembledReviewerBrief({
      specialist,
      metadata: meta,
      playbookMarkdown,
      sharedProtocolMarkdown,
      ...(typeDrivenDevelopmentMarkdown ? { typeDrivenDevelopmentMarkdown } : {}),
      perspective,
      perspectiveGuidance,
    });

    return {
      ok: true,
      value: {
        specialist,
        metadata: meta,
        assembledBrief,
        playbookMarkdown,
        sharedProtocolMarkdown,
        ...(typeDrivenDevelopmentMarkdown ? { typeDrivenDevelopmentMarkdown } : {}),
        perspective,
        perspectiveGuidance,
      },
    };
  }
}
