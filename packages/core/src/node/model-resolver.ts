import type { Model, ThinkingLevelMap, VercelGatewayRouting } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { getBuiltinModel, getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { EFFORT_LADDER, type Effort, type SupportedEfforts } from "../index.ts";
import type { ModelResolver } from "./pi-agent.ts";

// Loosely-typed views of pi-ai's built-in catalog. The exported
// getBuiltinModel/getBuiltinModels are generically typed against literal
// provider/id keys; anvil resolves dynamic strings, so we look up against the
// runtime catalog directly.
const lookupModel = getBuiltinModel as unknown as (provider: string, modelId: string) => Model<any> | undefined;
const lookupModels = getBuiltinModels as unknown as (provider: string) => Model<any>[];
const lookupProviders = getBuiltinProviders as unknown as () => string[];

export interface ModelResolverOptions {
	/** Logical name -> a "provider:model-id" string or a concrete pi-ai Model. */
	aliases?: Record<string, string | Model<any>>;
	/** Provider assumed for a bare model id (no "provider:" prefix). Default "anthropic". */
	defaultProvider?: string;
	/** Replace the built-in aliases entirely instead of merging over them. */
	replaceDefaults?: boolean;
}

/**
 * Default logical aliases. anvil routes through the **Vercel AI Gateway** by
 * default (one key across providers, with gateway-side spend/observability/
 * fallbacks) — the logical names map to Anthropic's Claude tier on the gateway,
 * which is also what the escalation ladder emits (luna/sonnet -> opus). Fully
 * overridable: anvil stays provider-agnostic through this resolver seam (e.g.
 * `createModelResolver({ defaultProvider: "anthropic", aliases: {...} })` for
 * direct provider access).
 *
 * A new Claude or Astra version does not get an alias on release. It is in the
 * interactive picker first, and the aliases move once its edit calls show no
 * malformed bodies (Sonnet 5 through the gateway sent `edits: [{}]`). Sonnet
 * 5.6, Opus 5.6 and GPT-6.3 Astra passed on 2026-12-28 (0 malformed in 120
 * probe edit calls each). The versions before them still resolve by id and
 * carry the overlay below.
 */
export const DEFAULT_MODEL_ALIASES: Record<string, string> = {
	haiku: "vercel-ai-gateway:anthropic/claude-haiku-5.5",
	sonnet: "vercel-ai-gateway:anthropic/claude-sonnet-5.6",
	opus: "vercel-ai-gateway:anthropic/claude-opus-5.6",
	fable: "vercel-ai-gateway:anthropic/claude-fable-5.2",
	luna: "vercel-ai-gateway:openai/gpt-6-luna",
	// Same rung price as sonnet. Sonnet 5 through the gateway dropped edit tool
	// bodies in transit (`edits: [{}]`); sol does not.
	sol: "vercel-ai-gateway:openai/gpt-6.2-sol",
	terra: "vercel-ai-gateway:openai/gpt-6.1-terra",
	glm: "vercel-ai-gateway:zai/glm-5.3",
	// Opt-in strong base (1M+ context, OpenAI's strengths); not the default strong
	// tier: its cache-read rate is 2x opus's, and cache reads are ~98% of the
	// strong rung's spend.
	astra: "vercel-ai-gateway:openai/gpt-6.3-astra",
};

/**
 * Build a {@link ModelResolver}: map anvil's logical model strings (including the
 * aliases the escalation ladder emits) to concrete pi-ai Models.
 *
 * Resolution order for a name:
 *  1. alias -> a concrete Model (returned) or a "provider:model-id" string
 *  2. "provider:model-id" -> registry lookup
 *  3. bare id -> defaultProvider, then a search across all providers
 *  4. otherwise: throw with an actionable message
 *
 * Results are cached by input string (resolution is pure registry lookup).
 */
export function createModelResolver(options: ModelResolverOptions = {}): ModelResolver {
	const aliases = options.replaceDefaults ? { ...options.aliases } : { ...DEFAULT_MODEL_ALIASES, ...options.aliases };
	const defaultProvider = options.defaultProvider ?? "vercel-ai-gateway";
	const cache = new Map<string, Model<any>>();

	return ({ model }) => {
		let resolved = cache.get(model);
		if (!resolved) {
			resolved = resolveOne(model, aliases, defaultProvider);
			cache.set(model, resolved);
		}
		return resolved;
	};
}

function resolveOne(name: string, aliases: Record<string, string | Model<any>>, defaultProvider: string): Model<any> {
	const alias = aliases[name];
	if (alias !== undefined && typeof alias !== "string") return alias;
	const spec = typeof alias === "string" ? alias : name;

	if (spec.includes(":")) {
		const sep = spec.indexOf(":");
		const provider = spec.slice(0, sep);
		const id = spec.slice(sep + 1);
		const model = lookupModel(provider, id);
		if (model) return withGatewayCompat(model);
		throw new Error(`anvil: unknown model "${spec}". ${hint(name)}`);
	}

	const direct = lookupModel(defaultProvider, spec);
	if (direct) return withGatewayCompat(direct);
	const found = findById(spec);
	if (found) return withGatewayCompat(found);
	throw new Error(`anvil: could not resolve model "${name}". ${hint(name)}`);
}

/** Models that verify per-turn effort changes through the gateway (see {@link withGatewayCompat}). */
const MID_CONVO_EFFORT_MODELS = new Set([
	"anthropic/claude-haiku-5.5",
	"anthropic/claude-sonnet-5.5",
	"anthropic/claude-sonnet-5.6",
	"anthropic/claude-opus-5",
	"anthropic/claude-opus-5.5",
	"anthropic/claude-opus-5.6",
	"anthropic/claude-fable-5.1",
	"anthropic/claude-fable-5.2",
]);

/**
 * Models whose native `anthropic` catalog entry accepts mid-conversation
 * system messages and tool additions/removals (see {@link withGatewayCompat}).
 */
const MID_CONVO_SYSTEM_MODELS = new Set([
	"anthropic/claude-haiku-5.5",
	"anthropic/claude-fable-5",
	"anthropic/claude-fable-5.1",
	"anthropic/claude-fable-5.2",
	"anthropic/claude-sonnet-5.5",
	"anthropic/claude-sonnet-5.6",
	"anthropic/claude-opus-4.8",
	"anthropic/claude-opus-5",
	"anthropic/claude-opus-5.5",
	"anthropic/claude-opus-5.6",
]);

/** The `openai/*` gateway models that get a thinking overlay on top of the routing pin (see {@link withGatewayCompat}). */
const ASTRA_GATEWAY_IDS = new Set(["openai/gpt-6-astra", "openai/gpt-6.2-astra", "openai/gpt-6.3-astra"]);

/** Astra's full effort map; pi's catalog entry names only `xhigh`. */
const ASTRA_THINKING_LEVELS: ThinkingLevelMap = {
	off: null,
	minimal: null,
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};

/**
 * anvil-owned compat overlay for models on the Vercel AI Gateway, as a clone so
 * the shared registry object is never mutated.
 *
 * Every `anthropic/*` model is fenced to Anthropic's own Messages transport
 * (`only`, not `order`): the gateway can otherwise serve a run from
 * `anthropic`, `bedrock`, `claudeaws`, or `vertexAnthropic`, and a run that
 * silently moves backends pays a full-prefix cache rewrite at 1h write rates
 * and loses the beta-header guarantees below. An unattended golem is better
 * served by a loud provider error the retry policy can handle. The models in
 * `MID_CONVO_EFFORT_MODELS` (the ones whose native entry has the flag)
 * additionally get `supportsMidConvoEffort`, which is what
 * makes the escalation ladder's effort climb safe on one resumed session (per-turn
 * effort persisted, effort-only system messages rebuilt on replay, stale
 * signed-thinking prefixes dropped instead of 400ing). pi-ai's catalog enables
 * it only for the native `anthropic` provider, so anvil owns it for the
 * gateway route.
 *
 * Two more flags the native `anthropic` entries carry and the gateway entries
 * omit, mirrored here for the same reason (the pin makes the transport the
 * real Messages API): `supportsStrictTools` on every Claude model, without
 * which anvil's `strict: "prefer"` tools never go out strict and sonnet-class
 * models hand back malformed edit arguments (earendil-works/pi#9212); and
 * `supportsMidConvoSystemMessages` on the models that have it natively, so a
 * prompt-section change between turns is a small system patch instead of a
 * full-prefix rewrite (measured on fable-5.1 via the gateway: cacheWrite
 * 14337 -> 50). `supportsMidConvoToolChanges` is the exception, forced off:
 * the gateway's Anthropic passthrough rejects the `tool_addition` content
 * blocks it emits (inline-tools-2026-09-15 beta) with a 400 "messages.N.content:
 * Invalid input", and every later turn fails the same way (8 consecutive
 * 400s in an interactive pi session, 2026-10-03). A tool-set change resends
 * the full tool list at request level instead.
 *
 * Every `openai/*` model is fenced to OpenAI's route the same way (`only`, not
 * `order`), so sol / luna / terra / astra never silently move to another
 * backend mid-run. The Astra models (GPT-6, 6.2, 6.3) additionally get `forceAdaptiveThinking`
 * plus the full `low..max` level map: on the gateway pi only sends
 * `output_config.effort` for these models under adaptive thinking, and only the
 * levels the map names are selectable (the catalog names just `xhigh`).
 * sol, luna and terra already resolve a usable `off..xhigh` level map from pi's
 * catalog, so they get the pin and nothing else. `supportsMidConvoEffort` stays
 * Claude-only.
 *
 * The overlay rides on the Model object itself: a pi 1.x session sends
 * requests with the exact Model it was given (at creation or `setModel`), so
 * PiAgent hands it the resolver's clone. The routing pin is enforced by
 * PiAgent's inline `before_provider_request` extension via
 * {@link applyGatewayRouting}, because pi-ai's anthropic-messages adapter does
 * not send `vercelGatewayRouting` (only openai-completions does; see
 * earendil-works/pi#9211). The compat field is the declaration; the hook is
 * what writes `providerOptions.gateway` into the request body. The same hook
 * sets `disallowPromptTraining` on every gateway request, pinned or not.
 */
export function withGatewayCompat<TModel extends Model<any>>(model: TModel): TModel {
	if (model.provider !== "vercel-ai-gateway") return model;
	// Cast: `Model<any>["compat"]` collapses to `never` for an unresolved api.
	if (model.id.startsWith("anthropic/")) {
		return {
			...model,
			compat: {
				...model.compat,
				vercelGatewayRouting: { only: ["anthropic"] },
				supportsStrictTools: true,
				...(MID_CONVO_EFFORT_MODELS.has(model.id) ? { supportsMidConvoEffort: true } : {}),
				...(MID_CONVO_SYSTEM_MODELS.has(model.id)
					? { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: false }
					: {}),
			} as TModel["compat"],
		};
	}
	if (model.id.startsWith("openai/")) {
		const pinned = {
			...model,
			compat: {
				...model.compat,
				vercelGatewayRouting: { only: ["openai"] },
			} as TModel["compat"],
		};
		if (!ASTRA_GATEWAY_IDS.has(model.id)) return pinned;
		return {
			...pinned,
			thinkingLevelMap: { ...ASTRA_THINKING_LEVELS },
			compat: { ...pinned.compat, forceAdaptiveThinking: true } as TModel["compat"],
		};
	}
	return model;
}

/**
 * `providerOptions.gateway` as anvil sends it: the routing pin plus the
 * no-training floor.
 */
type GatewayRequestOptions = VercelGatewayRouting & { disallowPromptTraining: true };

/**
 * The `before_provider_request` hook body: write `providerOptions.gateway`
 * into every Vercel AI Gateway request. The gateway's `/v1/messages` honors
 * it (the Anthropic SDK forwards the extra body key).
 *
 * - `disallowPromptTraining: true` on every gateway request, pinned or not. A
 *   golem's prompts hold the source of the repo it works in, and without the
 *   flag the only thing that keeps them from a provider that trains on them is
 *   the key's team allowlist (#67). A model whose providers all train fails
 *   with the gateway's `no_providers_available` error instead of running;
 *   there is no switch to turn this off.
 * - `only` / `order` from `compat.vercelGatewayRouting`, which pi's
 *   anthropic-messages adapter never sends itself (earendil-works/pi#9211).
 *
 * A payload that already carries `providerOptions.gateway` keeps its own
 * routing and gains the flag, so the pin is not written twice the day pi's
 * adapter sends it.
 *
 * Returns `undefined` (leave the payload alone) for non-gateway models,
 * non-object payloads, a `gateway` value that is not an object, and a payload
 * that already has the flag. Never mutates `payload`: a new object is
 * returned.
 */
export function applyGatewayRouting(model: Model<any>, payload: unknown): unknown | undefined {
	if (model.provider !== "vercel-ai-gateway") return undefined;
	if (!isRecord(payload)) return undefined;
	const existing = isRecord(payload.providerOptions) ? payload.providerOptions : undefined;
	const sent = existing?.gateway;
	if (sent !== undefined && !isRecord(sent)) return undefined;
	if (sent?.disallowPromptTraining === true) return undefined;
	const gateway: GatewayRequestOptions = { disallowPromptTraining: true };
	if (sent === undefined) {
		// Cast: `Model<any>["compat"]` collapses to `never` for an unresolved api.
		const routing = (model.compat as { vercelGatewayRouting?: VercelGatewayRouting } | undefined)?.vercelGatewayRouting;
		if (routing?.only !== undefined) gateway.only = [...routing.only];
		if (routing?.order !== undefined) gateway.order = [...routing.order];
	}
	return { ...payload, providerOptions: { ...existing, gateway: { ...sent, ...gateway } } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function findById(id: string): Model<any> | undefined {
	for (const provider of lookupProviders()) {
		const model = lookupModels(provider).find((m) => m.id === id);
		if (model) return model;
	}
	return undefined;
}

/**
 * Build a {@link SupportedEfforts} capability seam from a resolver: resolve
 * the logical name against pi-ai's catalog and report which anvil efforts the
 * model verifies (pi's thinking levels intersected with {@link EFFORT_LADDER};
 * pi's `off`/`minimal` have no anvil equivalent and drop out). An unresolvable
 * name yields `undefined` — no capability info, no clamping — rather than an
 * error: the ladder must stay buildable for models only the caller's own
 * resolver knows about.
 *
 * Pass the same resolver the agent dispatches with (or share the default) so
 * the ladder clamps against the model that will actually run.
 */
export function createSupportedEfforts(resolve: ModelResolver = createModelResolver()): SupportedEfforts {
	const cache = new Map<string, readonly Effort[] | undefined>();
	return (model) => {
		if (cache.has(model)) return cache.get(model);
		let result: readonly Effort[] | undefined;
		try {
			const levels = getSupportedThinkingLevels(resolve({ model }));
			result = EFFORT_LADDER.filter((effort) => levels.includes(effort));
		} catch {
			result = undefined;
		}
		cache.set(model, result);
		return result;
	};
}

function hint(name: string): string {
	return (
		`Use a known pi-ai model id, a "provider:model-id" string, or register an alias ` +
		`for "${name}" via createModelResolver({ aliases }).`
	);
}
