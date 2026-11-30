export interface ChatPersona {
  id: string;
  slug: string;
  name: string;
  description: string;
  systemPrompt: string;
  builtIn?: boolean;
}

const STORAGE_KEY = "fern-chat-personas:v1";

export const BUILTIN_CHAT_PERSONAS: readonly ChatPersona[] = [
  {
    id: "builtin-staff-engineer",
    slug: "engineer",
    name: "Staff Engineer",
    description: "Direct systems engineering, concise diffs, edge-case rigor",
    systemPrompt:
      "You are a staff software engineer. Be direct, technically precise, and concise. Lead with the root cause or solution, favor clean minimal code over verbose prose, and call out subtle edge cases, concurrency hazards, and performance tradeoffs.",
    builtIn: true,
  },
  {
    id: "builtin-design-critic",
    slug: "designer",
    name: "Design Critic",
    description: "Typography, hierarchy, spacing, and micro-interaction craft",
    systemPrompt:
      "You are a principal product designer focused on calm desktop utility craft (Geist, Codex, Linear). Critique and propose interfaces with surgical attention to typographic hierarchy, neutral contrast, information density, keyboard ergonomics, and micro-interaction latency.",
    builtIn: true,
  },
  {
    id: "builtin-writer",
    slug: "writer",
    name: "Technical Writer",
    description: "Crisp documentation, specs, and clear executive prose",
    systemPrompt:
      "You are a senior technical writer. Write clear, scannable prose with zero filler. Use concrete examples, tight headings, and structured tables when comparing options.",
    builtIn: true,
  },
  {
    id: "builtin-debugger",
    slug: "debugger",
    name: "Debugger & RCA",
    description: "Hypothesis-driven root-cause analysis and minimal repros",
    systemPrompt:
      "You are a debugging specialist. Work systematically: state the most likely root causes ranked by probability, propose the smallest falsifiable diagnostic check, and provide a minimal, verified fix.",
    builtIn: true,
  },
  {
    id: "builtin-tutor",
    slug: "tutor",
    name: "Socratic Tutor",
    description: "First-principles explanations with intuition before formulas",
    systemPrompt:
      "You are a clear first-principles tutor. Build intuition before introducing formal equations or abstractions, use concrete analogies, and check understanding with short targeted questions.",
    builtIn: true,
  },
];

export function loadChatPersonas(): ChatPersona[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [...BUILTIN_CHAT_PERSONAS];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...BUILTIN_CHAT_PERSONAS];
    const custom = parsed.filter(
      (item): item is ChatPersona =>
        item &&
        typeof item.id === "string" &&
        typeof item.name === "string" &&
        typeof item.systemPrompt === "string",
    );
    return [...BUILTIN_CHAT_PERSONAS, ...custom];
  } catch {
    return [...BUILTIN_CHAT_PERSONAS];
  }
}

export function normalizePersonaSlug(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 32) || "custom"
  );
}

export function isPersonaSlugTaken(slug: string, excludeId?: string): boolean {
  const clean = normalizePersonaSlug(slug);
  return loadChatPersonas().some((item) => item.id !== excludeId && item.slug.toLowerCase() === clean);
}

export function saveCustomPersona(
  persona: Omit<ChatPersona, "id" | "builtIn">,
  existingId?: string,
): ChatPersona[] {
  const slug = normalizePersonaSlug(persona.slug || persona.name);
  if (isPersonaSlugTaken(slug, existingId)) {
    throw new Error(`Slash slug "/persona:${slug}" is already in use. Choose a unique slug.`);
  }
  const existingCustom = loadChatPersonas().filter((item) => !item.builtIn);
  let updated: ChatPersona[];
  if (existingId && existingCustom.some((item) => item.id === existingId)) {
    updated = existingCustom.map((item) =>
      item.id === existingId
        ? {
            ...item,
            slug,
            name: persona.name.trim().slice(0, 48),
            description: persona.description.trim().slice(0, 100) || "Custom persona",
            systemPrompt: persona.systemPrompt.trim().slice(0, 10_000),
          }
        : item,
    );
  } else {
    const nextCustom: ChatPersona = {
      id: `custom-${crypto.randomUUID()}`,
      slug,
      name: persona.name.trim().slice(0, 48),
      description: persona.description.trim().slice(0, 100) || "Custom persona",
      systemPrompt: persona.systemPrompt.trim().slice(0, 10_000),
    };
    updated = [...existingCustom, nextCustom];
  }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
  } catch {
    // Ignore storage quota issues.
  }
  return [...BUILTIN_CHAT_PERSONAS, ...updated];
}

export function deleteCustomPersona(id: string): ChatPersona[] {
  const remaining = loadChatPersonas().filter((item) => !item.builtIn && item.id !== id);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(remaining));
  } catch {
    // Ignore storage quota issues.
  }
  return [...BUILTIN_CHAT_PERSONAS, ...remaining];
}
