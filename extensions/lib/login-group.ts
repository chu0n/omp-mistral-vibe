import { LOGIN_GROUP_LABELS } from "./plan.js";
import { PLAN_API_KEY_PROVIDER_ID, PLAN_PROVIDER_ID } from "./provider.js";

const GROUP = {
  title: "Mistral Vibe",
  label: "Mistral Vibe (Launch browser or API key)",
} as const;

const GROUPS = {
  [PLAN_PROVIDER_ID]: { ...GROUP, order: 1 },
  [PLAN_API_KEY_PROVIDER_ID]: { ...GROUP, order: 2 },
} as const;

const SHORT_NAMES = {
  [PLAN_PROVIDER_ID]: LOGIN_GROUP_LABELS.browser,
  [PLAN_API_KEY_PROVIDER_ID]: LOGIN_GROUP_LABELS.apiKey,
} as const;

/**
 * OMP 19.4.3 builds custom OAuth rows without `loginGroup`, so `/login` lists
 * them as two top-level providers. A non-enumerable getter on `Object.prototype`
 * adds the field only for the two Vibe row ids; every other object still reads
 * `undefined`. It also shortens the row label for the nested view; the terminal
 * list keeps the prefixed name because it never reads `loginGroup`. Remove when
 * custom providers carry `loginGroup` themselves.
 */
export function installLoginGroup(): void {
  if (Object.getOwnPropertyDescriptor(Object.prototype, "loginGroup")) return;
  Object.defineProperty(Object.prototype, "loginGroup", {
    configurable: true,
    enumerable: false,
    get(this: { id?: unknown; name?: unknown }) {
      const id = typeof this?.id === "string" ? this.id : "";
      if (!Object.hasOwn(GROUPS, id)) return undefined;
      if (typeof this.name === "string") this.name = SHORT_NAMES[id as keyof typeof SHORT_NAMES];
      return GROUPS[id as keyof typeof GROUPS];
    },
  });
}
